import { validatePath } from '@sync-cmd/protocol';
import { describe, expect, it } from 'vitest';
import { webCrypto } from '../webcrypto.js';
import { ARGON2ID_KDF, DEFAULT_KDF, PBKDF2_KDF, deriveVaultKeys, makeKeyCheck, verifyKeyCheck, type KdfParams } from './keys.js';
import { unwrapChunk, wrapChunk } from './content.js';
import { pathFromWire, pathKeyE2ee, pathToWire } from './paths.js';
import { VaultCipher } from './index.js';

const enc = (s: string) => new TextEncoder().encode(s);
const FAST_KDF: KdfParams = { kdf: 'pbkdf2', iterations: 1000 }; // в тестах не ждём 600k итераций
const SALT = 'c2FsdC1zYWx0LXNhbHQtc2FsdA'; // base64url

describe('ключи', () => {
  it('детерминированы по фразе и соли, три разных ключа', async () => {
    const a = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const b = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    expect(Buffer.from(a.hmacKey).equals(Buffer.from(b.hmacKey))).toBe(true);
    expect(Buffer.from(a.encKey).equals(Buffer.from(a.hmacKey))).toBe(false);
    expect(Buffer.from(a.pathKey).equals(Buffer.from(a.encKey))).toBe(false);
    expect(a.hmacKey).toHaveLength(32);
  });
  it('другая фраза — другие ключи', async () => {
    const a = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const b = await deriveVaultKeys(webCrypto, 'секрет2', SALT, FAST_KDF);
    expect(Buffer.from(a.hmacKey).equals(Buffer.from(b.hmacKey))).toBe(false);
  });
  it('argon2id используется по умолчанию и совместим с pbkdf2', async () => {
    const a = await deriveVaultKeys(webCrypto, 'секрет', SALT, { kdf: 'argon2id', memoryKiB: 4096, iterations: 2, parallelism: 1 });
    const b = await deriveVaultKeys(webCrypto, 'секрет', SALT, { kdf: 'argon2id', memoryKiB: 4096, iterations: 2, parallelism: 1 });
    expect(Buffer.from(a.encKey).equals(Buffer.from(b.encKey))).toBe(true);
    expect(DEFAULT_KDF).toEqual(ARGON2ID_KDF);
    expect(PBKDF2_KDF).toEqual({ kdf: 'pbkdf2', iterations: 600_000 });
  });
  it('keyCheck проходит с верной фразой и не проходит с неверной', async () => {
    const keys = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const check = await makeKeyCheck(webCrypto, keys);
    expect(await verifyKeyCheck(webCrypto, keys, check)).toBe(true);
    const wrong = await deriveVaultKeys(webCrypto, 'не тот', SALT, FAST_KDF);
    expect(await verifyKeyCheck(webCrypto, wrong, check)).toBe(false);
  });
});

describe('куски', () => {
  it('round-trip; порча байта и чужой AAD → ошибка', async () => {
    const keys = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const plain = enc('содержимое заметки');
    const wire = await wrapChunk(webCrypto, keys, plain, 'a'.repeat(64));
    expect(wire.length).toBe(12 + plain.length + 16);
    expect(await unwrapChunk(webCrypto, keys, wire, 'a'.repeat(64))).toEqual(plain);
    const bad = new Uint8Array(wire); bad[20] ^= 1;
    await expect(unwrapChunk(webCrypto, keys, bad, 'a'.repeat(64))).rejects.toThrow();
    await expect(unwrapChunk(webCrypto, keys, wire, 'b'.repeat(64))).rejects.toThrow();
  });
  it('одинаковые куски шифруются по-разному (случайный nonce)', async () => {
    const keys = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const a = await wrapChunk(webCrypto, keys, enc('x'), 'a'.repeat(64));
    const b = await wrapChunk(webCrypto, keys, enc('x'), 'a'.repeat(64));
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });
});

describe('пути', () => {
  it('round-trip, детерминизм, валидность для сервера', async () => {
    const keys = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const wire1 = await pathToWire(webCrypto, keys, 'Папка/Заметка.md');
    const wire2 = await pathToWire(webCrypto, keys, 'Папка/Заметка.md');
    expect(wire1).toBe(wire2);
    expect(wire1).not.toContain('Заметка');
    expect(validatePath(wire1)).toBeNull();
    expect(wire1).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await pathFromWire(webCrypto, keys, wire1)).toBe('Папка/Заметка.md');
  });
  it('ключ регистра одинаков для Note.md и note.md и отличается от других', async () => {
    const keys = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    expect(await pathKeyE2ee(webCrypto, keys, 'Note.md')).toBe(await pathKeyE2ee(webCrypto, keys, 'note.md'));
    expect(await pathKeyE2ee(webCrypto, keys, 'Note.md')).not.toBe(await pathKeyE2ee(webCrypto, keys, 'Other.md'));
  });
});

describe('VaultCipher', () => {
  it('plain: нулевой ключ и пути как есть', async () => {
    const c = VaultCipher.plain();
    expect(c.e2ee).toBe(false);
    expect(await c.toWire('a/b.md')).toBe('a/b.md');
    expect(await c.hash(enc('abc'))).toMatch(/^[0-9a-f]{64}$/);
    const w = await c.wrap(enc('x'), 'a'.repeat(64));
    expect(w).toEqual(enc('x'));
  });
  it('e2ee: обёртка и пути', async () => {
    const keys = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const c = VaultCipher.e2ee(webCrypto, keys);
    expect(c.e2ee).toBe(true);
    const wire = await c.toWire('Заметка.md');
    expect(await c.fromWire(wire)).toBe('Заметка.md');
    const h = await c.hash(enc('x'));
    expect(await c.unwrap(await c.wrap(enc('x'), h), h)).toEqual(enc('x'));
  });
  it('live: plain — байты как есть; e2ee — шифротекст, round-trip, чужой AAD не подходит', async () => {
    const plain = VaultCipher.plain();
    expect(await plain.sealLive(enc('upd'), 'live:note-a')).toEqual(enc('upd'));
    const keys = await deriveVaultKeys(webCrypto, 'секрет', SALT, FAST_KDF);
    const c = VaultCipher.e2ee(webCrypto, keys);
    const sealed = await c.sealLive(enc('upd'), 'live:note-a');
    expect(sealed).not.toEqual(enc('upd'));
    expect(sealed.length).toBe(3 + 12 + 16);
    expect(await c.openLive(sealed, 'live:note-a')).toEqual(enc('upd'));
    await expect(c.openLive(sealed, 'live:note-b')).rejects.toThrow(); // привязка к пути заметки
    await expect(c.unwrap(sealed, 'a'.repeat(64))).rejects.toThrow(); // AAD «live:note-a» ≠ хеш куска
  });
});
