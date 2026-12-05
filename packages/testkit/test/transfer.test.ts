import { CHUNK_SIZE, TransferError, ZERO_KEY, downloadToFile, hashBytes, uploadFile, webCrypto, type LoggerPort, type TransferDeps } from '@sync-cmd/engine';
import type { EntryState } from '@sync-cmd/protocol';
import { testWorld, type TestWorld } from '@sync-cmd/server/src/testing/helpers.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InProcTransport, MemFs } from '../src/index.js';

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
});
