/** Фиксированные куски по 4 МиБ — укладываются в лимит requestUrl на мобильных. */
export const CHUNK_SIZE = 4 * 1024 * 1024;

export interface ChunkRange { index: number; offset: number; length: number }

export function chunkRanges(size: number, chunkSize = CHUNK_SIZE): ChunkRange[] {
  if (size === 0) return [{ index: 0, offset: 0, length: 0 }];
  const out: ChunkRange[] = [];
  for (let offset = 0, index = 0; offset < size; offset += chunkSize, index++) {
    out.push({ index, offset, length: Math.min(chunkSize, size - offset) });
  }
  return out;
}
