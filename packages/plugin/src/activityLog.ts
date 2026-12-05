import type { SyncActivityAction, SyncActivityEvent } from '@sync-cmd/engine';
import { pt, resolvePluginLocale, type PluginLocale } from './i18n.js';

const ACTION_KEYS: Record<SyncActivityAction, Parameters<typeof pt>[1]> = {
  download: 'act.download',
  upload: 'act.upload',
  'delete-local': 'act.deleteLocal',
  'delete-remote': 'act.deleteRemote',
  'rename-local': 'act.renameLocal',
  'rename-remote': 'act.renameRemote',
  merge: 'act.merge',
  conflict: 'act.conflict',
  error: 'act.error',
};

export function formatActivityAction(action: SyncActivityAction, locale: PluginLocale = 'ru'): string {
  return pt(resolvePluginLocale(locale), ACTION_KEYS[action]);
}

/**
 * Кольцевой буфер последних событий синхронизации в памяти (новые — сверху).
 */
export class ActivityLog {
  private readonly items: SyncActivityEvent[] = [];

  constructor(private readonly maxEntries = 200) {}

  push(ev: SyncActivityEvent): void {
    this.items.unshift(ev);
    if (this.items.length > this.maxEntries) this.items.length = this.maxEntries;
  }

  entries(): SyncActivityEvent[] {
    return [...this.items];
  }

  errors(): SyncActivityEvent[] {
    return this.items.filter((e) => e.action === 'error' || e.action === 'conflict');
  }

  clear(): void {
    this.items.length = 0;
  }

  get size(): number {
    return this.items.length;
  }
}
