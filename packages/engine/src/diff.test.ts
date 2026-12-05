import { describe, expect, it } from 'vitest';
import { buildConflictTemplate, isConflictCopyPath, lineDiff, originalPathFromConflict } from './diff.js';

describe('lineDiff', () => {
  it('одинаковые тексты дают пустой diff (включая CRLF vs LF)', () => {
    expect(lineDiff('a\r\nb', 'a\nb')).toEqual([]);
    expect(lineDiff('', '')).toEqual([]);
  });

  it('находит добавления и удаления строк с номерами', () => {
    const res = lineDiff('один\nдва\nтри', 'один\nДВА\nтри\nчетыре');
    expect(res).toEqual([
      { kind: 'equal', text: 'один', oldLine: 1, newLine: 1 },
      { kind: 'del', text: 'два', oldLine: 2 },
      { kind: 'add', text: 'ДВА', newLine: 2 },
      { kind: 'equal', text: 'три', oldLine: 3, newLine: 3 },
      { kind: 'add', text: 'четыре', newLine: 4 },
    ]);
  });

  it('сворачивает длинные неизменённые блоки с заданным контекстом', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const afterLines = Array.from({ length: 20 }, (_, i) => (i === 10 ? 'LINE 11' : `line ${i + 1}`));
    const res = lineDiff(before, afterLines.join('\n'), 2);
    expect(res[0]).toMatchObject({ kind: 'skip', skipped: 8 });
    expect(res.some((l) => l.kind === 'del' && l.text === 'line 11')).toBe(true);
    expect(res.some((l) => l.kind === 'add' && l.text === 'LINE 11')).toBe(true);
    expect(res[res.length - 1]).toMatchObject({ kind: 'skip', skipped: 7 });
  });
});

describe('buildConflictTemplate', () => {
  it('формирует читаемые маркеры конфликта', () => {
    const txt = buildConflictTemplate('Заметка.md', 'сервер', 'локально');
    expect(txt).toContain('<<<<<<< Серверная версия (Заметка.md)');
    expect(txt).toContain('сервер\n=======\nлокально');
    expect(txt).toContain('>>>>>>> Локальная версия (Заметка.md)');
  });
});

describe('conflict path helpers', () => {
  it('распознаёт копии конфликтов и коллизий регистра и восстанавливает оригинал', () => {
    const p1 = 'Папка/Заметка (конфликт MacBook Pro 2026-12-04 12-30).md';
    const p2 = 'Заметка (конфликт Телефон 2026-12-04 12-30) 2.md';
    const p3 = 'note (коллизия регистра).md';
    expect(isConflictCopyPath(p1)).toBe(true);
    expect(originalPathFromConflict(p1)).toBe('Папка/Заметка.md');
    expect(originalPathFromConflict(p2)).toBe('Заметка.md');
    expect(originalPathFromConflict(p3)).toBe('note.md');
    expect(isConflictCopyPath('Заметка (черновик).md')).toBe(false);
    expect(originalPathFromConflict('Заметка (черновик).md')).toBeNull();
  });
});
