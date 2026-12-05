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
