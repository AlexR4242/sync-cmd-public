import {
  BOOTSTRAP_AT,
  bootstrapEntries,
  detectChanges,
  mergeIntents,
  nextStamp,
  planActions,
  type AppState,
  type Availability,
  type Change,
  type IntentFile,
} from './intents.js';

/** Приложение глазами синхронизации: что включено, что установлено, как включить. */
export interface SettingsAppPort {
  observe(): AppState;
  /** refresh — перечитать манифесты: папки плагинов приезжают синхронизацией, Obsidian их сам не видит */
  availability(refresh: boolean): Promise<Availability>;
  /** false — не загрузился (нет манифеста, «только для компьютера» на мобильном, ошибка) */
  enablePlugin(id: string): Promise<boolean>;
  disablePlugin(id: string): Promise<void>;
  setCore(id: string, on: boolean): Promise<void>;
}

/** Файлы намерений всех устройств на диске этого устройства. */
export interface IntentStorePort {
  list(): Promise<IntentFile[]>;
  write(file: IntentFile): Promise<void>;
}

/** Состояние после прошлого прохода — с ним сравниваем, чтобы отличить действие пользователя от своего. */
export interface KnownPort {
  get(): AppState | null;
  set(state: AppState): Promise<void>;
}

export interface TickResult {
  /** сколько намерений этого устройства записано */
  published: number;
  enabled: string[];
  disabled: string[];
  waiting: string[];
}

const EMPTY: TickResult = { published: 0, enabled: [], disabled: [], waiting: [] };

export interface SettingsSyncDeps {
  deviceId: string;
  deviceName: string;
  app: SettingsAppPort;
  store: IntentStorePort;
  known: KnownPort;
  now: () => number;
}

/**
 * Один проход: сначала свои ручные переключения — в свой файл, потом общее состояние — в приложение.
 * Порядок важен: если сначала применить чужое, собственное применение нельзя будет отличить от действия
 * пользователя. После прохода запоминаем, что получилось, — это «известное» для следующего раза.
 */
export class SettingsSync {
  private refresh = true;
  private running: Promise<TickResult> | null = null;
  /** не загрузились (ошибка в onload) — не повторяем каждый проход, пока не изменятся папки плагинов */
  private readonly failed = new Set<string>();

  constructor(private readonly d: SettingsSyncDeps) {}

  /** Папки плагинов изменились (приехали, удалились, обновились) — перечитать манифесты и повторить неудачные. */
  markPluginsChanged(): void {
    this.refresh = true;
    this.failed.clear();
  }

  /** Проходы не накладываются: второй вызов во время первого получает его результат. */
  tick(): Promise<TickResult> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run(): Promise<TickResult> {
    const files = await this.d.store.list();
    const own: IntentFile = files.find((f) => f.device === this.d.deviceId) ?? { version: 1, device: this.d.deviceId, name: this.d.deviceName, entries: {} };
    const others = files.filter((f) => f.device !== this.d.deviceId);
    let maxSeen = 0;
    for (const f of files) for (const e of Object.values(f.entries)) maxSeen = Math.max(maxSeen, e.at);

    const avail = await this.d.app.availability(this.refresh);
    this.refresh = false;
    const current = this.d.app.observe();
    const known = this.d.known.get();

    let changes: (Change & { at: number })[];
    if (known === null) {
      changes = bootstrapEntries(current, avail).filter((c) => !(c.key in own.entries)).map((c) => ({ ...c, at: BOOTSTRAP_AT }));
    } else {
      const stamp = nextStamp(this.d.now(), maxSeen);
      changes = detectChanges(known, current).map((c) => ({ ...c, at: stamp }));
    }
    if (changes.length > 0 || own.name !== this.d.deviceName) {
      for (const c of changes) own.entries[c.key] = { on: c.on, at: c.at };
      own.name = this.d.deviceName;
      await this.d.store.write(own);
    }

    const plan = planActions(mergeIntents([...others, own]), current, avail);
    const result: TickResult = { ...EMPTY, published: changes.length, enabled: [], disabled: [], waiting: plan.waiting };
    for (const id of plan.enablePlugins) {
      if (this.failed.has(id)) continue;
      const ok = await this.d.app.enablePlugin(id).catch(() => false);
      if (ok) result.enabled.push(id);
      else this.failed.add(id);
    }
    for (const id of plan.disablePlugins) { await this.d.app.disablePlugin(id); result.disabled.push(id); }
    for (const id of plan.enableCore) { await this.d.app.setCore(id, true); result.enabled.push(`core:${id}`); }
    for (const id of plan.disableCore) { await this.d.app.setCore(id, false); result.disabled.push(`core:${id}`); }

    await this.d.known.set(this.d.app.observe());
    return result;
  }
}
