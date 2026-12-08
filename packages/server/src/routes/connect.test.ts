import { describe, expect, it } from 'vitest';
import { H, testWorld } from '../testing/helpers.js';
import { qrOrigin } from './static.js';

describe('страница подключения', () => {
  it('/connect открывается без входа, скрипт рядом', async () => {
    const w = await testWorld();
    const page = await w.app.inject({ method: 'GET', url: '/connect' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('Открыть в Obsidian');
    expect(page.body).toContain('AlexR4242/sync-cmd-public');
    const js = await w.app.inject({ method: 'GET', url: '/connect/connect.js' });
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain('obsidian://sync-cmd?server=');
    await w.close();
  });

  it('на адресе сайта публикаций её нет', async () => {
    const w = await testWorld({ PUBLISH_DOMAIN: 'pub.example.com' });
    expect((await w.app.inject({ method: 'GET', url: '/connect', headers: { host: 'pub.example.com' } })).statusCode).toBe(404);
    await w.close();
  });

  it('адрес в QR: из мастера, иначе — как пришёл запрос', () => {
    expect(qrOrigin('sync.example.ru', { host: '203.0.113.5' }, 'http')).toBe('https://sync.example.ru');
    expect(qrOrigin(null, { host: 'sync.example.com', 'x-forwarded-proto': 'https' }, 'http')).toBe('https://sync.example.com');
    expect(qrOrigin(null, { host: 'localhost:8080' }, 'http')).toBe('http://localhost:8080');
  });
});

describe('список хранилищ', () => {
  it('число подключённых устройств — для «Как начать»', async () => {
    const w = await testWorld();
    const count = async () => (await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: w.session })).json()[0].deviceCount;
    expect(await count()).toBe(0);
    const { deviceId } = await w.pairDevice('Ноутбук');
    await w.pairDevice('Телефон', 'android');
    expect(await count()).toBe(2);
    await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${w.vaultId}/devices/${deviceId}`, headers: w.session });
    expect(await count()).toBe(1);
    expect((await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: H })).statusCode).toBe(401);
    await w.close();
  });
});

describe('выпуск кода с устройства и одиночный /auth/logout', () => {
  it('POST /v1/auth/logout закрывает только текущую сессию, не затрагивая остальные', async () => {
    const w = await testWorld();
    try {
      const login2 = await w.app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' } });
      const s2 = { ...H, authorization: `Bearer ${login2.json().sessionToken as string}` };

      const out = await w.app.inject({ method: 'POST', url: '/v1/auth/logout', headers: s2 });
      expect(out.statusCode).toBe(204);
      expect((await w.app.inject({ method: 'GET', url: '/v1/auth/me', headers: s2 })).statusCode).toBe(401);
      expect((await w.app.inject({ method: 'GET', url: '/v1/auth/me', headers: w.session })).statusCode).toBe(200);
    } finally {
      await w.close();
    }
  });

  it('write-устройство выпускает код и QR, read-устройство получает 403, срабатывает rate-limit и аудит', async () => {
    const w = await testWorld();
    try {
      const pc = await w.pairDevice('Ноутбук', 'windows');
      const otherVault = await w.createVault('Second');

      // Выпуск кода с write-устройства (role: read) и получение QR
      const p1 = await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: pc.headers, payload: { role: 'read' } });
      expect(p1.statusCode).toBe(201);
      const code1 = p1.json().code as string;

      const qr = await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/pairing/${code1}/qr.svg`, headers: pc.headers });
      expect(qr.statusCode).toBe(200);
      expect(qr.headers['content-type']).toContain('image/svg+xml');
      expect(qr.body).toContain('<svg');

      // Новое устройство привязывается по коду, выданному с устройства, с ролью read
      const pairedRead = await w.app.inject({
        method: 'POST',
        url: '/v1/pair',
        headers: H,
        payload: { code: code1, deviceName: 'ReaderPhone', platform: 'android' },
      });
      expect(pairedRead.statusCode).toBe(201);
      expect(pairedRead.json().vault.role).toBe('read');
      const readHeaders = { ...H, authorization: `Bearer ${pairedRead.json().deviceToken as string}` };

      // read-устройство не может выпускать коды и запрашивать QR
      expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: readHeaders, payload: {} })).statusCode).toBe(403);
      expect((await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/pairing/${code1}/qr.svg`, headers: readHeaders })).statusCode).toBe(403);

      // Устройство чужого хранилища не может выпустить код для чужого vault
      const otherDevHeaders = { ...H, authorization: `Bearer ${otherVault.token}` };
      expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: otherDevHeaders, payload: {} })).statusCode).toBe(403);

      // Rate-limit: 1 уже выпущен, ещё 4 проходят, 6-й → 429
      for (let i = 0; i < 4; i++) {
        const ok = await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: pc.headers, payload: {} });
        expect(ok.statusCode).toBe(201);
      }
      const limited = await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: pc.headers, payload: {} });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();

      // Через 10 минут квота сбрасывается
      w.tick(10 * 60 * 1000 + 1);
      expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: pc.headers, payload: {} })).statusCode).toBe(201);

      // В журнале аудита есть pairing_created с актором device:Ноутбук (и read, и write)
      const audit = await w.app.inject({ method: 'GET', url: '/v1/audit?limit=20', headers: w.session });
      const pairingEvents = (audit.json().entries as { event: string; actor: string; detail: string | null }[]).filter((e) => e.event === 'pairing_created');
      expect(pairingEvents.some((e) => e.actor === 'device:Ноутбук' && e.detail === 'read')).toBe(true);
      expect(pairingEvents.some((e) => e.actor === 'device:Ноутбук' && e.detail === 'write')).toBe(true);

      // Отозванное устройство получает 401
      await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${w.vaultId}/devices/${pc.deviceId}`, headers: w.session });
      expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: pc.headers, payload: {} })).statusCode).toBe(401);
    } finally {
      await w.close();
    }
  });

  it('администратор меняет роль устройства: read сразу становится write и может писать', async () => {
    const w = await testWorld();
    try {
      const base = `/v1/vaults/${w.vaultId}`;
      const pairingRead = await w.app.inject({ method: 'POST', url: `${base}/pairing`, headers: w.session, payload: { role: 'read' } });
      const paired = await w.app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code: pairingRead.json().code, deviceName: 'Phone', platform: 'android' } });
      const deviceId = paired.json().deviceId as string;
      const readHeaders = { ...H, authorization: `Bearer ${paired.json().deviceToken as string}` };
      const dirOp = { op: 'put', path: 'Docs', kind: 'dir', hash: null, size: 0, mtime: 1, prevSeq: null };

      expect((await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: readHeaders, payload: { baseSeq: 0, ops: [dirOp] } })).statusCode).toBe(403);
      expect((await w.app.inject({ method: 'PATCH', url: `${base}/devices/${deviceId}`, headers: readHeaders, payload: { role: 'write' } })).statusCode).toBe(401);

      const patch = await w.app.inject({ method: 'PATCH', url: `${base}/devices/${deviceId}`, headers: w.session, payload: { role: 'write' } });
      expect(patch.statusCode).toBe(204);

      const devices = await w.app.inject({ method: 'GET', url: `${base}/devices`, headers: w.session });
      expect((devices.json() as { id: string; role: string }[]).find((d) => d.id === deviceId)?.role).toBe('write');

      const commit = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: readHeaders, payload: { baseSeq: 0, ops: [dirOp] } });
      expect(commit.statusCode).toBe(200);
      expect(commit.json().results[0].seq).toBeGreaterThan(0);

      const audit = await w.app.inject({ method: 'GET', url: '/v1/audit?limit=20', headers: w.session });
      expect((audit.json().entries as { event: string; detail: string | null }[]).some((e) => e.event === 'device_role_changed' && e.detail === 'Phone: read -> write')).toBe(true);
    } finally {
      await w.close();
    }
  });
});
