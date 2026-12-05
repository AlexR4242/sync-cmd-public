import { describe, expect, it } from 'vitest';
import { CHUNK_SIZE, chunkRanges } from './chunker.js';

describe('chunkRanges', () => {
  it('пустой файл — один пустой диапазон', () => {
    expect(chunkRanges(0)).toEqual([{ index: 0, offset: 0, length: 0 }]);
  });
  it('ровно 4 МиБ — один кусок', () => {
    expect(chunkRanges(CHUNK_SIZE)).toEqual([{ index: 0, offset: 0, length: CHUNK_SIZE }]);
  });
  it('4 МиБ + 1 — два куска', () => {
    expect(chunkRanges(CHUNK_SIZE + 1)).toEqual([
      { index: 0, offset: 0, length: CHUNK_SIZE },
      { index: 1, offset: CHUNK_SIZE, length: 1 },
    ]);
  });
});
