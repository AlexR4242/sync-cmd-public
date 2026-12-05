import { describe, expect, it } from 'vitest';
import { BATCH_MAX_ITEMS, BATCH_WIRE_LIMIT, decodeBlobBatch, encodeBlobBatch, type BatchBlobItem } from './batch.js';

const mkHash = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);

describe('batch binary codec', () => {
  it('round-trips empty batch', () => {
    const raw = encodeBlobBatch([]);
    expect(raw.byteLength).toBe(8);
    expect(decodeBlobBatch(raw)).toEqual([]);
  });

  it('round-trips 0-byte item, mixed sizes, and non-zero byteOffset view', () => {
    const items: BatchBlobItem[] = [
      { hash: mkHash(0), data: new Uint8Array(0) },
      { hash: mkHash(1), data: new TextEncoder().encode('# Hello\nПривет') },
      { hash: mkHash(0xab), data: new Uint8Array([1, 2, 3, 4, 255]) },
    ];
    const encoded = encodeBlobBatch(items);
    const backing = new Uint8Array(encoded.length + 16);
    backing.set(encoded, 7);
    const sliced = backing.subarray(7, 7 + encoded.length);
    const decoded = decodeBlobBatch(sliced);
    expect(decoded).toHaveLength(3);
    expect(decoded[0]!.hash).toBe(items[0]!.hash);
    expect(decoded[0]!.data.byteLength).toBe(0);
    expect(decoded[1]!.hash).toBe(items[1]!.hash);
    expect(Array.from(decoded[1]!.data)).toEqual(Array.from(items[1]!.data));
    expect(decoded[2]!.hash).toBe(items[2]!.hash);
    expect(Array.from(decoded[2]!.data)).toEqual(Array.from(items[2]!.data));
  });

  it('round-trips max items count', () => {
    const items: BatchBlobItem[] = Array.from({ length: BATCH_MAX_ITEMS }, (_, i) => ({
      hash: i.toString(16).padStart(64, '0'),
      data: new Uint8Array([i & 0xff]),
    }));
    const decoded = decodeBlobBatch(encodeBlobBatch(items));
    expect(decoded).toHaveLength(BATCH_MAX_ITEMS);
    expect(decoded[BATCH_MAX_ITEMS - 1]!.hash).toBe(items[BATCH_MAX_ITEMS - 1]!.hash);
  });

  it('rejects bad magic, truncated frames, and trailing bytes', () => {
    const valid = encodeBlobBatch([{ hash: mkHash(5), data: new Uint8Array([10, 20, 30]) }]);
    expect(() => decodeBlobBatch(new Uint8Array(4))).toThrow(/too short/);

    const badMagic = new Uint8Array(valid);
    badMagic[0] = 0x00;
    expect(() => decodeBlobBatch(badMagic)).toThrow(/magic/);

    expect(() => decodeBlobBatch(valid.subarray(0, 10))).toThrow(/entry header/);
    expect(() => decodeBlobBatch(valid.subarray(0, valid.length - 1))).toThrow(/payload/);

    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid);
    expect(() => decodeBlobBatch(trailing)).toThrow(/trailing/);
  });

  it('rejects invalid hash, item count overflow, and wire limit overflow', () => {
    expect(() => encodeBlobBatch([{ hash: 'xyz', data: new Uint8Array(1) }])).toThrow(/invalid batch blob hash/);

    const tooMany = Array.from({ length: BATCH_MAX_ITEMS + 1 }, () => ({ hash: mkHash(1), data: new Uint8Array(0) }));
    expect(() => encodeBlobBatch(tooMany)).toThrow(/exceeds limit/);

    const tooBig = new Uint8Array(BATCH_WIRE_LIMIT);
    expect(() => encodeBlobBatch([{ hash: mkHash(2), data: tooBig }])).toThrow(/wire limit/);

    const bigBuf = new Uint8Array(BATCH_WIRE_LIMIT + 1);
    expect(() => decodeBlobBatch(bigBuf)).toThrow(/wire limit/);
  });
});
