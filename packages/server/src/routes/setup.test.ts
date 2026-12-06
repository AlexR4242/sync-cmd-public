import { describe, expect, it } from 'vitest';
import { H, fakeLookup, freshWorld, testWorld, type FreshWorld } from '../testing/helpers.js';
import type { TlsProbe } from '../setup/cert.js';

const T = (w: FreshWorld) => ({ ...H, 'x-setup-token': w.token });
/** Запрос, пришедший через Caddy: по https или по http, на нужный хост. */
const via = (proto: 'http' | 'https', host: string) => ({ 'x-forwarded-proto': proto, 'x-forwarded-for': '198.51.100.20', host });

describe('мастер установки: состояние и секрет', () => {
  it('без секрета — только «не настроен»; с секретом — всё', async () => {
    const w = await freshWorld();
    expect((await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: H })).json()).toEqual({ configured: false });
    expect((await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: { ...H, 'x-setup-token': 'aaaaaaaaaaaaaaaa' } })).json()).toEqual({ configured: false });
    const st = (await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: T(w) })).json();
    expect(st).toMatchObject({ configured: false, stage: 'domain', domain: null, publishDomain: null, publicIp: '203.0.113.5', restartPending: false });
    expect(st.version).toMatch(/^\d+\.\d+\.\d+/);
    await w.close();
  });

  it('действия мастера без секрета — 401', async () => {
    const w = await freshWorld();
    const r = await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: H, payload: { domain: 'sync.example.ru' } });
    expect(r.statusCode).toBe(401);
    expect(r.json().code).toBe('setup-token');
    await w.close();
  });

  it('секрет из не-ASCII байт — не 500, а «неверный секрет»', async () => {
    const w = await freshWorld();
    // 16 байт 0xFF: заголовок Node декодирует как latin1, получаются 16 символов U+00FF —
    // их UTF-8 представление 32 байта, длины не совпадают с сохранённым секретом.
    const bad = String.fromCharCode(0xff).repeat(16);
    const status = await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: { ...H, 'x-setup-token': bad } });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ configured: false });
    const r = await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: { ...H, 'x-setup-token': bad }, payload: { domain: 'sync.example.ru' } });
    expect(r.statusCode).toBe(401);
    expect(r.json().code).toBe('setup-token');
    await w.close();
  });
});

describe('мастер установки: адреса', () => {
  it('запись на этот сервер — адрес сохранён', async () => {
    const w = await freshWorld();
    const r = await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'https://Sync.Example.ru/' } });
    expect(r.json()).toEqual({ saved: true, restart: false, checks: [{ domain: 'sync.example.ru', ok: true, a: ['203.0.113.5'], aaaa: [], problem: null }] });
    const st = (await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: { ...T(w), ...via('http', '203.0.113.5') } })).json();
    expect(st).toMatchObject({ stage: 'certificate', domain: 'sync.example.ru', secure: false });
    expect(w.restarts()).toBe(0);
    await w.close();
  });

  it('с публикацией — сервер перезапустится, чтобы включить сайт', async () => {
    const w = await freshWorld();
    const r = (await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru', publishDomain: 'pub.example.ru' } })).json();
    expect(r.saved).toBe(true);
    expect(r.restart).toBe(true);
    expect(r.checks.map((c: { domain: string }) => c.domain)).toEqual(['sync.example.ru', 'pub.example.ru']);
    expect(w.restarts()).toBe(1);
    expect((await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: T(w) })).json()).toMatchObject({ publishDomain: 'pub.example.ru', restartPending: true });
    await w.close();
  });

  it('запись ведёт не туда — не сохранено; «всё равно продолжить» — сохранено', async () => {
    const w = await freshWorld({ lookup: fakeLookup({ 'sync.example.ru': { a: ['198.51.100.7'] } }) });
    const r = (await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru' } })).json();
    expect(r).toMatchObject({ saved: false, checks: [{ problem: 'wrong-ip', a: ['198.51.100.7'] }] });
    const forced = (await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru', force: true } })).json();
    expect(forced.saved).toBe(true);
    await w.close();
  });

  it('не адрес и одинаковые адреса', async () => {
    const w = await freshWorld();
    const bad = (await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: '203.0.113.5' } })).json();
    expect(bad).toEqual({ saved: false, restart: false, checks: [{ domain: '203.0.113.5', ok: false, a: [], aaaa: [], problem: 'invalid' }] });
    const same = (await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru', publishDomain: 'SYNC.example.ru' } })).json();
    expect(same.checks[0].problem).toBe('same');
    await w.close();
  });
});

describe('мастер установки: сертификат', () => {
  it('до адреса — нельзя; после — проверка через Caddy', async () => {
    const w = await freshWorld();
    expect((await w.app.inject({ method: 'POST', url: '/v1/setup/certificate', headers: T(w) })).statusCode).toBe(409);
    await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru' } });
    const r = (await w.app.inject({ method: 'POST', url: '/v1/setup/certificate', headers: T(w) })).json();
    expect(r).toEqual({ ok: true, checks: [{ domain: 'sync.example.ru', ok: true, problem: null, issuer: 'R11', validTo: 'Dec 25 00:00:00 2026 GMT' }] });
    await w.close();
  });

  it('Caddy не получил сертификат — причина', async () => {
    const failing: TlsProbe = async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); };
    const w = await freshWorld({ probe: failing });
    await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru' } });
    expect((await w.app.inject({ method: 'POST', url: '/v1/setup/certificate', headers: T(w) })).json()).toMatchObject({ ok: false, checks: [{ problem: 'handshake' }] });
    await w.close();
  });
});

describe('мастер установки: пароль', () => {
  it('по http и на чужой адрес — нельзя; по https на свой — администратор и сессия', async () => {
    const w = await freshWorld();
    await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru' } });
    const body = { password: 'надёжный-пароль' };
    const viaHttp = await w.app.inject({ method: 'POST', url: '/v1/setup/password', headers: { ...T(w), ...via('http', '203.0.113.5') }, payload: body });
    expect(viaHttp.statusCode).toBe(403);
    expect(viaHttp.json().code).toBe('https-required');
    const viaEvil = await w.app.inject({ method: 'POST', url: '/v1/setup/password', headers: { ...T(w), ...via('https', 'evil.example.ru') }, payload: body });
    expect(viaEvil.statusCode).toBe(403);
    expect(viaEvil.json().code).toBe('https-required');
    const st = (await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: { ...T(w), ...via('https', 'sync.example.ru') } })).json();
    expect(st).toMatchObject({ stage: 'password', secure: true });

    const r = await w.app.inject({ method: 'POST', url: '/v1/setup/password', headers: { ...T(w), ...via('https', 'sync.example.ru') }, payload: body });
    expect(r.statusCode).toBe(200);
    const { sessionToken } = r.json();
    expect((await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: { ...H, authorization: `Bearer ${sessionToken}` } })).statusCode).toBe(200);
    const login = await w.app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'надёжный-пароль' } });
    expect(login.statusCode).toBe(200);

    // Мастер закончен: его больше нет, секрет удалён.
    expect((await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: T(w) })).statusCode).toBe(404);
    expect((await w.app.inject({ method: 'POST', url: '/v1/setup/password', headers: { ...T(w), ...via('https', 'sync.example.ru') }, payload: body })).statusCode).toBe(404);
    expect((await w.db.selectFrom('server_kv').select('key').where('key', '=', 'setup.token').execute()).length).toBe(0);
    await w.close();
  });

  it('напрямую с loopback (разработка) — можно; короткий пароль — нет', async () => {
    const w = await freshWorld();
    await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru' } });
    expect((await w.app.inject({ method: 'POST', url: '/v1/setup/password', headers: T(w), payload: { password: 'short' } })).statusCode).toBe(400);
    expect((await w.app.inject({ method: 'POST', url: '/v1/setup/password', headers: T(w), payload: { password: 'длинный пароль' } })).statusCode).toBe(200);
    await w.close();
  });

  it('подделанный X-Forwarded-Proto с внешнего адреса не принимается как https', async () => {
    const w = await freshWorld();
    await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru' } });
    const spoofed = await w.app.inject({
      method: 'POST', url: '/v1/setup/password', remoteAddress: '198.51.100.20',
      headers: { ...T(w), ...via('https', 'sync.example.ru') }, payload: { password: 'надёжный-пароль' },
    });
    expect(spoofed.statusCode).toBe(403);
    expect(spoofed.json().code).toBe('https-required');
    await w.close();
  });
});

describe('сертификаты только своим адресам', () => {
  it('/tls/allow', async () => {
    const w = await freshWorld();
    const allow = async (domain: string, headers: Record<string, string> = {}) => (await w.app.inject({ method: 'GET', url: `/tls/allow?domain=${domain}`, headers })).statusCode;
    expect(await allow('sync.example.ru')).toBe(404);
    await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru', publishDomain: 'pub.example.ru' } });
    expect(await allow('sync.example.ru')).toBe(200);
    expect(await allow('SYNC.example.ru')).toBe(200);
    expect(await allow('pub.example.ru')).toBe(200);
    expect(await allow('evil.example.ru')).toBe(404);
    expect(await allow('203.0.113.5')).toBe(404);
    expect(await allow('sync.example.ru', { 'x-forwarded-for': '198.51.100.20' })).toBe(404);
    expect(await allow('sync.example.ru', { 'x-forwarded-proto': 'https' })).toBe(404);
    await w.close();
  });

  it('несохранённый домен (DNS не прошёл) не допускается в /tls/allow', async () => {
    const w = await freshWorld({ lookup: fakeLookup({ 'bad.example.ru': { a: ['198.51.100.7'] } }) });
    const r = (await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'bad.example.ru' } })).json();
    expect(r.saved).toBe(false);
    expect((await w.app.inject({ method: 'GET', url: '/tls/allow?domain=bad.example.ru' })).statusCode).toBe(404);
    await w.close();
  });

  it('PUBLISH_DOMAIN главнее старого publishDomain в базе', async () => {
    const w = await testWorld({ PUBLISH_DOMAIN: 'pub.example.com' });
    await w.db.insertInto('server_kv').values({ key: 'setup.publishDomain', value: 'old.example.ru' }).execute();
    expect((await w.app.inject({ method: 'GET', url: '/tls/allow?domain=pub.example.com' })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'GET', url: '/tls/allow?domain=old.example.ru' })).statusCode).toBe(404);
    expect((await w.app.inject({ method: 'GET', url: '/v1/setup/status', headers: H })).statusCode).toBe(404);
    await w.close();
  });
});

describe('http через Caddy', () => {
  it('до настройки — без редиректов, мастер работает по http; после — на https и на панель', async () => {
    const w = await freshWorld();
    await w.app.inject({ method: 'POST', url: '/v1/setup/domain', headers: T(w), payload: { domain: 'sync.example.ru' } });

    // До пароля мастер ещё открыт по http (его собственный fetch на /v1/setup/* иначе попал бы
    // под CORS из-за редиректа с заголовком x-setup-token) — редиректов нет вовсе, ни на свой адрес, ни на IP.
    expect((await w.app.inject({ method: 'GET', url: '/', headers: via('http', 'sync.example.ru') })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'GET', url: '/', headers: via('http', '203.0.113.5') })).statusCode).toBe(200);

    await w.app.inject({ method: 'POST', url: '/v1/setup/password', headers: T(w), payload: { password: 'длинный пароль' } });

    const own = await w.app.inject({ method: 'GET', url: '/connect?x=1', headers: via('http', 'sync.example.ru') });
    expect(own.statusCode).toBe(308);
    expect(own.headers.location).toBe('https://sync.example.ru/connect?x=1');
    const ip = await w.app.inject({ method: 'GET', url: '/', headers: via('http', '203.0.113.5') });
    expect(ip.statusCode).toBe(308);
    expect(ip.headers.location).toBe('https://sync.example.ru/');
    expect((await w.app.inject({ method: 'GET', url: '/', headers: { host: '203.0.113.5' } })).statusCode).toBe(200);
    await w.close();
  });

  it('настроенный сервер без домена мастера (сервер владельца) не делает редиректов по http', async () => {
    const w = await testWorld();
    expect((await w.app.inject({ method: 'GET', url: '/', headers: via('http', 'sync.example.com') })).statusCode).toBe(200);
    await w.close();
  });
});

describe('версия', () => {
  it('/healthz сообщает версию и статус настройки', async () => {
    const w = await freshWorld();
    const r = (await w.app.inject({ method: 'GET', url: '/healthz' })).json();
    expect(r.ok).toBe(true);
    expect(r.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(r.configured).toBe(false);
    await w.close();

    const tw = await testWorld();
    const tr = (await tw.app.inject({ method: 'GET', url: '/healthz' })).json();
    expect(tr.ok).toBe(true);
    expect(tr.configured).toBe(true);
    await tw.close();
  });
});
