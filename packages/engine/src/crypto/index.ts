import { ZERO_KEY, hashBytes } from '../hash.js';
import type { CryptoPort } from '../ports.js';
import { webCrypto } from '../webcrypto.js';
import { unwrapChunk, wrapChunk } from './content.js';
import type { VaultKeys } from './keys.js';
import { pathFromWire, pathKeyE2ee, pathToWire } from './paths.js';

export * from './keys.js';
export * from './content.js';
export * from './paths.js';
export * from './base64url.js';

/**
 * Единая точка шифрования для движка: при выключенном E2EE — нулевой HMAC-ключ,
 * куски и пути как есть; при включённом — всё из спеки 5.6. Формат хранилища одинаков.
 */
export class VaultCipher {
  private constructor(private readonly crypto: CryptoPort, private readonly keys: VaultKeys | null) {}

  static plain(crypto: CryptoPort = webCrypto): VaultCipher {
    return new VaultCipher(crypto, null);
  }

  static e2ee(crypto: CryptoPort, keys: VaultKeys): VaultCipher {
    return new VaultCipher(crypto, keys);
  }

  get e2ee(): boolean {
    return this.keys !== null;
  }

  get hmacKey(): Uint8Array {
    return this.keys?.hmacKey ?? ZERO_KEY;
  }

  hash(data: Uint8Array): Promise<string> {
    return hashBytes(this.crypto, this.hmacKey, data);
  }

  wrap(chunk: Uint8Array, chunkHash: string): Promise<Uint8Array> {
    return this.keys ? wrapChunk(this.crypto, this.keys, chunk, chunkHash) : Promise.resolve(chunk);
  }

  unwrap(wire: Uint8Array, chunkHash: string): Promise<Uint8Array> {
    return this.keys ? unwrapChunk(this.crypto, this.keys, wire, chunkHash) : Promise.resolve(wire);
  }

  /** Обновления живого редактирования: тот же AES-GCM с AAD по контексту (по умолчанию 'live' или 'live:<wirePath>') — сервер только ретранслирует. */
  sealLive(data: Uint8Array, context = 'live'): Promise<Uint8Array> {
    return this.keys ? wrapChunk(this.crypto, this.keys, data, context) : Promise.resolve(data);
  }

  openLive(wire: Uint8Array, context = 'live'): Promise<Uint8Array> {
    return this.keys ? unwrapChunk(this.crypto, this.keys, wire, context) : Promise.resolve(wire);
  }

  toWire(path: string): Promise<string> {
    return this.keys ? pathToWire(this.crypto, this.keys, path) : Promise.resolve(path);
  }

  fromWire(wire: string): Promise<string> {
    return this.keys ? pathFromWire(this.crypto, this.keys, wire) : Promise.resolve(wire);
  }

  /** null при выключенном E2EE: сервер считает path_key сам. */
  serverPathKey(path: string): Promise<string | null> {
    return this.keys ? pathKeyE2ee(this.crypto, this.keys, path) : Promise.resolve(null);
  }
}
