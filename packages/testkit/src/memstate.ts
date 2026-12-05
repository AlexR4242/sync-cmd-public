import type { AppendLog, KV, PathEntry, PendingOp, StatePort } from '@sync-cmd/engine';

class MemKV<V> implements KV<V> {
  readonly map = new Map<string, V>();
  async get(k: string): Promise<V | undefined> { const v = this.map.get(k); return v === undefined ? undefined : structuredClone(v); }
  async set(k: string, v: V): Promise<void> { this.map.set(k, structuredClone(v)); }
  async delete(k: string): Promise<void> { this.map.delete(k); }
  async *entries(): AsyncIterable<[string, V]> { for (const [k, v] of [...this.map]) yield [k, structuredClone(v)]; }
  async clear(): Promise<void> { this.map.clear(); }
}

class MemLog<T> implements AppendLog<T> {
  readonly items = new Map<number, T>();
  private next = 1;
  async append(item: T): Promise<number> { const id = this.next++; this.items.set(id, structuredClone(item)); return id; }
  async all(): Promise<[number, T][]> { return [...this.items].map(([k, v]) => [k, structuredClone(v)]); }
  async remove(id: number): Promise<void> { this.items.delete(id); }
}

/** Состояние движка в памяти; переживает «рестарт» движка, но не «переустановку» устройства. */
export class MemState implements StatePort {
  snapshot = new MemKV<PathEntry>();
  baseCache = new MemKV<Uint8Array>();
  journal = new MemLog<PendingOp>();
  settings = new MemKV<unknown>();
}
