import type { CommitOp } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testWorld, zeroHash, type TestWorld } from '../testing/helpers.js';

const OCTET = { 'content-type': 'application/octet-stream' };

describe('commit / changes / snapshot / history', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let dev2: Record<string, string>;
  let devId: string;
  let base: string;
  const blobs = new Map<string, string>(); // текст → hash

  async function upload(text: string): Promise<string> {
    const body = Buffer.from(text);
    const h = zeroHash(body);
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    blobs.set(text, h);
    return h;
  }
  const commit = (ops: CommitOp[], headers = dev, baseSeq = 0) =>
    w.app.inject({ method: 'POST', url: `${base}/commit`, headers, payload: { baseSeq, ops } });
  const put = (path: string, hash: string, prevSeq: number | null): CommitOp => ({ op: 'put', path, kind: 'file', hash, size: 1, mtime: 1000, prevSeq });

  beforeAll(async () => {
    w = await testWorld();
    const d = await w.pairDevice('pc');
    dev = d.headers;
    devId = d.deviceId;
    dev2 = (await w.pairDevice('phone', 'android')).headers;
    base = `/v1/vaults/${w.vaultId}`;
  });
  afterAll(() => w.close());

  it('put нового пути → seq 1, headSeq 1, refcount блоба 1', async () => {
    const h = await upload('v1');
    const r = await commit([put('a.md', h, null)]);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ headSeq: 1, results: [{ path: 'a.md', seq: 1 }] });
    const blob = await w.db.selectFrom('blobs').select('refcount').where('hash', '=', h).executeTakeFirstOrThrow();
    expect(blob.refcount).toBe(1);
    expect(w.hub.headSeq(w.vaultId)).toBe(1);
  });

  it('повторный put с prevSeq 1 → seq 2; старый блоб держит история', async () => {
    const h2 = await upload('v2');
    const r = await commit([put('a.md', h2, 1)]);
    expect(r.json().results).toEqual([{ path: 'a.md', seq: 2 }]);
    const old = await w.db.selectFrom('blobs').select('refcount').where('hash', '=', blobs.get('v1')!).executeTakeFirstOrThrow();
    expect(old.refcount).toBe(1);
  });

  it('put с устаревшим prevSeq → 409 conflict с состоянием сервера', async () => {
    const h3 = await upload('v3');
    const r = await commit([put('a.md', h3, 1)], dev2);
    expect(r.statusCode).toBe(409);
    expect(r.json().results[0]).toMatchObject({ path: 'a.md', status: 'conflict', server: { path: 'a.md', hash: blobs.get('v2'), seq: 2, deleted: false } });
    expect(r.json().headSeq).toBe(2);
  });

  it('put без prevSeq на существующий путь → conflict', async () => {
    const r = await commit([put('a.md', blobs.get('v3')!, null)], dev2);
    expect(r.statusCode).toBe(409);
    expect(r.json().results[0].status).toBe('conflict');
  });

  it('put с незалитым блобом → missing-blob', async () => {
    const r = await commit([put('b.md', 'e'.repeat(64), null)]);
    expect(r.statusCode).toBe(409);
    expect(r.json().results[0]).toMatchObject({ path: 'b.md', status: 'missing-blob', server: null });
  });

  it('путь не в NFC → bad-path', async () => {
    const r = await commit([put('й.md', blobs.get('v3')!, null)]);
    expect(r.json().results[0].status).toBe('bad-path');
  });

  it('коллизия регистра → collision', async () => {
    const r = await commit([put('A.md', blobs.get('v3')!, null)], dev2);
    expect(r.statusCode).toBe(409);
    expect(r.json().results[0]).toMatchObject({ path: 'A.md', status: 'collision' });
    expect(r.json().results[0].server.path).toBe('a.md');
  });

  it('батч с одной ошибкой: остальные применяются, статус 409', async () => {
    const h = blobs.get('v3')!;
    const r = await commit([put('c.md', h, null), put('a.md', h, 999), put('d.md', h, null)]);
    expect(r.statusCode).toBe(409);
    expect(r.json().results.map((x: { seq?: number; status?: string }) => x.seq ?? x.status)).toEqual([3, 'conflict', 4]);
    expect(r.json().headSeq).toBe(4);
  });

  it('rename: tombstone на старом пути, запись на новом, +1 ссылка из истории', async () => {
    const before = await w.db.selectFrom('blobs').select('refcount').where('hash', '=', blobs.get('v3')!).executeTakeFirstOrThrow();
    const r = await commit([{ op: 'rename', fromPath: 'c.md', path: 'dir/c.md', kind: 'file', hash: blobs.get('v3')!, size: 1, mtime: 1000, prevSeq: 3 }]);
    expect(r.statusCode).toBe(200);
    expect(r.json().results).toEqual([{ path: 'dir/c.md', seq: 5 }]);
    const old = await w.db.selectFrom('entries').select(['deleted', 'seq']).where('path', '=', 'c.md').executeTakeFirstOrThrow();
    expect(old).toEqual({ deleted: 1, seq: 5 });
    const after = await w.db.selectFrom('blobs').select('refcount').where('hash', '=', blobs.get('v3')!).executeTakeFirstOrThrow();
    expect(after.refcount).toBe(before.refcount + 1);
    const log = await w.db.selectFrom('oplog').select(['op', 'path', 'from_path']).where('seq', '=', 5).executeTakeFirstOrThrow();
    expect(log).toEqual({ op: 'rename', path: 'dir/c.md', from_path: 'c.md' });
  });

  it('rename только регистра обновляет путь на месте', async () => {
    const r = await commit([{ op: 'rename', fromPath: 'd.md', path: 'D.md', kind: 'file', hash: blobs.get('v3')!, size: 1, mtime: 1000, prevSeq: 4 }]);
    expect(r.statusCode).toBe(200);
    const rows = await w.db.selectFrom('entries').select(['path', 'deleted']).where('path_key', '=', 'd.md').execute();
    expect(rows).toEqual([{ path: 'D.md', deleted: 0 }]);
  });

  it('delete: tombstone; повторный delete → conflict', async () => {
    const r = await commit([{ op: 'delete', path: 'D.md', prevSeq: 6 }]);
    expect(r.statusCode).toBe(200);
    const row = await w.db.selectFrom('entries').select(['deleted', 'hash']).where('path', '=', 'D.md').executeTakeFirstOrThrow();
    expect(row.deleted).toBe(1);
    const again = await commit([{ op: 'delete', path: 'D.md', prevSeq: 6 }]);
    expect(again.statusCode).toBe(409);
  });

  it('put поверх tombstone с prevSeq null принимается', async () => {
    const r = await commit([put('D.md', blobs.get('v2')!, null)]);
    expect(r.statusCode).toBe(200);
  });

  it('put папки', async () => {
    const r = await commit([{ op: 'put', path: 'Папка', kind: 'dir', hash: null, size: 0, mtime: 1000, prevSeq: null }]);
    expect(r.statusCode).toBe(200);
  });

  it('vault info: fileCount — живые файлы, без папок, tombstone и истории', async () => {
    const r = await w.app.inject({ method: 'GET', url: base, headers: dev });
    expect(r.statusCode).toBe(200);
    const live = await w.db.selectFrom('entries').select('path').where('vault_id', '=', w.vaultId).where('deleted', '=', 0).where('kind', '=', 'file').execute();
    expect(r.json().fileCount).toBe(live.length);
    expect(r.json().fileCount).toBeLessThan(r.json().headSeq);
  });

  it('changes продвигает lastSeq устройства: панель видит, докуда оно дочитало, даже если оно ничего не пишет', async () => {
    const before = (await w.app.inject({ method: 'GET', url: `${base}/devices`, headers: dev2 })).json().find((d: { name: string }) => d.name === 'phone');
    expect(before.lastSeq).toBe(0);
    await w.app.inject({ method: 'GET', url: `${base}/changes?since=5`, headers: dev2 });
    const after = (await w.app.inject({ method: 'GET', url: `${base}/devices`, headers: dev2 })).json().find((d: { name: string }) => d.name === 'phone');
    expect(after.lastSeq).toBe(5);
    await w.app.inject({ method: 'GET', url: `${base}/changes?since=2`, headers: dev2 }); // откат курсора не уменьшает
    const again = (await w.app.inject({ method: 'GET', url: `${base}/devices`, headers: dev2 })).json().find((d: { name: string }) => d.name === 'phone');
    expect(again.lastSeq).toBe(5);
  });

  it('changes: пагинация и more', async () => {
    const r1 = await w.app.inject({ method: 'GET', url: `${base}/changes?since=0&limit=3`, headers: dev });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().ops.map((o: { seq: number }) => o.seq)).toEqual([1, 2, 3]);
    expect(r1.json().more).toBe(true);
    const r2 = await w.app.inject({ method: 'GET', url: `${base}/changes?since=3&limit=100`, headers: dev });
    expect(r2.json().more).toBe(false);
    expect(r2.json().ops.at(-1).seq).toBe(r2.json().headSeq);
    expect(r2.json().ops[0]).toMatchObject({ seq: 4, op: 'put', path: 'd.md', deviceId: devId });
  });

  it('snapshot: только живые записи, постранично, с фиксированным headSeq', async () => {
    const p1 = await w.app.inject({ method: 'GET', url: `${base}/snapshot?limit=2`, headers: dev });
    expect(p1.statusCode).toBe(200);
    const head = p1.json().headSeq;
    expect(p1.json().entries).toHaveLength(2);
    expect(p1.json().cursor).toBe(p1.json().entries[1].path);
    // Коммит между страницами не попадает во вторую страницу.
    await commit([put('zzz.md', blobs.get('v1')!, null)]);
    const p2 = await w.app.inject({ method: 'GET', url: `${base}/snapshot?limit=100&headSeq=${head}&cursor=${encodeURIComponent(p1.json().cursor)}`, headers: dev });
    const all = [...p1.json().entries, ...p2.json().entries].map((e: { path: string }) => e.path);
    expect(all).not.toContain('zzz.md');
    expect(all).not.toContain('c.md');
    expect(all).toEqual([...all].sort());
    expect(p2.json().cursor).toBeNull();
  });

  it('history по пути — по убыванию seq', async () => {
    const r = await w.app.inject({ method: 'GET', url: `${base}/history?path=a.md`, headers: dev });
    expect(r.json().versions.map((v: { seq: number }) => v.seq)).toEqual([2, 1]);
  });

  it('changes с since раньше хранимой истории → 410', async () => {
    await w.db.deleteFrom('oplog').where('seq', '<=', 2).execute();
    await w.db.updateTable('vaults').set({ history_floor: 2 }).execute();
    const r = await w.app.inject({ method: 'GET', url: `${base}/changes?since=1`, headers: dev });
    expect(r.statusCode).toBe(410);
    const ok = await w.app.inject({ method: 'GET', url: `${base}/changes?since=2`, headers: dev });
    expect(ok.statusCode).toBe(200);
  });

  it('папку из корзины возвращают put kind=dir с prevSeq удаления', async () => {
    const own = await testWorld();
    try {
      const d = await own.pairDevice('pc');
      const b = `/v1/vaults/${own.vaultId}`;
      const c = (ops: CommitOp[]) => own.app.inject({ method: 'POST', url: `${b}/commit`, headers: d.headers, payload: { baseSeq: 0, ops } });
      const dir = (prevSeq: number | null): CommitOp => ({ op: 'put', path: 'Папка', kind: 'dir', hash: null, size: 0, mtime: 1000, prevSeq });

      const created = await c([dir(null)]);
      const putSeq = created.json().results[0].seq as number;
      const deleted = await c([{ op: 'delete', path: 'Папка', prevSeq: putSeq }]);
      const delSeq = deleted.json().results[0].seq as number;

      const restored = await c([dir(delSeq)]);
      expect(restored.statusCode).toBe(200);
      expect(restored.json().results[0].seq).toBeGreaterThan(delSeq);

      const entries = await own.app.inject({ method: 'GET', url: `${b}/entries`, headers: own.session });
      expect(entries.json().entries).toContainEqual(expect.objectContaining({ path: 'Папка', kind: 'dir', deleted: false }));
    } finally {
      await own.close();
    }
  });
});
