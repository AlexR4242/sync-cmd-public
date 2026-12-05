import { decodeBlobBatch, encodeBlobBatch } from '@sync-cmd/protocol';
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

  it('batch upload превысил квоту суммарно → 507 quota', async () => {
    const w = await testWorld({ MAX_DATA_GB: '0.000001' });
    const dev = (await w.pairDevice('pc')).headers;
    const a = Buffer.alloc(600, 1);
    const b = Buffer.alloc(600, 2);
    const payload = Buffer.from(encodeBlobBatch([{ hash: zeroHash(a), data: a }, { hash: zeroHash(b), data: b }]));
    const r = await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/blobs/batch`, headers: { ...dev, ...OCTET }, payload });
    expect(r.statusCode).toBe(507);
    expect(r.json().code).toBe('quota');
    await w.close();
  });
});

describe('пакетные блобы (batch и batch-get)', () => {
  it('batch upload, check includeMissingBlobs и batch-get работают end-to-end', async () => {
    const w = await testWorld();
    const dev = (await w.pairDevice('pc')).headers;
    const pairingRead = await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: w.session, payload: { role: 'read' } });
    const pairRead = await w.app.inject({ method: 'POST', url: '/v1/pair', headers: { 'x-protocol-version': '1' }, payload: { code: pairingRead.json().code, deviceName: 'reader', platform: 'android' } });
    const readerDev = { 'x-protocol-version': '1', authorization: `Bearer ${pairRead.json().deviceToken as string}` };
    const base = `/v1/vaults/${w.vaultId}`;

    const items = [
      Buffer.alloc(0),
      Buffer.from('# Note 1'),
      Buffer.from('Примечание 2 с юникодом'),
    ].map((buf) => ({ hash: zeroHash(buf), data: new Uint8Array(buf) }));

    // Один кусок загружен без финализации блоба: includeMissingBlobs должен это различить.
    const orphanBuf = Buffer.from('only chunk');
    const orphanHash = zeroHash(orphanBuf);
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${orphanHash}`, headers: { ...dev, ...OCTET }, payload: orphanBuf });

    const preCheck = await w.app.inject({
      method: 'POST',
      url: `${base}/blobs/check`,
      headers: dev,
      payload: {
        includeMissingBlobs: true,
        blobs: [
          { hash: items[0]!.hash, size: 0, chunks: [items[0]!.hash] },
          { hash: orphanHash, size: orphanBuf.length, chunks: [orphanHash] },
        ],
      },
    });
    expect(preCheck.statusCode).toBe(200);
    expect(preCheck.json()).toEqual({ missingChunks: [items[0]!.hash], missingBlobs: [items[0]!.hash, orphanHash] });

    const up = await w.app.inject({
      method: 'POST',
      url: `${base}/blobs/batch`,
      headers: { ...dev, ...OCTET },
      payload: Buffer.from(encodeBlobBatch(items)),
    });
    expect(up.statusCode).toBe(201);
    expect(up.json()).toEqual({ stored: 3, skipped: 0 });

    // Повторная заливка идемпотентна, refcount у кусков не задваивается.
    const repeat = await w.app.inject({
      method: 'POST',
      url: `${base}/blobs/batch`,
      headers: { ...dev, ...OCTET },
      payload: Buffer.from(encodeBlobBatch(items)),
    });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json()).toEqual({ stored: 0, skipped: 3 });

    const chunkRows = await w.db.selectFrom('chunks').select(['chunk_hash', 'refcount']).where('vault_id', '=', w.vaultId).execute();
    for (const item of items) {
      expect(chunkRows.find((r) => r.chunk_hash === item.hash)?.refcount).toBe(1);
    }

    // Старые одиночные ручки читают эти блобы без проблем.
    const singleInfo = await w.app.inject({ method: 'GET', url: `${base}/blobs/${items[1]!.hash}`, headers: dev });
    expect(singleInfo.statusCode).toBe(200);
    expect(singleInfo.json()).toEqual({ hash: items[1]!.hash, size: items[1]!.data.length, chunks: [items[1]!.hash] });

    // Read-only устройство не может делать batch upload, но может делать batch-get.
    const forbidden = await w.app.inject({ method: 'POST', url: `${base}/blobs/batch`, headers: { ...readerDev, ...OCTET }, payload: Buffer.from(encodeBlobBatch(items)) });
    expect(forbidden.statusCode).toBe(403);

    const getRes = await w.app.inject({
      method: 'POST',
      url: `${base}/blobs/batch-get`,
      headers: readerDev,
      payload: { hashes: [items[0]!.hash, '0'.repeat(64), items[2]!.hash] },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.headers['content-type']).toBe('application/octet-stream');
    const decoded = decodeBlobBatch(new Uint8Array(getRes.rawPayload));
    expect(decoded.map((x) => x.hash)).toEqual([items[0]!.hash, items[2]!.hash]);
    expect(Buffer.from(decoded[1]!.data).toString('utf8')).toBe('Примечание 2 с юникодом');

    await w.close();
  });

  it('batch отклоняет битый кадр, неверный хеш и пропускает непрозрачный шифротекст при E2EE', async () => {
    const w = await testWorld();
    const dev = (await w.pairDevice('pc')).headers;
    const base = `/v1/vaults/${w.vaultId}`;

    const badFrame = await w.app.inject({ method: 'POST', url: `${base}/blobs/batch`, headers: { ...dev, ...OCTET }, payload: Buffer.from('NOPE1234') });
    expect(badFrame.statusCode).toBe(400);

    const wrongHash = await w.app.inject({
      method: 'POST',
      url: `${base}/blobs/batch`,
      headers: { ...dev, ...OCTET },
      payload: Buffer.from(encodeBlobBatch([{ hash: 'f'.repeat(64), data: Buffer.from('abc') }])),
    });
    expect(wrongHash.statusCode).toBe(400);
    expect(wrongHash.json().code).toBe('hash-mismatch');
    await w.close();

    const ew = await testWorld({}, { e2ee: true });
    const edev = (await ew.pairDevice('pc')).headers;
    const cipherItem = { hash: 'e'.repeat(64), data: new Uint8Array(40).fill(9) };
    const ok = await ew.app.inject({
      method: 'POST',
      url: `/v1/vaults/${ew.vaultId}/blobs/batch`,
      headers: { ...edev, ...OCTET },
      payload: Buffer.from(encodeBlobBatch([cipherItem])),
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toEqual({ stored: 1, skipped: 0 });
    await ew.close();
  });

  it('batch-get соблюдает BATCH_WIRE_LIMIT и отсекает лишнее по границе', async () => {
    const w = await testWorld();
    const dev = (await w.pairDevice('pc')).headers;
    const base = `/v1/vaults/${w.vaultId}`;

    // 10 блобов по 500 КиБ = ~5 МиБ > BATCH_WIRE_LIMIT (4 МиБ)
    const hashes: string[] = [];
    for (let i = 0; i < 10; i++) {
      const buf = Buffer.alloc(500 * 1024, i + 1);
      const h = zeroHash(buf);
      hashes.push(h);
      await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...dev, ...OCTET }, payload: buf });
      await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: h, size: buf.length, chunks: [h] } });
    }

    const r = await w.app.inject({ method: 'POST', url: `${base}/blobs/batch-get`, headers: dev, payload: { hashes } });
    expect(r.statusCode).toBe(200);
    const decoded = decodeBlobBatch(new Uint8Array(r.rawPayload));
    expect(decoded.length).toBeGreaterThan(0);
    expect(decoded.length).toBeLessThan(10);
    expect(decoded.map((x) => x.hash)).toEqual(hashes.slice(0, decoded.length));
    await w.close();
  });
});
