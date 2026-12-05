/**
 * Бинарный пакетный формат для множества мелких блобов (один HTTP-запрос вместо сотен).
 * Формат: [4B magic "SCB1"][4B uint32be count] + entries: [32B hash][4B uint32be dataLen][data].
 * Только стандартные Uint8Array/DataView — работает в Node, Electron, Android WebView и iOS.
 */

export const BATCH_MAX_ITEMS = 256;
export const BATCH_TARGET_BYTES = 3 * 1024 * 1024;
export const BATCH_MAX_ITEM_BYTES = 512 * 1024;
export const BATCH_WIRE_LIMIT = 4 * 1024 * 1024;

export interface BatchBlobItem {
  hash: string;
  data: Uint8Array;
}

const MAGIC = [0x53, 0x43, 0x42, 0x31] as const; // "SCB1"
const HEADER_BYTES = 8;
const ENTRY_HEADER_BYTES = 36; // 32B hash + 4B len
const HASH_RE = /^[0-9a-f]{64}$/;

function hexToBytes32(hex: string, out: Uint8Array, offset: number): void {
  if (!HASH_RE.test(hex)) throw new Error(`invalid batch blob hash: ${hex}`);
  for (let i = 0; i < 32; i++) {
    out[offset + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
}

function bytes32ToHex(buf: Uint8Array, offset: number): string {
  let hex = '';
  for (let i = 0; i < 32; i++) {
    hex += buf[offset + i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function encodeBlobBatch(items: readonly BatchBlobItem[]): Uint8Array {
  if (items.length > BATCH_MAX_ITEMS) {
    throw new Error(`batch item count ${items.length} exceeds limit ${BATCH_MAX_ITEMS}`);
  }
  let total = HEADER_BYTES;
  for (const item of items) {
    total += ENTRY_HEADER_BYTES + item.data.byteLength;
    if (total > BATCH_WIRE_LIMIT) {
      throw new Error(`batch size ${total} exceeds wire limit ${BATCH_WIRE_LIMIT}`);
    }
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = MAGIC[0];
  out[1] = MAGIC[1];
  out[2] = MAGIC[2];
  out[3] = MAGIC[3];
  view.setUint32(4, items.length, false);

  let offset = HEADER_BYTES;
  for (const item of items) {
    hexToBytes32(item.hash, out, offset);
    offset += 32;
    view.setUint32(offset, item.data.byteLength, false);
    offset += 4;
    out.set(item.data, offset);
    offset += item.data.byteLength;
  }
  return out;
}

export function decodeBlobBatch(buf: Uint8Array): BatchBlobItem[] {
  if (buf.byteLength < HEADER_BYTES) {
    throw new Error(`batch frame too short: ${buf.byteLength}`);
  }
  if (buf.byteLength > BATCH_WIRE_LIMIT) {
    throw new Error(`batch frame exceeds wire limit: ${buf.byteLength}`);
  }
  if (buf[0] !== MAGIC[0] || buf[1] !== MAGIC[1] || buf[2] !== MAGIC[2] || buf[3] !== MAGIC[3]) {
    throw new Error('invalid batch magic');
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = view.getUint32(4, false);
  if (count > BATCH_MAX_ITEMS) {
    throw new Error(`batch count ${count} exceeds limit ${BATCH_MAX_ITEMS}`);
  }

  const items: BatchBlobItem[] = new Array(count);
  let offset = HEADER_BYTES;
  const end = buf.byteLength;
  for (let i = 0; i < count; i++) {
    if (offset + ENTRY_HEADER_BYTES > end) {
      throw new Error(`truncated batch entry header at ${i}`);
    }
    const hash = bytes32ToHex(buf, offset);
    const len = view.getUint32(offset + 32, false);
    offset += ENTRY_HEADER_BYTES;
    if (offset + len > end) {
      throw new Error(`truncated batch entry payload at ${i}`);
    }
    const data = buf.subarray(offset, offset + len);
    offset += len;
    items[i] = { hash, data };
  }
  if (offset !== end) {
    throw new Error(`trailing bytes in batch frame: ${end - offset}`);
  }
  return items;
}
