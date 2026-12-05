import { describe, expect, it } from 'vitest';
import { buildZip, crc32 } from './zip.js';

describe('buildZip', () => {
  it('считает CRC-32 по стандарту', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('собирает корректный ZIP с UTF-8 именами и заголовками LFH/CD/EOCD', () => {
    const data = new TextEncoder().encode('Привет, мир!');
    const zip = buildZip([{ path: 'Папка/Заметка.md', data, mtime: Date.UTC(2026, 11, 4, 12, 0) }]);
    const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);

    // Local File Header signature
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
    // UTF-8 bit 11 (0x0800)
    expect(dv.getUint16(6, true)).toBe(0x0800);
    expect(dv.getUint32(14, true)).toBe(crc32(data));
    expect(dv.getUint32(18, true)).toBe(data.length);

    // EOCD signature в самом конце (последние 22 байта)
    const eocdOff = zip.length - 22;
    expect(dv.getUint32(eocdOff, true)).toBe(0x06054b50);
    expect(dv.getUint16(eocdOff + 8, true)).toBe(1);
    expect(dv.getUint16(eocdOff + 10, true)).toBe(1);

    // Central Directory signature по смещению из EOCD
    const cdOff = dv.getUint32(eocdOff + 16, true);
    expect(dv.getUint32(cdOff, true)).toBe(0x02014b50);
  });
});
