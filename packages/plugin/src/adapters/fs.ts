import type { FileSystemPort, FsCapabilities, FsEvent, ListEntry, Stat } from '@sync-cmd/engine';
import { isValidOnWindows } from '@sync-cmd/protocol';
import { Platform, TFolder, type App, type EventRef, type TAbstractFile } from 'obsidian';
import { RELEASE_DIR } from '../selfUpdate.js';

/**
 * FileSystemPort поверх Obsidian Vault API.
 * Пишем и переименовываем через adapter (сырой доступ), а не через FileManager: ссылки в
 * заметках при переименовании обновило устройство-источник, и эти правки приедут отдельно.
 */
export class ObsidianFs implements FileSystemPort {
  readonly capabilities: FsCapabilities;

  private constructor(private readonly app: App, caseSensitive: boolean) {
    this.capabilities = { caseSensitive, streaming: false };
  }

  /**
   * Чувствительность к регистру — свойство файловой системы, а не платформы: внешняя память Android
   * (/sdcard) сворачивает регистр как Windows, хотя ядро — Linux. Поэтому пробуем на месте:
   * пишем файл с одним регистром и смотрим, виден ли он под другим.
   */
  static async create(app: App): Promise<ObsidianFs> {
    const guess = Platform.isLinux && !Platform.isAndroidApp;
    const dir = '.obsidian/plugins/sync-cmd';
    const probe = `${dir}/.CaseProbe-${Date.now().toString(36)}`;
    let caseSensitive = guess;
    try {
      if (!(await app.vault.adapter.exists(dir))) return new ObsidianFs(app, guess);
      await app.vault.adapter.write(probe, '');
      caseSensitive = !(await app.vault.adapter.exists(probe.toLowerCase()));
      await app.vault.adapter.remove(probe);
    } catch { /* не смогли проверить — остаёмся при догадке по платформе */ }
    return new ObsidianFs(app, caseSensitive);
  }

  private get adapter() {
    return this.app.vault.adapter;
  }

  async *list(): AsyncIterable<ListEntry> {
    // Проиндексированные файлы и папки — из кеша vault (быстро, со stat); .obsidian — обходом adapter.list.
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (f.path === '/' || f.path === '') continue;
      if (f instanceof TFolder) yield { path: f.path, kind: 'dir', size: 0, mtime: 0 };
      else {
        const tf = f as TAbstractFile & { stat?: { mtime: number; size: number } };
        yield { path: f.path, kind: 'file', size: tf.stat?.size ?? 0, mtime: tf.stat?.mtime ?? 0 };
      }
    }
    yield* this.walkHidden(this.app.vault.configDir);
  }

  private async *walkHidden(dir: string): AsyncIterable<ListEntry> {
    let listed: { files: string[]; folders: string[] };
    try {
      listed = await this.adapter.list(dir);
    } catch {
      return;
    }
    const st = await this.adapter.stat(dir);
    yield { path: dir, kind: 'dir', size: 0, mtime: st?.mtime ?? 0 };
    for (const f of listed.files) {
      const s = await this.adapter.stat(f);
      if (s) yield { path: f, kind: 'file', size: s.size, mtime: s.mtime };
    }
    for (const d of listed.folders) yield* this.walkHidden(d);
  }

  async stat(path: string): Promise<Stat | null> {
    const s = await this.adapter.stat(path);
    return s ? { kind: s.type === 'folder' ? 'dir' : 'file', size: s.size, mtime: s.mtime } : null;
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.adapter.readBinary(path));
  }

  async writeAtomic(path: string, data: Uint8Array, opts?: { mtime?: number }): Promise<void> {
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    await this.adapter.writeBinary(path, buf, opts?.mtime ? { mtime: opts.mtime } : undefined);
  }

  async mkdir(path: string): Promise<void> {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!(await this.adapter.exists(dir))) {
        try { await this.adapter.mkdir(dir); } catch (e) { if (!(await this.adapter.exists(dir))) throw e; }
      }
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await this.adapter.rename(from, to);
  }

  async remove(path: string): Promise<void> {
    // Пустую папку — сразу: в .trash ей нечего хранить, а мусор там раздражает.
    const st = await this.adapter.stat(path);
    if (st?.type === 'folder') {
      const { files, folders } = await this.adapter.list(path);
      if (files.length === 0 && folders.length === 0) { await this.adapter.rmdir(path, false); return; }
    }
    // Релизы Sync.CMD — копии кода, которые всегда можно получить снова; каждый новый убирает прежний,
    // и через корзину на каждом устройстве копились бы старые сборки.
    if (path.startsWith(`${RELEASE_DIR}/`)) {
      if (st?.type === 'folder') await this.adapter.rmdir(path, true);
      else await this.adapter.remove(path);
      return;
    }
    // В корзину vault (.trash), не безвозвратно — как «удалить» в самом Obsidian.
    try {
      await this.adapter.trashLocal(path);
    } catch {
      const s = await this.adapter.stat(path);
      if (s?.type === 'folder') await this.adapter.rmdir(path, true);
      else await this.adapter.remove(path);
    }
  }

  watch(cb: (ev: FsEvent) => void): () => void {
    const v = this.app.vault;
    const refs: EventRef[] = [
      v.on('create', (f) => cb({ type: 'create', path: f.path })),
      v.on('modify', (f) => cb({ type: 'modify', path: f.path })),
      v.on('delete', (f) => cb({ type: 'delete', path: f.path })),
      v.on('rename', (f, old) => cb({ type: 'rename', path: f.path, oldPath: old })),
    ];
    return () => refs.forEach((r) => v.offref(r));
  }

  isValidPath(path: string): boolean {
    return Platform.isWin ? isValidOnWindows(path) : true;
  }
}
