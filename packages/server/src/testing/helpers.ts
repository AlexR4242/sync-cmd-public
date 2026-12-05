import { createHmac } from 'node:crypto';
import { PROTOCOL_HEADER } from '@sync-cmd/protocol';
import type { Kysely } from 'kysely';
import { buildApp, ensureAdmin, type App } from '../app.js';
import { loadConfig } from '../config.js';
import { migrate } from '../db/migrations.js';
import { openDb } from '../db/open.js';
import type { Schema } from '../db/schema.js';
import { EventHub } from '../hub.js';
import type { TlsProbe } from '../setup/cert.js';
import type { DnsLookup } from '../setup/dns.js';
import { ensureSetupToken } from '../setup/settings.js';
import { MemChunkStore } from '../storage/memChunkStore.js';

export const H = { [PROTOCOL_HEADER]: '1' };

export interface TestWorld {
  app: App;
  db: Kysely<Schema>;
  store: MemChunkStore;
  hub: EventHub;
  now: () => number;
  tick: (ms: number) => void;
  session: Record<string, string>;
  vaultId: string;
  /** зарегистрировать устройство и вернуть заголовки с его токеном */
  pairDevice: (name: string, platform?: string) => Promise<{ headers: Record<string, string>; deviceId: string; token: string }>;
  /** ещё один vault того же администратора с одним подключённым устройством */
  createVault: (name: string) => Promise<{ vaultId: string; token: string; deviceId: string }>;
  close: () => Promise<void>;
}

export async function testWorld(env: Record<string, string> = {}, opts: { e2ee?: boolean } = {}): Promise<TestWorld> {
  let now = 1_700_000_000_000;
  const db = openDb(':memory:');
  await migrate(db);
  const config = loadConfig({ ADMIN_PASSWORD: 'secret', LOG_LEVEL: 'silent', ...env });
  await ensureAdmin(db, config);
  const store = new MemChunkStore();
  const hub = new EventHub();
  // Тесты не должны зависеть от того, сколько места осталось на диске машины разработчика или CI.
  const diskProbe = async () => ({ free: 100 * 1024 ** 3, total: 200 * 1024 ** 3 });
  const app = await buildApp({ db, config, store, hub, clock: () => now, diskProbe });

  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' } });
  const session = { ...H, authorization: `Bearer ${login.json().sessionToken}` };
  const vaultBody = opts.e2ee
    ? { name: 'test', e2ee: true, kdfSalt: 'c2FsdA', kdfParams: { kdf: 'pbkdf2', iterations: 1000 }, keyCheck: 'Y2hlY2s' }
    : { name: 'test', e2ee: false };
  const vault = await app.inject({ method: 'POST', url: '/v1/vaults', headers: session, payload: vaultBody });
  const vaultId = vault.json().id as string;

  return {
    app, db, store, hub, session, vaultId,
    now: () => now,
    tick: (ms) => { now += ms; },
    async pairDevice(name, platform = 'windows') {
      const p = await app.inject({ method: 'POST', url: `/v1/vaults/${vaultId}/pairing`, headers: session });
      const r = await app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code: p.json().code, deviceName: name, platform } });
      const token = r.json().deviceToken as string;
      return { headers: { ...H, authorization: `Bearer ${token}` }, deviceId: r.json().deviceId as string, token };
    },
    async createVault(name) {
      const v = await app.inject({ method: 'POST', url: '/v1/vaults', headers: session, payload: { name, e2ee: false } });
      const id = v.json().id as string;
      const p = await app.inject({ method: 'POST', url: `/v1/vaults/${id}/pairing`, headers: session });
      const r = await app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code: p.json().code, deviceName: `${name}-dev`, platform: 'windows' } });
      return { vaultId: id, token: r.json().deviceToken as string, deviceId: r.json().deviceId as string };
    },
    async close() { await app.close(); await db.destroy(); },
  };
}

/** HMAC-SHA256 с нулевым ключом — то, что клиент считает при выключенном E2EE. */
export function zeroHash(data: Uint8Array | string): string {
  return createHmac('sha256', Buffer.alloc(32)).update(data).digest('hex');
}

/** Залить файлы от имени устройства одним коммитом (put); prev — seq уже существующих путей. Возвращает seq путей. */
export async function putFiles(w: TestWorld, headers: Record<string, string>, files: Record<string, string>, prev: Record<string, number> = {}): Promise<Record<string, number>> {
  const base = `/v1/vaults/${w.vaultId}`;
  const ops: unknown[] = [];
  for (const [path, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const h = zeroHash(body);
    await w.app.inject({ method: 'PUT', url: `${base}/chunks/${h}`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: body });
    await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers, payload: { hash: h, size: body.length, chunks: [h] } });
    ops.push({ op: 'put', path, kind: 'file', hash: h, size: body.length, mtime: 1, prevSeq: prev[path] ?? null });
  }
  const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers, payload: { baseSeq: 0, ops } });
  if (r.statusCode !== 200) throw new Error(`commit failed: ${r.body}`);
  return Object.fromEntries((r.json().results as { path: string; seq: number }[]).map((x) => [x.path, x.seq]));
}

/** Подменный DNS: записи по имени; fail — серверы имён не отвечают. */
export function fakeLookup(records: Record<string, { a?: string[]; aaaa?: string[] }>, fail = false): DnsLookup {
  const get = (k: 'a' | 'aaaa') => async (d: string): Promise<string[]> => {
    if (fail) throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
    return records[d]?.[k] ?? [];
  };
  return { a: get('a'), aaaa: get('aaaa') };
}

/** Caddy, который на любое имя отдаёт доверенный сертификат на это имя. */
export const okProbe: TlsProbe = async ({ servername }) => ({ authorized: true, subjectAltName: `DNS:${servername}`, issuer: 'R11', validTo: 'Dec 25 00:00:00 2026 GMT' });

export interface FreshWorld {
  app: App;
  db: Kysely<Schema>;
  /** секрет настройки, как его печатает сервер при старте */
  token: string;
  restarts: () => number;
  close: () => Promise<void>;
}

/** Только что установленный сервер: администратора нет, ждёт мастера (IP сервера — 203.0.113.5). */
export async function freshWorld(opts: { env?: Record<string, string>; lookup?: DnsLookup; probe?: TlsProbe } = {}): Promise<FreshWorld> {
  const db = openDb(':memory:');
  await migrate(db);
  const config = loadConfig({ LOG_LEVEL: 'silent', PUBLIC_IP: '203.0.113.5', ...opts.env });
  const token = (await ensureSetupToken(db))!;
  let restarts = 0;
  const app = await buildApp({
    db, config, store: new MemChunkStore(), hub: new EventHub(), clock: () => 1_700_000_000_000,
    lookup: opts.lookup ?? fakeLookup({ 'sync.example.ru': { a: ['203.0.113.5'] }, 'pub.example.ru': { a: ['203.0.113.5'] } }),
    probe: opts.probe ?? okProbe,
    requestRestart: () => { restarts++; },
  });
  return { app, db, token, restarts: () => restarts, close: async () => { await app.close(); await db.destroy(); } };
}
