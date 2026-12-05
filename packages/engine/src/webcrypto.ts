import type { CryptoPort } from './ports.js';

const buf = (u: Uint8Array): BufferSource => u as BufferSource;

/** Браузер отвергает additionalData: undefined в словаре параметров — ключ добавляем только при наличии AAD. */
function gcmParams(nonce: Uint8Array, aad?: Uint8Array): AesGcmParams {
  const p: AesGcmParams = { name: 'AES-GCM', iv: buf(nonce) };
  if (aad) p.additionalData = buf(aad);
  return p;
}

/** CryptoPort поверх Web Crypto — одинаков в Node 24, WebView Obsidian и браузере. */
export const webCrypto: CryptoPort = {
  async hmacSha256(key, data) {
    const k = await crypto.subtle.importKey('raw', buf(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, buf(data)));
  },
  async aesGcmEncrypt(key, nonce, data, aad) {
    const k = await crypto.subtle.importKey('raw', buf(key), 'AES-GCM', false, ['encrypt']);
    return new Uint8Array(await crypto.subtle.encrypt(gcmParams(nonce, aad), k, buf(data)));
  },
  async aesGcmDecrypt(key, nonce, data, aad) {
    const k = await crypto.subtle.importKey('raw', buf(key), 'AES-GCM', false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt(gcmParams(nonce, aad), k, buf(data)));
  },
  async pbkdf2Sha256(passphrase, salt, iterations, length) {
    const k = await crypto.subtle.importKey('raw', buf(passphrase), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: buf(salt), iterations }, k, length * 8));
  },
  async hkdfSha256(ikm, salt, info, length) {
    const k = await crypto.subtle.importKey('raw', buf(ikm), 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(info) }, k, length * 8));
  },
  randomBytes(n) {
    return crypto.getRandomValues(new Uint8Array(n));
  },
};
