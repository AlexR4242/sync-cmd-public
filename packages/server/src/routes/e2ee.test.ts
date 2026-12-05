import type { CommitOp } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { H, testWorld, type TestWorld } from '../testing/helpers.js';

const OCTET = { 'content-type': 'application/octet-stream' };
const MiB = 1024 * 1024;

describe('E2EE-vault на сервере', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  const wirePath = 'AbCdEf0123456789_-'; // «зашифрованный» путь: base64url, регистр значим
  const key1 = '1'.repeat(64);
  const hash = 'a'.repeat(64);

  async function uploadBlob(body: Buffer, h: string): Promise<void> {
    const r1 = await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    expect(r1.statusCode).toBe(201);
    const r2 = await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    expect(r2.statusCode).toBe(201);
  }

  beforeAll(async () => {
    w = await testWorld({}, { e2ee: true });
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
  });
  afterAll(() => w.close());

  it('vault отдаёт kdf-параметры устройству', async () => {
    const r = await w.app.inject({ method: 'GET', url: base, headers: dev });
    expect(r.json()).toMatchObject({ e2ee: true, kdfSalt: 'c2FsdA', keyCheck: 'Y2hlY2s' });
    expect(r.json().kdfParams).toEqual({ kdf: 'pbkdf2', iterations: 1000 });
  });

  it('создание E2EE-vault без kdf-полей → 400', async () => {
    const r = await w.app.inject({ method: 'POST', url: '/v1/vaults', headers: w.session, payload: { name: 'x', e2ee: true } });
    expect(r.statusCode).toBe(400);
  });

  it('кусок с «неверным» хешем принимается: сервер не знает ключа HMAC', async () => {
    await uploadBlob(Buffer.from('ciphertext-not-matching-hash'), hash);
  });

  it('кусок до 4 МиБ + 28 байт GCM-обёртки проходит', async () => {
    const body = Buffer.alloc(4 * MiB + 28, 5);
    const r = await w.app.inject({ method: 'PUT', url: `${base}/chunks/${'b'.repeat(64)}`, headers: { ...dev, ...OCTET }, payload: body });
    expect(r.statusCode).toBe(201);
  });

  it('put без pathKey → bad-path; с pathKey — принимается, text сохраняется', async () => {
    const noKey: CommitOp = { op: 'put', path: wirePath, kind: 'file', hash, size: 10, mtime: 1, prevSeq: null };
    const r1 = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [noKey] } });
    expect(r1.json().results[0].status).toBe('bad-path');
    const ok: CommitOp = { ...noKey, pathKey: key1, text: true };
    const r2 = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [ok] } });
    expect(r2.statusCode).toBe(200);
    const row = await w.db.selectFrom('entries').select(['path_key', 'text']).where('path', '=', wirePath).executeTakeFirstOrThrow();
    expect(row).toEqual({ path_key: key1, text: 1 });
  });

  it('коллизия определяется по pathKey клиента, а не по регистру провода', async () => {
    const other: CommitOp = { op: 'put', path: 'ZZZZ_other_wire', kind: 'file', hash, size: 10, mtime: 1, prevSeq: null, pathKey: key1, text: true };
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [other] } });
    expect(r.statusCode).toBe(409);
    expect(r.json().results[0].status).toBe('collision');
  });

  it('rename только регистра при E2EE: одинаковый pathKey, другой провод → путь обновляется на месте', async () => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'rename', fromPath: wirePath, path: 'NewWireSameKey', kind: 'file', hash, size: 10, mtime: 1, prevSeq: 1, pathKey: key1, text: true }] } });
    expect(r.statusCode).toBe(200);
    const rows = await w.db.selectFrom('entries').select(['path', 'deleted']).where('path_key', '=', key1).execute();
    expect(rows).toEqual([{ path: 'NewWireSameKey', deleted: 0 }]);
  });

  it('обычный vault: text вычисляется по пути', async () => {
    const plain = await testWorld();
    const d = (await plain.pairDevice('pc')).headers;
    const b = Buffer.from('x');
    const h = (await import('../testing/helpers.js')).zeroHash(b);
    await plain.app.inject({ method: 'PUT', url: `/v1/vaults/${plain.vaultId}/chunks/${h}`, headers: { ...d, ...OCTET }, payload: b });
    await plain.app.inject({ method: 'POST', url: `/v1/vaults/${plain.vaultId}/blobs`, headers: d, payload: { hash: h, size: 1, chunks: [h] } });
    await plain.app.inject({ method: 'POST', url: `/v1/vaults/${plain.vaultId}/commit`, headers: d, payload: { baseSeq: 0, ops: [{ op: 'put', path: 'a.md', kind: 'file', hash: h, size: 1, mtime: 1, prevSeq: null }, { op: 'put', path: 'b.png', kind: 'file', hash: h, size: 1, mtime: 1, prevSeq: null }] } });
    const rows = await plain.db.selectFrom('oplog').select(['path', 'text']).orderBy('seq').execute();
    expect(rows).toEqual([{ path: 'a.md', text: 1 }, { path: 'b.png', text: 0 }]);
    await plain.close();
  });

  it('заголовок протокола обязателен и для E2EE-vault', async () => {
    const r = await w.app.inject({ method: 'GET', url: base, headers: { authorization: dev.authorization! } });
    expect(r.statusCode).toBe(426);
    void H;
  });
});
