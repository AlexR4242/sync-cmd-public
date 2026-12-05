import Database from 'better-sqlite3';
import type { AppendLog, KV, PathEntry, PendingOp, StatePort } from '@sync-cmd/engine';

/** Состояние движка в SQLite-файле рядом с каталогом (.sync-cmd/state.sqlite). */
export class SqliteState implements StatePort {
  readonly snapshot: KV<PathEntry>;
  readonly baseCache: KV<Uint8Array>;
  readonly journal: AppendLog<PendingOp>;
  readonly settings: KV<unknown>;

  private constructor(private readonly db: Database.Database) {
    this.snapshot = new JsonKV<PathEntry>(db, 'snapshot');
    this.baseCache = new BlobKV(db);
    this.journal = new JsonLog(db);
    this.settings = new JsonKV<unknown>(db, 'settings');
  }

  static open(file: string): SqliteState {
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(`
      create table if not exists snapshot (key text primary key, value text not null);
      create table if not exists settings (key text primary key, value text not null);
      create table if not exists base_cache (key text primary key, value blob not null);
      create table if not exists journal (id integer primary key autoincrement, value text not null);
    `);
    return new SqliteState(db);
  }

  close(): void {
    this.db.close();
  }
}

class JsonKV<V> implements KV<V> {
  constructor(private readonly db: Database.Database, private readonly table: 'snapshot' | 'settings') {}
  async get(k: string): Promise<V | undefined> {
    const row = this.db.prepare(`select value from ${this.table} where key = ?`).get(k) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as V) : undefined;
  }
  async set(k: string, v: V): Promise<void> {
    this.db.prepare(`insert into ${this.table} (key, value) values (?, ?) on conflict(key) do update set value = excluded.value`).run(k, JSON.stringify(v));
  }
  async setMany(entries: [string, V][]): Promise<void> {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`insert into ${this.table} (key, value) values (?, ?) on conflict(key) do update set value = excluded.value`);
    const tx = this.db.transaction((rows: [string, V][]) => {
      for (const [k, v] of rows) stmt.run(k, JSON.stringify(v));
    });
    tx(entries);
  }
  async delete(k: string): Promise<void> {
    this.db.prepare(`delete from ${this.table} where key = ?`).run(k);
  }
  async *entries(): AsyncIterable<[string, V]> {
    for (const row of this.db.prepare(`select key, value from ${this.table} order by key`).all() as { key: string; value: string }[]) yield [row.key, JSON.parse(row.value) as V];
  }
  async clear(): Promise<void> {
    this.db.exec(`delete from ${this.table}`);
  }
}

class BlobKV implements KV<Uint8Array> {
  constructor(private readonly db: Database.Database) {}
  async get(k: string): Promise<Uint8Array | undefined> {
    const row = this.db.prepare('select value from base_cache where key = ?').get(k) as { value: Buffer } | undefined;
    return row ? new Uint8Array(row.value) : undefined;
  }
  async set(k: string, v: Uint8Array): Promise<void> {
    this.db.prepare('insert into base_cache (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(k, Buffer.from(v));
  }
  async setMany(entries: [string, Uint8Array][]): Promise<void> {
    if (entries.length === 0) return;
    const stmt = this.db.prepare('insert into base_cache (key, value) values (?, ?) on conflict(key) do update set value = excluded.value');
    const tx = this.db.transaction((rows: [string, Uint8Array][]) => {
      for (const [k, v] of rows) stmt.run(k, Buffer.from(v));
    });
    tx(entries);
  }
  async delete(k: string): Promise<void> {
    this.db.prepare('delete from base_cache where key = ?').run(k);
  }
  async *entries(): AsyncIterable<[string, Uint8Array]> {
    for (const row of this.db.prepare('select key, value from base_cache').all() as { key: string; value: Buffer }[]) yield [row.key, new Uint8Array(row.value)];
  }
  async clear(): Promise<void> {
    this.db.exec('delete from base_cache');
  }
}

class JsonLog implements AppendLog<PendingOp> {
  constructor(private readonly db: Database.Database) {}
  async append(item: PendingOp): Promise<number> {
    return Number(this.db.prepare('insert into journal (value) values (?)').run(JSON.stringify(item)).lastInsertRowid);
  }
  async all(): Promise<[number, PendingOp][]> {
    return (this.db.prepare('select id, value from journal order by id').all() as { id: number; value: string }[]).map((r) => [r.id, JSON.parse(r.value) as PendingOp]);
  }
  async remove(id: number): Promise<void> {
    this.db.prepare('delete from journal where id = ?').run(id);
  }
}
