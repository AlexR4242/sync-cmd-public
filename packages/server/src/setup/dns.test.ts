import { describe, expect, it } from 'vitest';
import { fakeLookup as lookup } from '../testing/helpers.js';
import { checkDomain, isCloudflare, normalizeIp6 } from './dns.js';

const server = { ip: '203.0.113.5', ip6: null };

describe('checkDomain', () => {
  it('A-запись на этот сервер — годится', async () => {
    expect(await checkDomain('sync.example.ru', server, lookup({ 'sync.example.ru': { a: ['203.0.113.5'] } })))
      .toEqual({ domain: 'sync.example.ru', ok: true, a: ['203.0.113.5'], aaaa: [], problem: null });
  });
  it('записи нет', async () => {
    expect((await checkDomain('sync.example.ru', server, lookup({}))).problem).toBe('not-found');
  });
  it('запись ведёт не туда', async () => {
    expect((await checkDomain('sync.example.ru', server, lookup({ 'sync.example.ru': { a: ['198.51.100.7'] } }))).problem).toBe('wrong-ip');
  });
  it('лишняя A-запись', async () => {
    expect((await checkDomain('sync.example.ru', server, lookup({ 'sync.example.ru': { a: ['203.0.113.5', '198.51.100.7'] } }))).problem).toBe('extra-ip');
  });
  it('повторяющаяся своя A-запись — годится', async () => {
    expect((await checkDomain('sync.example.ru', server, lookup({ 'sync.example.ru': { a: ['203.0.113.5', '203.0.113.5'] } }))).ok).toBe(true);
  });
  it('Cloudflare с оранжевым облаком', async () => {
    expect((await checkDomain('sync.example.ru', server, lookup({ 'sync.example.ru': { a: ['104.21.3.4', '172.67.1.2'] } }))).problem).toBe('cloudflare');
  });
  it('чужая AAAA мешает, своя — нет', async () => {
    const records = { 'sync.example.ru': { a: ['203.0.113.5'], aaaa: ['2001:db8::1'] } };
    expect((await checkDomain('sync.example.ru', server, lookup(records))).problem).toBe('aaaa');
    expect((await checkDomain('sync.example.ru', { ip: '203.0.113.5', ip6: '2001:DB8:0:0::1' }, lookup(records))).ok).toBe(true);
  });
  it('серверы имён не ответили', async () => {
    expect((await checkDomain('sync.example.ru', server, lookup({}, true))).problem).toBe('lookup-failed');
  });
  it('IP сервера неизвестен — хватает самой записи', async () => {
    expect((await checkDomain('sync.example.ru', { ip: null, ip6: null }, lookup({ 'sync.example.ru': { a: ['198.51.100.7'] } }))).ok).toBe(true);
  });
});

describe('помощники', () => {
  it('диапазоны Cloudflare', () => {
    expect(isCloudflare('104.16.0.1')).toBe(true);
    expect(isCloudflare('172.71.255.255')).toBe(true);
    expect(isCloudflare('203.0.113.5')).toBe(false);
    expect(isCloudflare('не адрес')).toBe(false);
  });
  it('IPv6 в одной форме', () => {
    expect(normalizeIp6('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
  });
});
