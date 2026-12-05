import { DEFAULT_EXCLUDES, DEFAULT_FILE_TYPES, type FileTypeFilters } from '@sync-cmd/engine';
import { Platform } from 'obsidian';
import { IS_COMMUNITY_BUILD } from './community.js';
import type { PluginLocale } from './i18n.js';
import { RELEASE_GLOB } from './selfUpdate.js';

export interface StoredKeys { hmacKey: string; encKey: string; pathKey: string }

export const APPEARANCE_GLOBS: readonly string[] = [
  '.obsidian/appearance.json',
  '.obsidian/themes/**',
  '.obsidian/snippets/**',
];
export const HOTKEYS_GLOBS: readonly string[] = ['.obsidian/hotkeys.json'];

export interface PluginSettings {
  serverUrl: string;
  deviceToken: string | null;
  deviceId: string | null;
  vaultId: string | null;
  vaultName: string | null;
  deviceName: string;
  excludes: string[];
  syncObsidianDir: boolean;
  /** не синхронизировать тему, цвета и CSS-сниппеты (.obsidian/appearance.json, themes, snippets) */
  localAppearance: boolean;
  /** не синхронизировать горячие клавиши (.obsidian/hotkeys.json) */
  localHotkeys: boolean;
  /** фильтры типов вложений (текст и заметки синхронизируются всегда) */
  fileTypes: FileTypeFilters;
  /** null — без порога (десктоп); на мобильных по умолчанию 64 МБ */
  maxFileMb: number | null;
  paused: boolean;
  /** вложения только по Wi-Fi (на мобильных по умолчанию включено) */
  attachmentsWifiOnly: boolean;
  /** E2EE: производные ключи в base64url (не парольная фраза) */
  e2eeKeys: StoredKeys | null;
  /** политика первого подключения при данных и там, и там; после первого цикла не нужна */
  initialLink: 'both' | 'server' | 'local';
  /** живое редактирование: заметка, открытая на двух устройствах, правится как один документ (фаза 3) */
  liveEditing: boolean;
  /** включили плагин на одном устройстве — включается и на остальных (намерения, settingsSync/) */
  syncPluginStates: boolean;
  /** что было включено после прошлого прохода — чтобы отличать действия пользователя от своих; null — ещё не было */
  settingsKnown: { plugins: string[]; core: string[] } | null;
  /** язык интерфейса плагина ('auto' | 'ru' | 'en') */
  locale: PluginLocale;
  /** обновления Sync.CMD через саму синхронизацию (selfUpdate.ts) */
  autoUpdate: boolean;
}

export function defaultDeviceName(): string {
  if (Platform.isAndroidApp) return Platform.isTablet ? 'Android-планшет' : 'Android-телефон';
  if (Platform.isIosApp) return Platform.isTablet ? 'iPad' : 'iPhone';
  if (Platform.isMacOS) return 'Mac';
  if (Platform.isWin) return 'Windows';
  return 'Linux';
}

export function defaultSettings(): PluginSettings {
  return {
    serverUrl: '',
    deviceToken: null,
    deviceId: null,
    vaultId: null,
    vaultName: null,
    deviceName: defaultDeviceName(),
    excludes: [...DEFAULT_EXCLUDES],
    syncObsidianDir: true,
    localAppearance: false,
    localHotkeys: false,
    fileTypes: { ...DEFAULT_FILE_TYPES },
    maxFileMb: Platform.isMobile ? 64 : null,
    paused: false,
    attachmentsWifiOnly: Platform.isMobile,
    e2eeKeys: null,
    initialLink: 'both',
    liveEditing: true,
    syncPluginStates: true,
    settingsKnown: null,
    locale: 'auto',
    autoUpdate: true,
  };
}

/** Папка плагина в vault: там лежит data.json с device-токеном и ключом E2EE. */
export const PLUGIN_DIR_GLOB = '.obsidian/plugins/sync-cmd/**';

/**
 * Списки включённых плагинов: Obsidian переписывает их из памяти, а в памяти у каждого устройства
 * только то, что на нём загрузилось. У каждого устройства они свои, включение ездит намерениями
 * (settingsSync/intents.ts).
 */
export const DEVICE_OWNED = ['.obsidian/community-plugins.json', '.obsidian/core-plugins.json'];

/**
 * Исключено всегда, даже если убрать из списка руками: папка плагина (токен устройства и ключ E2EE
 * не должны уехать на сервер) и списки включённых плагинов.
 */
export function syncExcludes(excludes: string[]): string[] {
  const out = [...excludes];
  for (const glob of [PLUGIN_DIR_GLOB, ...DEVICE_OWNED]) if (!out.includes(glob)) out.push(glob);
  return out;
}

/**
 * Правила для движка. Релизы Sync.CMD ездят и при выключенной синхронизации .obsidian — иначе обновление
 * не доехало бы до устройства, где её выключили; при выключенном автообновлении не ездят вовсе.
 */
export function syncRules(
  s: Pick<PluginSettings, 'excludes' | 'autoUpdate'> & Partial<Pick<PluginSettings, 'fileTypes' | 'localAppearance' | 'localHotkeys'>>,
): { excludes: string[]; alwaysInclude: string[]; fileTypes: FileTypeFilters } {
  const extra: string[] = [];
  if (s.localAppearance) extra.push(...APPEARANCE_GLOBS);
  if (s.localHotkeys) extra.push(...HOTKEYS_GLOBS);
  const excludes = syncExcludes([...s.excludes, ...extra]);
  const fileTypes = { ...DEFAULT_FILE_TYPES, ...s.fileTypes };
  const effectiveAutoUpdate = !IS_COMMUNITY_BUILD && s.autoUpdate;
  return effectiveAutoUpdate
    ? { excludes, alwaysInclude: [RELEASE_GLOB], fileTypes }
    : { excludes: [...excludes, RELEASE_GLOB], alwaysInclude: [], fileTypes };
}

export function isPaired(s: PluginSettings): s is PluginSettings & { deviceToken: string; deviceId: string; vaultId: string } {
  return !!s.deviceToken && !!s.deviceId && !!s.vaultId && !!s.serverUrl;
}
