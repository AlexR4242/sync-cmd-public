/**
 * Сквозная проверка против живого сервера: два движка на виртуальных ФС (Windows и Android)
 * через настоящие HTTPS и WebSocket. Создаёт vault «e2e <дата>» и два устройства.
 *
 *   SYNCCMD_URL=https://sync.example.com SYNCCMD_ADMIN_PASSWORD=… npx tsx packages/testkit/tools/e2e-live.ts
 */
import assert from 'node:assert/strict';
import { CHUNK_SIZE, DEFAULT_EXCLUDES, Rules, SyncRunner, webCrypto, type EngineConfig, type LoggerPort } from '@sync-cmd/engine';
import { PROTOCOL_HEADER, WS_SUBPROTOCOL, type PairRes, type ServerEvent } from '@sync-cmd/protocol';
import WebSocket from 'ws';
import { MemFs } from '../src/memfs.js';
import { MemState } from '../src/memstate.js';
import { nodeTransport } from '@sync-cmd/cli/src/adapters/nodeTransport.js';

const URL_ = process.env.SYNCCMD_URL;
if (!URL_) { console.error('SYNCCMD_URL не задан'); process.exit(2); }
const PASSWORD = process.env.SYNCCMD_ADMIN_PASSWORD;
if (!PASSWORD) { console.error('SYNCCMD_ADMIN_PASSWORD не задан'); process.exit(2); }

const log: LoggerPort = { debug() {}, info: (m, d) => console.log('  [i]', m, d ? JSON.stringify(d) : ''), warn: (m, d) => console.log('  [w]', m, d ? JSON.stringify(d) : ''), error: (m, d) => console.log('  [e]', m, d ? JSON.stringify(d) : '') };
const H = { [PROTOCOL_HEADER]: '1' };

async function admin<T>(method: string, path: string, token: string | null, body?: unknown): Promise<T> {
  const headers = { ...H, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(new URL(path, URL_), { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}

interface Dev { name: string; fs: MemFs; runner: SyncRunner; conflicts: string[]; token: string; deviceId: string; sync(): Promise<void> }

async function device(name: string, platform: 'windows' | 'android', vaultId: string, session: string): Promise<Dev> {
  const { code } = await admin<{ code: string }>('POST', `/v1/vaults/${vaultId}/pairing`, session);
  const pair = await admin<PairRes>('POST', '/v1/pair', null, { code, deviceName: name, platform });
  const fs = new MemFs(platform === 'windows' ? { caseSensitive: false, storeNormalization: 'NFC', windowsNames: true } : { caseSensitive: true, storeNormalization: 'NFC' });
  const cfg: EngineConfig = { deviceId: pair.deviceId, deviceName: name, vaultId, chunkSize: CHUNK_SIZE, parallelism: 3, maxFileBytes: null, debounceMs: 0, maxBatchDelayMs: 0, rescanIntervalMs: null, textMergeMaxBytes: 2 * 1024 * 1024, baseCacheMaxBytes: 1024 * 1024 };
  const conflicts: string[] = [];
  const runner = new SyncRunner(
    { fs, state: new MemState(), transport: nodeTransport(URL_, vaultId, () => pair.deviceToken, log), crypto: webCrypto, clock: { now: () => Date.now() }, log },
    cfg, new Rules({ excludes: DEFAULT_EXCLUDES, syncObsidianDir: true, maxFileBytes: null }),
    { onStatus: () => {}, onConflict: (c) => conflicts.push(c.copyPath) },
    { manual: true },
  );
  await runner.start();
  return { name, fs, runner, conflicts, token: pair.deviceToken, deviceId: pair.deviceId, async sync() { for (let i = 0; i < 10; i++) { await runner.runOnce(); if (runner.status().pending === 0) return; } throw new Error(`${name}: не стабилизировался`); } };
}

const read = (d: Dev, p: string): string | null => { const b = d.fs.snapshotAll().get(p); return b ? new TextDecoder().decode(b) : null; };
const files = (d: Dev): string[] => [...d.fs.snapshotAll().keys()].sort();

async function main(): Promise<void> {
  console.log(`→ ${URL_}`);
  const { sessionToken } = await admin<{ sessionToken: string }>('POST', '/v1/auth/login', null, { login: 'admin', password: PASSWORD });
  const vault = await admin<{ id: string }>('POST', '/v1/vaults', sessionToken, { name: `e2e ${new Date().toISOString().slice(0, 16)}`, e2ee: false });
  console.log(`  vault ${vault.id}`);
  const A = await device('e2e-Windows', 'windows', vault.id, sessionToken);
  const B = await device('e2e-Android', 'android', vault.id, sessionToken);
  const t0 = Date.now();

  console.log('1. создание и доставка');
  A.fs.userWrite('Заметки/первая.md', '# Привет'); A.runner.markDirty('Заметки/первая.md');
  await A.sync(); await B.sync();
  assert.equal(read(B, 'Заметки/первая.md'), '# Привет');

  console.log('2. WebSocket-уведомление');
  // Правка на A → B получает событие через свой EventStream (runner подписан) → в ручном режиме это pending > 0.
  A.fs.userWrite('Заметки/первая.md', '# Привет, мир'); A.runner.markDirty('Заметки/первая.md');
  await A.sync();
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(B.runner.status().pending > 0, 'B не получил уведомление по WebSocket');
  await B.sync();
  assert.equal(read(B, 'Заметки/первая.md'), '# Привет, мир');

  console.log('3. переименование папки');
  for (const i of [1, 2, 3]) { A.fs.userWrite(`d/${i}.md`, `файл ${i}`); A.runner.markDirty(`d/${i}.md`); }
  await A.sync(); await B.sync();
  A.fs.userRename('d', 'e'); A.runner.markDirty('d'); A.runner.markDirty('e');
  await A.sync(); await B.sync();
  assert.deepEqual(files(B).filter((f) => f.startsWith('e/')), ['e/1.md', 'e/2.md', 'e/3.md']);

  console.log('4. вложение 10 МиБ кусками через прокси');
  const big = new Uint8Array(10 * 1024 * 1024); for (let i = 0; i < big.length; i += 4093) big[i] = i & 0xff;
  A.fs.userWrite('big.bin', big); A.runner.markDirty('big.bin');
  await A.sync(); await B.sync();
  assert.ok(Buffer.from(B.fs.snapshotAll().get('big.bin')!).equals(Buffer.from(big)));

  console.log('5. автослияние «Покупки»');
  const base = '# Покупки\n- молоко\n- хлеб\n';
  A.fs.userWrite('Покупки.md', base); A.runner.markDirty('Покупки.md');
  await A.sync(); await B.sync();
  A.fs.userWrite('Покупки.md', base + '- сыр\n'); A.runner.markDirty('Покупки.md');
  B.fs.userWrite('Покупки.md', '# Покупки\n- молоко\n- яблоки\n- хлеб\n'); B.runner.markDirty('Покупки.md');
  await A.sync(); await B.sync(); await A.sync();
  assert.equal(read(A, 'Покупки.md'), '# Покупки\n- молоко\n- яблоки\n- хлеб\n- сыр\n');
  assert.equal(read(B, 'Покупки.md'), read(A, 'Покупки.md'));
  assert.equal(B.conflicts.length, 0);

  console.log('6. conflict-копия');
  A.fs.userWrite('Покупки.md', read(A, 'Покупки.md')!.replace('хлеб', 'хлеб чёрный')); A.runner.markDirty('Покупки.md');
  B.fs.userWrite('Покупки.md', read(B, 'Покупки.md')!.replace('хлеб', 'хлеб белый')); B.runner.markDirty('Покупки.md');
  await A.sync(); await B.sync(); await A.sync();
  assert.equal(B.conflicts.length, 1);
  assert.ok(read(A, B.conflicts[0]!)?.includes('хлеб белый'));

  console.log('7. коллизия регистра с Android');
  B.fs.userWrite('заметки/первая.md', 'другой регистр'); B.runner.markDirty('заметки/первая.md');
  await B.sync(); await A.sync(); await B.sync();
  assert.deepEqual(files(A), files(B));

  console.log('8. комната живого редактирования по WebSocket');
  {
    // Два «редактора» по одному пути: второй получает журнал первого, обновление ретранслируется.
    const open = async (token: string): Promise<{ ws: WebSocket; next: () => Promise<ServerEvent> }> => {
      const ws = new WebSocket(URL_.replace(/^http/, 'ws') + `/v1/vaults/${vault.id}/events`, [WS_SUBPROTOCOL]);
      await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
      const got: ServerEvent[] = []; const waiters: ((e: ServerEvent) => void)[] = [];
      ws.on('message', (d) => { const e = JSON.parse(d.toString()) as ServerEvent; if (e.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; } got.push(e); waiters.shift()?.(e); });
      const next = () => (got.length ? Promise.resolve(got.shift()!) : new Promise<ServerEvent>((r) => waiters.push((e) => { got.shift(); r(e); })));
      ws.send(JSON.stringify({ type: 'auth', token }));
      assert.equal((await next()).type, 'changed');
      return { ws, next };
    };
    const a = await open(A.token); const b = await open(B.token);
    a.ws.send(JSON.stringify({ type: 'live:join', path: 'live.md' }));
    assert.deepEqual(await a.next(), { type: 'live:peers', path: 'live.md', peers: [], updates: [], init: true });
    a.ws.send(JSON.stringify({ type: 'live:update', path: 'live.md', data: 'AQID' }));
    await new Promise((r) => setTimeout(r, 500)); // разные сокеты: порядок доставки update и join не гарантирован
    b.ws.send(JSON.stringify({ type: 'live:join', path: 'live.md' }));
    const peers = await b.next() as { type: string; updates: string[]; peers: { name: string }[] };
    assert.equal(peers.type, 'live:peers'); assert.deepEqual(peers.updates, ['AQID']); assert.equal(peers.peers[0]?.name, 'e2e-Windows');
    assert.equal((await a.next()).type, 'live:joined');
    b.ws.send(JSON.stringify({ type: 'live:update', path: 'live.md', data: 'BAUG' }));
    assert.deepEqual(await a.next(), { type: 'live:update', path: 'live.md', from: B.deviceId, data: 'BAUG' });
    b.ws.close();
    assert.deepEqual(await a.next(), { type: 'live:left', path: 'live.md', id: B.deviceId });
    a.ws.close();
  }

  console.log('9. сходимость');
  assert.deepEqual(files(A), files(B));
  for (const f of files(A)) assert.ok(Buffer.from(A.fs.snapshotAll().get(f)!).equals(Buffer.from(B.fs.snapshotAll().get(f)!)), f);
  console.log(`OK за ${((Date.now() - t0) / 1000).toFixed(1)} с; файлов: ${files(A).length}`);
  await A.runner.stop(); await B.runner.stop();
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); });
