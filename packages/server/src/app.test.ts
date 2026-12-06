import { PROTOCOL_HEADER } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, ensureAdmin, type App } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrations.js';
import { openDb } from './db/open.js';
import { EventHub } from './hub.js';
import { MemChunkStore } from './storage/memChunkStore.js';

const H = { [PROTOCOL_HEADER]: '1' };
let now = 1_700_000_000_000;

async function makeApp(): Promise<App> {
  const db = openDb(':memory:');
  await migrate(db);
  const config = loadConfig({ ADMIN_PASSWORD: 'secret', LOG_LEVEL: 'silent' });
  await ensureAdmin(db, config);
  return buildApp({ db, config, store: new MemChunkStore(), hub: new EventHub(), clock: () => now });
}

describe('протокол', () => {
  let app: App;
  beforeAll(async () => { app = await makeApp(); });
  afterAll(() => app.close());

  it('без X-Protocol-Version → 426', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { login: 'admin', password: 'secret' } });
    expect(r.statusCode).toBe(426);
  });
  it('с версией 2 → 426', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: { [PROTOCOL_HEADER]: '2' }, payload: { login: 'admin', password: 'secret' } });
    expect(r.statusCode).toBe(426);
  });
  it('healthz без заголовка', async () => {
    const r = await app.inject({ method: 'GET', url: '/healthz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, version: expect.stringMatching(/^\d+\.\d+\.\d+/), configured: true });
  });
});

describe('логин', () => {
  let app: App;
  beforeAll(async () => { app = await makeApp(); });
  afterAll(() => app.close());

  it('верный пароль → сессия', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.json().expiresAt).toBe(now + 7 * 24 * 3600 * 1000);
  });
  it('неверный пароль → 401', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'nope' } });
    expect(r.statusCode).toBe(401);
  });
  it('после 5 неудач → 429 даже с верным паролем, после паузы снова можно', async () => {
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'x' }, remoteAddress: '10.0.0.9' });
    }
    const blocked = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' }, remoteAddress: '10.0.0.9' });
    expect(blocked.statusCode).toBe(429);
    now += 5000;
    const ok = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' }, remoteAddress: '10.0.0.9' });
    expect(ok.statusCode).toBe(200);
  });
  it('невалидное тело → 400', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe('bad-request');
  });
});

describe('смена пароля панели', () => {
  let app: App;
  beforeAll(async () => { app = await makeApp(); });
  afterAll(() => app.close());
  const change = (current: string, next: string, remoteAddress = '10.0.0.5') =>
    app.inject({ method: 'POST', url: '/v1/auth/password', headers: H, payload: { login: 'admin', current, next }, remoteAddress });

  it('нужен текущий пароль; новый короче 8 символов не принимается', async () => {
    expect((await change('nope', 'new-password-1')).statusCode).toBe(401);
    expect((await change('secret', 'short')).statusCode).toBe(400);
  });

  it('смена: старые сессии закрываются, старый пароль не подходит, новый подходит', async () => {
    const old = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' } });
    const oldSession = { ...H, authorization: `Bearer ${old.json().sessionToken}` };
    expect((await app.inject({ method: 'GET', url: '/v1/vaults', headers: oldSession })).statusCode).toBe(200);
    const r = await change('secret', 'new-password-1');
    expect(r.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/v1/vaults', headers: oldSession })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'new-password-1' } })).statusCode).toBe(200);
  });

  it('перебор текущего пароля ограничен так же, как логин', async () => {
    for (let i = 0; i < 5; i++) await change('x', 'another-password', '10.0.0.7');
    expect((await change('new-password-1', 'another-password', '10.0.0.7')).statusCode).toBe(429);
  });

  it('ADMIN_PASSWORD_RESET=1 при старте сбрасывает пароль на ADMIN_PASSWORD (забыли пароль)', async () => {
    const db2 = openDb(':memory:');
    await migrate(db2);
    const cfg1 = loadConfig({ ADMIN_PASSWORD: 'first', LOG_LEVEL: 'silent' });
    await ensureAdmin(db2, cfg1);
    await ensureAdmin(db2, loadConfig({ ADMIN_PASSWORD: 'ignored', LOG_LEVEL: 'silent' })); // без флага env не трогает базу
    await ensureAdmin(db2, loadConfig({ ADMIN_PASSWORD: 'reset-to-this', ADMIN_PASSWORD_RESET: '1', LOG_LEVEL: 'silent' }));
    const app2 = await buildApp({ db: db2, config: cfg1, store: new MemChunkStore(), hub: new EventHub() });
    expect((await app2.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'first' } })).statusCode).toBe(401);
    expect((await app2.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'reset-to-this' } })).statusCode).toBe(200);
    await app2.close();
    await db2.destroy();
  });
});

describe('vault, устройства, подключение', () => {
  let app: App;
  let session: Record<string, string>;
  let vaultId: string;

  beforeAll(async () => {
    app = await makeApp();
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' } });
    session = { ...H, authorization: `Bearer ${r.json().sessionToken}` };
  });
  afterAll(() => app.close());

  it('создание и список vault', async () => {
    const c = await app.inject({ method: 'POST', url: '/v1/vaults', headers: session, payload: { name: 'Заметки', e2ee: false } });
    expect(c.statusCode).toBe(201);
    vaultId = c.json().id;
    expect(c.json()).toMatchObject({ name: 'Заметки', e2ee: false, headSeq: 0 });
    const l = await app.inject({ method: 'GET', url: '/v1/vaults', headers: session });
    expect(l.json()).toHaveLength(1);
  });

  it('без сессии → 401', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/vaults', headers: H });
    expect(r.statusCode).toBe(401);
  });

  let deviceToken: string;
  let deviceId: string;

  it('код подключения → device-токен', async () => {
    const p = await app.inject({ method: 'POST', url: `/v1/vaults/${vaultId}/pairing`, headers: session });
    expect(p.statusCode).toBe(201);
    const { code, expiresAt } = p.json();
    expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    expect(expiresAt).toBe(now + 10 * 60 * 1000);

    const pair = await app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code, deviceName: 'Ноутбук', platform: 'windows' } });
    expect(pair.statusCode).toBe(201);
    deviceToken = pair.json().deviceToken;
    deviceId = pair.json().deviceId;
    expect(pair.json().vaultId).toBe(vaultId);
    expect(pair.json().vault.name).toBe('Заметки');

    const again = await app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code, deviceName: 'Ещё', platform: 'android' } });
    expect(again.statusCode).toBe(410);
  });

  it('просроченный код → 410', async () => {
    const p = await app.inject({ method: 'POST', url: `/v1/vaults/${vaultId}/pairing`, headers: session });
    now += 11 * 60 * 1000;
    const pair = await app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code: p.json().code, deviceName: 'X', platform: 'macos' } });
    expect(pair.statusCode).toBe(410);
  });

  it('device-токен открывает свой vault и не открывает чужой', async () => {
    const dev = { ...H, authorization: `Bearer ${deviceToken}` };
    const ok = await app.inject({ method: 'GET', url: `/v1/vaults/${vaultId}`, headers: dev });
    expect(ok.statusCode).toBe(200);
    const other = await app.inject({ method: 'POST', url: '/v1/vaults', headers: session, payload: { name: 'Другой', e2ee: false } });
    const denied = await app.inject({ method: 'GET', url: `/v1/vaults/${other.json().id}`, headers: dev });
    expect(denied.statusCode).toBe(403);
  });

  it('список устройств показывает last_seen и отзыв закрывает доступ', async () => {
    const list = await app.inject({ method: 'GET', url: `/v1/vaults/${vaultId}/devices`, headers: session });
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0]).toMatchObject({ id: deviceId, name: 'Ноутбук', platform: 'windows', revoked: false });
    expect(list.json()[0].lastSeenAt).toBe(now);

    // Устройство того же vault видит список (имена соседей в истории), чужого — нет.
    const dev = { ...H, authorization: `Bearer ${deviceToken}` };
    const byDevice = await app.inject({ method: 'GET', url: `/v1/vaults/${vaultId}/devices`, headers: dev });
    expect(byDevice.statusCode).toBe(200);
    expect(byDevice.json()[0].name).toBe('Ноутбук');
    const other = await app.inject({ method: 'POST', url: '/v1/vaults', headers: session, payload: { name: 'Ещё один', e2ee: false } });
    expect((await app.inject({ method: 'GET', url: `/v1/vaults/${other.json().id}/devices`, headers: dev })).statusCode).toBe(403);

    const del = await app.inject({ method: 'DELETE', url: `/v1/vaults/${vaultId}/devices/${deviceId}`, headers: session });
    expect(del.statusCode).toBe(204);
    const r = await app.inject({ method: 'GET', url: `/v1/vaults/${vaultId}`, headers: { ...H, authorization: `Bearer ${deviceToken}` } });
    expect(r.statusCode).toBe(401);
  });
});
