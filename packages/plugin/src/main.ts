import {
  CHUNK_SIZE, Rules, SyncRunner, VaultCipher, importState, webCrypto,
  type EngineConfig, type LoggerPort, type SyncActivityEvent, type SyncStatus, type TransferDeps, type VaultKeys,
} from '@sync-cmd/engine';
import { PAIR_LINK_ACTION, normalizePath, pathKey, type DeviceInfo, type PairRes, type SnapshotRes, type StatusRes, type VaultInfo } from '@sync-cmd/protocol';
import { Notice, Platform, Plugin, TFile, type ObsidianProtocolData } from 'obsidian';
import { ActivityLog } from './activityLog.js';
import { IS_COMMUNITY_BUILD } from './community.js';
import { ObsidianFs } from './adapters/fs.js';
import { NetworkPolicy } from './adapters/network.js';
import { IdbState, type StateKey } from './adapters/state.js';
import { VaultSelfUpdateFs, sha256Hex } from './adapters/selfUpdateFs.js';
import { VaultStateBackup } from './adapters/stateBackup.js';
import { makeTransport } from './adapters/transport.js';
import { buildDiagnosticsReport } from './diagnostics.js';
import {
  browserLocalStorage, detectPlatform, getOrCreateMachineId, loadIsolatedSettings, obsidianPluginFileStore, platformLabel, saveIsolatedSettings,
  type DevicePlatform, type ForeignDeviceCopy,
} from './deviceIdentity.js';
import { pt, resolvePluginLocale } from './i18n.js';
import { computeInitialDiff } from './initialDiff.js';
import { liveEditorExtension, type LiveEditor } from './live/editor.js';
import { LiveManager } from './live/manager.js';
import { parsePairLink, type PairLink } from './pairLink.js';
import { PublishController } from './publish/controller.js';
import { SelfUpdateScheduler, SelfUpdater } from './selfUpdate.js';
import { fetchServerVersion } from './serverVersion.js';
import { defaultSettings, isPaired, syncRules, type PluginSettings, type StoredKeys } from './settings.js';
import { classifyConfigPaths } from './settingsSync/configReload.js';
import { SettingsSync } from './settingsSync/controller.js';
import { ConfigReloader, ObsidianSettingsApp, VaultIntentStore, obsidianInternals } from './settingsSync/obsidianApp.js';
import { ActivityModal } from './ui/activityModal.js';
import { AddDeviceModal } from './ui/addDeviceModal.js';
import { ConflictModal } from './ui/conflictModal.js';
import { HistoryModal, type HistoryDeps } from './ui/historyModal.js';
import { InitialLinkModal } from './ui/initialLinkModal.js';
import { PairingModal } from './ui/pairingModal.js';
import { PassphraseModal } from './ui/passphraseModal.js';
import { RulesPreviewModal } from './ui/rulesPreviewModal.js';
import { SyncCmdSettingTab, describeState } from './ui/settingsTab.js';
import { formatProgress, hhmm } from './ui/statusLine.js';
import { SyncCenterModal } from './ui/syncCenterModal.js';
import { TrashModal } from './ui/trashModal.js';

const log: LoggerPort = {
  debug: () => {},
  info: (m, d) => console.info('[Sync.CMD]', m, d ?? ''),
  warn: (m, d) => console.warn('[Sync.CMD]', m, d ?? ''),
  error: (m, d) => console.error('[Sync.CMD]', m, d ?? ''),
};

const STATUS_POLL_MS = 10 * 60 * 1000;

const toB64 = (u: Uint8Array): string => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export default class SyncCmdPlugin extends Plugin {
  override settings: PluginSettings = defaultSettings();
  foreignCopy: ForeignDeviceCopy | null = null;
  private machineId = '';
  private vaultScope = '';
  private readonly devicePlatform: DevicePlatform = detectPlatform();
  runner: SyncRunner | null = null;
  private state: IdbState | null = null;
  private statusEl: HTMLElement | null = null;
  private transferDeps: TransferDeps | null = null;
  private serverLevel: StatusRes['level'] = 'ok';
  private lastStatusPoll = 0;
  private deviceNames = new Map<string, string>();
  /** подписчики на статус (вкладка настроек): в отдельном окне настроек статус-бар не виден */
  private readonly statusListeners = new Set<(st: SyncStatus | null) => void>();
  /** живое редактирование: сессии открытых заметок; null, пока движок не запущен */
  private live: LiveManager | null = null;
  private liveEditor: LiveEditor | null = null;
  /** включение плагинов — как на других устройствах; null — выключено или Obsidian устроен иначе */
  private settingsSync: SettingsSync | null = null;
  private settingsApp: ObsidianSettingsApp | null = null;
  /** перечитывание настроек Obsidian после чужих правок в .obsidian */
  private reloader: ConfigReloader | null = null;
  /** намерения применяем только после первого полного цикла — иначе не видны чужие файлы */
  private firstSyncDone = false;
  private readonly timeouts = new Set<number>();
  /** резервная копия состояния движка: IndexedDB на Android бывает удалена целиком (stateBackup.ts) */
  private backup: VaultStateBackup | null = null;
  private backupTimer: number | null = null;
  /** о перезапуске какого плагина уже сообщили в этом сеансе */
  private readonly reloadNoticed = new Set<string>();
  /** журнал событий текущей сессии */
  readonly activity = new ActivityLog(200);
  serverVersion: string | null = null;
  private transportModeFn: (() => 'ws' | 'poll' | 'closed') | null = null;
  private fsPromise: Promise<ObsidianFs> | null = null;
  private runnerQueue: Promise<void> = Promise.resolve();
  /** публикация заметок: список с сервера, меню файла, значок в шапке (publish/) */
  readonly publish = new PublishController(this, () => this.settings);
  /** обновления Sync.CMD через синхронизацию (selfUpdate.ts) */
  readonly selfUpdate = new SelfUpdateScheduler({
    enabled: () => !IS_COMMUNITY_BUILD && this.settings.autoUpdate && this.runner !== null,
    check: () => new SelfUpdater({
      fs: new VaultSelfUpdateFs(this.app), sha256: sha256Hex, pluginDir: this.pluginDir(), runningVersion: this.manifest.version,
    }).check(),
    onPublished: (paths, version) => {
      log.info('self-update: published', { version, files: paths.length });
      for (const p of paths) this.runner?.markDirty(p);
      this.runner?.trigger('fs');
    },
    onInstalled: (version) => {
      log.info('self-update: installed', { version });
      new Notice(`Sync.CMD ${version} получен с другого устройства и установлен. Заработает после перезапуска Obsidian.`, 15000);
    },
    onError: (e) => log.warn('self-update failed', { error: String(e) }),
  });

  override async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PluginSettings> | null;
    const kv = browserLocalStorage();
    this.machineId = getOrCreateMachineId(kv);
    this.vaultScope = (this.app as unknown as { appId?: string }).appId || this.app.vault.getName() || 'default';
    const fileStore = obsidianPluginFileStore(this.app, this.pluginDir());
    const loaded = await loadIsolatedSettings({
      saved,
      kv,
      fileStore,
      machineId: this.machineId,
      vaultScope: this.vaultScope,
      platform: this.devicePlatform,
    });
    this.settings = loaded.settings;
    this.foreignCopy = loaded.foreignCopy;
    if (loaded.migratedLegacy) {
      await saveIsolatedSettings({
        settings: this.settings,
        kv,
        fileStore,
        saveShared: (data) => this.saveData(data),
        machineId: this.machineId,
        vaultScope: this.vaultScope,
        platform: this.devicePlatform,
      });
    }
    const loc = this.settings.locale;

    this.addRibbonIcon('refresh-cw', pt(loc, 'ribbon.syncCenter'), () => {
      if (isPaired(this.settings)) this.openHub();
      else this.openPairing();
    });

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('synccmd-status');
    this.statusEl.onClickEvent(() => {
      if (isPaired(this.settings)) this.openHub();
      else this.openPairing();
    });
    this.addSettingTab(new SyncCmdSettingTab(this.app, this));
    this.liveEditor = liveEditorExtension({ manager: () => this.live, enabled: () => this.settings.liveEditing });
    this.registerEditorExtension(this.liveEditor.extension);

    this.addCommand({ id: 'sync-center', name: pt(loc, 'cmd.syncCenter'), callback: () => this.openHub() });
    this.addCommand({
      id: 'pair',
      name: resolvePluginLocale(loc) === 'en' ? 'Connect device' : 'Подключить устройство',
      callback: () => this.openPairing(),
    });
    this.addCommand({
      id: 'add-device',
      name: pt(loc, 'cmd.addDevice'),
      checkCallback: (checking) => {
        if (!isPaired(this.settings)) return false;
        if (!checking) this.openAddDevice();
        return true;
      },
    });
    // QR и кнопка «Открыть в Obsidian» в панели: obsidian://sync-cmd?server=…&code=… (спека публичного релиза 4.4).
    this.registerObsidianProtocolHandler(PAIR_LINK_ACTION, (params) => this.openPairLink(params));
    this.addCommand({ id: 'sync-now', name: pt(loc, 'cmd.syncNow'), callback: () => this.runner?.trigger('manual') });
    this.addCommand({
      id: 'full-rescan',
      name: resolvePluginLocale(loc) === 'en' ? 'Full rescan' : 'Полный рескан',
      callback: () => void this.runner?.fullRescan(),
    });
    this.addCommand({ id: 'toggle-pause', name: pt(loc, 'cmd.pauseResume'), callback: () => void this.setPaused(!this.settings.paused) });
    this.addCommand({
      id: 'activity',
      name: pt(loc, 'cmd.activity'),
      checkCallback: (checking) => {
        if (!isPaired(this.settings)) return false;
        if (!checking) this.openActivity();
        return true;
      },
    });
    this.addCommand({ id: 'conflicts', name: pt(loc, 'cmd.conflicts'), callback: () => this.openConflicts() });
    this.addCommand({
      id: 'history',
      name: pt(loc, 'cmd.history'),
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || !this.transferDeps) return false;
        if (!checking) this.openHistory(f.path);
        return true;
      },
    });
    this.addCommand({
      id: 'trash',
      name: pt(loc, 'cmd.trash'),
      checkCallback: (checking) => {
        if (!this.transferDeps) return false;
        if (!checking) this.openTrash();
        return true;
      },
    });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFile && this.transferDeps) {
        menu.addItem((i) =>
          i.setTitle(pt(this.settings.locale, 'menu.history')).setIcon('history').onClick(() => this.openHistory(file.path)),
        );
      }
    }));
    this.publish.register();

    // События vault до готовности layout — это загрузка индекса, а не правки пользователя.
    this.app.workspace.onLayoutReady(() => {
      if (this.foreignCopy && !isPaired(this.settings)) {
        new Notice(pt(this.settings.locale, 'notice.foreignCopy', {
          device: this.foreignCopy.deviceName,
          platform: this.foreignCopy.platform ? platformLabel(this.foreignCopy.platform) : '?',
        }), 15000);
      }
      void this.startRunner();
      void this.publish.refresh(true);
    });
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      this.runner?.trigger('resume');
      void this.publish.refresh();
    });
    // Переключения плагинов событий не дают — сверяемся раз в несколько секунд (сравнение двух множеств).
    this.registerInterval(window.setInterval(() => void this.tickSettings(), 5000));
    this.renderStatus(null);
  }

  override async onunload(): Promise<void> {
    this.publish.dispose();
    await this.stopRunner();
    // Yjs при загрузке ставит глобальный флаг и при следующей загрузке кричит «Yjs was already imported».
    // После выгрузки плагина прежней копии уже нет в работе — для перезапуска плагина это ложная тревога
    // (yjs/yjs#438), снимаем флаг, чтобы настоящую ошибку с двумя копиями было видно.
    delete (globalThis as Record<string, unknown>)['__ $YJS$ __'];
  }

  // --- жизненный цикл движка ------------------------------------------------------------

  private cipher(): VaultCipher {
    const k = this.settings.e2eeKeys;
    if (!k) return VaultCipher.plain(webCrypto);
    const keys: VaultKeys = { hmacKey: fromB64(k.hmacKey), encKey: fromB64(k.encKey), pathKey: fromB64(k.pathKey) };
    return VaultCipher.e2ee(webCrypto, keys);
  }

  private getFs(): Promise<ObsidianFs> {
    if (!this.fsPromise) {
      this.fsPromise = ObsidianFs.create(this.app).catch((e) => {
        this.fsPromise = null;
        throw e;
      });
    }
    return this.fsPromise;
  }

  private serializeRunner(fn: () => Promise<void>): Promise<void> {
    const next = this.runnerQueue.then(fn, fn);
    this.runnerQueue = next.catch(() => undefined);
    return next;
  }

  private startRunner(): Promise<void> {
    return this.serializeRunner(() => this.startRunnerImpl());
  }

  private stopRunner(): Promise<void> {
    return this.serializeRunner(() => this.stopRunnerImpl());
  }

  private async startRunnerImpl(): Promise<void> {
    await this.stopRunnerImpl();
    if (!isPaired(this.settings) || this.settings.paused) { this.renderStatus(null); return; }
    const s = this.settings;
    this.state = await IdbState.open({ vaultId: s.vaultId, deviceId: s.deviceId });
    this.backup = this.makeBackup({ vaultId: s.vaultId, deviceId: s.deviceId });
    await this.restoreStateIfLost();
    const cfg: EngineConfig = {
      deviceId: s.deviceId, deviceName: s.deviceName, vaultId: s.vaultId, chunkSize: CHUNK_SIZE,
      parallelism: Platform.isMobile ? 2 : 4,
      maxFileBytes: s.maxFileMb === null ? null : Math.round(s.maxFileMb * 1024 * 1024),
      debounceMs: 1500, maxBatchDelayMs: 5000,
      rescanIntervalMs: Platform.isMobile ? null : 10 * 60 * 1000,
      textMergeMaxBytes: 2 * 1024 * 1024, baseCacheMaxBytes: 1024 * 1024,
      // Настройки — с текущим временем: Obsidian перечитывает только то, что новее его последнего сохранения.
      keepSourceMtime: (p) => !p.startsWith(`${this.app.vault.configDir}/`),
    };
    const rules = new Rules({ ...syncRules(s), syncObsidianDir: s.syncObsidianDir, maxFileBytes: cfg.maxFileBytes });
    const transport = makeTransport(s.serverUrl, s.vaultId, () => this.settings.deviceToken, log);
    this.transportModeFn = () => transport.events.mode();
    const cipher = this.cipher();
    const fs = await this.getFs();
    log.info('vault fs', { caseSensitive: fs.capabilities.caseSensitive });
    this.transferDeps = { fs, rest: transport.rest, crypto: webCrypto, key: cipher.hmacKey, vaultId: s.vaultId, chunkSize: CHUNK_SIZE, parallelism: cfg.parallelism, log, cipher };

    // Первое подключение с данными и там, и там — спросить политику до первого цикла.
    const initialLink = await this.askInitialLinkIfNeeded(fs, rules, cipher);
    if (initialLink === null) { this.renderStatus(null); return; }

    this.runner = new SyncRunner(
      { fs, state: this.state, transport, crypto: webCrypto, clock: { now: () => Date.now() }, log },
      cfg, rules,
      {
        onStatus: (st) => {
          this.renderStatus(st);
          if (st.state !== 'idle') return;
          void this.pollServerStatus();
          if (st.lastSyncAt !== null) this.scheduleBackup();
          if (!this.firstSyncDone && st.lastSyncAt !== null) {
            this.firstSyncDone = true;
            void this.tickSettings();
            void this.selfUpdate.request(); // после первого цикла: видны и чужие релизы, и то, что наш уже опубликован
          }
        },
        onConflict: ({ path, copyPath }) => this.showConflictNotice(path, copyPath),
        onActivity: (ev: SyncActivityEvent) => this.activity.push(ev),
        onRemoteApplied: (paths) => this.onRemoteApplied(paths),
      },
      { cipher, policy: new NetworkPolicy(() => this.settings.attachmentsWifiOnly), initialLink },
    );
    this.setupSettingsSync();
    await this.runner.start();
    this.live = new LiveManager({
      channel: transport.events, cipher, deviceId: s.deviceId, deviceName: s.deviceName, log,
      setRole: (path, role) => this.runner?.setLiveRole(path, role),
      onChange: () => { if (this.runner) this.renderStatus(this.runner.status()); },
      onChannelOpen: () => this.liveEditor?.attachAll(),
    });
    this.liveEditor?.attachAll();
  }

  // --- настройки Obsidian с других устройств -------------------------------------------------

  private setupSettingsSync(): void {
    if (!this.settings.syncObsidianDir || !isPaired(this.settings)) return;
    const o = obsidianInternals(this.app);
    if (!o) { log.warn('Obsidian internals differ from 1.13 — plugin states and settings reload are off'); return; }
    const app = new ObsidianSettingsApp(o);
    this.settingsApp = app;
    this.reloader = new ConfigReloader({
      o, configDir: this.app.vault.configDir, log, now: () => Date.now(),
      later: (fn, ms) => {
        const t = window.setTimeout(() => { this.timeouts.delete(t); fn(); }, ms);
        this.timeouts.add(t);
      },
      notice: (m) => new Notice(m, 10000),
      name: (id) => app.pluginName(id),
    });
    if (!this.settings.syncPluginStates) return;
    this.settingsSync = new SettingsSync({
      deviceId: this.settings.deviceId, deviceName: this.settings.deviceName, app, now: () => Date.now(),
      store: new VaultIntentStore(this.app, (path) => { this.runner?.markDirty(path); this.runner?.trigger('fs'); }),
      known: {
        get: () => {
          const k = this.settings.settingsKnown;
          return k ? { plugins: new Set(k.plugins), core: new Set(k.core) } : null;
        },
        set: async (s) => {
          const next = { plugins: [...s.plugins].sort(), core: [...s.core].sort() };
          if (JSON.stringify(next) !== JSON.stringify(this.settings.settingsKnown)) await this.updateSettings({ settingsKnown: next });
        },
      },
    });
  }

  private async tickSettings(): Promise<void> {
    const sync = this.settingsSync;
    if (!sync || !this.firstSyncDone) return;
    try {
      const r = await sync.tick();
      if (r.enabled.length === 0 && r.disabled.length === 0) return;
      const names = (ids: string[]) => ids.map((id) => this.settingsApp?.pluginName(id) ?? id).join(', ');
      const parts: string[] = [];
      if (r.enabled.length) parts.push(`включено: ${names(r.enabled)}`);
      if (r.disabled.length) parts.push(`выключено: ${names(r.disabled)}`);
      new Notice(`Sync.CMD — как на других устройствах: ${parts.join('; ')}`, 8000);
    } catch (e) {
      log.warn('plugin states sync failed', { error: String(e) });
    }
  }

  /** Движок записал чужие правки: то, что лежит в .obsidian, Obsidian сам не перечитает. */
  private onRemoteApplied(paths: string[]): void {
    const c = classifyConfigPaths(paths, this.app.vault.configDir);
    if (c.pluginCode.length > 0) this.settingsSync?.markPluginsChanged();
    // Плагины, которые часто сохраняют data.json, перезапускаются раз в минуту — уведомляем только в первый раз за сеанс.
    const fresh = (this.reloader?.apply(c) ?? []).filter((id) => !this.reloadNoticed.has(id));
    for (const id of fresh) this.reloadNoticed.add(id);
    if (fresh.length > 0) {
      new Notice(`Sync.CMD: перезапущены плагины, чтобы применить их настройки с других устройств: ${fresh.map((id) => this.settingsApp?.pluginName(id) ?? id).join(', ')}`, 6000);
    }
    if (c.intents || c.pluginCode.length > 0) void this.tickSettings();
    if (c.release) void this.selfUpdate.request();
  }

  /** Переключение настройки без перезапуска движка. */
  setLiveEditing(on: boolean): void {
    if (on) this.liveEditor?.attachAll();
    else this.liveEditor?.detachAll();
  }

  /** null — пользователь закрыл мастер: движок не запускаем, чтобы ничего не решать за него. */
  private async askInitialLinkIfNeeded(fs: ObsidianFs, rules: Rules, cipher: VaultCipher): Promise<'both' | 'server' | 'local' | null> {
    const lastSeq = (await this.state!.settings.get('lastSeq')) as number | undefined;
    if (lastSeq) return 'both';
    const localCount = this.app.vault.getFiles().length;
    if (localCount === 0) return 'both';
    const res = await this.transferDeps!.rest.request({ method: 'GET', path: `/vaults/${this.settings.vaultId}` });
    if (res.status !== 200) return 'both';
    const { fileCount } = res.json() as VaultInfo;
    if (fileCount === 0) return 'both';
    const loadDiff = async () => {
      const remoteEntries = new Map<string, { path: string; hash: string; seq: number }>();
      let cursor: string | undefined;
      let headSeq: number | undefined;
      for (;;) {
        const query: Record<string, string> = { limit: '1000' };
        if (headSeq !== undefined) query.headSeq = String(headSeq);
        if (cursor !== undefined) query.cursor = cursor;
        const r = await this.transferDeps!.rest.request({ method: 'GET', path: `/vaults/${this.settings.vaultId}/snapshot`, query });
        if (r.status !== 200) throw new Error(`snapshot ${r.status}`);
        const body = r.json() as SnapshotRes;
        headSeq = body.headSeq;
        for (const e of body.entries) {
          const path = await cipher.fromWire(e.path);
          if (e.deleted || e.kind === 'dir' || !e.hash || rules.isExcluded(path, e.kind) || rules.exceedsSize(e.size)) continue;
          const key = fs.capabilities.caseSensitive ? path : pathKey(path);
          const prev = remoteEntries.get(key);
          if (!prev || e.seq > prev.seq) remoteEntries.set(key, { path, hash: e.hash, seq: e.seq });
        }
        if (!body.cursor) break;
        cursor = body.cursor;
      }
      const remote = new Map<string, string>([...remoteEntries.values()].map((e) => [e.path, e.hash]));
      const local = new Map<string, string>();
      for await (const e of fs.list()) {
        const path = normalizePath(e.path);
        if (e.kind === 'dir' || rules.isExcluded(path, 'file') || rules.exceedsSize(e.size)) continue;
        local.set(path, await cipher.hash(await fs.read(path)));
      }
      return computeInitialDiff(local, remote, fs.capabilities.caseSensitive);
    };
    return new Promise((resolve) =>
      new InitialLinkModal(this.app, { local: localCount, server: fileCount }, resolve, loadDiff, this.settings.locale).open(),
    );
  }

  // --- резервная копия состояния ---------------------------------------------------------

  private makeBackup(key: StateKey): VaultStateBackup {
    return new VaultStateBackup(this.app, key, this.pluginDir());
  }

  private pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  /** База пропала (Android удалил повреждённую IndexedDB) — продолжаем с последней копии, а не с нуля. */
  private async restoreStateIfLost(): Promise<void> {
    if (!this.state || !this.backup) return;
    if ((await this.state.settings.get('lastSeq')) !== undefined) return;
    const b = await this.backup.load();
    if (!b) return;
    await importState(this.state, b);
    log.warn('sync state restored from backup', { lastSeq: b.lastSeq, entries: b.entries.length, savedAt: new Date(b.savedAt).toISOString() });
    new Notice('Sync.CMD: база синхронизации на этом устройстве пропала (так бывает, когда Android закрывает Obsidian посреди записи) и восстановлена из резервной копии. Синхронизация продолжается как обычно.', 12000);
  }

  /** После успешного цикла; серия циклов даёт одну запись. */
  private scheduleBackup(): void {
    if (this.backupTimer !== null) return;
    this.backupTimer = window.setTimeout(() => {
      this.backupTimer = null;
      void this.saveBackup();
    }, 2000);
  }

  private async saveBackup(): Promise<void> {
    const runner = this.runner;
    const backup = this.backup;
    if (!runner || !backup) return;
    const data = runner.exportState();
    if (data.lastSeq === 0) return; // пустое состояние (до первого цикла) не должно вытеснить хорошую копию
    try { await backup.save(data); } catch (e) { log.warn('state backup failed', { error: String(e) }); }
  }

  private async stopRunnerImpl(): Promise<void> {
    if (this.backupTimer !== null) { window.clearTimeout(this.backupTimer); this.backupTimer = null; }
    await this.saveBackup();
    this.backup = null;
    this.settingsSync = null;
    this.settingsApp = null;
    this.reloader = null;
    this.firstSyncDone = false;
    for (const t of this.timeouts) window.clearTimeout(t);
    this.timeouts.clear();
    this.liveEditor?.detachAll();
    this.live?.dispose();
    this.live = null;
    if (this.runner) { await this.runner.stop(); this.runner = null; }
    if (this.state) { this.state.close(); this.state = null; }
    this.transportModeFn = null;
    this.transferDeps = null;
  }

  private async pollServerStatus(): Promise<void> {
    if (!this.transferDeps || Date.now() - this.lastStatusPoll < STATUS_POLL_MS) return;
    this.lastStatusPoll = Date.now();
    try {
      const res = await this.transferDeps.rest.request({ method: 'GET', path: `/vaults/${this.settings.vaultId}/status` });
      if (res.status !== 200) return;
      const st = res.json() as StatusRes;
      const changed = st.level !== this.serverLevel;
      this.serverLevel = st.level;
      if (changed && st.level !== 'ok') new Notice(`Sync.CMD: ${st.warnings.join('; ')}`, 10000);
      if (this.runner) this.renderStatus(this.runner.status());
    } catch { /* статус — не критично */ }
  }

  // --- история и корзина ------------------------------------------------------------------

  private historyDeps(): HistoryDeps {
    return {
      transfer: this.transferDeps!,
      deviceName: (id) => (id === this.settings.deviceId ? this.settings.deviceName : id === 'panel' ? 'панель' : (this.deviceNames.get(id) ?? id.slice(0, 8))),
      restore: async (path, data) => {
        const fs = await this.getFs();
        await fs.mkdir(normalizePath(path).split('/').slice(0, -1).join('/') || '.');
        await fs.writeAtomic(normalizePath(path), data, { mtime: Date.now() });
        this.runner?.markDirty(path);
        this.runner?.trigger('manual');
      },
    };
  }

  transportMode(): 'ws' | 'poll' | 'closed' {
    return this.transportModeFn?.() ?? 'closed';
  }

  livePeerCount(): number {
    return this.live?.peerCount() ?? 0;
  }

  getServerLevel(): StatusRes['level'] {
    return this.serverLevel;
  }

  openHub(): void {
    new SyncCenterModal(this.app, this).open();
  }

  openSettingsTab(): void {
    const s = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    s?.open();
    s?.openTabById(this.manifest.id);
  }

  private showConflictNotice(path: string, copyPath: string): void {
    const loc = this.settings.locale;
    const frag = document.createDocumentFragment();
    const wrap = frag.createDiv();
    const text = resolvePluginLocale(loc) === 'en'
      ? `Sync.CMD: conflict in “${path}”. Copy saved as “${copyPath}”. `
      : `Sync.CMD: конфликт в «${path}». Копия сохранена в «${copyPath}». `;
    wrap.createSpan({ text });
    const btn = wrap.createEl('button', { cls: 'mod-cta', text: pt(loc, 'notice.conflictAction') });
    const notice = new Notice(frag, 15000);
    btn.addEventListener('click', () => {
      notice.hide();
      this.openConflicts();
    });
  }

  openHistory(path: string): void {
    const loc = this.settings.locale;
    if (!this.transferDeps) { new Notice(pt(loc, 'notice.needPairingForSync')); return; }
    void this.refreshDeviceNames().then(() => new HistoryModal(this.app, this.historyDeps(), path, this.settings.locale).open());
  }

  openTrash(): void {
    const loc = this.settings.locale;
    if (!this.transferDeps) { new Notice(pt(loc, 'notice.needPairingForSync')); return; }
    void this.refreshDeviceNames().then(() => new TrashModal(this.app, this.historyDeps(), this.settings.locale).open());
  }

  openActivity(): void {
    new ActivityModal(
      this.app,
      this.activity,
      (path) => {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
      },
      isPaired(this.settings) ? () => this.runner?.trigger('manual') : undefined,
      this.settings.locale,
    ).open();
  }

  openConflicts(onChanged?: () => void): void {
    new ConflictModal(this.app, {
      listFiles: () => this.app.vault.getFiles().map((f) => ({ path: normalizePath(f.path), mtime: f.stat.mtime, size: f.stat.size })),
      readText: async (path) => {
        try { return await this.app.vault.adapter.read(path); } catch { return null; }
      },
      keepServer: async (copyPath) => {
        const af = this.app.vault.getAbstractFileByPath(copyPath);
        if (af) await this.app.vault.trash(af, false);
        this.runner?.markDirty(copyPath);
        this.runner?.trigger('manual');
      },
      keepLocal: async (originalPath, copyPath) => {
        const fs = await this.getFs();
        const bytes = await this.app.vault.adapter.readBinary(copyPath);
        const slash = originalPath.lastIndexOf('/');
        if (slash > 0) await fs.mkdir(originalPath.slice(0, slash));
        await fs.writeAtomic(normalizePath(originalPath), new Uint8Array(bytes), { mtime: Date.now() });
        const af = this.app.vault.getAbstractFileByPath(copyPath);
        if (af) await this.app.vault.trash(af, false);
        this.runner?.markDirty(originalPath);
        this.runner?.markDirty(copyPath);
        this.runner?.trigger('manual');
      },
      manualMerge: async (originalPath, copyPath, mergedText) => {
        const fs = await this.getFs();
        await fs.writeAtomic(normalizePath(originalPath), new TextEncoder().encode(mergedText), { mtime: Date.now() });
        const af = this.app.vault.getAbstractFileByPath(copyPath);
        if (af) await this.app.vault.trash(af, false);
        this.runner?.markDirty(originalPath);
        this.runner?.markDirty(copyPath);
        this.runner?.trigger('manual');
      },
      openFile: async (path) => {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (f instanceof TFile) await this.app.workspace.getLeaf(false).openFile(f);
      },
    }, onChanged, this.settings.locale).open();
  }

  openRulesPreview(): void {
    void (async () => {
      const fs = await this.getFs();
      const entries: { path: string; size: number; kind: 'file' | 'dir' }[] = [];
      for await (const e of fs.list()) entries.push({ path: normalizePath(e.path), size: e.size, kind: e.kind });
      const s = this.settings;
      const rules = new Rules({
        ...syncRules(s),
        syncObsidianDir: s.syncObsidianDir,
        maxFileBytes: s.maxFileMb === null ? null : Math.round(s.maxFileMb * 1024 * 1024),
      });
      new RulesPreviewModal(this.app, entries, rules, this.settings.locale).open();
    })();
  }

  async copyDiagnostics(): Promise<void> {
    if (!this.serverVersion && this.settings.serverUrl) {
      this.serverVersion = await fetchServerVersion(this.settings.serverUrl);
    }
    const platform = Platform.isAndroidApp ? 'android' : Platform.isIosApp ? 'ios' : Platform.isMacOS ? 'macos' : Platform.isWin ? 'windows' : 'linux';
    const report = buildDiagnosticsReport({
      pluginVersion: this.manifest.version,
      serverVersion: this.serverVersion,
      platform,
      transportMode: this.transportModeFn?.() ?? 'closed',
      paired: isPaired(this.settings),
      e2eeEnabled: Boolean(this.settings.e2eeKeys),
      settings: this.settings,
      status: this.status(),
      events: this.activity.entries(),
    });
    const loc = this.settings.locale;
    try {
      await navigator.clipboard.writeText(report);
      new Notice(pt(loc, 'notice.diagCopied'));
    } catch (e) {
      new Notice(`${pt(loc, 'status.error', { err: (e as Error).message })}`);
    }
  }

  /** Имена соседних устройств для истории; недоступность списка — не повод не показывать историю. */
  private async refreshDeviceNames(): Promise<void> {
    try {
      const res = await this.transferDeps!.rest.request({ method: 'GET', path: `/vaults/${this.settings.vaultId}/devices` });
      if (res.status !== 200) return;
      for (const d of res.json() as DeviceInfo[]) this.deviceNames.set(d.id, d.name);
    } catch { /* офлайн — покажем id */ }
  }

  // --- настройки ------------------------------------------------------------------------

  async updateSettings(patch: Partial<PluginSettings>, restart = false, clearDeviceFile = false): Promise<void> {
    Object.assign(this.settings, patch);
    if (isPaired(this.settings)) this.foreignCopy = null;
    await saveIsolatedSettings({
      settings: this.settings,
      kv: browserLocalStorage(),
      fileStore: obsidianPluginFileStore(this.app, this.pluginDir()),
      saveShared: (data) => this.saveData(data),
      machineId: this.machineId,
      vaultScope: this.vaultScope,
      platform: this.devicePlatform,
      clearDeviceFile,
    });
    if (restart) await this.startRunner();
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.updateSettings({ paused }, true);
    new Notice(pt(this.settings.locale, paused ? 'notice.paused' : 'notice.resumed'));
  }

  /** Ссылка из панели или со страницы /connect: только заполняет окно подключения, подключённое устройство не трогает. */
  openPairLink(params: ObsidianProtocolData): void {
    if (isPaired(this.settings)) {
      new Notice(pt(this.settings.locale, 'notice.alreadyPaired', { url: this.settings.serverUrl }), 10000);
      return;
    }
    const link = parsePairLink(params);
    if ('error' in link) {
      new Notice(`Sync.CMD: ${link.error}`, 10000);
      return;
    }
    this.openPairing(undefined, link);
  }

  openAddDevice(): void {
    const loc = this.settings.locale;
    if (!isPaired(this.settings)) {
      new Notice(pt(loc, 'notice.needPairingForSync'));
      return;
    }
    new AddDeviceModal(this.app, this).open();
  }

  openPairing(onDone?: () => void, link?: PairLink): void {
    const loc = this.settings.locale;
    const defaults = { serverUrl: link?.server ?? this.settings.serverUrl, deviceName: this.settings.deviceName, code: link?.code, fromLink: link !== undefined };
    new PairingModal(this.app, defaults, async (res: PairRes, serverUrl, deviceName, preDerivedKeys?: VaultKeys) => {
      let e2eeKeys: StoredKeys | null = null;
      if (res.vault.e2ee) {
        const keys = preDerivedKeys ?? await new Promise<VaultKeys | null>((resolve) => new PassphraseModal(this.app, res.vault, resolve, loc).open());
        if (!keys) { new Notice(pt(this.settings.locale, 'notice.needPassphrase')); return; }
        e2eeKeys = { hmacKey: toB64(keys.hmacKey), encKey: toB64(keys.encKey), pathKey: toB64(keys.pathKey) };
      }
      await this.updateSettings({ serverUrl, deviceName, deviceToken: res.deviceToken, deviceId: res.deviceId, vaultId: res.vaultId, vaultName: res.vault.name, paused: false, e2eeKeys, settingsKnown: null }, true);
      this.publish.reset();
      void this.publish.refresh(true);
      onDone?.();
    }, loc).open();
  }

  async unpair(): Promise<void> {
    const { vaultId, deviceId } = this.settings;
    await this.stopRunner();
    await this.updateSettings({ deviceToken: null, deviceId: null, vaultId: null, vaultName: null, e2eeKeys: null, settingsKnown: null }, false, true);
    if (vaultId && deviceId) {
      await IdbState.destroy({ vaultId, deviceId });
      await this.makeBackup({ vaultId, deviceId }).remove();
    }
    this.renderStatus(null);
    this.publish.reset();
    new Notice(pt(this.settings.locale, 'notice.unpaired'));
  }

  // --- статус-бар -------------------------------------------------------------------------

  /** @returns отписка */
  onStatusChange(cb: (st: SyncStatus | null) => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  status(): SyncStatus | null {
    return this.runner?.status() ?? null;
  }

  private renderStatus(st: SyncStatus | null): void {
    for (const cb of this.statusListeners) cb(st);
    if (!this.statusEl) return;
    const loc = this.settings.locale;
    if (!st) {
      this.statusEl.setText(this.settings.paused ? 'Sync.CMD ⏸' : isPaired(this.settings) ? 'Sync.CMD …' : pt(loc, 'bar.unpaired'));
      return;
    }
    const time = st.lastSyncAt ? hhmm(st.lastSyncAt) : '';
    const syncingText = (() => {
      if (st.progress && st.progress.bytesTotal > 0) {
        const pct = Math.min(100, Math.round((st.progress.bytesDone / st.progress.bytesTotal) * 100));
        return `Sync.CMD ⟳ ${pct}% (${st.progress.done}/${st.progress.total})`;
      }
      return `Sync.CMD ⟳${st.pending ? ` ${st.pending}` : ''}`;
    })();
    let text = {
      idle: `Sync.CMD ✓ ${time}`,
      syncing: syncingText,
      offline: pt(loc, 'bar.offline'),
      error: pt(loc, 'bar.error'),
      paused: 'Sync.CMD ⏸',
      unpaired: pt(loc, 'bar.unpaired'),
    }[st.state];
    if (st.state === 'idle' && st.waitingWifi > 0) text += ` · ${pt(loc, 'bar.waitingWifi', { n: st.waitingWifi })}`;
    const peers = this.live?.peerCount() ?? 0;
    if (peers > 0) text += ` · live: ${peers}`;
    if (this.serverLevel === 'warn') text += ` · ${pt(loc, 'bar.lowSpace')}`;
    if (this.serverLevel === 'stop') text += ` · ${pt(loc, 'bar.serverFull')}`;
    this.statusEl.setText(text);
    const curPath = st.state === 'syncing' && st.progress?.currentPath ? ` · ${st.progress.currentPath}` : '';
    const aria = st.state === 'syncing' && st.progress ? `${formatProgress(st.progress, Date.now(), loc)}${curPath}` : describeState(st.state, loc);
    this.statusEl.setAttribute('aria-label', `${aria}${st.lastError ? `: ${st.lastError}` : ''}`);
  }
}
