import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkCertificate, tlsProbe, type TlsProbe } from './cert.js';

const opts = { host: 'caddy', port: 443, internal: false, timeoutMs: 1000 };
const probe = (r: Partial<Awaited<ReturnType<TlsProbe>>> | Error): TlsProbe => async () => {
  if (r instanceof Error) throw r;
  return { authorized: true, subjectAltName: 'DNS:sync.example.ru', issuer: 'R11', validTo: 'Dec 25 00:00:00 2026 GMT', ...r };
};
const err = (code: string): Error => Object.assign(new Error(code), { code });

describe('checkCertificate', () => {
  it('сертификат на нужное имя от доверенного центра', async () => {
    expect(await checkCertificate('sync.example.ru', opts, probe({})))
      .toEqual({ domain: 'sync.example.ru', ok: true, problem: null, issuer: 'R11', validTo: 'Dec 25 00:00:00 2026 GMT' });
  });
  it('не то имя', async () => {
    expect((await checkCertificate('sync.example.ru', opts, probe({ subjectAltName: 'DNS:other.example.ru' }))).problem).toBe('name-mismatch');
  });
  it('имя сравнивается без учёта регистра', async () => {
    expect((await checkCertificate('Sync.Example.RU', opts, probe({}))).ok).toBe(true);
  });
  it('недоверенная цепочка — ошибка, в учебном режиме — нет', async () => {
    expect((await checkCertificate('sync.example.ru', opts, probe({ authorized: false }))).problem).toBe('untrusted');
    expect((await checkCertificate('sync.example.ru', { ...opts, internal: true }, probe({ authorized: false }))).ok).toBe(true);
  });
  it('ошибки соединения', async () => {
    expect((await checkCertificate('sync.example.ru', opts, probe(err('ETIMEDOUT')))).problem).toBe('timeout');
    expect((await checkCertificate('sync.example.ru', opts, probe(err('ECONNREFUSED')))).problem).toBe('refused');
    expect((await checkCertificate('sync.example.ru', opts, probe(err('ENOTFOUND')))).problem).toBe('refused');
    expect((await checkCertificate('sync.example.ru', opts, probe(err('ECONNRESET')))).problem).toBe('handshake');
  });
});

describe('tlsProbe на настоящих сокетах', () => {
  let server: Server | null = null;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  const listen = (onConn: (s: import('node:net').Socket) => void): Promise<number> => new Promise((resolve) => {
    server = createServer(onConn).listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port));
  });

  it('никто не слушает — refused', async () => {
    const port = await listen(() => {});
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    expect((await checkCertificate('sync.example.ru', { host: '127.0.0.1', port, internal: false, timeoutMs: 2000 }, tlsProbe)).problem).toBe('refused');
  });
  it('соединение рвётся вместо рукопожатия — handshake', async () => {
    const port = await listen((s) => s.destroy());
    expect((await checkCertificate('sync.example.ru', { host: '127.0.0.1', port, internal: false, timeoutMs: 2000 }, tlsProbe)).problem).toBe('handshake');
  });
  it('чистое закрытие до рукопожатия — сразу handshake, а не ожидание таймаута', async () => {
    const port = await listen((s) => { s.resume(); s.end(); });
    const t0 = Date.now();
    expect((await checkCertificate('sync.example.ru', { host: '127.0.0.1', port, internal: false, timeoutMs: 5000 }, tlsProbe)).problem).toBe('handshake');
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('молчит — timeout', async () => {
    const held: import('node:net').Socket[] = [];
    const port = await listen((s) => held.push(s));
    expect((await checkCertificate('sync.example.ru', { host: '127.0.0.1', port, internal: false, timeoutMs: 200 }, tlsProbe)).problem).toBe('timeout');
    for (const s of held) s.destroy();
  });
});
