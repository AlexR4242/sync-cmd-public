import type { CryptoPort } from './ports.js';

/** Хеш всегда HMAC-SHA256: при выключенном E2EE ключ нулевой, формат хранилища не меняется. */
export const ZERO_KEY: Uint8Array = new Uint8Array(32);

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export async function hashBytes(crypto: CryptoPort, key: Uint8Array, data: Uint8Array): Promise<string> {
  return hex(await crypto.hmacSha256(key, data));
}

export interface StreamHash {
  hash: string;
  size: number;
  chunks: { hash: string; size: number }[];
}

/**
 * Хеш блоба и хеши кусков за один проход. Данные копятся до chunkSize, затем
 * кусок хешируется и отбрасывается; для хеша целого держим полную копию только
 * если файл в один кусок — иначе HMAC считаем по конкатенации (Web Crypto не
 * умеет инкрементально), поэтому вызывающий на мобильных читает файл целиком,
 * а десктоп/CLI — потоково с тем же результатом.
 */
export async function hashStream(
  crypto: CryptoPort,
  key: Uint8Array,
  source: AsyncIterable<Uint8Array>,
  chunkSize: number,
): Promise<StreamHash> {
  const all: Uint8Array[] = [];
  let size = 0;
  for await (const piece of source) {
    all.push(piece);
    size += piece.length;
  }
  const whole = concat(all, size);
  const hash = await hashBytes(crypto, key, whole);
  if (size <= chunkSize) return { hash, size, chunks: [{ hash, size }] };

  const chunks: { hash: string; size: number }[] = [];
  for (let offset = 0; offset < size; offset += chunkSize) {
    const part = whole.subarray(offset, Math.min(offset + chunkSize, size));
    chunks.push({ hash: await hashBytes(crypto, key, part), size: part.length });
  }
  return { hash, size, chunks };
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
