import { describe, expect, it } from 'vitest';
import { ReloadThrottle, classifyConfigPaths } from '../src/settingsSync/configReload.js';

describe('что перечитать после чужих правок в .obsidian', () => {
  it('раскладывает пути по способам перечитывания', () => {
    const r = classifyConfigPaths([
      'Заметки/a.md',
      '.obsidian/appearance.json',
      '.obsidian/app.json',
      '.obsidian/hotkeys.json',
      '.obsidian/graph.json',
      '.obsidian/themes/Minimal/theme.css',
      '.obsidian/snippets/wide.css',
      '.obsidian/plugins/obsidian-minimal-settings/data.json',
      '.obsidian/plugins/dataview/main.js',
      '.obsidian/plugins/calendar/manifest.json',
      '.obsidian/plugins/sync-cmd/data.json',
      '.obsidian/sync-cmd/device-1.json',
    ], '.obsidian');
    expect(r).toEqual({
      reloadConfig: true,
      raw: ['.obsidian/graph.json', '.obsidian/hotkeys.json'],
      themes: true,
      snippets: true,
      pluginData: ['obsidian-minimal-settings'],
      pluginCode: ['calendar', 'dataview'],
      intents: true,
      release: false,
    });
  });

  it('заметки и прочее вне .obsidian ничего не трогают', () => {
    expect(classifyConfigPaths(['a.md', 'img/p.png'], '.obsidian')).toEqual({
      reloadConfig: false, raw: [], themes: false, snippets: false, pluginData: [], pluginCode: [], intents: false, release: false,
    });
  });

  it('новый релиз Sync.CMD — отдельный сигнал, не намерения', () => {
    const r = classifyConfigPaths(['.obsidian/sync-cmd/release/0.4.2/main.js', '.obsidian/sync-cmd/release/0.4.2/release.json'], '.obsidian');
    expect(r.release).toBe(true);
    expect(r.intents).toBe(false);
  });
});

describe('ограничитель перезапусков плагинов', () => {
  // Плагин, который при загрузке сам переписывает свои настройки (например, время открытия),
  // гонял бы перезапуски по кругу между устройствами: A перезапустил → записал → B перезапустил → …
  it('не чаще раза в минуту: второй запрос откладывается, а не теряется', () => {
    const t = new ReloadThrottle({ minIntervalMs: 60_000, windowMs: 600_000, maxInWindow: 5 });
    expect(t.request('x', 0)).toEqual({ kind: 'now' });
    expect(t.request('x', 10_000)).toEqual({ kind: 'later', inMs: 50_000 });
    expect(t.request('y', 10_000)).toEqual({ kind: 'now' });
  });

  it('больше пяти за десять минут — перестаём перезапускать этот плагин до перезапуска Obsidian', () => {
    const t = new ReloadThrottle({ minIntervalMs: 60_000, windowMs: 600_000, maxInWindow: 5 });
    let now = 0;
    for (let i = 0; i < 5; i++) { expect(t.request('x', now).kind).toBe('now'); now += 61_000; }
    expect(t.request('x', now)).toEqual({ kind: 'stopped', first: true });
    expect(t.request('x', now + 1_000_000)).toEqual({ kind: 'stopped', first: false });
    expect(t.request('y', now).kind).toBe('now');
  });

  it('редкие перезапуски не копятся: окно скользит', () => {
    const t = new ReloadThrottle({ minIntervalMs: 60_000, windowMs: 600_000, maxInWindow: 5 });
    for (let i = 0; i < 20; i++) expect(t.request('x', i * 300_000).kind).toBe('now');
  });
});
