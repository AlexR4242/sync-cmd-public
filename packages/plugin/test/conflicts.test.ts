import { describe, expect, it } from 'vitest';
import { findConflictPairs, mergeConflictContent } from '../src/conflicts.js';

describe('findConflictPairs', () => {
  it('сопоставляет конфликтные копии с оригиналами и сортирует по времени', () => {
    const pairs = findConflictPairs([
      { path: 'Папка/Заметка.md', mtime: 1000, size: 120 },
      { path: 'Папка/Заметка (конфликт iPhone 2026-12-04 10-00).md', mtime: 2000, size: 130 },
      { path: 'Сирота (конфликт PC 2026-12-04 11-00).md', mtime: 3000, size: 50 },
      { path: 'Обычная (заметка).md', mtime: 5000, size: 40 },
    ]);

    expect(pairs).toEqual([
      {
        copyPath: 'Сирота (конфликт PC 2026-12-04 11-00).md',
        originalPath: 'Сирота.md',
        originalExists: false,
        mtime: 3000,
        size: 50,
      },
      {
        copyPath: 'Папка/Заметка (конфликт iPhone 2026-12-04 10-00).md',
        originalPath: 'Папка/Заметка.md',
        originalExists: true,
        mtime: 2000,
        size: 130,
      },
    ]);
  });

  it('строит шаблон ручного объединения', () => {
    const merged = mergeConflictContent('Заметка.md', 'с сервера', 'с устройства');
    expect(merged).toContain('<<<<<<< Серверная версия (Заметка.md)');
    expect(merged).toContain('>>>>>>> Локальная версия (Заметка.md)');
  });
});
