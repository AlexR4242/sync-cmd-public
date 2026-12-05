import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema.js';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Секрет ссылки: 12 символов base32, 60 бит (спека публикации 6.2). */
export function newSecret(): string {
  let s = '';
  for (const b of randomBytes(12)) s += BASE32[b & 31];
  return s;
}

/** Сколько живёт cookie после верного пароля. */
export const COOKIE_TTL_MS = 30 * 24 * 3600 * 1000;
const KEY_NAME = 'publish_cookie_key';

/** Ключ подписи cookie: создаётся один раз и лежит в базе — перезапуск сервера не разлогинивает читателей. */
export async function loadCookieKey(db: Kysely<Schema>): Promise<Buffer> {
  await db.insertInto('server_kv').values({ key: KEY_NAME, value: randomBytes(32).toString('base64url') }).onConflict((oc) => oc.column('key').doNothing()).execute();
  const row = await db.selectFrom('server_kv').select('value').where('key', '=', KEY_NAME).executeTakeFirstOrThrow();
  return Buffer.from(row.value, 'base64url');
}

export const cookieName = (pubId: string): string => `pub_${pubId}`;

const mac = (key: Buffer, pubId: string, authVersion: number, expires: number): string =>
  createHmac('sha256', key).update(`${pubId}|${authVersion}|${expires}`).digest('base64url');

/** `<срок>.<подпись>`: подпись завязана на auth_version — смена пароля и «Новая ссылка» гасят все выданные cookie. */
export function signCookie(key: Buffer, pubId: string, authVersion: number, expires: number): string {
  return `${expires}.${mac(key, pubId, authVersion, expires)}`;
}

export function verifyCookie(key: Buffer, pubId: string, authVersion: number, value: string | undefined, now: number): boolean {
  const m = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(value ?? '');
  if (!m) return false;
  const expires = Number(m[1]);
  if (!(expires > now)) return false;
  const want = Buffer.from(mac(key, pubId, authVersion, expires));
  const got = Buffer.from(m[2]!);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}
