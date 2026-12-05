import { describe, expect, it } from 'vitest';
import { PLUGIN_I18N_KEYS, pt, resolvePluginLocale } from '../src/i18n.js';
import { formatActivityAction } from '../src/activityLog.js';
import { describePublication, describePublishError } from '../src/publish/logic.js';
import { statusLine } from '../src/ui/statusLine.js';

describe('plugin i18n', () => {
  it('определяет ru/en по настройке и языку системы', () => {
    expect(resolvePluginLocale('ru', 'en-US')).toBe('ru');
    expect(resolvePluginLocale('en', 'ru-RU')).toBe('en');
    expect(resolvePluginLocale('auto', 'en-GB')).toBe('en');
    expect(resolvePluginLocale('auto', 'ru-RU')).toBe('ru');
    expect(resolvePluginLocale('auto', undefined)).toBe('ru');
  });

  it('рендерит statusLine на русском и английском', () => {
    const ru = statusLine(null, { paused: false, paired: false });
    expect(ru).toEqual({ tone: 'off', text: 'Не подключено' });

    const en = statusLine(null, { paused: false, paired: false, locale: 'en' });
    expect(en).toEqual({ tone: 'off', text: 'Not connected' });

    const syncedEn = statusLine(
      { state: 'idle', lastSyncAt: new Date(2026, 8, 22, 9, 5).getTime(), pending: 0, waitingWifi: 2, lastError: null, conflicts: 1 },
      { paused: false, paired: true, now: new Date(2026, 8, 22, 9, 30).getTime(), locale: 'en' },
    );
    expect(syncedEn.text).toBe('Synced · 09:05 · waiting Wi-Fi: 2 · conflicts: 1');
  });

  it('подставляет переменные в переводы', () => {
    expect(pt('en', 'btn.conflictsCount', { n: 4 })).toBe('Conflicts (4)');
    expect(pt('ru', 'btn.conflictsCount', { n: 4 })).toBe('Конфликты (4)');
  });

  it('все ключи непустые в ru/en и содержат одинаковые плейсхолдеры', () => {
    const placeholders = (s: string) => [...s.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map((m) => m[0]).sort();
    for (const key of PLUGIN_I18N_KEYS) {
      const ru = pt('ru', key);
      const en = pt('en', key);
      expect(ru.trim().length, `empty ru key: ${key}`).toBeGreaterThan(0);
      expect(en.trim().length, `empty en key: ${key}`).toBeGreaterThan(0);
      expect(placeholders(en), `placeholders mismatch for ${key}`).toEqual(placeholders(ru));
    }
  });

  it('локализует события активности и описания публикаций в ru и en', () => {
    expect(formatActivityAction('download', 'ru')).toBe('Скачан');
    expect(formatActivityAction('download', 'en')).toBe('Downloaded');
    expect(describePublishError('offline', undefined, 'en')).toContain('Offline');
    expect(describePublication({
      id: '1', kind: 'folder', path: 'Notes', slug: null, url: 'https://s/1',
      hasPassword: true, status: 'ok', notes: 2, hiddenNotes: 0, title: null, description: null, robotsIndex: false, expiresAt: null,
    }, 'en')).toBe('Folder · 2 notes · password-protected');
  });
});
