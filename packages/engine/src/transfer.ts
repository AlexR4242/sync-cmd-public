/**
 * Передача блобов кусками (спека 7): заливаем только недостающие куски,
 * обрыв продолжает с последнего незалитого, каждый кусок — до 3 попыток.
 * Мелкие однокусочные файлы дополнительно упаковываются в бинарные батчи (/blobs/batch и /blobs/batch-get).
 */
import {
  BATCH_MAX_ITEMS,
  BATCH_MAX_ITEM_BYTES,
  BATCH_TARGET_BYTES,
  decodeBlobBatch,
  encodeBlobBatch,
  type BlobCheckRes,
  type BlobInfo,
  type EntryState,
} from '@sync-cmd/protocol';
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
const CHECK_BATCH_SIZE = 500;
const BATCH_CHECK_MIN_BYTES = 64 * 1024;
const BATCH_HEADER_BYTES = 8;
const BATCH_ENTRY_HEADER_BYTES = 36;
const RETRIES = 3;

/** Серверы 0.7.x отвечают 404 на /blobs/batch*; запоминаем на сессию для мгновенного фолбэка. */
const batchSupport = new WeakMap<RestClient, boolean>();

function cipherOf(deps: TransferDeps): VaultCipher {
  return deps.cipher ?? VaultCipher.plain(deps.crypto);
}

export interface BlobRef { hash: string; size: number; chunks: string[] }

export function isSmallBatchSize(size: number, chunkSize: number): boolean {
  return size <= Math.min(chunkSize, BATCH_MAX_ITEM_BYTES);
}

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

interface UniqueSmallBlob {
  hash: string;
  data: Uint8Array;
  size: number;
  wireSize: number;
  ids: string[];
}

export async function uploadSmallBlobsBatch(
  deps: TransferDeps,
  items: { id: string; data: Uint8Array }[],
  onItemDone?: (id: string, ref: BlobRef) => void,
): Promise<Map<string, BlobRef>> {
  const out = new Map<string, BlobRef>();
  if (items.length === 0) return out;

  const cipher = cipherOf(deps);
  const hashed = new Array<{ id: string; data: Uint8Array; hash: string }>(items.length);
  await pool(items.map((item, idx) => ({ item, idx })), Math.max(4, deps.parallelism * 2), async ({ item, idx }) => {
    hashed[idx] = { id: item.id, data: item.data, hash: await cipher.hash(item.data) };
  });

  const uniqueMap = new Map<string, UniqueSmallBlob>();
  for (const h of hashed) {
    const existing = uniqueMap.get(h.hash);
    if (existing) {
      existing.ids.push(h.id);
    } else {
      uniqueMap.set(h.hash, {
        hash: h.hash,
        data: h.data,
        size: h.data.length,
        wireSize: cipher.e2ee ? h.data.length + WRAP_OVERHEAD : h.data.length,
        ids: [h.id],
      });
    }
  }

  const uniqueList = [...uniqueMap.values()];
  const totalUniqueBytes = uniqueList.reduce((sum, x) => sum + x.size, 0);
  const recordDone = (item: UniqueSmallBlob): void => {
    const ref: BlobRef = { hash: item.hash, size: item.size, chunks: [item.hash] };
    for (const id of item.ids) {
      out.set(id, ref);
      onItemDone?.(id, ref);
    }
  };

  if (batchSupport.get(deps.rest) === false) {
    await pool(uniqueList, deps.parallelism, async (item) => {
      await uploadBytes(deps, item.data);
      recordDone(item);
    });
    return out;
  }

  let pending: UniqueSmallBlob[] = [];
  if (totalUniqueBytes > BATCH_CHECK_MIN_BYTES) {
    for (let i = 0; i < uniqueList.length; i += CHECK_BATCH_SIZE) {
      const slice = uniqueList.slice(i, i + CHECK_BATCH_SIZE);
      const check = await request(
        deps,
        {
          method: 'POST',
          path: `/vaults/${deps.vaultId}/blobs/check`,
          json: {
            blobs: slice.map((x) => ({ hash: x.hash, size: x.wireSize, chunks: [x.hash] })),
            includeMissingBlobs: true,
          },
        },
        [200],
      );
      const res = check.json() as BlobCheckRes;
      if (res.missingBlobs !== undefined) {
        const need = new Set([...res.missingChunks, ...res.missingBlobs]);
        for (const item of slice) {
          if (need.has(item.hash)) pending.push(item);
          else recordDone(item);
        }
      } else {
        // Старый сервер 0.7.x: missingBlobs не вернул — оставляем slice для фолбэка или одноразовой пробы batch.
        for (const item of slice) pending.push(item);
      }
    }
  } else {
    pending = uniqueList;
  }

  if (pending.length === 0) return out;

  const targetBytes = deps.parallelism <= 2 ? 2 * 1024 * 1024 : BATCH_TARGET_BYTES;
  const bundles: UniqueSmallBlob[][] = [];
  let current: UniqueSmallBlob[] = [];
  let currentBytes = BATCH_HEADER_BYTES;
  for (const item of pending) {
    const itemWireBytes = BATCH_ENTRY_HEADER_BYTES + item.wireSize;
    if (current.length > 0 && (current.length >= BATCH_MAX_ITEMS || currentBytes + itemWireBytes > targetBytes)) {
      bundles.push(current);
      current = [];
      currentBytes = BATCH_HEADER_BYTES;
    }
    current.push(item);
    currentBytes += itemWireBytes;
  }
  if (current.length > 0) bundles.push(current);

  await pool(bundles, deps.parallelism, async (bundle) => {
    if (batchSupport.get(deps.rest) === false) {
      for (const item of bundle) {
        await uploadBytes(deps, item.data);
        recordDone(item);
      }
      return;
    }

    const wrapped = await Promise.all(
      bundle.map(async (item) => ({ hash: item.hash, data: await cipher.wrap(item.data, item.hash) })),
    );
    const body = encodeBlobBatch(wrapped);
    try {
      await withRetry(deps, () => request(deps, { method: 'POST', path: `/vaults/${deps.vaultId}/blobs/batch`, body }, [200, 201]));
      for (const item of bundle) recordDone(item);
    } catch (e) {
      if (e instanceof TransferError && e.code === 'missing') {
        batchSupport.set(deps.rest, false);
        for (const item of bundle) {
          await uploadBytes(deps, item.data);
          recordDone(item);
        }
        return;
      }
      throw e;
    }
  });

  return out;
}

export async function downloadSmallBlobsBatch(deps: TransferDeps, hashes: readonly string[]): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  const unique = [...new Set(hashes)];
  if (unique.length === 0) return out;

  if (unique.length === 1 || batchSupport.get(deps.rest) === false) {
    await pool(unique, deps.parallelism, async (h) => {
      out.set(h, await downloadBlob(deps, h));
    });
    return out;
  }

  const cipher = cipherOf(deps);
  for (let i = 0; i < unique.length; i += BATCH_MAX_ITEMS) {
    const slice = unique.slice(i, i + BATCH_MAX_ITEMS);
    if (slice.length === 1 || batchSupport.get(deps.rest) === false) {
      await pool(slice, deps.parallelism, async (h) => {
        out.set(h, await downloadBlob(deps, h));
      });
      continue;
    }

    let items;
    try {
      const res = await withRetry(deps, () =>
        request(deps, { method: 'POST', path: `/vaults/${deps.vaultId}/blobs/batch-get`, json: { hashes: slice } }, [200]),
      );
      items = decodeBlobBatch(res.bytes());
    } catch (e) {
      if (e instanceof TransferError && e.code === 'missing') {
        batchSupport.set(deps.rest, false);
        await pool(slice, deps.parallelism, async (h) => {
          out.set(h, await downloadBlob(deps, h));
        });
        continue;
      }
      throw e;
    }

    await pool(items, Math.max(4, deps.parallelism * 2), async (item) => {
      let plain: Uint8Array;
      try {
        plain = await cipher.unwrap(item.data, item.hash);
      } catch {
        throw new TransferError('server', `blob ${item.hash.slice(0, 8)}: batch chunk failed to decrypt`);
      }
      if ((await cipher.hash(plain)) !== item.hash) {
        throw new TransferError('server', `blob ${item.hash.slice(0, 8)}: hash mismatch`);
      }
      out.set(item.hash, plain);
    });

    const remaining = slice.filter((h) => !out.has(h));
    if (remaining.length > 0) {
      await pool(remaining, deps.parallelism, async (h) => {
        out.set(h, await downloadBlob(deps, h));
      });
    }
  }

  return out;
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

export async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
