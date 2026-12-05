import { describe, expect, it } from 'vitest';
import { classifyFileType, DEFAULT_EXCLUDES, previewRules, Rules } from './rules.js';

const MB = 1024 * 1024;
const rules = (over: Partial<ConstructorParameters<typeof Rules>[0]> = {}) =>
  new Rules({ excludes: DEFAULT_EXCLUDES, syncObsidianDir: true, maxFileBytes: null, ...over });

describe('Rules.isExcluded', () => {
  it.each([
    '.obsidian/workspace.json',
    '.obsidian/workspace-mobile.json',
    '.obsidian/workspace/layout.json',
    '.obsidian/plugins/sync-cmd/data.json',
    '.trash/old.md',
    '.sync-cmd/journal',
    '.git/HEAD',
    'Папка/.DS_Store',
    'Thumbs.db',
    'a/b/desktop.ini',
    'x/tmp.tmp',
    'Docs/~$report.docx',
  ])('исключает по умолчанию: %s', (p) => {
    expect(rules().isExcluded(p)).toBe(true);
  });

  it('обычные заметки и настройки Obsidian не исключены', () => {
    expect(rules().isExcluded('Заметки/x.md')).toBe(false);
    expect(rules().isExcluded('.obsidian/app.json')).toBe(false);
    expect(rules().isExcluded('.obsidian/plugins/dataview/main.js')).toBe(false);
  });

  it('syncObsidianDir=false исключает весь .obsidian', () => {
    expect(rules({ syncObsidianDir: false }).isExcluded('.obsidian/app.json')).toBe(true);
    expect(rules({ syncObsidianDir: false }).isExcluded('Заметки/x.md')).toBe(false);
  });

  it('пользовательские глобы', () => {
    expect(rules({ excludes: ['Видео/**'] }).isExcluded('Видео/a.mp4')).toBe(true);
    expect(rules({ excludes: ['Видео/**'] }).isExcluded('Видеозаметки.md')).toBe(false);
  });
});

describe('Rules: исключения из исключений (alwaysInclude)', () => {
  const RELEASE = '.obsidian/sync-cmd/release/**';

  it('путь из списка синхронизируется и при выключенной синхронизации .obsidian', () => {
    const r = rules({ syncObsidianDir: false, alwaysInclude: [RELEASE] });
    expect(r.isExcluded('.obsidian/sync-cmd/release/0.4.1/main.js')).toBe(false);
    expect(r.isExcluded('.obsidian/sync-cmd/device.json')).toBe(true);
    expect(r.isExcluded('.obsidian/app.json')).toBe(true);
  });

  it('без списка — прежнее поведение', () => {
    expect(rules({ syncObsidianDir: false }).isExcluded('.obsidian/sync-cmd/release/0.4.1/main.js')).toBe(true);
  });
});

describe('Rules.exceedsSize', () => {
  it('порог', () => {
    expect(rules({ maxFileBytes: 64 * MB }).exceedsSize(65 * MB)).toBe(true);
    expect(rules({ maxFileBytes: 64 * MB }).exceedsSize(64 * MB)).toBe(false);
  });
  it('без порога — никогда', () => {
    expect(rules().exceedsSize(10_000 * MB)).toBe(false);
  });
});

describe('Rules: фильтры типов файлов и предпросмотр', () => {
  it('классифицирует текст, изображения, аудио, видео, pdf и прочее', () => {
    expect(classifyFileType('Заметка.md')).toBe('text');
    expect(classifyFileType('img/photo.PNG')).toBe('images');
    expect(classifyFileType('rec/voice.m4a')).toBe('audio');
    expect(classifyFileType('vid/clip.mp4')).toBe('video');
    expect(classifyFileType('docs/paper.pdf')).toBe('pdf');
    expect(classifyFileType('arch/data.zip')).toBe('other');
  });

  it('отключение категории блокирует только файлы этой категории, но не папки и текст', () => {
    const r = rules({ fileTypes: { video: false, pdf: false } });
    expect(r.isExcluded('vid/clip.mp4')).toBe(true);
    expect(r.isExcluded('docs/paper.pdf')).toBe(true);
    expect(r.isExcluded('img/photo.png')).toBe(false);
    expect(r.isExcluded('Заметка.md')).toBe(false);
    expect(r.isExcluded('папка.pdf', 'dir')).toBe(false);
    expect(r.key).not.toBe(rules().key);
  });

  it('previewRules считает статистику и объясняет причины исключения', () => {
    const r = rules({ syncObsidianDir: false, maxFileBytes: 5 * MB, fileTypes: { video: false } });
    const res = previewRules(
      [
        { path: 'Заметка.md', size: 100 },
        { path: '.obsidian/app.json', size: 200 },
        { path: 'vid/a.mp4', size: 1024 },
        { path: 'big.png', size: 10 * MB },
        { path: '.trash/old.md', size: 50 },
      ],
      r,
    );
    expect(res.includedCount).toBe(1);
    expect(res.excludedCount).toBe(4);
    expect(res.excluded).toEqual([
      { path: '.obsidian/app.json', reason: 'синхронизация .obsidian отключена' },
      { path: 'vid/a.mp4', reason: 'тип файла отключён (видео)' },
      { path: 'big.png', reason: 'превышен максимальный размер' },
      { path: '.trash/old.md', reason: 'исключение по шаблону' },
    ]);
  });
});
