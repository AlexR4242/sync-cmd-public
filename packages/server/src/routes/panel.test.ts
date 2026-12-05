import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testWorld, zeroHash, type TestWorld } from '../testing/helpers.js';

const OCTET = { 'content-type': 'application/octet-stream' };
const DAY = 24 * 3600 * 1000;

describe('эндпоинты панели', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  const sizes: Record<string, number> = {};

  async function put(path: string, text: string, prevSeq: number | null): Promise<number> {
    const body = Buffer.from(text);
    const h = zeroHash(body);
    sizes[text] = body.length;
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'put', path, kind: 'file', hash: h, size: body.length, mtime: 1, prevSeq }] } });
    expect(r.statusCode).toBe(200);
    return r.json().results[0].seq as number;
  }

  beforeAll(async () => {
    w = await testWorld();
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    const s1 = await put('Заметки/a.md', 'a-v1', null);
    await put('Заметки/a.md', 'a-v2 longer', s1);
    await put('Заметки/b.md', 'b-v1', null);
    const s3 = await put('img.png', 'PNGDATA-1', null);
    await put('img.png', 'PNGDATA-2-longer', s3);
    const s5 = await put('gone.md', 'to be deleted', null);
    await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'delete', path: 'gone.md', prevSeq: s5 }] } });
  });
  afterAll(() => w.close());

  it('entries: живые записи по префиксу, постранично, по сессии', async () => {
    const r = await w.app.inject({ method: 'GET', url: `${base}/entries?prefix=${encodeURIComponent('Заметки/')}&limit=1`, headers: w.session });
    expect(r.statusCode).toBe(200);
    expect(r.json().entries.map((e: { path: string }) => e.path)).toEqual(['Заметки/a.md']);
    expect(r.json().cursor).toBe('Заметки/a.md');
    const r2 = await w.app.inject({ method: 'GET', url: `${base}/entries?prefix=${encodeURIComponent('Заметки/')}&limit=10&cursor=${encodeURIComponent(r.json().cursor)}`, headers: w.session });
    expect(r2.json().entries.map((e: { path: string }) => e.path)).toEqual(['Заметки/b.md']);
    expect(r2.json().cursor).toBeNull();
  });

  it('entries?deleted=1: корзина', async () => {
    const r = await w.app.inject({ method: 'GET', url: `${base}/entries?deleted=1`, headers: dev });
    expect(r.json().entries.map((e: { path: string; deleted: boolean }) => [e.path, e.deleted])).toEqual([['gone.md', true]]);
  });

  it('usage: раскладка по актуальному / истории текста / истории бинарей / корзине', async () => {
    const r = await w.app.inject({ method: 'GET', url: `${base}/usage`, headers: w.session });
    expect(r.statusCode).toBe(200);
    const u = r.json();
    expect(u.latestBytes).toBe(sizes['a-v2 longer']! + sizes['b-v1']! + sizes['PNGDATA-2-longer']!);
    expect(u.textHistoryBytes).toBe(sizes['a-v1']!);
    expect(u.binaryHistoryBytes).toBe(sizes['PNGDATA-1']!);
    expect(u.trashBytes).toBe(sizes['to be deleted']!);
    expect(u.chunksBytes).toBe(u.latestBytes + u.textHistoryBytes + u.binaryHistoryBytes + u.trashBytes);
  });

  it('PATCH vault: имя и retention', async () => {
    const r = await w.app.inject({ method: 'PATCH', url: base, headers: w.session, payload: { name: 'Переименован', retention: { textDays: 30, binaryVersions: 1, binaryDays: 7, trashDays: 10 } } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ name: 'Переименован' });
    const st = await w.app.inject({ method: 'GET', url: `${base}/status`, headers: dev });
    expect(st.json().retention).toEqual({ textDays: 30, binaryVersions: 1, binaryDays: 7, trashDays: 10 });
    const bad = await w.app.inject({ method: 'PATCH', url: base, headers: dev, payload: { name: 'x' } });
    expect(bad.statusCode).toBe(401);
  });

  it('панель как псевдо-устройство: history, blobs, chunks и commit по сессии', async () => {
    const h = await w.app.inject({ method: 'GET', url: `${base}/history?path=${encodeURIComponent('Заметки/a.md')}`, headers: w.session });
    expect(h.statusCode).toBe(200);
    expect(h.json().versions).toHaveLength(2);
    const oldHash = h.json().versions[1].hash as string;
    const b = await w.app.inject({ method: 'GET', url: `${base}/blobs/${oldHash}`, headers: w.session });
    expect(b.statusCode).toBe(200);
    const c = await w.app.inject({ method: 'GET', url: `${base}/chunks/${b.json().chunks[0]}`, headers: w.session });
    expect(c.rawPayload.toString()).toBe('a-v1');
    // Восстановление старой версии = коммит от панели со старым хешем.
    const cur = h.json().versions[0].seq as number;
    const restore = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: w.session, payload: { baseSeq: 0, ops: [{ op: 'put', path: 'Заметки/a.md', kind: 'file', hash: oldHash, size: 4, mtime: 2, prevSeq: cur }] } });
    expect(restore.statusCode).toBe(200);
    const last = await w.db.selectFrom('oplog').select('device_id').orderBy('seq', 'desc').limit(1).executeTakeFirstOrThrow();
    expect(last.device_id).toBe('panel');
    // Устройство видит правку панели как чужую.
    const ch = await w.app.inject({ method: 'GET', url: `${base}/changes?since=${cur}`, headers: dev });
    expect(ch.json().ops.at(-1)).toMatchObject({ path: 'Заметки/a.md', deviceId: 'panel', hash: oldHash });
    void DAY;
  });

  it('корзина не показывает исходный путь переименования — пользователь ничего не удалял', async () => {
    const s = await put('old-name.md', 'renamed later', null);
    const h = zeroHash(Buffer.from('renamed later'));
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'rename', path: 'new-name.md', fromPath: 'old-name.md', kind: 'file', hash: h, size: 13, mtime: 1, prevSeq: s }] } });
    expect(r.statusCode).toBe(200);
    const t = await w.app.inject({ method: 'GET', url: `${base}/entries?deleted=1`, headers: dev });
    expect(t.json().entries.map((e: { path: string }) => e.path)).toEqual(['gone.md']);
    // но для движка tombstone на месте: /changes его отдаёт
    const c = await w.app.inject({ method: 'GET', url: `${base}/changes?since=0`, headers: dev });
    expect(c.json().ops.some((o: { op: string; fromPath: string | null }) => o.op === 'rename' && o.fromPath === 'old-name.md')).toBe(true);
  });

  it('сессия панели может загружать куски/блобы (веб-редактор и Quick Capture) и раздаются файлы PWA', async () => {
    const body = Buffer.from('Новая быстрая заметка');
    const h = zeroHash(body);
    expect((await w.app.inject({ method: 'POST', url: `${base}/blobs/check`, headers: w.session, payload: { blobs: [{ hash: h, size: body.length, chunks: [h] }] } })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...w.session, ...OCTET }, payload: body })).statusCode).toBe(201);
    expect((await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: w.session, payload: { hash: h, size: body.length, chunks: [h] } })).statusCode).toBe(201);
    expect((await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: w.session, payload: { baseSeq: 0, ops: [{ op: 'put', path: 'Inbox/Quick.md', kind: 'file', hash: h, size: body.length, mtime: 10, prevSeq: null }] } })).statusCode).toBe(200);

    expect((await w.app.inject({ method: 'GET', url: '/manifest.webmanifest' })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'GET', url: '/sw.js' })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'GET', url: '/icon.svg' })).statusCode).toBe(200);
  });
});
