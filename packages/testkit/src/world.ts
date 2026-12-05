import { CHUNK_SIZE, DEFAULT_EXCLUDES, Rules, SyncRunner, VaultCipher, deriveVaultKeys, webCrypto, type EngineConfig, type LoggerPort, type SyncStatus, type VaultKeys } from '@sync-cmd/engine';
import { testWorld, type TestWorld } from '@sync-cmd/server/src/testing/helpers.js';
import { FaultInjector, InProcTransport } from './inproc.js';
import { MemFs, type MemFsOptions } from './memfs.js';
import { MemState } from './memstate.js';

export type DevicePlatform = 'windows' | 'macos' | 'android';

const PLATFORM_FS: Record<DevicePlatform, MemFsOptions> = {
  windows: { caseSensitive: false, storeNormalization: 'NFC', windowsNames: true },
  macos: { caseSensitive: false, storeNormalization: 'NFD' },
  android: { caseSensitive: true, storeNormalization: 'NFC' },
};

export interface DeviceOptions {
  name: string;
  platform: DevicePlatform;
  maxFileBytes?: number | null;
  excludes?: string[];
  /** политика переносов вложений (Wi-Fi); по умолчанию всегда разрешено */
  allowBinary?: () => boolean;
  initialLink?: 'both' | 'server' | 'local';
  /** см. EngineConfig.keepSourceMtime */
  keepSourceMtime?: (path: string) => boolean;
}

export interface RulesChange {
  excludes?: string[];
  syncObsidianDir?: boolean;
  alwaysInclude?: string[];
}

export interface Device {
  name: string;
  platform: DevicePlatform;
  deviceId: string;
  fs: MemFs;
  state: MemState;
  runner: SyncRunner;
  faults: FaultInjector;
  conflicts: { path: string; copyPath: string }[];
  statuses: SyncStatus[];
  /** пути, которые движок записал на диск из-за чужих изменений, — по одному списку на цикл */
  applied: string[][];
  write(path: string, data: string | Uint8Array): void;
  delete(path: string): void;
  rename(from: string, to: string): void;
  read(path: string): string | null;
  has(path: string): boolean;
  files(): string[];
  /** циклы до стабилизации (pending == 0), не больше 10 */
  sync(): Promise<void>;
  offline(): void;
  online(): void;
  /** новый движок на тех же fs/state — «перезапуск Obsidian»; с правилами — как после смены настроек в плагине */
  restart(rules?: RulesChange): Promise<void>;
}

export interface World extends TestWorld {
  devices: Device[];
  /** ключи E2EE мира (null — обычный vault); нужны инвариантам, чтобы читать куски сервера */
  keys: VaultKeys | null;
  cipher: VaultCipher;
  device(name: string): Device;
  addDevice(opts: DeviceOptions): Promise<Device>;
  /** тексты, лежавшие на диске устройств на старте их синхронизаций — для инварианта «ничего не потеряно» */
  written: Set<string>;
  closeWorld(): Promise<void>;
}

const silent: LoggerPort = { debug() {}, info() {}, warn() {}, error() {} };

/** Соль и параметры совпадают с testWorld({e2ee:true}) на сервере; фраза — 'test'. */
export const WORLD_KDF = { kdf: 'pbkdf2' as const, iterations: 1000 };

export async function createWorld(opts: { devices: DeviceOptions[]; log?: LoggerPort; e2ee?: boolean }): Promise<World> {
  const base = await testWorld({}, { e2ee: opts.e2ee });
  const devices: Device[] = [];
  const written = new Set<string>();
  const log = opts.log ?? silent;
  const keys = opts.e2ee ? await deriveVaultKeys(webCrypto, 'test', 'c2FsdA', WORLD_KDF) : null;
  const cipher = keys ? VaultCipher.e2ee(webCrypto, keys) : VaultCipher.plain(webCrypto);

  async function addDevice(d: DeviceOptions): Promise<Device> {
    const paired = await base.pairDevice(d.name, d.platform);
    const fs = new MemFs({ ...PLATFORM_FS[d.platform], clock: base.now });
    const state = new MemState();
    const faults = new FaultInjector();
    const conflicts: { path: string; copyPath: string }[] = [];
    const statuses: SyncStatus[] = [];
    const applied: string[][] = [];
    const cfg: EngineConfig = {
      deviceId: paired.deviceId, deviceName: d.name, vaultId: base.vaultId, chunkSize: CHUNK_SIZE, parallelism: 2,
      maxFileBytes: d.maxFileBytes ?? null, debounceMs: 0, maxBatchDelayMs: 0, rescanIntervalMs: null,
      textMergeMaxBytes: 2 * 1024 * 1024, baseCacheMaxBytes: 1024 * 1024,
      keepSourceMtime: d.keepSourceMtime,
    };
    let rules = new Rules({ excludes: d.excludes ?? DEFAULT_EXCLUDES, syncObsidianDir: true, maxFileBytes: cfg.maxFileBytes });
    const makeRunner = () =>
      new SyncRunner(
        { fs, state, transport: new InProcTransport(base.app, base.hub, base.vaultId, paired.token, faults), crypto: webCrypto, clock: { now: base.now }, log },
        cfg, rules,
        { onStatus: (s) => statuses.push(s), onConflict: (c) => conflicts.push(c), onRemoteApplied: (paths) => applied.push(paths) },
        { manual: true, cipher, policy: d.allowBinary ? { allowBinaryTransfer: d.allowBinary } : undefined, initialLink: d.initialLink },
      );
    const dev: Device = {
      name: d.name, platform: d.platform, deviceId: paired.deviceId, fs, state, runner: null as unknown as SyncRunner, faults, conflicts, statuses, applied,
      write(path, data) {
        fs.userWrite(path, data);
        dev.runner.markDirty(path);
      },
      delete(path) { fs.userDelete(path); dev.runner.markDirty(path); },
      rename(from, to) { fs.userRename(from, to); dev.runner.markDirty(from); dev.runner.markDirty(to); },
      read(path) { const n = fs.snapshotAll(); for (const [p, b] of n) if (p.normalize('NFC') === path.normalize('NFC')) return new TextDecoder().decode(b); return null; },
      has(path) { return dev.read(path) !== null; },
      files() { return [...fs.snapshotAll().keys()].map((p) => p.normalize('NFC')).sort(); },
      async sync() {
        for (let i = 0; i < 10; i++) {
          // Всё, что движок видел на старте успешного цикла, он обязан сохранить — фиксируем для инварианта.
          const seen = [...fs.snapshotAll().values()].map(decodeOrNull).filter((t): t is string => t !== null);
          await dev.runner.runOnce();
          const st = dev.runner.status();
          if (st.state !== 'offline' && st.state !== 'error' && st.state !== 'unpaired') for (const t of seen) written.add(t);
          if (st.pending === 0) return;
        }
      },
      offline() { faults.offline = true; },
      online() { faults.offline = false; },
      async restart(change) {
        await dev.runner.stop();
        if (change) {
          rules = new Rules({
            excludes: change.excludes ?? d.excludes ?? DEFAULT_EXCLUDES, syncObsidianDir: change.syncObsidianDir ?? true,
            maxFileBytes: cfg.maxFileBytes, alwaysInclude: change.alwaysInclude,
          });
        }
        dev.runner = await makeRunner();
        await dev.runner.start();
      },
    };
    dev.runner = await makeRunner();
    await dev.runner.start();
    devices.push(dev);
    return dev;
  }

  for (const d of opts.devices) await addDevice(d);

  return {
    ...base,
    devices,
    keys,
    cipher,
    written,
    device: (name) => { const d = devices.find((x) => x.name === name); if (!d) throw new Error(`no device ${name}`); return d; },
    addDevice,
    async closeWorld() { for (const d of devices) await d.runner.stop(); await base.close(); },
  };
}

function decodeOrNull(b: Uint8Array): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return null; }
}
