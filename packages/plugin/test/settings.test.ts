import { DEFAULT_EXCLUDES, Rules } from '@sync-cmd/engine';
import { describe, expect, it } from 'vitest';
import { DEVICE_OWNED, PLUGIN_DIR_GLOB, defaultSettings, syncExcludes, syncRules } from '../src/settings.js';

const ALWAYS = [PLUGIN_DIR_GLOB, ...DEVICE_OWNED];

describe('что исключено всегда', () => {
  // Токен устройства и ключ E2EE лежат в data.json внутри папки плагина: если пользователь
  // вычистит исключения руками, они уехали бы на сервер и на другие устройства.
  it('папка плагина исключена всегда, даже если список исключений пуст', () => {
    expect(syncExcludes([])).toEqual(ALWAYS);
    expect(syncExcludes(['Архив/**'])).toEqual(['Архив/**', ...ALWAYS]);
  });

  // Списки включённых плагинов Obsidian переписывает из памяти, а в памяти у каждого устройства только
  // загрузившееся: синхронизация этих файлов выключала плагины на ПК. Включение плагинов ездит намерениями.
  it('списки включённых плагинов у каждого устройства свои', () => {
    expect(DEVICE_OWNED).toEqual(['.obsidian/community-plugins.json', '.obsidian/core-plugins.json']);
    expect(syncExcludes([])).toEqual(expect.arrayContaining(DEVICE_OWNED));
  });

  it('дубля не появляется, прочие исключения не трогаются', () => {
    expect(syncExcludes(ALWAYS)).toEqual(ALWAYS);
    expect(syncExcludes(['Черновики/**', '*.tmp'])).toEqual(['Черновики/**', '*.tmp', ...ALWAYS]);
  });
});

describe('обновления Sync.CMD через синхронизацию', () => {
  const RELEASE = '.obsidian/sync-cmd/release/0.4.2/main.js';
  const rules = (autoUpdate: boolean, syncObsidianDir: boolean) =>
    new Rules({ ...syncRules({ excludes: [...DEFAULT_EXCLUDES], autoUpdate }), syncObsidianDir, maxFileBytes: null });

  it('включены по умолчанию', () => {
    expect(defaultSettings().autoUpdate).toBe(true);
  });

  // Синхронизацию .obsidian выключают, чтобы у устройства были свои настройки, — обновления всё равно должны доезжать.
  it('релизы ездят и при выключенной синхронизации .obsidian, остальное в ней — нет', () => {
    expect(rules(true, false).isExcluded(RELEASE)).toBe(false);
    expect(rules(true, false).isExcluded('.obsidian/app.json')).toBe(true);
    expect(rules(true, true).isExcluded(RELEASE)).toBe(false);
  });

  it('выключены — релизы не скачиваются вовсе, даже вместе с .obsidian', () => {
    expect(rules(false, true).isExcluded(RELEASE)).toBe(true);
    expect(rules(false, true).isExcluded('.obsidian/app.json')).toBe(false);
  });

  it('папка плагина и списки включённых плагинов исключены при любом раскладе', () => {
    for (const r of [rules(true, true), rules(false, true)]) {
      expect(r.isExcluded('.obsidian/plugins/sync-cmd/data.json')).toBe(true);
      expect(r.isExcluded('.obsidian/community-plugins.json')).toBe(true);
    }
  });
});

describe('пресеты .obsidian и фильтры типов вложений', () => {
  it('localAppearance и localHotkeys исключают соответствующие файлы темы и хоткеев', () => {
    const r = new Rules({
      ...syncRules({ excludes: [...DEFAULT_EXCLUDES], autoUpdate: true, localAppearance: true, localHotkeys: true }),
      syncObsidianDir: true,
      maxFileBytes: null,
    });
    expect(r.isExcluded('.obsidian/appearance.json')).toBe(true);
    expect(r.isExcluded('.obsidian/themes/Minimal/theme.css')).toBe(true);
    expect(r.isExcluded('.obsidian/snippets/custom.css')).toBe(true);
    expect(r.isExcluded('.obsidian/hotkeys.json')).toBe(true);
    expect(r.isExcluded('.obsidian/app.json')).toBe(false);
  });

  it('fileTypes отключает выбранные категории вложений', () => {
    const r = new Rules({
      ...syncRules({
        excludes: [...DEFAULT_EXCLUDES],
        autoUpdate: true,
        fileTypes: { images: true, audio: false, video: false, pdf: false, other: true },
      }),
      syncObsidianDir: true,
      maxFileBytes: null,
    });
    expect(r.isExcluded('img/a.png')).toBe(false);
    expect(r.isExcluded('voice.ogg')).toBe(true);
    expect(r.isExcluded('clip.mp4')).toBe(true);
    expect(r.isExcluded('doc.pdf')).toBe(true);
    expect(r.isExcluded('Заметка.md')).toBe(false);
  });
});
