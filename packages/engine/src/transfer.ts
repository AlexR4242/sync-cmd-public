/**
 * Передача блобов кусками (спека 7): заливаем только недостающие куски,
 * обрыв продолжает с последнего незалитого, каждый кусок — до 3 попыток.
 */
import type { BlobCheckRes, BlobInfo, EntryState } from '@sync-cmd/protocol';
import { chunkRanges } from './chunker.js';
import { VaultCipher } from './crypto/index.js';
import { NetworkError, TransferError } from './errors.js';
import { hashStream, type StreamHash } from './hash.js';
import type { CryptoPort, FileSystemPort, LoggerPort, RestClient, RestResponse } from './ports.js';

export interface TransferDeps {
  fs: FileSystemPort;
  rest: RestClient;
  crypto: CryptoPort;
  /** HMAC-ключ для хешей (нули без E2EE); дублирует cipher.hmacKey ради hashStream */
  key: Uint8Array;
  vaultId: string;
  chunkSize: number;
  parallelism: number;
  log: LoggerPort;
  /** шифрование кусков и путей; по умолчанию — plain */
  cipher?: VaultCipher;
}

/** GCM-обёртка куска при E2EE: nonce(12) + tag(16). Сервер видит размер провода, не открытого текста. */
const WRAP_OVERHEAD = 28;

function cipherOf(deps: TransferDeps): VaultCipher {
  return deps.cipher ?? VaultCipher.plain(deps.crypto);
}

export interface BlobRef { hash: string; size: number; chunks: string[] }

const RETRIES = 3;

async function* once(data: Uint8Array): AsyncIterable<Uint8Array> {
  yield data;
}

export async function uploadFile(deps: TransferDeps, path: string): Promise<BlobRef> {
  return uploadBytes(deps, await deps.fs.read(path));
}

export async function uploadBytes(deps: TransferDeps, data: Uint8Array): Promise<BlobRef> {
  const h = await hashStream(deps.crypto, deps.key, once(data), deps.chunkSize);
  await uploadChunks(deps, data, h);
  return finalize(deps, h);
}

async function uploadChunks(deps: TransferDeps, data: Uint8Array, h: StreamHash): Promise<void> {
  const chunkHashes = h.chunks.map((c) => c.hash);
  const check = await request(deps, { method: 'POST', path: `/vaults/${deps.vaultId}/blobs/check`, json: { blobs: [{ hash: h.hash, size: h.size, chunks: chunkHashes }] } }, [200]);
  const missing = new Set((check.json() as BlobCheckRes).missingChunks);
  if (missing.size === 0) return;

  const ranges = chunkRanges(h.size, deps.chunkSize);
  const jobs = ranges.filter((r) => missing.has(chunkHashes[r.index]!));
  const cipher = cipherOf(deps);
  await pool(jobs, deps.parallelism, async (r) => {
    const body = await cipher.wrap(data.subarray(r.offset, r.offset + r.length), chunkHashes[r.index]!);
    await withRetry(deps, () => request(deps, { method: 'PUT', path: `/vaults/${deps.vaultId}/chunks/${chunkHashes[r.index]}`, body }, [200, 201]));
  });
}

async function finalize(deps: TransferDeps, h: StreamHash): Promise<BlobRef> {
  const wireSize = cipherOf(deps).e2ee ? h.size + WRAP_OVERHEAD * h.chunks.length : h.size;
  const ref: BlobRef = { hash: h.hash, size: wireSize, chunks: h.chunks.map((c) => c.hash) };
  await request(deps, { method: 'POST', path: `/vaults/${deps.vaultId}/blobs`, json: ref }, [200, 201]);
  return { ...ref, size: h.size };
}

export async function downloadBlob(deps: TransferDeps, hash: string): Promise<Uint8Array> {
  const info = await request(deps, { method: 'GET', path: `/vaults/${deps.vaultId}/blobs/${hash}` }, [200]);
  const blob = info.json() as BlobInfo;
  const cipher = cipherOf(deps);
  const parts = new Array<Uint8Array>(blob.chunks.length);
  await pool(blob.chunks.map((c, i) => ({ c, i })), deps.parallelism, async ({ c, i }) => {
    const res = await withRetry(deps, () => request(deps, { method: 'GET', path: `/vaults/${deps.vaultId}/chunks/${c}` }, [200]));
    try {
      parts[i] = await cipher.unwrap(res.bytes(), c);
    } catch {
      throw new TransferError('server', `blob ${hash.slice(0, 8)}: chunk ${c.slice(0, 8)} failed to decrypt`);
    }
  });
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  // Проверяем хеш целиком: защита от битого куска на диске сервера.
  if ((await cipher.hash(out)) !== hash) throw new TransferError('server', `blob ${hash.slice(0, 8)}: hash mismatch`);
  return out;
}

export async function downloadToFile(deps: TransferDeps, entry: EntryState): Promise<void> {
  if (!entry.hash) throw new TransferError('server', `entry ${entry.path} has no hash`);
  const data = await downloadBlob(deps, entry.hash);
  await deps.fs.writeAtomic(entry.path, data, { mtime: entry.mtime });
}

// --- helpers -----------------------------------------------------------------------

async function request(deps: TransferDeps, req: Parameters<RestClient['request']>[0], okStatuses: number[]): Promise<RestResponse> {
  const res = await deps.rest.request(req);
  if (okStatuses.includes(res.status)) return res;
  const body = safeJson(res) as { code?: string; error?: string } | null;
  const msg = `${req.method} ${req.path}: ${res.status} ${body?.code ?? ''} ${body?.error ?? ''}`.trim();
  if (res.status === 401) throw new TransferError('unauthorized', msg);
  if (res.status === 404) throw new TransferError('missing', msg);
  if (res.status === 507) throw new TransferError('quota', msg);
  if (res.status >= 500) throw new NetworkError(msg);
  throw new TransferError('server', msg);
}

function safeJson(res: RestResponse): unknown {
  try {
    return res.json();
  } catch {
    return null;
  }
}

async function withRetry<T>(deps: TransferDeps, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
      last = e;
      deps.log.warn('transfer retry', { attempt, error: (e as Error).message });
      await new Promise((r) => setTimeout(r, 20 * attempt));
    }
  }
  throw last;
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
