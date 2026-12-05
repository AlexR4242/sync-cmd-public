import { sql, type Kysely } from 'kysely';
import type { Schema } from './schema.js';

/** Миграции применяются по порядку, каждая в своей транзакции; версия хранится в schema_version. */
const MIGRATIONS: { version: number; up: string[] }[] = [
  {
    version: 1,
    up: [
      `create table users (
         id text primary key,
         login text not null unique,
         password_hash text not null,
         created_at integer not null
       )`,
      `create table sessions (
         token_hash text primary key,
         user_id text not null references users(id),
         expires_at integer not null
       )`,
      `create table vaults (
         id text primary key,
         user_id text not null references users(id),
         name text not null,
         e2ee integer not null default 0,
         kdf_salt text,
         kdf_params text,
         key_check text,
         head_seq integer not null default 0,
         history_floor integer not null default 0,
         retention_text_days integer not null default 90,
         retention_binary_versions integer not null default 2,
         retention_binary_days integer not null default 14,
         retention_trash_days integer not null default 30,
         created_at integer not null
       )`,
      `create table devices (
         id text primary key,
         vault_id text not null references vaults(id),
         name text not null,
         platform text not null,
         token_hash text not null unique,
         created_at integer not null,
         last_seen_at integer,
         last_seq integer not null default 0,
         revoked_at integer
       )`,
      `create table pairing_codes (
         code_hash text primary key,
         vault_id text not null references vaults(id),
         expires_at integer not null,
         used_at integer
       )`,
      `create table entries (
         vault_id text not null references vaults(id),
         path text collate binary not null,
         path_key text collate binary not null,
         kind text not null,
         hash text,
         size integer not null,
         mtime integer not null,
         deleted integer not null default 0,
         seq integer not null,
         device_id text not null,
         ts integer not null,
         primary key (vault_id, path)
       )`,
      `create unique index entries_path_key on entries(vault_id, path_key)`,
      `create index entries_seq on entries(vault_id, seq)`,
      `create table oplog (
         vault_id text not null references vaults(id),
         seq integer not null,
         op text not null,
         path text collate binary not null,
         from_path text collate binary,
         kind text not null,
         hash text,
         size integer not null,
         mtime integer not null,
         prev_seq integer,
         device_id text not null,
         ts integer not null,
         primary key (vault_id, seq)
       )`,
      `create index oplog_path on oplog(vault_id, path, seq)`,
      `create table blobs (
         vault_id text not null references vaults(id),
         hash text not null,
         size integer not null,
         chunk_count integer not null,
         refcount integer not null default 0,
         created_at integer not null,
         last_ref_at integer not null,
         primary key (vault_id, hash)
       )`,
      `create index blobs_refcount on blobs(vault_id, refcount)`,
      `create table blob_chunks (
         vault_id text not null,
         blob_hash text not null,
         idx integer not null,
         chunk_hash text not null,
         primary key (vault_id, blob_hash, idx)
       )`,
      `create table chunks (
         vault_id text not null references vaults(id),
         chunk_hash text not null,
         size integer not null,
         refcount integer not null default 0,
         created_at integer not null,
         primary key (vault_id, chunk_hash)
       )`,
      `create index chunks_refcount on chunks(vault_id, refcount)`,
    ],
  },
  {
    version: 2,
    up: [
      `alter table entries add column text integer not null default 0`,
      `alter table oplog add column text integer not null default 0`,
    ],
  },
  {
    version: 3,
    up: [
      `create table publications (
         id text primary key,
         vault_id text not null references vaults(id),
         kind text not null,
         path text not null,
         secret text not null unique,
         password_hash text,
         auth_version integer not null default 1,
         created_at integer not null,
         updated_at integer not null,
         unique (vault_id, kind, path)
       )`,
      `create table server_kv (key text primary key, value text not null)`,
    ],
  },
  {
    version: 4,
    up: [
      `create table audit_log (
         id integer primary key autoincrement,
         ts integer not null,
         event text not null,
         actor text not null,
         ip text,
         vault_id text,
         detail text
       )`,
      `create index audit_log_ts on audit_log(ts desc)`,
    ],
  },
  {
    version: 5,
    up: [
      `alter table publications add column title text`,
      `alter table publications add column description text`,
      `alter table publications add column expires_at integer`,
      `alter table publications add column slug text`,
      `alter table publications add column robots_index integer not null default 0`,
      `create unique index publications_slug on publications(slug) where slug is not null`,
      `create table mcp_tokens (
         id text primary key,
         vault_id text not null references vaults(id),
         name text not null,
         token_hash text not null unique,
         scope text not null,
         path_prefix text,
         expires_at integer,
         created_at integer not null,
         last_used_at integer,
         revoked_at integer
       )`,
      `create index mcp_tokens_vault on mcp_tokens(vault_id, created_at desc)`,
    ],
  },
  {
    version: 6,
    up: [
      `alter table users add column is_admin integer not null default 0`,
      `update users set is_admin = 1 where login = 'admin'`,
      `alter table devices add column user_id text`,
      `alter table devices add column role text not null default 'write'`,
      `alter table pairing_codes add column user_id text`,
      `alter table pairing_codes add column role text not null default 'write'`,
      `create table vault_members (
         vault_id text not null references vaults(id),
         user_id text not null references users(id),
         role text not null,
         created_at integer not null,
         primary key (vault_id, user_id)
       )`,
      `create index vault_members_user on vault_members(user_id)`,
    ],
  },
  {
    version: 7,
    up: [
      `alter table mcp_tokens add column permissions text`,
    ],
  },
];

export async function migrate(db: Kysely<Schema>): Promise<void> {
  await sql`create table if not exists schema_version (version integer primary key)`.execute(db);
  const applied = new Set(
    (await sql<{ version: number }>`select version from schema_version`.execute(db)).rows.map((r) => r.version),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    await db.transaction().execute(async (trx) => {
      for (const statement of m.up) await sql.raw(statement).execute(trx);
      await sql`insert into schema_version (version) values (${m.version})`.execute(trx);
    });
  }
}
