import { describe, expect, it } from 'vitest';
import { formatPairCode, isValidPairCode, normalizePairCode, normalizeServerInput, parsePairLink, parsePairingInput, svgToDataUrl } from '../src/pairLink.js';
import { fetchServerVersion } from '../src/serverVersion.js';

describe('parsePairLink', () => {
  it('адрес и код из ссылки страницы /connect', () => {
    expect(parsePairLink({ action: 'sync-cmd', server: 'https://sync.example.ru', code: 'ABCD2345' })).toEqual({ server: 'https://sync.example.ru', code: 'ABCD2345' });
    expect(parsePairLink({ server: 'https://Sync.Example.ru/connect', code: ' abcd-2345 ' })).toEqual({ server: 'https://sync.example.ru', code: 'ABCD2345' });
  });
  it('http — только для разработки', () => {
    expect(parsePairLink({ server: 'http://localhost:8787', code: 'ABCD2345' })).toEqual({ server: 'http://localhost:8787', code: 'ABCD2345' });
    expect(parsePairLink({ server: 'http://10.0.2.2:8787', code: 'ABCD2345' })).toEqual({ server: 'http://10.0.2.2:8787', code: 'ABCD2345' });
    expect(parsePairLink({ server: 'http://sync.example.ru', code: 'ABCD2345' })).toEqual({ error: 'адрес сервера в ссылке должен начинаться с https://' });
  });
  it('мусор вместо адреса или кода', () => {
    expect(parsePairLink({ code: 'ABCD2345' })).toEqual({ error: 'в ссылке нет адреса сервера' });
    expect(parsePairLink({ server: 'javascript:alert(1)', code: 'ABCD2345' })).toEqual({ error: 'адрес сервера в ссылке должен начинаться с https://' });
    for (const code of ['', 'ABC', 'ABCD23450', 'ABCD234O', 'ABCD2341'])
      expect(parsePairLink({ server: 'https://sync.example.ru', code }), code).toEqual({ error: 'в ссылке нет кода подключения — выпустите новый в панели' });
  });
});

describe('fetchServerVersion', () => {
  const reply = (status: number, json: unknown) => (async () => ({ status, json })) as unknown as Parameters<typeof fetchServerVersion>[1];
  it('версия из /healthz', async () => {
    let seenUrl = '';
    const spy = (async (p: { url: string }) => { seenUrl = p.url; return { status: 200, json: { ok: true, version: '0.6.0' } }; }) as unknown as Parameters<typeof fetchServerVersion>[1];
    expect(await fetchServerVersion('https://sync.example.ru', spy)).toBe('0.6.0');
    expect(seenUrl).toBe('https://sync.example.ru/healthz');
  });
  it('старый сервер, пустая версия, ошибка, нет связи — null', async () => {
    expect(await fetchServerVersion('https://sync.example.ru', reply(200, { ok: true }))).toBeNull();
    expect(await fetchServerVersion('https://sync.example.ru', reply(200, { ok: true, version: '' }))).toBeNull();
    expect(await fetchServerVersion('https://sync.example.ru', reply(502, null))).toBeNull();
    expect(await fetchServerVersion('https://sync.example.ru', (async () => { throw new Error('offline'); }) as unknown as Parameters<typeof fetchServerVersion>[1])).toBeNull();
  });
});

describe('normalizeServerInput / parsePairingInput', () => {
  it('нормализует домен без протокола и обрезает путь', () => {
    expect(normalizeServerInput('sync.example.com/connect')).toEqual({ server: 'https://sync.example.com' });
    expect(normalizeServerInput('https://Sync.Example.com:8443/')).toEqual({ server: 'https://sync.example.com:8443' });
    expect(normalizeServerInput('localhost:8787')).toEqual({ server: 'http://localhost:8787' });
    expect(normalizeServerInput('')).toEqual({ error: 'empty' });
    expect(normalizeServerInput('http://sync.example.com')).toEqual({ error: 'insecure-protocol' });
  });

  it('нормализует и валидирует 8-значный код подключения', () => {
    expect(normalizePairCode(' abcd-2345 ')).toBe('ABCD2345');
    expect(isValidPairCode('abcd 2345')).toBe(true);
    expect(isValidPairCode('ABCD234O')).toBe(false);
  });

  it('распознаёт вставленную целиком ссылку obsidian:// или https://…?code=…', () => {
    expect(parsePairingInput('obsidian://sync-cmd?server=https://sync.example.ru&code=abcd-2345')).toEqual({
      server: 'https://sync.example.ru',
      code: 'ABCD2345',
    });
    expect(parsePairingInput('https://sync.example.ru/connect?code=ABCD2345')).toEqual({
      server: 'https://sync.example.ru',
      code: 'ABCD2345',
    });
    expect(parsePairingInput('https://sync.example.ru')).toBeNull();
  });

  it('форматирует код подключения и безопасно кодирует SVG в data URL', () => {
    expect(formatPairCode('abcd2345')).toBe('ABCD-2345');
    expect(formatPairCode('ABCD-2345')).toBe('ABCD-2345');

    const url = svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg" width="10"><rect/></svg>');
    expect(url).toMatch(/^data:image\/svg\+xml;base64,/);
    const decoded = Buffer.from(url!.split(',')[1]!, 'base64').toString('utf8');
    expect(decoded).toContain('<svg');
    expect(svgToDataUrl('<script>alert(1)</script>')).toBeNull();
  });
});
