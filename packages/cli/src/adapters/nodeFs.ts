import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { FileSystemPort, FsCapabilities, FsEvent, ListEntry, Stat } from '@sync-cmd/engine';
import { isValidOnWindows, normalizePath } from '@sync-cmd/protocol';
import chokidar from 'chokidar';

const TRASH = '.trash';

/** FileSystemPort поверх node:fs для CLI (и любого headless-зеркала). */
export class NodeFs implements FileSystemPort {
  readonly capabilities: FsCapabilities;

  constructor(private readonly root: string) {
    this.capabilities = { caseSensitive: process.platform === 'linux', streaming: true };
  }

  private abs(path: string): string {
    return join(this.root, ...path.split('/'));
  }

  private rel(abs: string): string {
    return normalizePath(relative(this.root, abs).split(sep).join('/'));
  }

  async *list(): AsyncIterable<ListEntry> {
    yield* this.walk(this.root);
  }

  private async *walk(dir: string): AsyncIterable<ListEntry> {
    let names: import('node:fs').Dirent[];
    try {
      names = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      const full = join(dir, d.name);
      const path = this.rel(full);
      if (path === '.sync-cmd' || path === TRASH) continue;
      if (d.isDirectory()) {
        const s = await stat(full);
        yield { path, kind: 'dir', size: 0, mtime: Math.round(s.mtimeMs) };
        yield* this.walk(full);
      } else if (d.isFile()) {
        const s = await stat(full);
        yield { path, kind: 'file', size: s.size, mtime: Math.round(s.mtimeMs) };
      }
    }
  }

  async stat(path: string): Promise<Stat | null> {
    try {
      const s = await stat(this.abs(path));
      return { kind: s.isDirectory() ? 'dir' : 'file', size: s.isDirectory() ? 0 : s.size, mtime: Math.round(s.mtimeMs) };
    } catch {
      return null;
    }
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(this.abs(path)));
  }

  async *readStream(path: string): AsyncIterable<Uint8Array> {
    for await (const chunk of createReadStream(this.abs(path), { highWaterMark: 1024 * 1024 })) yield new Uint8Array(chunk as Buffer);
  }

  async writeAtomic(path: string, data: Uint8Array, opts?: { mtime?: number }): Promise<void> {
    const target = this.abs(path);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.sync-cmd-${process.pid}-${Date.now()}.tmp`;
    await writeFile(tmp, data);
    if (opts?.mtime) await utimes(tmp, new Date(opts.mtime), new Date(opts.mtime));
    await rename(tmp, target);
  }

  async mkdir(path: string): Promise<void> {
    await mkdir(this.abs(path), { recursive: true });
  }

  async rename(from: string, to: string): Promise<void> {
    await mkdir(dirname(this.abs(to)), { recursive: true });
    await rename(this.abs(from), this.abs(to));
  }

  /** В .trash/ каталога — как локальная корзина Obsidian; безвозвратно ничего не удаляем. */
  async remove(path: string): Promise<void> {
    const target = this.abs(`${TRASH}/${path}`);
    await mkdir(dirname(target), { recursive: true });
    await rm(target, { recursive: true, force: true });
    await rename(this.abs(path), target);
  }

  watch(cb: (ev: FsEvent) => void): () => void {
    const watcher = chokidar.watch(this.root, {
      ignoreInitial: true,
      ignored: (p: string) => { const r = this.rel(p); return r === '.sync-cmd' || r.startsWith('.sync-cmd/') || r === TRASH || r.startsWith(`${TRASH}/`) || r.endsWith('.tmp'); },
      awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
    });
    watcher.on('add', (p) => cb({ type: 'create', path: this.rel(p) }));
    watcher.on('addDir', (p) => { if (p !== this.root) cb({ type: 'create', path: this.rel(p) }); });
    watcher.on('change', (p) => cb({ type: 'modify', path: this.rel(p) }));
    watcher.on('unlink', (p) => cb({ type: 'delete', path: this.rel(p) }));
    watcher.on('unlinkDir', (p) => cb({ type: 'delete', path: this.rel(p) }));
    return () => { void watcher.close(); };
  }

  isValidPath(path: string): boolean {
    return process.platform === 'win32' ? isValidOnWindows(path) : true;
  }
}
