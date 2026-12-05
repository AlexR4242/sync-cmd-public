import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { webCrypto } from './webcrypto.js';
import { ZERO_KEY, hashBytes, hashStream } from './hash.js';

const MiB = 1024 * 1024;
const enc = (s: string) => new TextEncoder().encode(s);
async function* chunksOf(data: Uint8Array, piece: number) {
  for (let i = 0; i < data.length; i += piece) yield data.subarray(i, i + piece);
}

describe('hashBytes', () => {
  it('совпадает с HMAC-SHA256 при нулевом ключе', async () => {
    const expected = createHmac('sha256', Buffer.alloc(32)).update('abc').digest('hex');
    expect(await hashBytes(webCrypto, ZERO_KEY, enc('abc'))).toBe(expected);
  });
});

describe('hashStream', () => {
  it('маленький файл — один кусок с хешем блоба', async () => {
    const data = enc('x'.repeat(100));
    const r = await hashStream(webCrypto, ZERO_KEY, chunksOf(data, 7), 4 * MiB);
    expect(r.size).toBe(100);
    expect(r.chunks).toHaveLength(1);
    expect(r.chunks[0]!.hash).toBe(r.hash);
    expect(r.hash).toBe(await hashBytes(webCrypto, ZERO_KEY, data));
  });

  it('10 МиБ → куски 4, 4, 2 МиБ; хеш блоба от всего содержимого', async () => {
    const data = new Uint8Array(10 * MiB);
    for (let i = 0; i < data.length; i += 4096) data[i] = i & 0xff;
    const r = await hashStream(webCrypto, ZERO_KEY, chunksOf(data, 1_000_000), 4 * MiB);
    expect(r.chunks.map((c) => c.size)).toEqual([4 * MiB, 4 * MiB, 2 * MiB]);
    expect(r.hash).toBe(await hashBytes(webCrypto, ZERO_KEY, data));
    expect(r.chunks[2]!.hash).toBe(await hashBytes(webCrypto, ZERO_KEY, data.subarray(8 * MiB)));
  });

  it('пустой файл — один пустой кусок', async () => {
    const r = await hashStream(webCrypto, ZERO_KEY, chunksOf(new Uint8Array(0), 10), 4 * MiB);
    expect(r.size).toBe(0);
    expect(r.chunks).toEqual([{ hash: r.hash, size: 0 }]);
  });
});
