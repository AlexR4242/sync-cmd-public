import type { LoggerPort } from '@sync-cmd/engine';
import { Platform, type App } from 'obsidian';
import { ReloadThrottle, type ConfigChanges } from './configReload.js';
import type { IntentStorePort, SettingsAppPort } from './controller.js';
import { INTENTS_DIR, SELF_ID, intentPath, parseIntentFile, serializeIntentFile, type AppState, type Availability, type IntentFile } from './intents.js';

/*
 * Внутренние API Obsidian — в obsidian.d.ts их нет. Имена и поведение проверены в Obsidian 1.13.7:
 *  - plugins.enabledPlugins при старте — всё из community-plugins.json, даже не загрузившееся;
 *  - plugins.plugins — только загруженные экземпляры;
 *  - enablePluginAndSave добавляет в список только успешно загруженный плагин
 *    (нет манифеста или «только для компьютера» на мобильном — false);
 *  - loadManifests перечитывает папки плагинов (новые папки без него не видны);
 *  - internalPlugins.plugins[id].enable(true)/disable(true) сами сохраняют core-plugins.json;
 *  - vault.reloadConfig перечитывает app.json и appearance.json, если они новее последнего сохранения;
 *  - customCss.requestReadThemes / requestLoadTheme / requestLoadSnippets — перечитать темы и сниппеты.
 */
interface CommunityPlugins {
  enabledPlugins: Set<string>;
  plugins: Record<string, { onExternalSettingsChange?: () => unknown } | undefined>;
  manifests: Record<string, { name?: string; isDesktopOnly?: boolean } | undefined>;
  loadManifests(): Promise<void>;
  enablePluginAndSave(id: string): Promise<boolean>;
  disablePluginAndSave(id: string): Promise<void>;
  enablePlugin(id: string): Promise<boolean>;
  disablePlugin(id: string): Promise<void>;
}
interface CorePlugin { enabled: boolean; enable(userAction: boolean): Promise<void> | void; disable(userAction: boolean): void }
interface CorePlugins { plugins: Record<string, CorePlugin | undefined> }
interface CustomCss { requestReadThemes?: () => void; requestLoadTheme?: () => void; requestLoadSnippets?: () => void }
interface VaultInternals { reloadConfig?: () => void; trigger(name: string, ...data: unknown[]): void }

export interface ObsidianInternals { plugins: CommunityPlugins; core: CorePlugins; css: CustomCss | undefined; vault: VaultInternals }

/** null — эта версия Obsidian устроена иначе: синхронизацию включения плагинов не запускаем, чтобы ничего не сломать. */
export function obsidianInternals(app: App): ObsidianInternals | null {
  const a = app as unknown as { plugins?: CommunityPlugins; internalPlugins?: CorePlugins; customCss?: CustomCss };
  const p = a.plugins;
  const c = a.internalPlugins;
  const fn = (x: unknown) => typeof x === 'function';
  if (!p || !(p.enabledPlugins instanceof Set) || typeof p.plugins !== 'object' || typeof p.manifests !== 'object') return null;
  if (!fn(p.loadManifests) || !fn(p.enablePluginAndSave) || !fn(p.disablePluginAndSave) || !fn(p.enablePlugin) || !fn(p.disablePlugin)) return null;
  if (!c || typeof c.plugins !== 'object') return null;
  return { plugins: p, core: c, css: a.customCss, vault: app.vault as unknown as VaultInternals };
}

export class ObsidianSettingsApp implements SettingsAppPort {
  constructor(private readonly o: ObsidianInternals) {}

  observe(): AppState {
    const core = new Set<string>();
    for (const [id, p] of Object.entries(this.o.core.plugins)) if (p?.enabled) core.add(id);
    return { plugins: new Set(this.o.plugins.enabledPlugins), loaded: new Set(Object.keys(this.o.plugins.plugins)), core };
  }

  async availability(refresh: boolean): Promise<Availability> {
    if (refresh) await this.o.plugins.loadManifests();
    const installed = new Map<string, { desktopOnly: boolean }>();
    for (const [id, m] of Object.entries(this.o.plugins.manifests)) if (m) installed.set(id, { desktopOnly: !!m.isDesktopOnly });
    return { installed, coreIds: new Set(Object.keys(this.o.core.plugins)), mobile: Platform.isMobile };
  }

  enablePlugin(id: string): Promise<boolean> { return this.o.plugins.enablePluginAndSave(id); }
  disablePlugin(id: string): Promise<void> { return this.o.plugins.disablePluginAndSave(id); }

  async setCore(id: string, on: boolean): Promise<void> {
    const p = this.o.core.plugins[id];
    if (!p) return;
    if (on) await p.enable(true);
    else p.disable(true);
  }

  pluginName(id: string): string {
    if (id.startsWith('core:')) return id.slice(5);
    return this.o.plugins.manifests[id]?.name ?? id;
  }
}

/** Файлы намерений лежат в .obsidian/sync-cmd/ и синхронизируются движком как обычные файлы. */
export class VaultIntentStore implements IntentStorePort {
  constructor(private readonly app: App, private readonly onWritten: (path: string) => void) {}

  async list(): Promise<IntentFile[]> {
    const a = this.app.vault.adapter;
    if (!(await a.exists(INTENTS_DIR))) return [];
    const out: IntentFile[] = [];
    for (const f of (await a.list(INTENTS_DIR)).files) {
      if (!f.endsWith('.json')) continue;
      try {
        const parsed = parseIntentFile(await a.read(f));
        if (parsed) out.push(parsed);
      } catch { /* файл мог исчезнуть между list и read — возьмём в следующий раз */ }
    }
    return out;
  }

  async write(file: IntentFile): Promise<void> {
    const a = this.app.vault.adapter;
    if (!(await a.exists(INTENTS_DIR))) await a.mkdir(INTENTS_DIR);
    const path = intentPath(file.device);
    await a.write(path, serializeIntentFile(file));
    this.onWritten(path);
  }
}

/**
 * Применить чужие правки настроек: попросить Obsidian перечитать то, что он умеет перечитывать,
 * и перезапустить плагины, которые не умеют перечитывать свои настройки сами.
 */
export class ConfigReloader {
  private readonly throttle = new ReloadThrottle({ minIntervalMs: 60_000, windowMs: 10 * 60_000, maxInWindow: 5 });
  private readonly pending = new Set<string>();

  constructor(private readonly d: {
    o: ObsidianInternals;
    configDir: string;
    log: LoggerPort;
    now: () => number;
    later: (fn: () => void, ms: number) => void;
    notice: (message: string) => void;
    name: (id: string) => string;
  }) {}

  apply(c: ConfigChanges): string[] {
    const { o } = this.d;
    if (c.reloadConfig) o.vault.reloadConfig?.();
    for (const p of c.raw) o.vault.trigger('raw', p);
    if (c.themes) { o.css?.requestReadThemes?.(); o.css?.requestLoadTheme?.(); }
    if (c.snippets) o.css?.requestLoadSnippets?.();
    const reloaded: string[] = [];
    for (const id of c.pluginData) {
      const inst = o.plugins.plugins[id];
      if (!inst) continue; // не загружен — прочитает настройки при включении
      // Умеющий перечитывать плагин Obsidian уведомит сам по событию 'raw' (время файла теперь свежее).
      if (typeof inst.onExternalSettingsChange === 'function') o.vault.trigger('raw', `${this.d.configDir}/plugins/${id}/data.json`);
      else if (this.requestReload(id)) reloaded.push(id);
    }
    for (const id of c.pluginCode) if (o.plugins.plugins[id] && !c.pluginData.includes(id) && this.requestReload(id)) reloaded.push(id);
    return reloaded;
  }

  /** @returns true — перезапуск начат сейчас */
  private requestReload(id: string): boolean {
    if (id === SELF_ID || this.pending.has(id)) return false;
    const decision = this.throttle.request(id, this.d.now());
    if (decision.kind === 'now') { void this.reload(id); return true; }
    if (decision.kind === 'later') {
      this.pending.add(id);
      this.d.later(() => { this.pending.delete(id); this.requestReload(id); }, decision.inMs);
    } else if (decision.first) {
      this.d.log.warn('plugin settings change too often, reload stopped', { id });
      this.d.notice(`Sync.CMD: настройки плагина «${this.d.name(id)}» с других устройств меняются слишком часто — применятся после перезапуска Obsidian.`);
    }
    return false;
  }

  private async reload(id: string): Promise<void> {
    const { plugins } = this.d.o;
    if (!plugins.plugins[id]) return;
    try {
      await plugins.disablePlugin(id);
      await plugins.enablePlugin(id);
      this.d.log.info('plugin reloaded with settings from other devices', { id });
    } catch (e) {
      this.d.log.warn('plugin reload failed', { id, error: String(e) });
    }
  }
}
