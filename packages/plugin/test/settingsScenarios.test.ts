import { describe, expect, it } from 'vitest';
import { SettingsSync, type IntentStorePort, type KnownPort, type SettingsAppPort } from '../src/settingsSync/controller.js';
import { SELF_ID, mergeIntents, parseIntentFile, type AppState, type Availability, type IntentFile } from '../src/settingsSync/intents.js';

/**
 * Макет Obsidian с тем же поведением, что у настоящего (повторяет поведение Obsidian 1.13.7, проверено в эмуляторе):
 * enablePlugin возвращает false, если манифеста нет или плагин «только для компьютера» на мобильном;
 * новые папки плагинов видны только после loadManifests (у нас — availability(true)).
 */
class ObsidianModel implements SettingsAppPort {
  readonly folders = new Map<string, { desktopOnly: boolean }>([[SELF_ID, { desktopOnly: false }]]);
  private manifests = new Map<string, { desktopOnly: boolean }>();
  /** enabledPlugins: локальный community-plugins.json — в том числе то, что не смогло загрузиться */
  readonly intended = new Set<string>([SELF_ID]);
  /** что реально работает */
  readonly running = new Set<string>([SELF_ID]);
  readonly core = new Map<string, boolean>([['graph', true], ['backlink', true], ['canvas', false]]);
  constructor(readonly mobile: boolean) {}

  install(id: string, desktopOnly = false): void { this.folders.set(id, { desktopOnly }); }
  /** запуск Obsidian: enabledPlugins — из файла, загружается то, что может */
  loadAtStartup(): void {
    this.manifests = new Map(this.folders);
    this.running.clear();
    for (const id of this.intended) if (this.loadable(id)) this.running.add(id);
  }
  loadable(id: string): boolean {
    const m = this.manifests.get(id);
    return !!m && !(this.mobile && m.desktopOnly);
  }
  /** как переключатель в настройках Obsidian: включить можно только то, что загружается */
  userToggle(id: string, on: boolean): void {
    if (on && this.loadable(id)) { this.intended.add(id); this.running.add(id); }
    if (!on) { this.intended.delete(id); this.running.delete(id); }
  }

  observe(): AppState {
    return { plugins: new Set(this.intended), loaded: new Set(this.running), core: new Set([...this.core].filter(([, v]) => v).map(([k]) => k)) };
  }
  async availability(refresh: boolean): Promise<Availability> {
    if (refresh) this.manifests = new Map(this.folders);
    return { installed: new Map(this.manifests), coreIds: new Set(this.core.keys()), mobile: this.mobile };
  }
  /** как enablePluginAndSave: в списке оказывается только успешно загруженное */
  async enablePlugin(id: string): Promise<boolean> {
    if (!this.loadable(id)) return false;
    this.intended.add(id);
    this.running.add(id);
    return true;
  }
  async disablePlugin(id: string): Promise<void> { this.intended.delete(id); this.running.delete(id); }
  async setCore(id: string, on: boolean): Promise<void> { if (this.core.has(id)) this.core.set(id, on); }
}

/** Сервер — только файлы намерений: движок синхронизации моделируем явными шагами sync(). */
class Server { readonly files = new Map<string, string>(); }

class Device {
  readonly app: ObsidianModel;
  /** копии файлов намерений на диске устройства */
  readonly disk = new Map<string, string>();
  private knownState: AppState | null = null;
  readonly ctl: SettingsSync;
  constructor(readonly id: string, mobile: boolean, private readonly server: Server, clock: () => number) {
    this.app = new ObsidianModel(mobile);
    const store: IntentStorePort = {
      list: async () => [...this.disk.values()].map(parseIntentFile).filter((f): f is IntentFile => f !== null),
      write: async (f) => { this.disk.set(f.device, JSON.stringify(f)); },
    };
    const known: KnownPort = { get: () => this.knownState, set: async (s) => { this.knownState = s; } };
    this.ctl = new SettingsSync({ deviceId: id, deviceName: id, app: this.app, store, known, now: clock });
  }
  /** в локальном community-plugins.json уже что-то записано (до запуска Obsidian) */
  intendedFromOldFile(ids: string[]): void { for (const id of ids) this.app.intended.add(id); }
  /** один цикл движка: своё — на сервер, чужое — к себе */
  sync(): void {
    const own = this.disk.get(this.id);
    if (own) this.server.files.set(this.id, own);
    for (const [dev, text] of this.server.files) if (dev !== this.id) this.disk.set(dev, text);
  }
  effective(): Map<string, boolean> {
    const eff = mergeIntents([...this.disk.values()].map(parseIntentFile).filter((f): f is IntentFile => f !== null));
    return new Map([...eff].map(([k, v]) => [k, v.on]));
  }
}

function world(clockStart = 1_000) {
  let t = clockStart;
  const server = new Server();
  const skews = new Map<string, number>();
  const make = (id: string, mobile: boolean, skew = 0) => { skews.set(id, skew); return new Device(id, mobile, server, () => (t += 1) + skew); };
  return { server, make, advance: (ms: number) => { t += ms; } };
}

/** синхронизировать и применить, пока всё не успокоится */
async function settle(devices: Device[]): Promise<void> {
  for (let round = 0; round < 6; round++) {
    for (const d of devices) { await d.ctl.tick(); d.sync(); }
    for (const d of devices) d.sync();
  }
}

describe('включение плагинов между ПК и телефоном', () => {
  it('первая встреча: наборы объединяются, ничего не выключается', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const id of ['dataview', 'kanban', 'card-board']) { pc.app.install(id); phone.app.install(id); }
    pc.app.loadAtStartup(); phone.app.loadAtStartup();
    pc.app.userToggle('dataview', true); pc.app.userToggle('kanban', true);
    phone.app.userToggle('card-board', true); // на телефоне был свой набор

    await settle([pc, phone]);

    expect([...phone.app.running].sort()).toEqual(['card-board', 'dataview', 'kanban', SELF_ID]);
    expect([...pc.app.running].sort()).toEqual(['card-board', 'dataview', 'kanban', SELF_ID]);
  });

  it('телефон обновился раньше ПК: его маленький набор не выключает плагины ПК', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const id of ['dataview', 'kanban']) { pc.app.install(id); phone.app.install(id); }
    pc.app.loadAtStartup(); phone.app.loadAtStartup();
    pc.app.userToggle('dataview', true); pc.app.userToggle('kanban', true);

    await phone.ctl.tick(); phone.sync(); // телефон первым публикует снимок (там включён только Sync.CMD)
    pc.sync(); await pc.ctl.tick(); pc.sync();
    await settle([pc, phone]);

    expect([...pc.app.running].sort()).toEqual(['dataview', 'kanban', SELF_ID]);
    expect([...phone.app.running].sort()).toEqual(['dataview', 'kanban', SELF_ID]);
  });

  it('но выключение, сделанное руками до прихода нового устройства, остаётся в силе', async () => {
    const w = world();
    const pc = w.make('pc', false);
    pc.app.install('kanban'); pc.app.loadAtStartup(); pc.app.userToggle('kanban', true);
    await settle([pc]);
    pc.app.userToggle('kanban', false);
    await settle([pc]);

    const phone = w.make('phone', true);
    phone.app.install('kanban'); phone.app.loadAtStartup(); phone.app.userToggle('kanban', true);
    await settle([pc, phone]);

    expect(phone.app.running.has('kanban')).toBe(false);
    expect(pc.app.running.has('kanban')).toBe(false);
  });

  it('включили на ПК — включилось на телефоне; выключили — выключилось', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const d of [pc, phone]) { d.app.install('dataview'); d.app.loadAtStartup(); }
    await settle([pc, phone]);

    pc.app.userToggle('dataview', true);
    await settle([pc, phone]);
    expect(phone.app.running.has('dataview')).toBe(true);

    pc.app.userToggle('dataview', false);
    await settle([pc, phone]);
    expect(phone.app.running.has('dataview')).toBe(false);
  });

  it('папка плагина ещё не доехала до телефона: он ждёт, а у ПК ничего не вычёркивает', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    pc.app.install('calendar'); pc.app.loadAtStartup(); phone.app.loadAtStartup();
    await settle([pc, phone]);
    pc.app.userToggle('calendar', true);
    await settle([pc, phone]);

    expect(phone.app.running.has('calendar')).toBe(false);
    expect(pc.app.running.has('calendar')).toBe(true);
    expect(pc.effective().get('plugin:calendar')).toBe(true);

    phone.app.install('calendar'); // файловая синхронизация привезла папку
    phone.ctl.markPluginsChanged();
    await settle([pc, phone]);
    expect(phone.app.running.has('calendar')).toBe(true);
  });

  it('плагин «только для компьютера» телефон пропускает и не выключает на ПК', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const d of [pc, phone]) { d.app.install('excalidraw', true); d.app.loadAtStartup(); }
    pc.app.userToggle('excalidraw', true);
    await settle([pc, phone]);
    // Телефон живёт своей жизнью: переключает другие плагины, перезапускается.
    phone.app.install('dataview'); phone.app.loadAtStartup(); phone.ctl.markPluginsChanged();
    phone.app.userToggle('dataview', true);
    await settle([pc, phone]);

    expect(phone.app.running.has('excalidraw')).toBe(false);
    expect(pc.app.running.has('excalidraw')).toBe(true);
    expect(pc.effective().get('plugin:excalidraw')).toBe(true);
  });

  it('разные плагины офлайн на двух устройствах — применяются оба', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const d of [pc, phone]) { d.app.install('a'); d.app.install('b'); d.app.loadAtStartup(); }
    await settle([pc, phone]);

    pc.app.userToggle('a', true); await pc.ctl.tick(); // без sync — офлайн
    phone.app.userToggle('b', true); await phone.ctl.tick();
    await settle([pc, phone]);

    for (const d of [pc, phone]) expect([...d.app.running].sort()).toEqual(['a', 'b', SELF_ID]);
  });

  it('один и тот же плагин офлайн в разные стороны — оба устройства сходятся к одному ответу', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const d of [pc, phone]) { d.app.install('a'); d.app.loadAtStartup(); d.app.userToggle('a', true); }
    await settle([pc, phone]);

    pc.app.userToggle('a', false); await pc.ctl.tick();
    phone.app.userToggle('a', false); phone.app.userToggle('a', true); await phone.ctl.tick();
    await settle([pc, phone]);

    expect(pc.app.running.has('a')).toBe(phone.app.running.has('a'));
    expect(pc.effective()).toEqual(phone.effective());
  });

  it('часы телефона отстают на час, но его последнее действие всё равно побеждает', async () => {
    const w = world(10_000_000);
    const pc = w.make('pc', false);
    const phone = w.make('phone', true, -3_600_000);
    for (const d of [pc, phone]) { d.app.install('a'); d.app.loadAtStartup(); }
    await settle([pc, phone]);
    pc.app.userToggle('a', true);
    await settle([pc, phone]);
    expect(phone.app.running.has('a')).toBe(true);

    phone.app.userToggle('a', false);
    await settle([pc, phone]);
    expect(pc.app.running.has('a')).toBe(false);
  });

  it('встроенные плагины тоже синхронизируются', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const d of [pc, phone]) d.app.loadAtStartup();
    await settle([pc, phone]);
    await pc.app.setCore('canvas', true);
    await pc.app.setCore('graph', false);
    await settle([pc, phone]);
    expect(phone.app.core.get('canvas')).toBe(true);
    expect(phone.app.core.get('graph')).toBe(false);
  });

  it('Sync.CMD не выключает сам себя, даже если так записано в чужом файле', async () => {
    const w = world();
    const pc = w.make('pc', false);
    pc.app.loadAtStartup();
    pc.disk.set('evil', JSON.stringify({ version: 1, device: 'evil', name: 'evil', entries: { [`plugin:${SELF_ID}`]: { on: false, at: 9e15 } } }));
    await pc.ctl.tick();
    expect(pc.app.running.has(SELF_ID)).toBe(true);
  });

  // Obsidian при старте кладёт в enabledPlugins всё из локального community-plugins.json и загружает
  // то, что может. Плагин, который он загрузил сам, — не действие пользователя.
  it('после перезапуска телефона плагин, загруженный самим Obsidian, не становится намерением включить', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    pc.app.install('x'); pc.app.loadAtStartup(); pc.app.userToggle('x', true);
    phone.intendedFromOldFile(['x']); // локальный список остался со времён синхронизации файла целиком
    phone.app.loadAtStartup(); // папки x на телефоне ещё нет — не загружен
    await settle([pc, phone]);
    pc.app.userToggle('x', false); // на ПК выключили руками
    await settle([pc, phone]);

    phone.app.install('x'); // папка доехала
    phone.app.loadAtStartup(); // перезапуск Obsidian на телефоне
    await settle([pc, phone]);

    expect(pc.app.running.has('x')).toBe(false);
    expect(phone.app.running.has('x')).toBe(false);
  });

  it('плагин, падающий при загрузке, не пытаемся включать каждые 5 секунд — только когда изменятся папки', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    for (const d of [pc, phone]) { d.app.install('broken'); d.app.loadAtStartup(); }
    pc.app.userToggle('broken', true);
    await settle([pc]);
    phone.sync();
    let attempts = 0;
    phone.app.enablePlugin = async () => { attempts++; return false; }; // onload бросает исключение
    for (let i = 0; i < 5; i++) await phone.ctl.tick();
    expect(attempts).toBe(1);

    phone.ctl.markPluginsChanged(); // приехала новая версия плагина
    await phone.ctl.tick();
    expect(attempts).toBe(2);

    // Исключение из onload не роняет весь проход и тоже считается неудачей.
    phone.app.enablePlugin = async () => { attempts++; throw new Error('onload упал'); };
    phone.ctl.markPluginsChanged();
    for (let i = 0; i < 3; i++) await phone.ctl.tick();
    expect(attempts).toBe(3);
  });

  it('папка доехала без перезапуска: плагин из общего состояния включается сразу', async () => {
    const w = world();
    const pc = w.make('pc', false);
    const phone = w.make('phone', true);
    pc.app.install('x'); pc.app.loadAtStartup(); pc.app.userToggle('x', true);
    phone.intendedFromOldFile(['x']); // в локальном списке x уже есть, но загрузиться ему было не из чего
    phone.app.loadAtStartup();
    await settle([pc, phone]);
    expect(phone.app.running.has('x')).toBe(false);

    phone.app.install('x');
    phone.ctl.markPluginsChanged();
    await settle([pc, phone]);
    expect(phone.app.running.has('x')).toBe(true);
  });
});

describe('случайные сценарии: три устройства, поздние папки, «только для компьютера», офлайн', () => {
  // ГПСЧ с зерном — сценарий воспроизводим по номеру.
  const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };

  for (let seed = 1; seed <= 60; seed++) {
    it(`seed ${seed}: устройства сходятся, телефон не вычёркивает то, что не может запустить`, async () => {
      const r = rng(seed);
      const w = world();
      const devices = [w.make('pc', false), w.make('laptop', false), w.make('phone', true, -60_000)];
      const ids = ['a', 'b', 'c', 'd', 'e'];
      const desktopOnly = new Set(['d']);
      // У каждого устройства — своя часть папок на старте; остальные доедут позже.
      for (const d of devices) {
        for (const id of ids) if (r() < 0.6) d.app.install(id, desktopOnly.has(id));
        d.app.loadAtStartup();
      }
      // Кто что выключал руками — «выключено» в файле устройства допустимо только отсюда.
      const userOff = new Map(devices.map((d) => [d.id, new Set<string>()]));
      for (let step = 0; step < 40; step++) {
        const d = devices[Math.floor(r() * devices.length)]!;
        const roll = r();
        if (roll < 0.35) {
          const id = ids[Math.floor(r() * ids.length)]!;
          const on = r() < 0.6;
          const before = d.app.running.has(id);
          d.app.userToggle(id, on);
          if (!on && before) userOff.get(d.id)!.add(id);
        } else if (roll < 0.47) {
          const id = ids[Math.floor(r() * ids.length)]!;
          if (!d.app.folders.has(id)) { d.app.install(id, desktopOnly.has(id)); d.ctl.markPluginsChanged(); }
        } else if (roll < 0.55) {
          d.app.loadAtStartup(); // перезапуск Obsidian
        } else if (roll < 0.8) {
          await d.ctl.tick();
        } else {
          d.sync();
        }
      }
      // Все папки доехали везде; всё синхронизировано.
      for (const d of devices) { for (const id of ids) if (!d.app.folders.has(id)) d.app.install(id, desktopOnly.has(id)); d.ctl.markPluginsChanged(); }
      await settle(devices);

      const eff = devices[0]!.effective();
      for (const d of devices) expect(d.effective()).toEqual(eff);
      for (const d of devices) {
        for (const id of ids) {
          const want = eff.get(`plugin:${id}`);
          if (want === undefined) continue;
          const expected = want && !(d.app.mobile && desktopOnly.has(id));
          expect({ device: d.id, id, on: d.app.running.has(id) }).toEqual({ device: d.id, id, on: expected });
        }
        expect(d.app.running.has(SELF_ID)).toBe(true);
      }
      // Устройство заявляет «выключено» только о том, что выключили на нём руками; о плагинах
      // «только для компьютера» телефон не заявляет ничего — ни включено, ни выключено.
      for (const d of devices) {
        const own = parseIntentFile(d.disk.get(d.id) ?? 'null');
        for (const [key, intent] of Object.entries(own?.entries ?? {})) {
          const id = key.slice('plugin:'.length);
          if (!key.startsWith('plugin:')) continue;
          if (!intent.on) expect({ device: d.id, id, userOff: userOff.get(d.id)!.has(id) }).toEqual({ device: d.id, id, userOff: true });
          if (d.app.mobile && desktopOnly.has(id)) expect({ device: d.id, key }).toBe('телефон не должен заявлять о плагине только для ПК');
        }
      }
    });
  }
});
