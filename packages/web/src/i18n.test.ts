import { describe, expect, it } from 'vitest';
import { getLocale, WEB_I18N_KEYS, wt } from './i18n.js';
import { cycleTheme, getTheme, setTheme } from './theme.js';

describe('web i18n and theme', () => {
  it('определяет локаль по умолчанию и поддерживает полные RU/EN словари без пропусков', () => {
    expect(getLocale('en-US')).toBe('en');
    expect(getLocale('ru-RU')).toBe('ru');
    expect(wt('nav.vaults', undefined, 'en')).toBe('Vaults');
    expect(wt('nav.vaults', undefined, 'ru')).toBe('Хранилища');
    expect(wt('notes.exportDone', { count: 7 }, 'en')).toBe('Ready (7 files)');
    expect(wt('audit.mcp_token_updated', undefined, 'en')).toBe('MCP token permissions updated');

    for (const key of WEB_I18N_KEYS) {
      expect(wt(key, undefined, 'ru').trim().length).toBeGreaterThan(0);
      expect(wt(key, undefined, 'en').trim().length).toBeGreaterThan(0);
    }
  });

  it('переключает тему циклически auto -> light -> dark -> auto', () => {
    setTheme('auto');
    expect(getTheme()).toBe('auto');
    expect(cycleTheme('auto')).toBe('light');
    expect(cycleTheme('light')).toBe('dark');
    expect(cycleTheme('dark')).toBe('auto');
  });
});
