import type { FileSystemPort, FsCapabilities, FsEvent, ListEntry, Stat } from '@sync-cmd/engine';
import { isValidOnWindows } from '@sync-cmd/protocol';

export interface MemFsOptions {
  caseSensitive: boolean;
  /** NFD — как macOS: имена хранятся и отдаются в NFD, ищутся в любой форме */
  storeNormalization: 'NFC' | 'NFD';
  /** проверять пути по правилам Windows */
  windowsNames?: boolean;
  clock?: () => number;
}

interface Node {
  display: string;
  kind: 'file' | 'dir';
  data: Uint8Array;
  mtime: number;
}

/**
 * Виртуальная ФС, притворяющаяся Windows / macOS / Android: регистр, нормализация,
 * события как у Obsidian (в том числе на собственные записи движка).
 */
export class MemFs implements FileSystemPort {
  readonly capabilities: FsCapabilities;
  private readonly nodes = new Map<string, Node>();
  private readonly watchers = new Set<(e: FsEvent) => void>();
  private readonly clock: () => number;

  constructor(private readonly opts: MemFsOptions) {
    this.capabilities = { caseSensitive: opts.caseSensitive, streaming: false };
    this.clock = opts.clock ?? (() => Date.now());
  }

  private key(path: string): string {
    const n = path.normalize(this.opts.storeNormalization);
    return this.opts.caseSensitive ? n : n.toLowerCase();
  }

  private display(path: string): string {
    return path.normalize(this.opts.storeNormalization);
  }

  private emit(e: FsEvent): void {
    for (const w of this.watchers) w(e);
  }

  private ensureParents(path: string): void {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const k = this.key(dir);
      if (!this.nodes.has(k)) {
        this.nodes.set(k, { display: this.display(dir), kind: 'dir', data: new Uint8Array(0), mtime: this.clock() });
        this.emit({ type: 'create', path: this.display(dir) });
      }
    }
  }

  // --- FileSystemPort ---

  async *list(): AsyncIterable<ListEntry> {
    for (const n of [...this.nodes.values()].sort((a, b) => a.display.localeCompare(b.display))) {
      yield { path: n.display, kind: n.kind, size: n.kind === 'file' ? n.data.length : 0, mtime: n.mtime };
    }
  }

  async stat(path: string): Promise<Stat | null> {
    const n = this.nodes.get(this.key(path));
    return n ? { kind: n.kind, size: n.kind === 'file' ? n.data.length : 0, mtime: n.mtime } : null;
  }

  async read(path: string): Promise<Uint8Array> {
    const n = this.nodes.get(this.key(path));
    if (!n || n.kind !== 'file') throw new Error(`ENOENT: ${path}`);
    return new Uint8Array(n.data);
  }

  async writeAtomic(path: string, data: Uint8Array, opts?: { mtime?: number }): Promise<void> {
    this.write(path, data, opts?.mtime);
  }

  async mkdir(path: string): Promise<void> {
    this.ensureParents(`${path}/x`);
  }

  async rename(from: string, to: string): Promise<void> {
    const fromKey = this.key(from);
    const src = this.nodes.get(fromKey);
    if (!src) throw new Error(`ENOENT: ${from}`);
    const toKey = this.key(to);
    if (toKey !== fromKey && this.nodes.has(toKey)) throw new Error(`EEXIST: ${to}`);
    this.ensureParents(to);
    const moves: [string, string, Node][] = [];
    for (const [k, n] of this.nodes) {
      if (k === fromKey || (src.kind === 'dir' && k.startsWith(`${fromKey}/`))) {
        const rel = n.display.slice(src.display.length);
        moves.push([k, `${to}${rel}`, n]);
      }
    }
    for (const [k] of moves) this.nodes.delete(k);
    for (const [, newPath, n] of moves) {
      const old = n.display;
      n.display = this.display(newPath);
      this.nodes.set(this.key(newPath), n);
      this.emit({ type: 'rename', path: n.display, oldPath: old });
    }
  }

  async remove(path: string): Promise<void> {
    const k = this.key(path);
    const n = this.nodes.get(k);
    if (!n) return;
    const victims = [...this.nodes.keys()].filter((x) => x === k || (n.kind === 'dir' && x.startsWith(`${k}/`)));
    for (const v of victims) {
      const node = this.nodes.get(v)!;
      this.nodes.delete(v);
      this.emit({ type: 'delete', path: node.display });
    }
  }

  watch(cb: (ev: FsEvent) => void): () => void {
    this.watchers.add(cb);
    return () => this.watchers.delete(cb);
  }

  isValidPath(path: string): boolean {
    return this.opts.windowsNames ? isValidOnWindows(path) : true;
  }

  // --- для тестов: действия пользователя ---

  userWrite(path: string, data: Uint8Array | string, mtime?: number): void {
    this.write(path, typeof data === 'string' ? new TextEncoder().encode(data) : data, mtime);
  }

  userDelete(path: string): void {
    void this.remove(path);
  }

  userRename(from: string, to: string): void {
    void this.rename(from, to);
  }

  /** отображаемый путь → содержимое, только файлы */
  snapshotAll(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const n of this.nodes.values()) if (n.kind === 'file') out.set(n.display, new Uint8Array(n.data));
    return out;
  }

  private write(path: string, data: Uint8Array, mtime?: number): void {
    this.ensureParents(path);
    const k = this.key(path);
    const existing = this.nodes.get(k);
    if (existing?.kind === 'dir') throw new Error(`EISDIR: ${path}`);
    const node: Node = { display: existing?.display ?? this.display(path), kind: 'file', data: new Uint8Array(data), mtime: mtime ?? this.clock() };
    this.nodes.set(k, node);
    this.emit({ type: existing ? 'modify' : 'create', path: node.display });
  }
}
