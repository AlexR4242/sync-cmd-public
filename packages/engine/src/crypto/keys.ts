import type { CryptoPort } from '../ports.js';
import { fromBase64Url, toBase64Url } from './base64url.js';

/**
 * Ключи vault из парольной фразы (спека 5.6): KDF → мастер-ключ → HKDF → три ключа.
 * PBKDF2 есть в Web Crypto везде; Argon2id — через wasm (hash-wasm), подключается лениво.
 */
export type KdfParams =
  | { kdf: 'pbkdf2'; iterations: number }
  | { kdf: 'argon2id'; memoryKiB: number; iterations: number; parallelism: number };

export const PBKDF2_KDF: KdfParams = { kdf: 'pbkdf2', iterations: 600_000 };
export const ARGON2ID_KDF: KdfParams = { kdf: 'argon2id', memoryKiB: 32 * 1024, iterations: 3, parallelism: 1 };
export const DEFAULT_KDF: KdfParams = ARGON2ID_KDF;

export interface VaultKeys {
  hmacKey: Uint8Array;
  encKey: Uint8Array;
  pathKey: Uint8Array;
}

const enc = new TextEncoder();
const KEY_CHECK_PLAINTEXT = enc.encode('sync-cmd-key-check-v1');

export async function deriveVaultKeys(crypto: CryptoPort, passphrase: string, saltB64: string, params: KdfParams): Promise<VaultKeys> {
  const salt = fromBase64Url(saltB64);
  const pass = enc.encode(passphrase.normalize('NFC'));
  let master: Uint8Array;
  if (params.kdf === 'pbkdf2') {
    master = await crypto.pbkdf2Sha256(pass, salt, params.iterations, 32);
  } else {
    const { argon2id } = await import('hash-wasm');
    master = await argon2id({ password: pass, salt, memorySize: params.memoryKiB, iterations: params.iterations, parallelism: params.parallelism, hashLength: 32, outputType: 'binary' });
  }
  const [hmacKey, encKey, pathKey] = await Promise.all([
    crypto.hkdfSha256(master, salt, enc.encode('sync-cmd/hmac'), 32),
    crypto.hkdfSha256(master, salt, enc.encode('sync-cmd/enc'), 32),
    crypto.hkdfSha256(master, salt, enc.encode('sync-cmd/path'), 32),
  ]);
  return { hmacKey, encKey, pathKey };
}

export function newSalt(crypto: CryptoPort): string {
  return toBase64Url(crypto.randomBytes(16));
}

/** Шифрование известной константы: новое устройство проверяет фразу, не раскрывая её серверу. */
export async function makeKeyCheck(crypto: CryptoPort, keys: VaultKeys): Promise<string> {
  const nonce = crypto.randomBytes(12);
  const ct = await crypto.aesGcmEncrypt(keys.encKey, nonce, KEY_CHECK_PLAINTEXT);
  const out = new Uint8Array(12 + ct.length);
  out.set(nonce);
  out.set(ct, 12);
  return toBase64Url(out);
}

export async function verifyKeyCheck(crypto: CryptoPort, keys: VaultKeys, keyCheck: string): Promise<boolean> {
  try {
    const wire = fromBase64Url(keyCheck);
    const plain = await crypto.aesGcmDecrypt(keys.encKey, wire.subarray(0, 12), wire.subarray(12));
    return plain.length === KEY_CHECK_PLAINTEXT.length && plain.every((b, i) => b === KEY_CHECK_PLAINTEXT[i]);
  } catch {
    return false;
  }
}
