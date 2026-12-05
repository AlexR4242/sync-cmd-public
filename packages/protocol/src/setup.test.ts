import { describe, expect, it } from 'vitest';
import { certAdvice, dnsAdvice, normalizeDomain, recordName, type DnsCheck } from './setup.js';

describe('normalizeDomain', () => {
  it('очищает то, что обычно вставляют', () => {
    expect(normalizeDomain('sync.example.ru')).toBe('sync.example.ru');
    expect(normalizeDomain('  https://Sync.Example.RU/  ')).toBe('sync.example.ru');
    expect(normalizeDomain('http://sync.example.ru:8443/panel?x=1')).toBe('sync.example.ru');
    expect(normalizeDomain('sync.example.ru.')).toBe('sync.example.ru');
  });
  it('кириллица — в punycode', () => {
    expect(normalizeDomain('синк.пример.рф')).toBe('xn--h1aeio.xn--e1afmkfd.xn--p1ai');
  });
  it('не домен — null', () => {
    for (const bad of ['', '   ', 'localhost', '203.0.113.5', 'https://203.0.113.5/', '[2001:db8::1]', 'sync..ru', '-sync.ru', 'sync_cmd.ru', 'пример', 'user@example.ru'])
      expect(normalizeDomain(bad), bad).toBeNull();
  });
});

describe('recordName', () => {
  it('имя записи у регистратора', () => {
    expect(recordName('sync.example.ru')).toBe('sync');
    expect(recordName('a.b.example.ru')).toBe('a.b');
    expect(recordName('example.ru')).toBe('@');
  });
});

const check = (problem: DnsCheck['problem'], a: string[] = [], aaaa: string[] = []): DnsCheck => ({ domain: 'sync.example.ru', ok: problem === null, a, aaaa, problem });

describe('dnsAdvice', () => {
  it('всё хорошо — ничего не говорим', () => {
    expect(dnsAdvice(check(null, ['203.0.113.5']), '203.0.113.5')).toEqual([]);
  });
  it('нет записи — какую добавить', () => {
    const lines = dnsAdvice(check('not-found'), '203.0.113.5');
    expect(lines[0]).toBe('DNS-запись для sync.example.ru не найдена.');
    expect(lines[1]).toBe('Добавьте у регистратора домена запись: тип A, имя «sync» (полностью — sync.example.ru), значение 203.0.113.5.');
  });
  it('чужой IP, лишние записи, AAAA, Cloudflare, сбой проверки', () => {
    expect(dnsAdvice(check('wrong-ip', ['198.51.100.7']), '203.0.113.5')[0]).toBe('sync.example.ru указывает на 198.51.100.7, а IP этого сервера — 203.0.113.5.');
    expect(dnsAdvice(check('extra-ip', ['203.0.113.5', '198.51.100.7']), '203.0.113.5')[1]).toBe('Оставьте одну — 203.0.113.5, остальные удалите.');
    expect(dnsAdvice(check('aaaa', ['203.0.113.5'], ['2001:db8::1']), '203.0.113.5')[0]).toContain('2001:db8::1');
    expect(dnsAdvice(check('cloudflare', ['104.16.1.1']), '203.0.113.5')[1]).toContain('«DNS only»');
    expect(dnsAdvice(check('lookup-failed'), null)[0]).toBe('Не удалось проверить DNS: серверы имён не ответили.');
  });
  it('IP сервера неизвестен — подставляем заглушку', () => {
    expect(dnsAdvice(check('not-found'), null)[1]).toContain('значение <IP сервера>.');
  });
});

describe('certAdvice', () => {
  it('подсказки по сертификату', () => {
    const base = { domain: 'sync.example.ru', ok: false, issuer: null, validTo: null };
    expect(certAdvice({ ...base, ok: true, problem: null })).toEqual([]);
    expect(certAdvice({ ...base, problem: 'handshake' })[0]).toBe("Let's Encrypt не выдал сертификат для sync.example.ru.");
    expect(certAdvice({ ...base, problem: 'timeout' })[2]).toBe('Подробности на сервере: sync-cmd logs caddy');
    expect(certAdvice({ ...base, problem: 'refused' })[1]).toBe('На сервере выполните: sync-cmd status');
  });
});
