import type { CommitOp } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_GC, runGc } from './gc.js';
import { computeLevel } from './level.js';
import { testWorld, zeroHash, type TestWorld } from './testing/helpers.js';

const DAY = 24 * 3600 * 1000;
const GiB = 1024 ** 3;
const OCTET = { 'content-type': 'application/octet-stream' };

describe('computeLevel', () => {
  it('ok при малом использовании', () => {
    expect(computeLevel(1 * GiB, 20 * GiB, { free: 30 * GiB, total: 58 * GiB }).level).toBe('ok');
  });
  it('warn при 80% квоты', () => {
    expect(computeLevel(16 * GiB, 20 * GiB, { free: 30 * GiB, total: 58 * GiB }).level).toBe('warn');
  });
  it('stop при 95% квоты', () => {
    expect(computeLevel(19 * GiB, 20 * GiB, { free: 30 * GiB, total: 58 * GiB }).level).toBe('stop');
  });
  it('warn при < 20% свободного диска, stop при < 2 ГБ', () => {
    expect(computeLevel(1, 20 * GiB, { free: 10 * GiB, total: 58 * GiB }).level).toBe('warn');
    expect(computeLevel(1, 20 * GiB, { free: 1 * GiB, total: 58 * GiB }).level).toBe('stop');
  });
  it('без данных о диске — только квота', () => {
    expect(computeLevel(1, 20 * GiB, null).level).toBe('ok');
  });
});

describe('runGc', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  const hashes: string[] = [];

  async function putVersion(path: string, text: string, prevSeq: number | null): Promise<number> {
    const body = Buffer.from(text);
    const h = zeroHash(body);
    hashes.push(h);
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    const op: CommitOp = { op: 'put', path, kind: 'file', hash: h, size: body.length, mtime: 1, prevSeq };
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [op] } });
    expect(r.statusCode).toBe(200);
    return r.json().results[0].seq as number;
  }

  beforeAll(async () => {
    w = await testWorld();
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
  });
  afterAll(() => w.close());

  it('текст: версии старше 90 дней удаляются, последняя остаётся всегда', async () => {
    // 5 версий, между ними по 40 дней: seq1 (−160д), seq2 (−120д), seq3 (−80д), seq4 (−40д), seq5 (0)
    let seq: number | null = null;
    for (let i = 1; i <= 5; i++) {
      seq = await putVersion('note.md', `note v${i}`, seq);
      if (i < 5) w.tick(40 * DAY);
    }
    const r = await runGc(w.db, w.store, w.vaultId, DEFAULT_GC, w.now());
    const left = (await w.db.selectFrom('oplog').select('seq').where('path', '=', 'note.md').orderBy('seq').execute()).map((x) => x.seq);
    expect(left).toEqual([3, 4, 5]);
    expect(r.prunedOplog).toBe(2);
  });

  it('бинарь: остаются последние 2 версии, но не старше 14 дней', async () => {
    let seq: number | null = null;
    for (let i = 1; i <= 4; i++) {
      seq = await putVersion('img.png', `png v${i}`, seq);
      if (i < 4) w.tick(5 * DAY);
    }
    // версии: v1 (−15д), v2 (−10д), v3 (−5д), v4 (0). Последние 2 = v3, v4; v2 не старше 14д, но за пределами 2 версий.
    await runGc(w.db, w.store, w.vaultId, DEFAULT_GC, w.now());
    const left = (await w.db.selectFrom('oplog').select('hash').where('path', '=', 'img.png').orderBy('seq').execute()).map((x) => x.hash);
    expect(left).toHaveLength(2);
    expect(left[1]).toBe(hashes.at(-1));
  });

  it('удалённые старше 30 дней исчезают вместе с tombstone', async () => {
    const seq = await putVersion('gone.md', 'bye', null);
    const del = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'delete', path: 'gone.md', prevSeq: seq }] } });
    expect(del.statusCode).toBe(200);
    w.tick(31 * DAY);
    await runGc(w.db, w.store, w.vaultId, DEFAULT_GC, w.now());
    expect(await w.db.selectFrom('entries').select('path').where('path', '=', 'gone.md').executeTakeFirst()).toBeUndefined();
    expect(await w.db.selectFrom('oplog').select('seq').where('path', '=', 'gone.md').execute()).toHaveLength(0);
    const v = await w.db.selectFrom('vaults').select('history_floor').executeTakeFirstOrThrow();
    expect(v.history_floor).toBeGreaterThanOrEqual(seq + 1);
    const r = await w.app.inject({ method: 'GET', url: `${base}/changes?since=${seq}`, headers: dev });
    expect(r.statusCode).toBe(410);
  });

  it('блобы и куски без ссылок исчезли после отсрочки, актуальные остались', async () => {
    const orphanHash = zeroHash('note v1'); // отпущен GC в первом тесте, с тех пор прошло > 7 дней
    expect(await w.store.has(w.vaultId, orphanHash)).toBe(false);
    expect(await w.db.selectFrom('blobs').select('hash').where('hash', '=', orphanHash).executeTakeFirst()).toBeUndefined();
    expect(await w.db.selectFrom('chunks').select('chunk_hash').where('chunk_hash', '=', orphanHash).executeTakeFirst()).toBeUndefined();
    expect(await w.store.has(w.vaultId, hashes.at(-1)!)).toBe(true);
  });

  it('залитый, но не финализированный кусок удаляется после отсрочки', async () => {
    const body = Buffer.from('never finalized');
    const h = zeroHash(body);
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    expect((await runGc(w.db, w.store, w.vaultId, DEFAULT_GC, w.now())).deletedChunks).toBe(0);
    w.tick(8 * DAY);
    const r = await runGc(w.db, w.store, w.vaultId, DEFAULT_GC, w.now());
    expect(r.deletedChunks).toBeGreaterThanOrEqual(1); // вместе с ним — куски версий, отпущенных ранее
    expect(r.freedBytes).toBeGreaterThanOrEqual(body.length);
    expect(await w.store.has(w.vaultId, h)).toBe(false);
  });

  it('GET /status', async () => {
    const r = await w.app.inject({ method: 'GET', url: `${base}/status`, headers: dev });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ level: 'ok', quotaBytes: 20 * GiB, retention: { textDays: 90, binaryVersions: 2, binaryDays: 14, trashDays: 30 } });
    expect(r.json().dataBytes).toBeGreaterThan(0);
  });
});
