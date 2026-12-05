import { describe, expect, it } from 'vitest';
import { loadConfig, parsePublishDomain } from './config.js';

describe('loadConfig', () => {
  it('умолчания', () => {
    const c = loadConfig({});
    expect(c.port).toBe(8080);
    expect(c.dataDir).toBe('./data');
    expect(c.maxDataBytes).toBe(20 * 1024 ** 3);
    expect(c.adminPassword).toBeNull();
    expect(c.publicIp).toBeNull();
    expect(c.caddyHost).toBe('caddy');
    expect(c.tlsInternal).toBe(false);
  });
  it('из окружения', () => {
    const c = loadConfig({
      PORT: '9000', DATA_DIR: '/data', MAX_DATA_GB: '5', ADMIN_PASSWORD: 'pw', LOG_LEVEL: 'debug',
      PUBLIC_IP: ' 203.0.113.5 ', PUBLIC_IP6: '2001:db8::5', CADDY_HOST: 'proxy', SYNCCMD_TLS_INTERNAL: '1',
    });
    expect(c).toEqual({
      port: 9000, dataDir: '/data', maxDataBytes: 5 * 1024 ** 3, adminPassword: 'pw', adminPasswordReset: false, logLevel: 'debug',
      publish: null, publishFromEnv: false, publicIp: '203.0.113.5', publicIp6: '2001:db8::5', caddyHost: 'proxy', tlsInternal: true,
    });
  });
});

describe('PUBLISH_DOMAIN', () => {
  it('имя хоста — сайт по https; полный адрес — как есть (локальная проверка)', () => {
    expect(parsePublishDomain('pub.example.com')).toEqual({ url: 'https://pub.example.com', host: 'pub.example.com' });
    expect(parsePublishDomain(' http://Pub.LocalTest.me:8787/ ')).toEqual({ url: 'http://pub.localtest.me:8787', host: 'pub.localtest.me' });
    expect(parsePublishDomain('')).toBeNull();
    expect(parsePublishDomain(undefined)).toBeNull();
    const c = loadConfig({ PUBLISH_DOMAIN: 'pub.example.com' });
    expect(c.publish).toEqual({ url: 'https://pub.example.com', host: 'pub.example.com' });
    expect(c.publishFromEnv).toBe(true);
  });
});
