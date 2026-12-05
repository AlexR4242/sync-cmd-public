import { randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema.js';

/** Настройки мастера установки — в server_kv (спека публичного релиза 6.1). */
export interface SetupSettings {
  /** секрет настройки; есть, пока сервер не настроен */
  token: string | null;
  /** адрес синхронизации и панели */
  domain: string | null;
  /** адрес сайта публикаций; null — выключено */
  publishDomain: string | null;
}

const KEYS: Record<keyof SetupSettings, string> = { token: 'setup.token', domain: 'setup.domain', publishDomain: 'setup.publishDomain' };

export async function readSetup(db: Kysely<Schema>): Promise<SetupSettings> {
  const rows = await db.selectFrom('server_kv').select(['key', 'value']).where('key', 'in', Object.values(KEYS)).execute();
  const m = new Map(rows.map((r) => [r.key, r.value]));
  return { token: m.get(KEYS.token) ?? null, domain: m.get(KEYS.domain) ?? null, publishDomain: m.get(KEYS.publishDomain) ?? null };
}

/** undefined — не трогать, null — удалить. */
export async function writeSetup(db: Kysely<Schema>, patch: Partial<SetupSettings>): Promise<void> {
  for (const k of Object.keys(patch) as (keyof SetupSettings)[]) {
    const value = patch[k];
    if (value === undefined) continue;
    if (value === null) await db.deleteFrom('server_kv').where('key', '=', KEYS[k]).execute();
    else await db.insertInto('server_kv').values({ key: KEYS[k], value }).onConflict((oc) => oc.column('key').doUpdateSet({ value })).execute();
  }
}

/** Сервер настроен, когда есть хоть один пользователь (у владельца он создан из ADMIN_PASSWORD). */
export async function isConfigured(db: Kysely<Schema>): Promise<boolean> {
  return (await db.selectFrom('users').select('id').limit(1).executeTakeFirst()) !== undefined;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** 16 знаков base32 — 80 бит: не подобрать, но можно продиктовать. */
export function newSetupToken(): string {
  let out = '';
  for (const b of randomBytes(16)) out += BASE32[b % 32];
  return out;
}

/** Не настроен — секрет есть (создаётся один раз и переживает перезапуски); настроен — секрета нет. */
export async function ensureSetupToken(db: Kysely<Schema>): Promise<string | null> {
  if (await isConfigured(db)) {
    await writeSetup(db, { token: null });
    return null;
  }
  const s = await readSetup(db);
  if (s.token) return s.token;
  const token = newSetupToken();
  // Конкурентный первый запуск (например, сервер и setup.ts token одновременно) не должен перетирать уже созданный секрет.
  await db.insertInto('server_kv').values({ key: KEYS.token, value: token }).onConflict((oc) => oc.column('key').doNothing()).execute();
  return (await readSetup(db)).token ?? token;
}
