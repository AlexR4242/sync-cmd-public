import { describe, expect, it } from 'vitest';
import {
  DEVICE_FIELD_KEYS,
  MACHINE_ID_KEY,
  getOrCreateMachineId,
  loadIsolatedSettings,
  saveIsolatedSettings,
  type LocalKV,
  type PluginFileStore,
} from '../src/deviceIdentity.js';
import { defaultSettings, isPaired } from '../src/settings.js';

function makeKv(initial: Record<string, string> = {}): LocalKV & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    get: (k) => map.get(k) ?? null,
    set: (k, v) => { map.set(k, v); },
    remove: (k) => { map.delete(k); },
  };
}

function makeFileStore(initial: Record<string, string> = {}): PluginFileStore & { files: Map<string, string> } {
  const files = new Map<string, string>(Object.entries(initial));
  return {
    files,
    readDevice: async (id) => files.get(id) ?? null,
    writeDevice: async (id, body) => { files.set(id, body); },
    removeDevice: async (id) => { files.delete(id); },
    listDevices: async () => [...files.entries()].map(([id, content]) => ({ file: `devices/${id}.json`, content })),
  };
}

describe('изоляция учётных данных и личности устройства (Syncthing / копирование папки)', () => {
  it('1. чистая установка создаёт стабильный machineId в localStorage и остаётся неподключённой', async () => {
    const kv = makeKv();
    const fs = makeFileStore();
    const id1 = getOrCreateMachineId(kv, () => 'm-pc-1');
    const id2 = getOrCreateMachineId(kv, () => 'm-pc-2');
    expect(id1).toBe('m-pc-1');
    expect(id2).toBe('m-pc-1');
    expect(kv.get(MACHINE_ID_KEY)).toBe('m-pc-1');

    const res = await loadIsolatedSettings({
      saved: null, kv, fileStore: fs, machineId: id1, vaultScope: 'vault-a', platform: 'windows', fallbackDeviceName: () => 'Windows',
    });
    expect(isPaired(res.settings)).toBe(false);
    expect(res.foreignCopy).toBeNull();
    expect(res.migratedLegacy).toBe(false);
  });

  it('2. сохранение подключённого устройства убирает секреты из data.json и пишет только в localStorage + devices/<machineId>.json', async () => {
    const kv = makeKv({ [MACHINE_ID_KEY]: 'm-pc' });
    const fs = makeFileStore();
    let sharedData: Record<string, unknown> = {};
    const s = {
      ...defaultSettings(),
      serverUrl: 'https://sync.example.ru',
      deviceToken: 'tok-pc-secret',
      deviceId: 'dev-pc',
      vaultId: 'v-1',
      vaultName: 'Notes',
      deviceName: 'Windows-PC',
      e2eeKeys: { hmacKey: 'h', encKey: 'e', pathKey: 'p' },
    };

    await saveIsolatedSettings({
      settings: s,
      kv,
      fileStore: fs,
      saveShared: async (d) => { sharedData = d; },
      machineId: 'm-pc',
      vaultScope: 'vault-pc',
      platform: 'windows',
    });

    for (const k of DEVICE_FIELD_KEYS) {
      expect(sharedData).not.toHaveProperty(k);
    }
    expect(fs.files.has('m-pc')).toBe(true);
    const loaded = await loadIsolatedSettings({
      saved: sharedData, kv, fileStore: fs, machineId: 'm-pc', vaultScope: 'vault-pc', platform: 'windows', fallbackDeviceName: () => 'Windows',
    });
    expect(loaded.settings.deviceToken).toBe('tok-pc-secret');
    expect(loaded.settings.deviceName).toBe('Windows-PC');
    expect(loaded.foreignCopy).toBeNull();
  });

  it('3. копирование папки с ПК (Windows) на телефон (Android) через Syncthing не переносит токен/имя и оставляет файл ПК целым', async () => {
    const pcKv = makeKv({ [MACHINE_ID_KEY]: 'm-pc' });
    const sharedVaultFiles = makeFileStore();
    let sharedData: Record<string, unknown> = {};

    await saveIsolatedSettings({
      settings: {
        ...defaultSettings(),
        serverUrl: 'https://sync.example.ru',
        deviceToken: 'tok-pc',
        deviceId: 'dev-pc',
        vaultId: 'v-1',
        vaultName: 'Work',
        deviceName: 'Windows',
      },
      kv: pcKv,
      fileStore: sharedVaultFiles,
      saveShared: async (d) => { sharedData = d; },
      machineId: 'm-pc',
      vaultScope: 'vault-pc',
      platform: 'windows',
    });

    // Телефон получил тот же vault через Syncthing, но у него свой localStorage и machineId.
    const phoneKv = makeKv({ [MACHINE_ID_KEY]: 'm-phone' });
    const phoneRes = await loadIsolatedSettings({
      saved: sharedData,
      kv: phoneKv,
      fileStore: sharedVaultFiles,
      machineId: 'm-phone',
      vaultScope: 'vault-phone',
      platform: 'android',
      fallbackDeviceName: () => 'Android-телефон',
    });

    expect(isPaired(phoneRes.settings)).toBe(false);
    expect(phoneRes.settings.deviceToken).toBeNull();
    expect(phoneRes.settings.deviceId).toBeNull();
    expect(phoneRes.settings.deviceName).toBe('Android-телефон');
    expect(phoneRes.settings.serverUrl).toBe('https://sync.example.ru');
    expect(phoneRes.foreignCopy).toEqual({
      deviceName: 'Windows',
      platform: 'windows',
      serverUrl: 'https://sync.example.ru',
    });
    // Файл ПК остался нетронутым.
    expect(sharedVaultFiles.files.has('m-pc')).toBe(true);
  });

  it('4. последующее подключение телефона создаёт devices/<phoneId>.json, не трогая файл ПК', async () => {
    const kvPc = makeKv({ [MACHINE_ID_KEY]: 'm-pc' });
    const fs = makeFileStore();
    await saveIsolatedSettings({
      settings: {
        ...defaultSettings(),
        serverUrl: 'https://sync.example.ru',
        deviceToken: 'tok-pc',
        deviceId: 'dev-pc',
        vaultId: 'v-1',
        deviceName: 'Windows',
      },
      kv: kvPc,
      fileStore: fs,
      saveShared: async () => {},
      machineId: 'm-pc',
      vaultScope: 'vault-pc',
      platform: 'windows',
    });

    const kvPhone = makeKv({ [MACHINE_ID_KEY]: 'm-phone' });
    await saveIsolatedSettings({
      settings: {
        ...defaultSettings(),
        serverUrl: 'https://sync.example.ru',
        deviceToken: 'tok-phone',
        deviceId: 'dev-phone',
        vaultId: 'v-1',
        deviceName: 'Android-телефон',
      },
      kv: kvPhone,
      fileStore: fs,
      saveShared: async () => {},
      machineId: 'm-phone',
      vaultScope: 'vault-phone',
      platform: 'android',
    });

    expect([...fs.files.keys()].sort()).toEqual(['m-pc', 'm-phone']);
    const pcReload = await loadIsolatedSettings({
      saved: null, kv: makeKv({ [MACHINE_ID_KEY]: 'm-pc' }), fileStore: fs, machineId: 'm-pc', vaultScope: 'vault-pc', platform: 'windows',
    });
    expect(pcReload.settings.deviceId).toBe('dev-pc');
    expect(pcReload.settings.deviceToken).toBe('tok-pc');
  });

  it('5. клонирование папки vault на том же компьютере (другой vaultScope) тоже блокирует чужую личность', async () => {
    const kv = makeKv({ [MACHINE_ID_KEY]: 'm-same-pc' });
    const fs = makeFileStore();
    await saveIsolatedSettings({
      settings: {
        ...defaultSettings(),
        serverUrl: 'https://sync.example.ru',
        deviceToken: 'tok-a',
        deviceId: 'dev-a',
        vaultId: 'v-1',
        deviceName: 'Windows',
      },
      kv,
      fileStore: fs,
      saveShared: async () => {},
      machineId: 'm-same-pc',
      vaultScope: 'obsidian-vault-A',
      platform: 'windows',
    });

    const cloneRes = await loadIsolatedSettings({
      saved: null,
      kv,
      fileStore: fs,
      machineId: 'm-same-pc',
      vaultScope: 'obsidian-vault-B',
      platform: 'windows',
      fallbackDeviceName: () => 'Windows',
    });
    expect(isPaired(cloneRes.settings)).toBe(false);
    expect(cloneRes.foreignCopy?.deviceName).toBe('Windows');
  });

  it('6. обновление с 0.7.0 -> 0.7.1 на той же ОС мягко мигрирует настройки из data.json без переподключения', async () => {
    const kv = makeKv({ [MACHINE_ID_KEY]: 'm-pc' });
    const fs = makeFileStore();
    const legacySaved = {
      ...defaultSettings(),
      serverUrl: 'https://sync.example.ru',
      deviceToken: 'legacy-tok',
      deviceId: 'legacy-dev',
      vaultId: 'v-1',
      vaultName: 'Main',
      deviceName: 'Windows',
    };

    const res = await loadIsolatedSettings({
      saved: legacySaved,
      kv,
      fileStore: fs,
      machineId: 'm-pc',
      vaultScope: 'vault-pc',
      platform: 'windows',
      fallbackDeviceName: () => 'Windows',
    });

    expect(res.migratedLegacy).toBe(true);
    expect(res.foreignCopy).toBeNull();
    expect(isPaired(res.settings)).toBe(true);
    expect(res.settings.deviceToken).toBe('legacy-tok');
    expect(fs.files.has('m-pc')).toBe(true);
  });

  it('7. старый data.json (0.7.0) с Windows, перенесённый Syncthing на Android, блокируется и не мигрирует чужой токен', async () => {
    const kv = makeKv({ [MACHINE_ID_KEY]: 'm-phone' });
    const fs = makeFileStore();
    const legacySavedFromPc = {
      ...defaultSettings(),
      serverUrl: 'https://sync.example.ru',
      deviceToken: 'pc-legacy-tok',
      deviceId: 'pc-legacy-dev',
      vaultId: 'v-1',
      deviceName: 'Windows',
    };

    const res = await loadIsolatedSettings({
      saved: legacySavedFromPc,
      kv,
      fileStore: fs,
      machineId: 'm-phone',
      vaultScope: 'vault-phone',
      platform: 'android',
      fallbackDeviceName: () => 'Android-телефон',
    });

    expect(res.migratedLegacy).toBe(false);
    expect(isPaired(res.settings)).toBe(false);
    expect(res.settings.deviceToken).toBeNull();
    expect(res.settings.deviceName).toBe('Android-телефон');
    expect(res.foreignCopy).toEqual({
      deviceName: 'Windows',
      platform: 'windows',
      serverUrl: 'https://sync.example.ru',
    });
  });

  it('8. отключение устройства (unpair) очищает только свой профиль и не трогает чужие файлы в devices/', async () => {
    const kvPhone = makeKv({ [MACHINE_ID_KEY]: 'm-phone' });
    const fs = makeFileStore({
      'm-pc': JSON.stringify({
        version: 1,
        machineId: 'm-pc',
        vaultScope: 'vault-pc',
        platform: 'windows',
        serverUrl: 'https://sync.example.ru',
        deviceToken: 'tok-pc',
        deviceId: 'dev-pc',
        vaultId: 'v-1',
        vaultName: 'Work',
        deviceName: 'Windows',
        e2eeKeys: null,
        paused: false,
        initialLink: 'both',
        settingsKnown: null,
        maxFileMb: null,
        attachmentsWifiOnly: false,
      }),
    });

    await saveIsolatedSettings({
      settings: {
        ...defaultSettings(),
        serverUrl: 'https://sync.example.ru',
        deviceToken: 'tok-phone',
        deviceId: 'dev-phone',
        vaultId: 'v-1',
        deviceName: 'Android-телефон',
      },
      kv: kvPhone,
      fileStore: fs,
      saveShared: async () => {},
      machineId: 'm-phone',
      vaultScope: 'vault-phone',
      platform: 'android',
    });
    expect(fs.files.has('m-phone')).toBe(true);

    await saveIsolatedSettings({
      settings: { ...defaultSettings(), serverUrl: 'https://sync.example.ru', deviceName: 'Android-телефон' },
      kv: kvPhone,
      fileStore: fs,
      saveShared: async () => {},
      machineId: 'm-phone',
      vaultScope: 'vault-phone',
      platform: 'android',
      clearDeviceFile: true,
    });

    expect(fs.files.has('m-phone')).toBe(false);
    expect(fs.files.has('m-pc')).toBe(true);
  });
});
