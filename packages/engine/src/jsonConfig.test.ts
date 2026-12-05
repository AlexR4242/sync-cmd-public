import { describe, expect, it } from 'vitest';
import { isAtomicObsidianFile, isObsidianConfigJson, mergeJsonConfig } from './jsonConfig.js';

const j = (o: unknown) => JSON.stringify(o, null, 2);

describe('слияние файлов настроек Obsidian по ключам', () => {
  it('без общей базы (оба создали файл): ключи обеих сторон, при споре — remote', () => {
    const merged = mergeJsonConfig(null, j({ a: 1, onlyLocal: true, shared: 'L' }), j({ b: 2, shared: 'R' }));
    expect(JSON.parse(merged!)).toEqual({ a: 1, onlyLocal: true, shared: 'R', b: 2 });
  });

  it('с базой: разные ключи меняли разные устройства — обе правки сохраняются', () => {
    const base = j({ lineWidth: 40, theme: 'light', font: 'Inter' });
    const merged = mergeJsonConfig(base, j({ lineWidth: 55, theme: 'light', font: 'Inter' }), j({ lineWidth: 40, theme: 'dark', font: 'Inter' }));
    expect(JSON.parse(merged!)).toEqual({ lineWidth: 55, theme: 'dark', font: 'Inter' });
  });

  it('один и тот же ключ поменяли по-разному — побеждает remote, как и для заметок', () => {
    const merged = mergeJsonConfig(j({ x: 1 }), j({ x: 2 }), j({ x: 3 }));
    expect(JSON.parse(merged!)).toEqual({ x: 3 });
  });

  it('удаление ключа на одной стороне, если другая его не трогала', () => {
    expect(JSON.parse(mergeJsonConfig(j({ a: 1, b: 2 }), j({ a: 1, b: 2 }), j({ a: 1 }))!)).toEqual({ a: 1 });
    expect(JSON.parse(mergeJsonConfig(j({ a: 1, b: 2 }), j({ a: 1 }), j({ a: 1, b: 2 }))!)).toEqual({ a: 1 });
  });

  it('вложенные объекты сливаются по ключам', () => {
    const base = j({ hotkeys: { a: ['Mod+A'], b: ['Mod+B'] } });
    const merged = mergeJsonConfig(base, j({ hotkeys: { a: ['Mod+X'], b: ['Mod+B'] } }), j({ hotkeys: { a: ['Mod+A'], b: ['Mod+Y'] } }));
    expect(JSON.parse(merged!)).toEqual({ hotkeys: { a: ['Mod+X'], b: ['Mod+Y'] } });
  });

  // Закладки лежат в bookmarks.json массивом: «массив целиком от remote» молча выкинул бы закладку,
  // добавленную на другом устройстве. Массивы с общей базой сливаются как множества.
  it('массивы с общей базой: добавленное любой стороной сохраняется, удалённое — удаляется', () => {
    const A = { type: 'file', path: 'A.md' };
    const B = { type: 'file', path: 'B.md' };
    const C = { type: 'file', path: 'C.md' };
    expect(JSON.parse(mergeJsonConfig(j({ items: [A] }), j({ items: [A, B] }), j({ items: [A, C] }))!)).toEqual({ items: [A, C, B] });
    expect(JSON.parse(mergeJsonConfig(j({ items: [A] }), j({ items: [] }), j({ items: [A, C] }))!)).toEqual({ items: [C] });
    expect(JSON.parse(mergeJsonConfig(j({ s: ['x'] }), j({ s: ['x', 'y'] }), j({ s: [] }))!)).toEqual({ s: ['y'] });
  });

  it('массивы без общей базы (оба создали файл) — берутся у remote', () => {
    expect(JSON.parse(mergeJsonConfig(null, j({ s: ['phone'] }), j({ s: ['pc'] }))!)).toEqual({ s: ['pc'] });
  });

  it('если итог совпал с remote — возвращается текст remote как есть (без лишней версии на сервере)', () => {
    const remote = '{\n    "a": 1,\n    "b": 2\n}';
    expect(mergeJsonConfig(null, j({ a: 1 }), remote)).toBe(remote);
  });

  it('не объект или битый JSON — не сливаем (решает обычный порядок: слияние текста или копия)', () => {
    expect(mergeJsonConfig(null, '["a"]', '["b"]')).toBeNull();
    expect(mergeJsonConfig(null, '{"a":', '{"a":1}')).toBeNull();
  });
});

describe('какие файлы так сливаются', () => {
  it('JSON внутри .obsidian — да, заметки и прочее — нет', () => {
    expect(isObsidianConfigJson('.obsidian/app.json')).toBe(true);
    expect(isObsidianConfigJson('.obsidian/plugins/obsidian-minimal-settings/data.json')).toBe(true);
    expect(isObsidianConfigJson('.obsidian/sync-cmd/x.json')).toBe(true);
    expect(isObsidianConfigJson('Заметки/настройки.json')).toBe(false);
    expect(isObsidianConfigJson('.obsidian/snippets/wide.css')).toBe(false);
  });

  it('манифесты плагинов и тем — не настройки, их не сливаем', () => {
    expect(isObsidianConfigJson('.obsidian/plugins/sync-cmd/manifest.json')).toBe(false);
    expect(isObsidianConfigJson('.obsidian/themes/Minimal/manifest.json')).toBe(false);
  });
});

describe('код плагинов и темы — только целиком', () => {
  // Построчное слияние двух версий main.js дало бы код, склеенный из обеих, — и он разошёлся бы по всем устройствам.
  it('код, стили и манифесты плагинов и тем — целиком; настройки плагинов и сниппеты — сливаются', () => {
    for (const p of ['.obsidian/plugins/sync-cmd/main.js', '.obsidian/plugins/dataview/styles.css', '.obsidian/plugins/x/manifest.json', '.obsidian/themes/Minimal/theme.css', '.obsidian/themes/Minimal/manifest.json']) {
      expect({ p, atomic: isAtomicObsidianFile(p) }).toEqual({ p, atomic: true });
    }
    for (const p of ['.obsidian/plugins/dataview/data.json', '.obsidian/snippets/wide.css', '.obsidian/app.json', 'Заметки/скрипт.js']) {
      expect({ p, atomic: isAtomicObsidianFile(p) }).toEqual({ p, atomic: false });
    }
  });

  // Две разные сборки одной версии, опубликованные одновременно, не должны склеиться в релиз,
  // у которого оглавление от одной сборки, а код от другой.
  it('релиз Sync.CMD, включая его оглавление, — целиком; намерения устройств — обычные настройки', () => {
    for (const p of ['.obsidian/sync-cmd/release/0.4.1/main.js', '.obsidian/sync-cmd/release/0.4.1/release.json']) {
      expect({ p, atomic: isAtomicObsidianFile(p), config: isObsidianConfigJson(p) }).toEqual({ p, atomic: true, config: false });
    }
    expect(isAtomicObsidianFile('.obsidian/sync-cmd/device-1.json')).toBe(false);
  });
});
