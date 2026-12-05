import { connect } from 'node:tls';
import type { CertCheck, CertProblem } from '@sync-cmd/protocol';

export interface TlsProbeResult {
  /** цепочка проверена по встроенному списку центров сертификации Node */
  authorized: boolean;
  /** «DNS:sync.example.ru, DNS:…» */
  subjectAltName: string;
  issuer: string;
  validTo: string;
}

/** Поля субъекта X.509 бывают и списками — берём первое значение. */
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

export type TlsProbe = (opts: { host: string; port: number; servername: string; timeoutMs: number }) => Promise<TlsProbeResult>;

/**
 * TLS-рукопожатие с Caddy по имени домена (SNI). Для имени, которое сервер разрешил через /tls/allow,
 * Caddy получает сертификат прямо во время рукопожатия — поэтому ждать приходится до полутора минут.
 */
export const tlsProbe: TlsProbe = ({ host, port, servername, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    let done = false;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.on('error', () => {});
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        socket.destroy();
        reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
      });
    }, timeoutMs);
    socket.once('secureConnect', () => {
      finish(() => {
        const cert = socket.getPeerCertificate();
        const res: TlsProbeResult = {
          authorized: socket.authorized,
          subjectAltName: cert.subjectaltname ?? '',
          issuer: first(cert.issuer?.CN) ?? first(cert.issuer?.O) ?? '',
          validTo: cert.valid_to ?? '',
        };
        socket.destroy();
        resolve(res);
      });
    });
    socket.once('error', (e) => finish(() => { socket.destroy(); reject(e); }));
    // Чистое закрытие TCP до рукопожатия (FIN без RST) шлёт end/close без error — закрываем сокет сразу, не ждём таймаут.
    const onClosed = (): void => finish(() => { socket.destroy(); reject(new Error('closed')); });
    socket.once('end', onClosed);
    socket.once('close', onClosed);
  });

export interface CertOptions {
  host: string;
  port: number;
  /** учебный режим: внутренний центр Caddy — цепочку не проверяем */
  internal: boolean;
  timeoutMs: number;
}

export async function checkCertificate(domain: string, opts: CertOptions, probe: TlsProbe = tlsProbe): Promise<CertCheck> {
  const fail = (problem: CertProblem, issuer: string | null = null, validTo: string | null = null): CertCheck => ({ domain, ok: false, problem, issuer, validTo });
  let r: TlsProbeResult;
  try {
    r = await probe({ host: opts.host, port: opts.port, servername: domain, timeoutMs: opts.timeoutMs });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') return fail('timeout');
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EHOSTUNREACH') return fail('refused');
    return fail('handshake');
  }
  const names = r.subjectAltName.split(',').map((s) => s.trim()).filter((s) => s.startsWith('DNS:')).map((s) => s.slice(4).toLowerCase());
  const issuer = r.issuer || null;
  const validTo = r.validTo || null;
  if (!names.includes(domain.toLowerCase())) return fail('name-mismatch', issuer, validTo);
  if (!opts.internal && !r.authorized) return fail('untrusted', issuer, validTo);
  return { domain, ok: true, problem: null, issuer, validTo };
}
