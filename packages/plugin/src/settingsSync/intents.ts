/**
 * Синхронизация включения плагинов через «намерения», а не через community-plugins.json.
 *
 * Файлом community-plugins.json владеет сам Obsidian: он переписывает его из памяти, и в памяти
 * у каждого устройства только то, что на нём реально загрузилось. Телефон без папки плагина или
 * с плагином «только для компьютера» неизбежно пишет урезанный список, и синхронизация файла
 * выключала бы плагины на ПК (так и случилось 22.09.2026). Поэтому сам файл у каждого устройства
 * свой, а синхронизируются намерения: каждое устройство пишет только свой файл
 * .obsidian/sync-cmd/<deviceId>.json, туда попадают только действия пользователя на этом
 * устройстве. Итог по каждому плагину — самое позднее намерение (у файла один писатель,
 * поэтому конфликтов и conflict-копий не бывает).
 */

export const INTENTS_DIR = '.obsidian/sync-cmd';
export const SELF_ID = 'sync-cmd';
/** Obsidian Sync поверх Sync.CMD — два движка на одном vault: его не включаем никогда. */
const CORE_DENY = new Set(['sync']);
/**
 * Снимок первого запуска: ниже любого настоящего действия. Он только добавляет — «выключено»
 * на новом устройстве значит «ещё не включали», а не решение пользователя.
 */
export const BOOTSTRAP_AT = 1;

export interface Intent { on: boolean; at: number }
export interface IntentFile { version: 1; device: string; name: string; entries: Record<string, Intent> }
export interface Effective extends Intent { device: string }

/**
 * Что включено сейчас. plugins — список Obsidian (enabledPlugins): при старте туда попадает всё из
 * локального community-plugins.json, даже то, что не смогло загрузиться, — по нему отличаем действия
 * пользователя. loaded — что реально работает: по нему решаем, нужно ли загрузить плагин.
 */
export interface AppState { plugins: Set<string>; loaded?: Set<string>; core: Set<string> }

/** Что установлено и может работать на этом устройстве. */
export interface Availability {
  installed: Map<string, { desktopOnly: boolean }>;
  coreIds: Set<string>;
  mobile: boolean;
}

export interface Plan {
  enablePlugins: string[];
  disablePlugins: string[];
  enableCore: string[];
  disableCore: string[];
  /** должны быть включены, но папка плагина сюда ещё не доехала */
  waiting: string[];
}

export interface Change { key: string; on: boolean }

const PLUGIN = 'plugin:';
const CORE = 'core:';

export const intentPath = (deviceId: string): string => `${INTENTS_DIR}/${deviceId}.json`;

export function parseIntentFile(text: string): IntentFile | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== 1 || typeof r.device !== 'string' || !r.device) return null;
  const entries: Record<string, Intent> = {};
  if (r.entries && typeof r.entries === 'object') {
    for (const [key, v] of Object.entries(r.entries as Record<string, unknown>)) {
      if (!(key.startsWith(PLUGIN) || key.startsWith(CORE)) || key.endsWith(':')) continue;
      const e = v as Record<string, unknown> | null;
      if (e && typeof e.on === 'boolean' && typeof e.at === 'number' && Number.isFinite(e.at)) entries[key] = { on: e.on, at: e.at };
    }
  }
  return { version: 1, device: r.device, name: typeof r.name === 'string' ? r.name : r.device, entries };
}

/** Ключи по порядку — чтобы файл менялся только там, где изменились намерения. */
export function serializeIntentFile(f: IntentFile): string {
  const entries: Record<string, Intent> = {};
  for (const key of Object.keys(f.entries).sort()) entries[key] = f.entries[key]!;
  return `${JSON.stringify({ version: 1, device: f.device, name: f.name, entries }, null, 2)}\n`;
}

/** По каждому ключу — самое позднее намерение; при равном времени решает id устройства (одинаково везде). */
export function mergeIntents(files: IntentFile[]): Map<string, Effective> {
  const out = new Map<string, Effective>();
  for (const f of files) {
    for (const [key, e] of Object.entries(f.entries)) {
      const best = out.get(key);
      if (!best || e.at > best.at || (e.at === best.at && f.device > best.device)) out.set(key, { on: e.on, at: e.at, device: f.device });
    }
  }
  return out;
}

/** Что пользователь переключил на этом устройстве с прошлого раза. Sync.CMD и Obsidian Sync не считаются. */
export function detectChanges(known: AppState, current: AppState): Change[] {
  const out: Change[] = [];
  const diff = (prefix: string, was: Set<string>, now: Set<string>, skip: (id: string) => boolean) => {
    for (const id of now) if (!was.has(id) && !skip(id)) out.push({ key: prefix + id, on: true });
    for (const id of was) if (!now.has(id) && !skip(id)) out.push({ key: prefix + id, on: false });
  };
  diff(PLUGIN, known.plugins, current.plugins, (id) => id === SELF_ID);
  diff(CORE, known.core, current.core, (id) => CORE_DENY.has(id));
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Отметка нового действия: позже всего, что устройство уже видело, даже если его часы отстают.
 * Иначе действие на телефоне с отстающими часами проигрывало бы более раннему действию на ПК.
 */
export function nextStamp(now: number, maxSeen: number): number {
  return Math.max(now, maxSeen + 1);
}

/** Снимок первого запуска: только включённое (см. BOOTSTRAP_AT). */
export function bootstrapEntries(current: AppState, avail: Availability): Change[] {
  const out: Change[] = [];
  for (const id of current.plugins) {
    const m = avail.installed.get(id);
    if (id === SELF_ID || (m && avail.mobile && m.desktopOnly)) continue;
    out.push({ key: PLUGIN + id, on: true });
  }
  for (const id of current.core) if (!CORE_DENY.has(id)) out.push({ key: CORE + id, on: true });
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** Что сделать на этом устройстве, чтобы прийти к общему состоянию. */
export function planActions(effective: Map<string, Effective>, current: AppState, avail: Availability): Plan {
  const plan: Plan = { enablePlugins: [], disablePlugins: [], enableCore: [], disableCore: [], waiting: [] };
  for (const key of [...effective.keys()].sort()) {
    const e = effective.get(key)!;
    if (key.startsWith(PLUGIN)) {
      const id = key.slice(PLUGIN.length);
      if (id === SELF_ID) continue;
      const listed = current.plugins.has(id);
      const running = current.loaded ? current.loaded.has(id) : listed;
      if (e.on && !running) {
        const m = avail.installed.get(id);
        if (!m) plan.waiting.push(id);
        else if (!(avail.mobile && m.desktopOnly)) plan.enablePlugins.push(id);
      } else if (!e.on && (listed || running)) {
        plan.disablePlugins.push(id);
      }
    } else if (key.startsWith(CORE)) {
      const id = key.slice(CORE.length);
      if (CORE_DENY.has(id) || !avail.coreIds.has(id)) continue;
      const has = current.core.has(id);
      if (e.on && !has) plan.enableCore.push(id);
      else if (!e.on && has) plan.disableCore.push(id);
    }
  }
  return plan;
}
