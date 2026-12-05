import { RELEASE_DIR } from '../selfUpdate.js';
import { SELF_ID } from './intents.js';

/**
 * Что делать после того, как движок записал чужие правки в папку настроек Obsidian.
 *
 * Obsidian замечает внешние правки своих файлов только через наблюдатель за файловой системой —
 * на телефоне его нет вовсе. А и заметив, перечитывает не всё: список включённых плагинов — никогда,
 * настройки плагина — только если плагин это умеет (onExternalSettingsChange). Остальные плагины
 * живут со старыми настройками в памяти и при следующем сохранении затирают приехавшие.
 */
export interface ConfigChanges {
  /** app.json / appearance.json — vault.reloadConfig() */
  reloadConfig: boolean;
  /** прочие файлы верхнего уровня (hotkeys.json, настройки встроенных плагинов) — событие 'raw', на которое Obsidian подписан сам */
  raw: string[];
  themes: boolean;
  snippets: boolean;
  /** плагины, чей data.json приехал */
  pluginData: string[];
  /** плагины, чей код или манифест приехал (или папка появилась/исчезла) */
  pluginCode: string[];
  /** файлы намерений других устройств */
  intents: boolean;
  /** приехал релиз Sync.CMD с другого устройства */
  release: boolean;
}

/** Их синхронизация идёт намерениями или не идёт вовсе. */
const OWN_FILES = new Set(['community-plugins.json', 'core-plugins.json', 'workspace.json', 'workspace-mobile.json']);

export function classifyConfigPaths(paths: string[], configDir: string): ConfigChanges {
  const out: ConfigChanges = { reloadConfig: false, raw: [], themes: false, snippets: false, pluginData: [], pluginCode: [], intents: false, release: false };
  const raw = new Set<string>();
  const data = new Set<string>();
  const code = new Set<string>();
  const prefix = `${configDir}/`;
  for (const p of paths) {
    if (p.startsWith(`${RELEASE_DIR}/`)) {
      out.release = true;
      continue;
    }
    if (!p.startsWith(prefix)) continue;
    const parts = p.slice(prefix.length).split('/');
    const [head, second, third] = parts;
    if (parts.length === 1) {
      if (head === 'app.json' || head === 'appearance.json') out.reloadConfig = true;
      else if (!OWN_FILES.has(head!) && head!.endsWith('.json')) raw.add(p);
    } else if (head === 'themes') {
      out.themes = true;
    } else if (head === 'snippets') {
      out.snippets = true;
    } else if (head === 'sync-cmd') {
      out.intents = true;
    } else if (head === 'plugins' && second && second !== SELF_ID) {
      if (third === 'data.json' && parts.length === 3) data.add(second);
      else code.add(second);
    }
  }
  out.raw = [...raw].sort();
  out.pluginData = [...data].sort();
  out.pluginCode = [...code].sort();
  return out;
}

export type ThrottleDecision = { kind: 'now' } | { kind: 'later'; inMs: number } | { kind: 'stopped'; first: boolean };

/**
 * Перезапуск плагина, чтобы он прочитал приехавшие настройки, — не чаще раза в minIntervalMs и не больше
 * maxInWindow раз за windowMs. Плагин, который при загрузке сам переписывает свои настройки (например,
 * время последнего открытия), иначе гонял бы перезапуски по кругу между устройствами.
 */
export class ReloadThrottle {
  private readonly history = new Map<string, number[]>();
  private readonly stopped = new Set<string>();

  constructor(private readonly o: { minIntervalMs: number; windowMs: number; maxInWindow: number }) {}

  request(id: string, now: number): ThrottleDecision {
    if (this.stopped.has(id)) return { kind: 'stopped', first: false };
    const recent = (this.history.get(id) ?? []).filter((t) => now - t < this.o.windowMs);
    const last = recent[recent.length - 1];
    if (last !== undefined && now - last < this.o.minIntervalMs) return { kind: 'later', inMs: this.o.minIntervalMs - (now - last) };
    if (recent.length >= this.o.maxInWindow) {
      this.stopped.add(id);
      this.history.delete(id);
      return { kind: 'stopped', first: true };
    }
    recent.push(now);
    this.history.set(id, recent);
    return { kind: 'now' };
  }
}
