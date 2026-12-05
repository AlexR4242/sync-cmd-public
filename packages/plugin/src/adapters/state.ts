import type { AppendLog, KV, PathEntry, PendingOp, StatePort } from '@sync-cmd/engine';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

interface SyncCmdDb extends DBSchema {
  snapshot: { key: string; value: PathEntry };
  baseCache: { key: string; value: Uint8Array };
  journal: { key: number; value: PendingOp };
  settings: { key: string; value: unknown };
}

type StoreName = 'snapshot' | 'baseCache' | 'settings';

class IdbKV<V> implements KV<V> {
  constructor(private readonly db: IDBPDatabase<SyncCmdDb>, private readonly store: StoreName) {}
  async get(k: string): Promise<V | undefined> { return (await this.db.get(this.store, k)) as V | undefined; }
  async set(k: string, v: V): Promise<void> { await this.db.put(this.store, v as never, k); }
  async setMany(entries: [string, V][]): Promise<void> {
    if (entries.length === 0) return;
    const tx = this.db.transaction(this.store, 'readwrite');
    for (const [k, v] of entries) void tx.store.put(v as never, k);
    await tx.done;
  }
  async delete(k: string): Promise<void> { await this.db.delete(this.store, k); }
  async *entries(): AsyncIterable<[string, V]> {
    const tx = this.db.transaction(this.store);
    let cursor = await tx.store.openCursor();
    while (cursor) {
      yield [cursor.key as string, cursor.value as V];
      cursor = await cursor.continue();
    }
  }
  async clear(): Promise<void> { await this.db.clear(this.store); }
}

class IdbLog implements AppendLog<PendingOp> {
  constructor(private readonly db: IDBPDatabase<SyncCmdDb>) {}
  async append(item: PendingOp): Promise<number> { return (await this.db.add('journal', item)) as number; }
  async all(): Promise<[number, PendingOp][]> {
    const out: [number, PendingOp][] = [];
    const tx = this.db.transaction('journal');
    let cursor = await tx.store.openCursor();
    while (cursor) { out.push([cursor.key, cursor.value]); cursor = await cursor.continue(); }
    return out;
  }
  async remove(id: number): Promise<void> { await this.db.delete('journal', id); }
}

/** Ключ базы: по устройству, а не по серверному vault — IndexedDB в Obsidian общая на все окна (один origin),
 *  и две локальные копии одного vault на одной машине не должны делить base. */
export interface StateKey { vaultId: string; deviceId: string }

const dbName = (k: StateKey): string => `sync-cmd-${k.vaultId}-${k.deviceId}`;

/** Состояние движка в IndexedDB — своё на каждое устройство, живёт вне папки vault и не синхронизируется. */
export class IdbState implements StatePort {
  private constructor(private readonly db: IDBPDatabase<SyncCmdDb>) {}

  readonly snapshot: KV<PathEntry> = null as unknown as KV<PathEntry>;
  readonly baseCache: KV<Uint8Array> = null as unknown as KV<Uint8Array>;
  readonly journal: AppendLog<PendingOp> = null as unknown as AppendLog<PendingOp>;
  readonly settings: KV<unknown> = null as unknown as KV<unknown>;

  static async open(key: StateKey): Promise<IdbState> {
    const db = await openDB<SyncCmdDb>(dbName(key), 1, {
      upgrade(d) {
        d.createObjectStore('snapshot');
        d.createObjectStore('baseCache');
        d.createObjectStore('journal', { autoIncrement: true });
        d.createObjectStore('settings');
      },
    });
    const s = new IdbState(db);
    Object.assign(s, {
      snapshot: new IdbKV<PathEntry>(db, 'snapshot'),
      baseCache: new IdbKV<Uint8Array>(db, 'baseCache'),
      journal: new IdbLog(db),
      settings: new IdbKV<unknown>(db, 'settings'),
    });
    return s;
  }

  close(): void {
    this.db.close();
  }

  /** Полный сброс (отключение устройства): следующая синхронизация — как первое подключение. */
  static async destroy(key: StateKey): Promise<void> {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(dbName(key));
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  }
}
