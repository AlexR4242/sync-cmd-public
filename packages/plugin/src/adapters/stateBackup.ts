import type { PathEntry, StateExport } from '@sync-cmd/engine';
import type { App } from 'obsidian';
import type { StateKey } from './state.js';

/**
 * Резервная копия состояния движка в папке плагина (не синхронизируется).
 *
 * Android WebView при повреждении IndexedDB (приложение убили посреди записи) удаляет базу целиком —
 * это видно в журнале: «IndexedDB recovering from a corrupted (and deleted) database». Без копии устройство
 * после этого синхронизируется как новое: мастер объединения, сравнение без базы, conflict-копии.
 * Ячеек две и пишутся по очереди: если оборвётся запись одной, останется другая.
 */
export interface BackupFile extends StateExport {
  version: 1;
  vaultId: string;
  deviceId: string;
  savedAt: number;
}

export function encodeBackup(key: StateKey, data: StateExport, now: number): string {
  const file: BackupFile = { version: 1, vaultId: key.vaultId, deviceId: key.deviceId, savedAt: now, lastSeq: data.lastSeq, entries: data.entries };
  return JSON.stringify(file);
}

const isEntry = (e: unknown): e is PathEntry => {
  const x = e as Record<string, unknown> | null;
  return !!x && typeof x.path === 'string' && (x.kind === 'file' || x.kind === 'dir') && typeof x.seq === 'number'
    && (x.hash === null || typeof x.hash === 'string') && typeof x.size === 'number';
};

/** null — битая, оборванная или чужая копия. */
export function decodeBackup(text: string, key: StateKey): BackupFile | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  const f = raw as Partial<BackupFile> | null;
  if (!f || f.version !== 1 || f.vaultId !== key.vaultId || f.deviceId !== key.deviceId) return null;
  if (typeof f.lastSeq !== 'number' || typeof f.savedAt !== 'number' || !Array.isArray(f.entries)) return null;
  for (const pair of f.entries) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !isEntry(pair[1])) return null;
  }
  return f as BackupFile;
}

export function pickNewest(backups: (BackupFile | null)[]): BackupFile | null {
  let best: BackupFile | null = null;
  for (const b of backups) {
    if (b && (!best || b.lastSeq > best.lastSeq || (b.lastSeq === best.lastSeq && b.savedAt > best.savedAt))) best = b;
  }
  return best;
}

export class VaultStateBackup {
  private readonly paths: [string, string];
  private readonly legacyPaths: [string, string];
  private slot = 0;
  private lastSaved = '';

  constructor(private readonly app: App, private readonly key: StateKey, pluginDir: string) {
    const safeDevice = key.deviceId.replace(/[^A-Za-z0-9_-]/g, '_');
    this.paths = [`${pluginDir}/state-backup-${safeDevice}-1.json`, `${pluginDir}/state-backup-${safeDevice}-2.json`];
    this.legacyPaths = [`${pluginDir}/state-backup-1.json`, `${pluginDir}/state-backup-2.json`];
  }

  /** Пишет по очереди в две ячейки своего устройства; одинаковое состояние повторно не пишет. */
  async save(data: StateExport): Promise<void> {
    const body = JSON.stringify(data);
    if (body === this.lastSaved) return;
    await this.app.vault.adapter.write(this.paths[this.slot]!, encodeBackup(this.key, data, Date.now()));
    this.slot = this.slot === 0 ? 1 : 0;
    this.lastSaved = body;
  }

  async load(): Promise<BackupFile | null> {
    const found: (BackupFile | null)[] = [];
    for (const p of [...this.paths, ...this.legacyPaths]) {
      try {
        if (await this.app.vault.adapter.exists(p)) found.push(decodeBackup(await this.app.vault.adapter.read(p), this.key));
      } catch { found.push(null); }
    }
    return pickNewest(found);
  }

  async remove(): Promise<void> {
    for (const p of this.paths) {
      try { if (await this.app.vault.adapter.exists(p)) await this.app.vault.adapter.remove(p); } catch { /* не критично */ }
    }
    for (const p of this.legacyPaths) {
      try {
        if (await this.app.vault.adapter.exists(p) && decodeBackup(await this.app.vault.adapter.read(p), this.key)) {
          await this.app.vault.adapter.remove(p);
        }
      } catch { /* не критично */ }
    }
  }
}
