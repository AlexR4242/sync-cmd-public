import { Resolver } from 'node:dns/promises';
import type { DnsCheck, DnsProblem } from '@sync-cmd/protocol';

/** Запросы A и AAAA; пустой список — записи нет. Ошибка — серверы имён не ответили. */
export interface DnsLookup {
  a(domain: string): Promise<string[]>;
  aaaa(domain: string): Promise<string[]>;
}

/** Публичные резолверы — мимо кеша системы: запись, добавленная минуту назад, видна сразу. Яндекс — для российских VPS. */
export const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8', '77.88.8.8'];

function resolverLookup(r: Resolver): DnsLookup {
  const q = async (fn: () => Promise<string[]>): Promise<string[]> => {
    try {
      return await fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
      throw e;
    }
  };
  return { a: (d) => q(() => r.resolve4(d)), aaaa: (d) => q(() => r.resolve6(d)) };
}

/** Сначала публичные резолверы; если до них не достучаться (закрыт порт 53 наружу) — системный. */
export function defaultLookup(): DnsLookup {
  const pub = new Resolver({ timeout: 3000, tries: 2 });
  pub.setServers(PUBLIC_RESOLVERS);
  const primary = resolverLookup(pub);
  const system = resolverLookup(new Resolver({ timeout: 3000, tries: 2 }));
  const both = (k: keyof DnsLookup) => async (d: string): Promise<string[]> => {
    try {
      return await primary[k](d);
    } catch {
      return system[k](d);
    }
  };
  return { a: both('a'), aaaa: both('aaaa') };
}

/** Диапазоны Cloudflare (cloudflare.com/ips-v4): «оранжевое облако» прячет настоящий IP, и Let's Encrypt не достучится. */
const CLOUDFLARE_V4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20',
  '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

export function isCloudflare(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  return CLOUDFLARE_V4.some((cidr) => {
    const [base, bits] = cidr.split('/');
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return ((n & mask) >>> 0) === ((ipv4ToInt(base!)! & mask) >>> 0);
  });
}

/** IPv6 в одной форме: сжатые нули, нижний регистр. */
export function normalizeIp6(ip: string): string {
  try {
    return new URL(`http://[${ip}]`).hostname.slice(1, -1);
  } catch {
    return ip.toLowerCase();
  }
}

/**
 * Годится ли DNS-запись адреса для Let's Encrypt: все A-записи — IP этого сервера,
 * AAAA нет или она — IPv6 этого сервера. IP сервера неизвестен — достаточно, что запись есть.
 */
export async function checkDomain(domain: string, server: { ip: string | null; ip6: string | null }, lookup: DnsLookup): Promise<DnsCheck> {
  let a: string[];
  let aaaa: string[];
  try {
    [a, aaaa] = await Promise.all([lookup.a(domain), lookup.aaaa(domain)]);
  } catch {
    return { domain, ok: false, a: [], aaaa: [], problem: 'lookup-failed' };
  }
  const result = (problem: DnsProblem | null): DnsCheck => ({ domain, ok: problem === null, a, aaaa, problem });
  if (a.length === 0) return result('not-found');
  if (server.ip && !a.includes(server.ip)) return result(a.some(isCloudflare) ? 'cloudflare' : 'wrong-ip');
  if (server.ip && a.some((ip) => ip !== server.ip)) return result('extra-ip');
  const own6 = server.ip6 ? normalizeIp6(server.ip6) : null;
  if (aaaa.some((x) => normalizeIp6(x) !== own6)) return result('aaaa');
  return result(null);
}
