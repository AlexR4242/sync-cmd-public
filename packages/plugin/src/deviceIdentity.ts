import { DEFAULT_FILE_TYPES } from '@sync-cmd/engine';
import { Platform, type App } from 'obsidian';
import { defaultDeviceName, defaultSettings, isPaired, type PluginSettings, type StoredKeys } from './settings.js';

export type DevicePlatform = 'android' | 'ios' | 'macos' | 'windows' | 'linux';

export interface LocalKV {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface PluginFileStore {
  readDevice(machineId: string): Promise<string | null>;
  writeDevice(machineId: string, body: string): Promise<void>;
  removeDevice(machineId: string): Promise<void>;
  listDevices(): Promise<{ file: string; content: string }[]>;
}

export interface DeviceProfile {
  version: 1;
  machineId: string;
  vaultScope: string;
  platform: DevicePlatform;
  serverUrl: string;
  deviceToken: string | null;
  deviceId: string | null;
  vaultId: string | null;
  vaultName: string | null;
  deviceName: string;
  e2eeKeys: StoredKeys | null;
  paused: boolean;
  initialLink: 'both' | 'server' | 'local';
  settingsKnown: { plugins: string[]; core: string[] } | null;
  maxFileMb: number | null;
  attachmentsWifiOnly: boolean;
}

export interface ForeignDeviceCopy {
  deviceName: string;
  platform: DevicePlatform | null;
  serverUrl: string;
}

export interface LoadIsolatedResult {
  settings: PluginSettings;
  foreignCopy: ForeignDeviceCopy | null;
  migratedLegacy: boolean;
}

export const MACHINE_ID_KEY = 'sync-cmd:machine-id';

export const profileStorageKey = (vaultScope: string): string => `sync-cmd:profile:${vaultScope}`;

/** Поля, привязанные к конкретному устройству: в общий data.json не записываются никогда. */
export const DEVICE_FIELD_KEYS = [
  'serverUrl',
  'deviceToken',
  'deviceId',
  'vaultId',
  'vaultName',
  'deviceName',
  'e2eeKeys',
  'paused',
  'initialLink',
  'settingsKnown',
  'maxFileMb',
  'attachmentsWifiOnly',
] as const satisfies readonly (keyof PluginSettings)[];

const LEGACY_DEFAULT_PLATFORMS: Record<string, DevicePlatform> = {
  'Android-телефон': 'android',
  'Android-планшет': 'android',
  iPhone: 'ios',
  iPad: 'ios',
  Mac: 'macos',
  Windows: 'windows',
  Linux: 'linux',
};

export function detectPlatform(): DevicePlatform {
  if (Platform.isAndroidApp) return 'android';
  if (Platform.isIosApp) return 'ios';
  if (Platform.isMacOS) return 'macos';
  if (Platform.isWin) return 'windows';
  return 'linux';
}

export function platformLabel(platform: DevicePlatform): string {
  switch (platform) {
    case 'android': return 'Android';
    case 'ios': return 'iOS';
    case 'macos': return 'macOS';
    case 'windows': return 'Windows';
    case 'linux': return 'Linux';
  }
}

export function detectLegacyForeignPlatform(deviceName: string | undefined, currentPlatform: DevicePlatform): DevicePlatform | null {
  if (!deviceName) return null;
  const inferred = LEGACY_DEFAULT_PLATFORMS[deviceName] ?? null;
  return inferred !== null && inferred !== currentPlatform ? inferred : null;
}

function defaultUuid(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getOrCreateMachineId(kv: LocalKV, newId: () => string = defaultUuid): string {
  const existing = kv.get(MACHINE_ID_KEY)?.trim();
  if (existing) return existing;
  const generated = newId();
  kv.set(MACHINE_ID_KEY, generated);
  return generated;
}

const isPlatform = (v: unknown): v is DevicePlatform =>
  v === 'android' || v === 'ios' || v === 'macos' || v === 'windows' || v === 'linux';

const isStoredKeys = (v: unknown): v is StoredKeys => {
  const o = v as Record<string, unknown> | null;
  return !!o && typeof o.hmacKey === 'string' && typeof o.encKey === 'string' && typeof o.pathKey === 'string';
};

export function parseDeviceProfile(rawText: string | null): DeviceProfile | null {
  if (!rawText) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { return null; }
  const p = parsed as Partial<DeviceProfile> | null;
  if (!p || p.version !== 1 || typeof p.machineId !== 'string' || !p.machineId) return null;
  if (typeof p.vaultScope !== 'string' || !p.vaultScope || !isPlatform(p.platform)) return null;
  if (typeof p.serverUrl !== 'string' || typeof p.deviceName !== 'string') return null;
  if (p.e2eeKeys !== null && p.e2eeKeys !== undefined && !isStoredKeys(p.e2eeKeys)) return null;
  return {
    version: 1,
    machineId: p.machineId,
    vaultScope: p.vaultScope,
    platform: p.platform,
    serverUrl: p.serverUrl,
    deviceToken: typeof p.deviceToken === 'string' ? p.deviceToken : null,
    deviceId: typeof p.deviceId === 'string' ? p.deviceId : null,
    vaultId: typeof p.vaultId === 'string' ? p.vaultId : null,
    vaultName: typeof p.vaultName === 'string' ? p.vaultName : null,
    deviceName: p.deviceName,
    e2eeKeys: p.e2eeKeys ?? null,
    paused: Boolean(p.paused),
    initialLink: p.initialLink === 'server' || p.initialLink === 'local' ? p.initialLink : 'both',
    settingsKnown: p.settingsKnown && Array.isArray(p.settingsKnown.plugins) && Array.isArray(p.settingsKnown.core)
      ? { plugins: [...p.settingsKnown.plugins], core: [...p.settingsKnown.core] }
      : null,
    maxFileMb: typeof p.maxFileMb === 'number' && Number.isFinite(p.maxFileMb) ? p.maxFileMb : null,
    attachmentsWifiOnly: Boolean(p.attachmentsWifiOnly),
  };
}

export function extractDeviceProfile(settings: PluginSettings, machineId: string, vaultScope: string, platform: DevicePlatform): DeviceProfile {
  return {
    version: 1,
    machineId,
    vaultScope,
    platform,
    serverUrl: settings.serverUrl,
    deviceToken: settings.deviceToken,
    deviceId: settings.deviceId,
    vaultId: settings.vaultId,
    vaultName: settings.vaultName,
    deviceName: settings.deviceName,
    e2eeKeys: settings.e2eeKeys,
    paused: settings.paused,
    initialLink: settings.initialLink,
    settingsKnown: settings.settingsKnown,
    maxFileMb: settings.maxFileMb,
    attachmentsWifiOnly: settings.attachmentsWifiOnly,
  };
}

function applyProfile(base: PluginSettings, profile: DeviceProfile): PluginSettings {
  return {
    ...base,
    serverUrl: profile.serverUrl,
    deviceToken: profile.deviceToken,
    deviceId: profile.deviceId,
    vaultId: profile.vaultId,
    vaultName: profile.vaultName,
    deviceName: profile.deviceName,
    e2eeKeys: profile.e2eeKeys,
    paused: profile.paused,
    initialLink: profile.initialLink,
    settingsKnown: profile.settingsKnown,
    maxFileMb: profile.maxFileMb,
    attachmentsWifiOnly: profile.attachmentsWifiOnly,
  };
}

export function stripDeviceFields(settings: PluginSettings): Record<string, unknown> {
  const out: Record<string, unknown> = { ...settings };
  for (const key of DEVICE_FIELD_KEYS) delete out[key];
  return out;
}

function buildSharedBase(saved: Partial<PluginSettings> | null): PluginSettings {
  const defaults = defaultSettings();
  const base: PluginSettings = {
    ...defaults,
    ...(saved ? stripDeviceFields({ ...defaults, ...saved }) : {}),
    fileTypes: { ...DEFAULT_FILE_TYPES, ...saved?.fileTypes },
  };
  return base;
}

export interface LoadIsolatedDeps {
  saved: Partial<PluginSettings> | null;
  kv: LocalKV;
  fileStore: PluginFileStore;
  machineId: string;
  vaultScope: string;
  platform: DevicePlatform;
  fallbackDeviceName?: () => string;
}

export async function loadIsolatedSettings(deps: LoadIsolatedDeps): Promise<LoadIsolatedResult> {
  const { saved, kv, fileStore, machineId, vaultScope, platform } = deps;
  const localName = (deps.fallbackDeviceName ?? defaultDeviceName)();
  const base = buildSharedBase(saved);
  base.deviceName = localName;

  // 1. Локальное хранилище профиля Obsidian (вне папки vault — не переносится Syncthing/облаками).
  const fromKv = parseDeviceProfile(kv.get(profileStorageKey(vaultScope)));
  if (fromKv && fromKv.machineId === machineId && fromKv.vaultScope === vaultScope) {
    return { settings: applyProfile(base, fromKv), foreignCopy: null, migratedLegacy: false };
  }

  // 2. Индивидуальный файл текущего устройства inside pluginDir/devices/<machineId>.json.
  const fromFile = parseDeviceProfile(await fileStore.readDevice(machineId));
  if (fromFile && fromFile.machineId === machineId && fromFile.vaultScope === vaultScope) {
    kv.set(profileStorageKey(vaultScope), JSON.stringify(fromFile));
    return { settings: applyProfile(base, fromFile), foreignCopy: null, migratedLegacy: false };
  }

  // 3. Миграция из 0.7.0 (или более раннего) data.json, но с защитой от переноса между разными ОС.
  const hasLegacyPaired = Boolean(saved?.deviceToken && saved.deviceId && saved.vaultId && saved.serverUrl);
  if (hasLegacyPaired) {
    const foreignOs = detectLegacyForeignPlatform(saved?.deviceName, platform);
    if (foreignOs) {
      return {
        settings: { ...base, serverUrl: saved?.serverUrl ?? '', deviceName: localName },
        foreignCopy: {
          deviceName: saved?.deviceName ?? platformLabel(foreignOs),
          platform: foreignOs,
          serverUrl: saved?.serverUrl ?? '',
        },
        migratedLegacy: false,
      };
    }

    const mergedLegacy: PluginSettings = {
      ...base,
      serverUrl: saved?.serverUrl ?? '',
      deviceToken: saved?.deviceToken ?? null,
      deviceId: saved?.deviceId ?? null,
      vaultId: saved?.vaultId ?? null,
      vaultName: saved?.vaultName ?? null,
      deviceName: saved?.deviceName || localName,
      e2eeKeys: saved?.e2eeKeys ?? null,
      paused: Boolean(saved?.paused),
      initialLink: saved?.initialLink === 'server' || saved?.initialLink === 'local' ? saved.initialLink : 'both',
      settingsKnown: saved?.settingsKnown ?? null,
      maxFileMb: saved?.maxFileMb !== undefined ? saved.maxFileMb : base.maxFileMb,
      attachmentsWifiOnly: saved?.attachmentsWifiOnly !== undefined ? saved.attachmentsWifiOnly : base.attachmentsWifiOnly,
    };
    const profile = extractDeviceProfile(mergedLegacy, machineId, vaultScope, platform);
    const json = JSON.stringify(profile);
    kv.set(profileStorageKey(vaultScope), json);
    await fileStore.writeDevice(machineId, json);
    return { settings: mergedLegacy, foreignCopy: null, migratedLegacy: true };
  }

  // 4. Проверяем файлы других устройств — если папку скопировали через Syncthing/облако, предупреждаем.
  const others = await fileStore.listDevices();
  for (const item of others) {
    const p = parseDeviceProfile(item.content);
    if (!p || !p.deviceToken || !p.deviceId || !p.vaultId || !p.serverUrl) continue;
    if (p.machineId !== machineId || p.vaultScope !== vaultScope) {
      return {
        settings: { ...base, serverUrl: p.serverUrl, deviceName: localName },
        foreignCopy: { deviceName: p.deviceName, platform: p.platform, serverUrl: p.serverUrl },
        migratedLegacy: false,
      };
    }
  }

  return { settings: base, foreignCopy: null, migratedLegacy: false };
}

export interface SaveIsolatedDeps {
  settings: PluginSettings;
  kv: LocalKV;
  fileStore: PluginFileStore;
  saveShared: (data: Record<string, unknown>) => Promise<void>;
  machineId: string;
  vaultScope: string;
  platform: DevicePlatform;
  clearDeviceFile?: boolean;
}

export async function saveIsolatedSettings(deps: SaveIsolatedDeps): Promise<void> {
  const { settings, kv, fileStore, saveShared, machineId, vaultScope, platform, clearDeviceFile } = deps;
  if (clearDeviceFile && !isPaired(settings)) {
    kv.remove(profileStorageKey(vaultScope));
    await fileStore.removeDevice(machineId);
  } else {
    const profile = extractDeviceProfile(settings, machineId, vaultScope, platform);
    const json = JSON.stringify(profile);
    kv.set(profileStorageKey(vaultScope), json);
    await fileStore.writeDevice(machineId, json);
  }
  await saveShared(stripDeviceFields(settings));
}

export function browserLocalStorage(): LocalKV {
  const ls = (globalThis as { localStorage?: Storage }).localStorage;
  return {
    get(key: string): string | null {
      try { return ls?.getItem(key) ?? null; } catch { return null; }
    },
    set(key: string, value: string): void {
      try { ls?.setItem(key, value); } catch { /* недоступно в ограниченном WebView */ }
    },
    remove(key: string): void {
      try { ls?.removeItem(key); } catch { /* игнорируем */ }
    },
  };
}

const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_');

export function obsidianPluginFileStore(app: App, pluginDir: string): PluginFileStore {
  const dir = `${pluginDir}/devices`;
  const pathOf = (id: string): string => `${dir}/${safeId(id)}.json`;
  return {
    async readDevice(machineId: string): Promise<string | null> {
      const p = pathOf(machineId);
      try {
        if (!(await app.vault.adapter.exists(p))) return null;
        return await app.vault.adapter.read(p);
      } catch {
        return null;
      }
    },
    async writeDevice(machineId: string, body: string): Promise<void> {
      try {
        if (!(await app.vault.adapter.exists(dir))) await app.vault.adapter.mkdir(dir);
        await app.vault.adapter.write(pathOf(machineId), body);
      } catch {
        /* например, ошибка прав на диске; копия уже в localStorage */
      }
    },
    async removeDevice(machineId: string): Promise<void> {
      const p = pathOf(machineId);
      try {
        if (await app.vault.adapter.exists(p)) await app.vault.adapter.remove(p);
      } catch {
        /* не критично */
      }
    },
    async listDevices(): Promise<{ file: string; content: string }[]> {
      try {
        if (!(await app.vault.adapter.exists(dir))) return [];
        const listed = await app.vault.adapter.list(dir);
        const out: { file: string; content: string }[] = [];
        for (const file of listed.files) {
          if (!file.endsWith('.json')) continue;
          try {
            out.push({ file, content: await app.vault.adapter.read(file) });
          } catch {
            /* пропускаем битый или занятый файл */
          }
        }
        return out;
      } catch {
        return [];
      }
    },
  };
}
