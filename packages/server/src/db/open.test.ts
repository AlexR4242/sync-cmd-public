import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { migrate } from './migrations.js';
import { openDb } from './open.js';

const EXPECTED_TABLES = ['users', 'sessions', 'vaults', 'devices', 'pairing_codes', 'entries', 'oplog', 'blobs', 'blob_chunks', 'chunks', 'publications', 'server_kv', 'audit_log', 'schema_version'];

describe('openDb + migrate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cmd-db-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('создаёт все таблицы и идемпотентна', async () => {
    const db = openDb(':memory:');
    await migrate(db);
    await migrate(db);
    const rows = await sql<{ name: string }>`select name from sqlite_master where type = 'table'`.execute(db);
    const names = rows.rows.map((r) => r.name);
    for (const t of EXPECTED_TABLES) expect(names).toContain(t);
    await db.destroy();
  });

  it('файловая база: WAL и synchronous=FULL', async () => {
    const db = openDb(join(dir, 'test.sqlite'));
    await migrate(db);
    const jm = await sql<{ journal_mode: string }>`pragma journal_mode`.execute(db);
    const sync = await sql<{ synchronous: number }>`pragma synchronous`.execute(db);
    expect(jm.rows[0]!.journal_mode).toBe('wal');
    expect(sync.rows[0]!.synchronous).toBe(2);
    await db.destroy();
  });

  it('уникальность path_key в entries', async () => {
    const db = openDb(':memory:');
    await migrate(db);
    await db.insertInto('users').values({ id: 'u', login: 'admin', password_hash: 'x', created_at: 1 }).execute();
    await db.insertInto('vaults').values({ id: 'v', user_id: 'u', name: 'v', e2ee: 0, kdf_salt: null, kdf_params: null, key_check: null, head_seq: 0, history_floor: 0, retention_text_days: 90, retention_binary_versions: 2, retention_binary_days: 14, retention_trash_days: 30, created_at: 1 }).execute();
    const row = { vault_id: 'v', kind: 'file', hash: 'a'.repeat(64), size: 1, mtime: 1, deleted: 0, seq: 1, device_id: 'd', ts: 1, text: 1 };
    await db.insertInto('entries').values({ ...row, path: 'Note.md', path_key: 'note.md' }).execute();
    await expect(db.insertInto('entries').values({ ...row, path: 'note.md', path_key: 'note.md', seq: 2 }).execute()).rejects.toThrow();
    await db.destroy();
  });
});
