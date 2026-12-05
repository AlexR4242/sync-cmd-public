import type { CryptoPort } from '../ports.js';
import type { VaultKeys } from './keys.js';

const enc = new TextEncoder();

/** Кусок на проводе: nonce(12) ‖ AES-256-GCM(encKey, plain, AAD = хеш куска) ‖ tag(16). */
export async function wrapChunk(crypto: CryptoPort, keys: VaultKeys, plain: Uint8Array, chunkHash: string): Promise<Uint8Array> {
  const nonce = crypto.randomBytes(12);
  const ct = await crypto.aesGcmEncrypt(keys.encKey, nonce, plain, enc.encode(chunkHash));
  const out = new Uint8Array(12 + ct.length);
  out.set(nonce);
  out.set(ct, 12);
  return out;
}

export async function unwrapChunk(crypto: CryptoPort, keys: VaultKeys, wire: Uint8Array, chunkHash: string): Promise<Uint8Array> {
  if (wire.length < 12 + 16) throw new Error('chunk too short');
  return crypto.aesGcmDecrypt(keys.encKey, wire.subarray(0, 12), wire.subarray(12), enc.encode(chunkHash));
}
