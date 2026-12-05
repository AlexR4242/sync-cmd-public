import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import type { Schema } from './schema.js';

/**
 * WAL + synchronous=FULL: подтверждённый seq нельзя терять даже при отключении
 * питания — иначе после перезагрузки тот же номер получит другой коммит.
 */
export function openDb(file: string): Kysely<Schema> {
  const sqlite = new Database(file);
  if (file !== ':memory:') sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = FULL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('foreign_keys = ON');
  return new Kysely<Schema>({ dialect: new SqliteDialect({ database: sqlite }) });
}
