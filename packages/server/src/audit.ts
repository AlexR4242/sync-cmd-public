import type { AuditEntry, AuditEvent } from '@sync-cmd/protocol';
import type { Kysely } from 'kysely';
import type { Schema } from './db/schema.js';

const DAY = 24 * 3600 * 1000;
export const AUDIT_MAX_ROWS = 500;
export const AUDIT_RETENTION_DAYS = 90;

export interface AuditInput {
  event: AuditEvent;
  actor: string;
  ip?: string | null;
  vaultId?: string | null;
  detail?: string | null;
}

export async function recordAudit(db: Kysely<Schema>, now: number, input: AuditInput): Promise<void> {
  await db
    .insertInto('audit_log')
    .values({
      ts: now,
      event: input.event,
      actor: input.actor,
      ip: input.ip ?? null,
      vault_id: input.vaultId ?? null,
      detail: input.detail ?? null,
    })
    .execute();
}

export async function listAudit(db: Kysely<Schema>, limit = 50): Promise<AuditEntry[]> {
  const rows = await db
    .selectFrom('audit_log')
    .selectAll()
    .orderBy('ts', 'desc')
    .orderBy('id', 'desc')
    .limit(limit)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    event: r.event as AuditEvent,
    actor: r.actor,
    ip: r.ip,
    vaultId: r.vault_id,
    detail: r.detail,
  }));
}

/** Регулярная уборка служебных таблиц: просроченные сессии, старые коды подключения и хвост журнала аудита. */
export async function pruneHousekeeping(db: Kysely<Schema>, now: number): Promise<void> {
  await db.deleteFrom('sessions').where('expires_at', '<', now).execute();
  await db.deleteFrom('pairing_codes').where('expires_at', '<', now - DAY).execute();
  await db.deleteFrom('audit_log').where('ts', '<', now - AUDIT_RETENTION_DAYS * DAY).execute();
  const cutoff = await db
    .selectFrom('audit_log')
    .select('id')
    .orderBy('ts', 'desc')
    .orderBy('id', 'desc')
    .offset(AUDIT_MAX_ROWS)
    .limit(1)
    .executeTakeFirst();
  if (cutoff) {
    // Оставляем только 500 самых свежих записей аудита.
    const keepIds = db
      .selectFrom('audit_log')
      .select('id')
      .orderBy('ts', 'desc')
      .orderBy('id', 'desc')
      .limit(AUDIT_MAX_ROWS);
    await db.deleteFrom('audit_log').where('id', 'not in', keepIds).execute();
  }
}
