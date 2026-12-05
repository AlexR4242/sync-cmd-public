import { CHUNK_SIZE, TransferError, VaultCipher, ZERO_KEY, deriveVaultKeys, downloadSmallBlobsBatch, downloadToFile, hashBytes, uploadFile, uploadSmallBlobsBatch, webCrypto, type LoggerPort, type RestClient, type TransferDeps } from '@sync-cmd/engine';
import type { EntryState } from '@sync-cmd/protocol';
import { testWorld, type TestWorld } from '@sync-cmd/server/src/testing/helpers.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InProcTransport, MemFs } from '../src/index.js';
import { WORLD_KDF } from '../src/world.js';

const MiB = 1024 * 1024;
const silent: LoggerPort = { debug() {}, info() {}, warn() {}, error() {} };

describe('transfer', () => {
  let w: TestWorld;
  let fs: MemFs;
  let transport: InProcTransport;
  let deps: TransferDeps;
  let putCount = 0;

  beforeAll(async () => {
    w = await testWorld();
    const d = await w.pairDevice('pc');
    fs = new MemFs({ caseSensitive: false, storeNormalization: 'NFC' });
    transport = new InProcTransport(w.app, w.hub, w.vaultId, d.token);
    const counting = { request: async (req: Parameters<typeof transport.rest.request>[0]) => { if (req.method === 'PUT') putCount++; return transport.rest.request(req); } };
    deps = { fs, rest: counting, crypto: webCrypto, key: ZERO_KEY, vaultId: w.vaultId, chunkSize: CHUNK_SIZE, parallelism: 2, log: silent };
  });
  afterAll(() => w.close());

  const big = new Uint8Array(10 * MiB);
  for (let i = 0; i < big.length; i += 997) big[i] = i & 0xff;

  it('10 МиБ → 3 PUT, блоб финализирован', async () => {
    fs.userWrite('big.bin', big);
    putCount = 0;
    const r = await uploadFile(deps, 'big.bin');
    expect(putCount).toBe(3);
    expect(r.size).toBe(10 * MiB);
    expect(r.chunks).toHaveLength(3);
    expect(r.hash).toBe(await hashBytes(webCrypto, ZERO_KEY, big));
    const info = await transport.rest.request({ method: 'GET', path: `/vaults/${w.vaultId}/blobs/${r.hash}` });
    expect(info.status).toBe(200);
  });

  it('повторная загрузка того же содержимого — 0 PUT', async () => {
    fs.userWrite('copy.bin', big);
    putCount = 0;
    await uploadFile(deps, 'copy.bin');
    expect(putCount).toBe(0);
  });

  it('сбой PUT одного куска один раз → ретрай, итог успешен', async () => {
    const data = new Uint8Array(5 * MiB).fill(9);
    fs.userWrite('retry.bin', data);
    const second = await hashBytes(webCrypto, ZERO_KEY, data.subarray(4 * MiB));
    transport.faults.failChunkPutOnce.add(second);
    putCount = 0;
    const r = await uploadFile(deps, 'retry.bin');
    expect(putCount).toBe(3); // 2 куска + 1 повтор
    expect(r.chunks).toHaveLength(2);
  });

  it('download восстанавливает байты и mtime', async () => {
    const hash = await hashBytes(webCrypto, ZERO_KEY, big);
    const entry: EntryState = { path: 'restored/big.bin', kind: 'file', hash, size: big.length, mtime: 1_600_000_000_000, deleted: false, seq: 1, deviceId: 'x', ts: 1 };
    await downloadToFile(deps, entry);
    expect(Buffer.from(await fs.read('restored/big.bin')).equals(Buffer.from(big))).toBe(true);
    expect((await fs.stat('restored/big.bin'))!.mtime).toBe(1_600_000_000_000);
  });

  it('download неизвестного блоба → TransferError missing', async () => {
    const entry: EntryState = { path: 'x', kind: 'file', hash: 'a'.repeat(64), size: 1, mtime: 1, deleted: false, seq: 1, deviceId: 'x', ts: 1 };
    await expect(downloadToFile(deps, entry)).rejects.toMatchObject({ code: 'missing' });
  });

  it('офлайн → NetworkError, без изменений на сервере', async () => {
    fs.userWrite('off.md', 'x');
    transport.faults.offline = true;
    await expect(uploadFile(deps, 'off.md')).rejects.toThrow('offline');
    transport.faults.offline = false;
  });

  it('квота исчерпана → TransferError quota', async () => {
    const tiny = await testWorld({ MAX_DATA_GB: '0.000001' });
    const d = await tiny.pairDevice('pc');
    const t = new InProcTransport(tiny.app, tiny.hub, tiny.vaultId, d.token);
    const f = new MemFs({ caseSensitive: false, storeNormalization: 'NFC' });
    f.userWrite('a.bin', new Uint8Array(4096).fill(1));
    const err = await uploadFile({ ...deps, fs: f, rest: t.rest, vaultId: tiny.vaultId }, 'a.bin').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransferError);
    expect((err as TransferError).code).toBe('quota');
    await tiny.close();
  });

  it('пакетная загрузка и скачивание 100 мелких файлов — минимум HTTP-запросов и дедупликация', async () => {
    const w2 = await testWorld();
    const d2 = await w2.pairDevice('pc');
    const t2 = new InProcTransport(w2.app, w2.hub, w2.vaultId, d2.token);
    let requests = 0;
    let batchGetRequests = 0;
    const countingRest: RestClient = {
      request: async (req) => {
        requests++;
        if (req.path.endsWith('/blobs/batch-get')) batchGetRequests++;
        return t2.rest.request(req);
      },
    };
    const dDeps: TransferDeps = { ...deps, rest: countingRest, vaultId: w2.vaultId };

    // 100 файлов, часть с одинаковым содержимым (90 уникальных + 10 дублей)
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: `note-${i}.md`,
      data: new TextEncoder().encode(i >= 90 ? `shared note content` : `unique small note #${i}`),
    }));

    const refs = await uploadSmallBlobsBatch(dDeps, items);
    expect(refs.size).toBe(100);
    // Без /blobs/check (<= 64 КиБ) — один POST /blobs/batch вместо 300 запросов.
    expect(requests).toBeLessThanOrEqual(2);

    // Повторная заливка тех же файлов (имитация > 64 КиБ через крупный текст не нужна, но проверим идемпотентность)
    requests = 0;
    const repeatRefs = await uploadSmallBlobsBatch(dDeps, items);
    expect(repeatRefs.get('note-0.md')?.hash).toBe(refs.get('note-0.md')?.hash);

    const uniqueHashes = [...new Set([...refs.values()].map((r) => r.hash))];
    batchGetRequests = 0;
    const downloaded = await downloadSmallBlobsBatch(dDeps, uniqueHashes);
    expect(batchGetRequests).toBe(1);
    expect(downloaded.size).toBe(uniqueHashes.length);
    for (const item of items) {
      const got = downloaded.get(refs.get(item.id)!.hash)!;
      expect(Buffer.from(got).equals(Buffer.from(item.data))).toBe(true);
    }
    await w2.close();
  });

  it('фолбэк на старый сервер (404 на /blobs/batch*) прозрачен и кэшируется', async () => {
    let batchUploadProbes = 0;
    let batchGetProbes = 0;
    const legacyRest: RestClient = {
      request: async (req) => {
        if (req.path.endsWith('/blobs/batch')) {
          batchUploadProbes++;
          return { status: 404, json: () => ({ error: 'not found' }), bytes: () => new Uint8Array(0) };
        }
        if (req.path.endsWith('/blobs/batch-get')) {
          batchGetProbes++;
          return { status: 404, json: () => ({ error: 'not found' }), bytes: () => new Uint8Array(0) };
        }
        return transport.rest.request(req);
      },
    };
    const legacyDeps: TransferDeps = { ...deps, rest: legacyRest };
    const batch1 = [
      { id: 'a.md', data: new TextEncoder().encode('legacy fallback A') },
      { id: 'b.md', data: new TextEncoder().encode('legacy fallback B') },
    ];
    const refs1 = await uploadSmallBlobsBatch(legacyDeps, batch1);
    expect(refs1.size).toBe(2);
    expect(batchUploadProbes).toBe(1);

    const hashes = [...refs1.values()].map((r) => r.hash);
    const down1 = await downloadSmallBlobsBatch(legacyDeps, hashes);
    expect(down1.size).toBe(2);
    // После 404 на batch upload batchSupport=false кэшируется, поэтому даже 1-й batch-get уже не пробуется.
    expect(batchGetProbes).toBe(0);

    // Второй вызов не делает повторных 404-проб.
    const batch2 = [
      { id: 'c.md', data: new TextEncoder().encode('legacy fallback C') },
      { id: 'd.md', data: new TextEncoder().encode('legacy fallback D') },
    ];
    await uploadSmallBlobsBatch(legacyDeps, batch2);
    expect(batchUploadProbes).toBe(1);
  });

  it('пакетный round-trip в E2EE включая 0-байтный файл', async () => {
    const ew = await testWorld({}, { e2ee: true });
    const ed = await ew.pairDevice('pc');
    const et = new InProcTransport(ew.app, ew.hub, ew.vaultId, ed.token);
    const keys = await deriveVaultKeys(webCrypto, 'test', 'c2FsdA', WORLD_KDF);
    const cipher = VaultCipher.e2ee(webCrypto, keys);
    const eDeps: TransferDeps = {
      fs: new MemFs({ caseSensitive: true, storeNormalization: 'NFC' }),
      rest: et.rest,
      crypto: webCrypto,
      key: cipher.hmacKey,
      vaultId: ew.vaultId,
      chunkSize: CHUNK_SIZE,
      parallelism: 2,
      log: silent,
      cipher,
    };

    const items = [
      { id: 'empty.md', data: new Uint8Array(0) },
      { id: 'secret.md', data: new TextEncoder().encode('Секретная заметка #1') },
      { id: 'secret2.md', data: new TextEncoder().encode('Secret note #2') },
    ];
    const refs = await uploadSmallBlobsBatch(eDeps, items);
    const downloaded = await downloadSmallBlobsBatch(eDeps, [...refs.values()].map((r) => r.hash));
    for (const item of items) {
      const got = downloaded.get(refs.get(item.id)!.hash)!;
      expect(Buffer.from(got).equals(Buffer.from(item.data))).toBe(true);
    }
    await ew.close();
  });
});
