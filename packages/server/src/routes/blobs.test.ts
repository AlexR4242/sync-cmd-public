import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testWorld, zeroHash, type TestWorld } from '../testing/helpers.js';

const MiB = 1024 * 1024;
const OCTET = { 'content-type': 'application/octet-stream' };

describe('куски и блобы', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  beforeAll(async () => {
    w = await testWorld();
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
  });
  afterAll(() => w.close());

  const body = Buffer.from('hello sync-cmd');
  const h = zeroHash(body);

  it('check: неизвестные куски возвращаются как недостающие', async () => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/blobs/check`, headers: dev, payload: { blobs: [{ hash: h, size: body.length, chunks: [h] }] } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ missingChunks: [h] });
  });

  it('PUT chunk: 201 при первой загрузке, 200 при повторе, тело сохранено', async () => {
    const put = await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    expect(put.statusCode).toBe(201);
    const again = await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: body });
    expect(again.statusCode).toBe(200);
    expect(await w.store.get(w.vaultId, h)).toEqual(new Uint8Array(body));
  });

  it('PUT chunk с неверным хешем → 400 hash-mismatch', async () => {
    const r = await w.app.inject({ method: 'PUT', url: `${base}/chunks/${'f'.repeat(64)}`, headers: { ...dev, ...OCTET }, payload: body });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe('hash-mismatch');
  });

  it('после загрузки check ничего не требует', async () => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/blobs/check`, headers: dev, payload: { blobs: [{ hash: h, size: body.length, chunks: [h] }] } });
    expect(r.json()).toEqual({ missingChunks: [] });
  });

  it('финализация блоба и чтение описания', async () => {
    const f = await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    expect(f.statusCode).toBe(201);
    const again = await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: body.length, chunks: [h] } });
    expect(again.statusCode).toBe(200);
    const g = await w.app.inject({ method: 'GET', url: `${base}/blobs/${h}`, headers: dev });
    expect(g.json()).toEqual({ hash: h, size: body.length, chunks: [h] });
  });

  it('финализация без куска → 422 missing-chunk', async () => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: 'a'.repeat(64), size: 5, chunks: ['b'.repeat(64)] } });
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe('missing-chunk');
  });

  it('финализация с неверной суммой размеров → 422 size-mismatch', async () => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: 'c'.repeat(64), size: 999, chunks: [h] } });
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe('size-mismatch');
  });

  it('GET chunk отдаёт байты', async () => {
    const r = await w.app.inject({ method: 'GET', url: `${base}/chunks/${h}`, headers: dev });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.rawPayload).toEqual(body);
  });

  it('неизвестный кусок → 404', async () => {
    const r = await w.app.inject({ method: 'GET', url: `${base}/chunks/${'0'.repeat(64)}`, headers: dev });
    expect(r.statusCode).toBe(404);
  });

  it('многокусочный блоб: 4 МиБ + 1 байт', async () => {
    const big = Buffer.alloc(4 * MiB + 1, 7);
    const c1 = big.subarray(0, 4 * MiB);
    const c2 = big.subarray(4 * MiB);
    const [h1, h2, hb] = [zeroHash(c1), zeroHash(c2), zeroHash(big)];
    for (const [hash, part] of [[h1, c1], [h2, c2]] as const) {
      const r = await w.app.inject({ method: 'PUT', url: `${base}/chunks/${hash}`, headers: { ...dev, ...OCTET }, payload: part });
      expect(r.statusCode).toBe(201);
    }
    const f = await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: hb, size: big.length, chunks: [h1, h2] } });
    expect(f.statusCode).toBe(201);
  });

  it('кусок больше 4 МиБ + 28 байт (GCM-обёртка) → 413', async () => {
    const tooBig = Buffer.alloc(4 * MiB + 29, 1);
    const r = await w.app.inject({ method: 'PUT', url: `${base}/chunks/${zeroHash(tooBig)}`, headers: { ...dev, ...OCTET }, payload: tooBig });
    expect(r.statusCode).toBe(413);
  });
});

describe('квота', () => {
  it('при исчерпании квоты PUT chunk → 507 quota', async () => {
    const w = await testWorld({ MAX_DATA_GB: '0.000001' }); // ~1 КБ
    const dev = (await w.pairDevice('pc')).headers;
    const body = Buffer.alloc(2048, 3);
    const r = await w.app.inject({ method: 'PUT', url: `/v1/vaults/${w.vaultId}/chunks/${zeroHash(body)}`, headers: { ...dev, ...OCTET }, payload: body });
    expect(r.statusCode).toBe(507);
    expect(r.json().code).toBe('quota');
    await w.close();
  });
});
