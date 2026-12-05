import { describe, expect, it } from 'vitest';
import { VaultIndex } from './links.js';
import { createMarkdown } from './markdown.js';
import { parseNote } from './note.js';
import { computeScope, type PublicationKind, type VaultEntry } from './scope.js';

const md = createMarkdown();

function scope(kind: PublicationKind, path: string, notes: Record<string, string>, other: string[] = [], dirs: string[] = []) {
  const entries: VaultEntry[] = [
    ...Object.keys(notes).map((p) => ({ path: p, kind: 'file' as const })),
    ...other.map((p) => ({ path: p, kind: 'file' as const })),
    ...dirs.map((p) => ({ path: p, kind: 'dir' as const })),
  ];
  const parsed = new Map(Object.entries(notes).map(([p, raw]) => [p, parseNote(md, raw)]));
  return computeScope({ kind, path, entries, index: new VaultIndex(entries.filter((e) => e.kind === 'file').map((e) => e.path)), parsed: (p) => parsed.get(p) ?? null });
}

const vault = {
  'Работа/План.md': '![[схема.png]] [[Регламент]] [[Бюджет]] ![[Бюджет]] [договор](assets/договор.pdf) [[доска.canvas]] ![[.obsidian/app.json]]',
  'Работа/Регламент.md': 'текст',
  'Работа/Проекты/Запуск.md': '![[фото.jpg]]',
  'Работа/Черновик.md': '---\npublish: false\n---\n![[только-черновик.png]]',
  'Работа/.скрытая/тайна.md': 'тайна',
  'Личное/Бюджет.md': '![[личное.png]]',
};
const other = ['assets/схема.png', 'assets/договор.pdf', 'assets/фото.jpg', 'assets/только-черновик.png', 'assets/личное.png', 'Работа/доска.canvas', '.obsidian/app.json', '.obsidian/plugins/x/data.json'];

describe('область публикации папки', () => {
  const s = scope('folder', 'Работа', vault, other, ['Работа', 'Работа/Проекты']);

  it('все заметки внутри на любой глубине, кроме publish: false и скрытых путей', () => {
    expect(s.status).toBe('ok');
    expect(s.notes).toEqual(['Работа/План.md', 'Работа/Проекты/Запуск.md', 'Работа/Регламент.md']);
    expect(s.hiddenNotes).toBe(1);
  });

  it('файлы — только те, на которые ссылаются видимые заметки, где бы они ни лежали', () => {
    expect([...s.files].sort()).toEqual(['assets/договор.pdf', 'assets/схема.png', 'assets/фото.jpg']);
  });

  it('не видно: заметки вне папки, их файлы, файлы скрытых заметок, холсты, служебное', () => {
    for (const p of ['Личное/Бюджет.md', 'assets/личное.png', 'assets/только-черновик.png', 'Работа/доска.canvas', '.obsidian/app.json', 'Работа/.скрытая/тайна.md']) {
      expect(s.notes.includes(p) || s.files.has(p)).toBe(false);
    }
  });
});

describe('область публикации заметки', () => {
  it('сама заметка и её файлы', () => {
    const s = scope('note', 'Работа/Проекты/Запуск.md', vault, other);
    expect(s).toEqual({ status: 'ok', notes: ['Работа/Проекты/Запуск.md'], hiddenNotes: 0, files: new Set(['assets/фото.jpg']) });
  });

  it('publish: false сильнее собственной публикации', () => {
    expect(scope('note', 'Работа/Черновик.md', vault, other)).toMatchObject({ status: 'hidden', notes: [], hiddenNotes: 1 });
  });
});

describe('пропавшее', () => {
  it('нет пути, пустой путь, скрытый путь, не заметка — missing', () => {
    expect(scope('folder', 'Нет', vault, other).status).toBe('missing');
    expect(scope('note', 'Нет.md', vault, other).status).toBe('missing');
    expect(scope('folder', '', vault, other).status).toBe('missing');
    expect(scope('folder', '.obsidian', vault, other).status).toBe('missing');
    expect(scope('note', 'assets/схема.png', vault, other).status).toBe('missing');
  });

  it('пустая папка существует — ok без заметок', () => {
    expect(scope('folder', 'Пусто', vault, other, ['Пусто'])).toMatchObject({ status: 'ok', notes: [] });
  });
});
