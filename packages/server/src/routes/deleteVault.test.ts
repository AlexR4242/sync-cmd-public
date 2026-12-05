import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgePaths } from './vaults.js';
import { testWorld, zeroHash, type TestWorld } from '../testing/helpers.js';

const OCTET = { 'content-type': 'application/octet-stream' };

describe('удаление хранилища', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;

  async function put(path: string, text: string): Promise<void> {
    const body = Buffer.from(text);
    const h = zeroHash(body);
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'put', path, kind: 'file', hash: h, size: body.length, mtime: 1, prevSeq: null }] } });
    expect(r.statusCode).toBe(200);
  }

  beforeAll(async () => {
    w = await testWorld();
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    await put('a.md', 'первая');
    await put('b.md', 'вторая');
  });
  afterAll(() => w.close());

  it('требует подтверждения именем и сессии администратора', async () => {
    expect((await w.app.inject({ method: 'DELETE', url: base, headers: dev, payload: { name: 'test' } })).statusCode).toBe(401);
    expect((await w.app.inject({ method: 'DELETE', url: base, headers: w.session, payload: { name: 'не то имя' } })).statusCode).toBe(400);
    expect((await w.app.inject({ method: 'GET', url: base, headers: w.session })).statusCode).toBe(200); // ничего не удалено
  });

  it('удаляет хранилище со всем содержимым и освобождает куски на диске', async () => {
    expect(w.store.data.size).toBeGreaterThan(0);
    const r = await w.app.inject({ method: 'DELETE', url: base, headers: w.session, payload: { name: 'test' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ deletedChunks: 2 });

    expect((await w.app.inject({ method: 'GET', url: base, headers: w.session })).statusCode).toBe(404);
    expect((await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: w.session })).json()).toHaveLength(0);
    expect(w.store.data.size).toBe(0);
    for (const table of ['entries', 'oplog', 'blobs', 'blob_chunks', 'chunks', 'devices', 'pairing_codes'] as const) {
      const rows = await w.db.selectFrom(table).selectAll().where('vault_id', '=', w.vaultId).execute();
      expect(rows, table).toHaveLength(0);
    }
    // Токен устройства удалённого хранилища больше ничего не открывает.
    expect((await w.app.inject({ method: 'GET', url: `${base}/changes?since=0`, headers: dev })).statusCode).toBe(401);
  });

  it('чужое хранилище удалить нельзя', async () => {
    const other = await w.createVault('Чужой');
    await w.db.insertInto('users').values({ id: 'user-2', login: 'other', password_hash: 'x', created_at: 1 }).execute();
    await w.db.updateTable('vaults').set({ user_id: 'user-2' }).where('id', '=', other.vaultId).execute();
    const r = await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${other.vaultId}`, headers: w.session, payload: { name: 'Чужой' } });
    expect(r.statusCode).toBe(403);
  });
});

describe('purgePaths — вычистить с сервера то, что попало туда по ошибке', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;

  async function put(path: string, text: string): Promise<void> {
    const body = Buffer.from(text);
    const h = zeroHash(body);
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'put', path, kind: 'file', hash: h, size: body.length, mtime: 1, prevSeq: null }] } });
    expect(r.statusCode).toBe(200);
  }

  beforeAll(async () => {
    w = await testWorld();
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    await put('Заметка.md', 'важное');
    await put('.obsidian/plugins/sync-cmd/data.json', '{"deviceToken":"секрет"}');
    await put('.obsidian/plugins/sync-cmd/main.js', 'код плагина');
  });
  afterAll(() => w.close());

  it('удаляет пути по префиксу вместе с историей и кусками, остальное не трогает', async () => {
    const before = w.store.data.size;
    const res = await purgePaths(w.db, w.store, w.vaultId, '.obsidian/plugins/sync-cmd');
    expect(res.paths).toBe(2);
    expect(w.store.data.size).toBe(before - 2);

    const left = await w.db.selectFrom('entries').select('path').where('vault_id', '=', w.vaultId).execute();
    expect(left.map((r) => r.path)).toEqual(['Заметка.md']);
    const oplog = await w.db.selectFrom('oplog').select('path').where('vault_id', '=', w.vaultId).execute();
    expect(oplog.every((r) => !r.path.includes('sync-cmd'))).toBe(true);

    // Устройство, отставшее на этих операциях, получит 410 и сделает полный ресинк, а не «удалите файлы».
    const changes = await w.app.inject({ method: 'GET', url: `${base}/changes?since=1`, headers: dev });
    expect(changes.statusCode).toBe(410);
  });
});
