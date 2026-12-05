import { describe, expect, it } from 'vitest';
import {
  conflictName,
  isValidOnWindows,
  normalizePath,
  pathKey,
  splitExt,
  validatePath,
} from './paths.js';

describe('normalizePath', () => {
  it('приводит разделители, убирает ведущие ./ и /, схлопывает // и хвостовой /', () => {
    expect(normalizePath('./a\\b//c/')).toBe('a/b/c');
    expect(normalizePath('/a/b')).toBe('a/b');
  });

  it('нормализует к NFC: «й» из и + U+0306 становится одним символом', () => {
    const nfd = '\u0438\u0306.md';
    expect(normalizePath(nfd)).toBe('\u0439.md');
  });
});

describe('pathKey', () => {
  it('нижний регистр после NFC', () => {
    expect(pathKey('Заметка.MD')).toBe('заметка.md');
    expect(pathKey('\u0418\u0306')).toBe('\u0439');
  });
});

describe('validatePath', () => {
  it('принимает обычный путь', () => {
    expect(validatePath('ok/файл.md')).toBeNull();
  });
  it('отвергает ..', () => {
    expect(validatePath('a/../b')).toBe('dotdot');
    expect(validatePath('..')).toBe('dotdot');
  });
  it('отвергает абсолютный путь', () => {
    expect(validatePath('/a')).toBe('absolute');
    expect(validatePath('C:/a')).toBe('absolute');
  });
  it('отвергает пустой', () => {
    expect(validatePath('')).toBe('empty');
    expect(validatePath('a//b')).toBe('empty');
  });
  it('отвергает длиннее 1024 байт', () => {
    expect(validatePath('я'.repeat(513))).toBe('too-long'); // 1026 байт
    expect(validatePath('a'.repeat(1024))).toBeNull();
  });
  it('отвергает NUL', () => {
    expect(validatePath('a\u0000')).toBe('nul');
  });
  it('отвергает не-NFC', () => {
    expect(validatePath('\u0438\u0306.md')).toBe('not-nfc');
  });
});

describe('isValidOnWindows', () => {
  it('запрещённые символы', () => {
    expect(isValidOnWindows('Что?.md')).toBe(false);
    expect(isValidOnWindows('a:b.md')).toBe(false);
    expect(isValidOnWindows('a\u0007.md')).toBe(false);
  });
  it('зарезервированные имена без учёта регистра и расширения', () => {
    expect(isValidOnWindows('CON.md')).toBe(false);
    expect(isValidOnWindows('con')).toBe(false);
    expect(isValidOnWindows('dir/lpt1.txt')).toBe(false);
    expect(isValidOnWindows('console.md')).toBe(true);
  });
  it('сегмент не может оканчиваться точкой или пробелом', () => {
    expect(isValidOnWindows('a.')).toBe(false);
    expect(isValidOnWindows('a /b.md')).toBe(false);
  });
  it('обычный путь допустим', () => {
    expect(isValidOnWindows('ok.md')).toBe(true);
    expect(isValidOnWindows('Папка/Заметка (1).md')).toBe(true);
  });
});

describe('splitExt', () => {
  it('отделяет последнее расширение', () => {
    expect(splitExt('a.tar.gz')).toEqual({ stem: 'a.tar', ext: '.gz' });
  });
  it('точечный файл без расширения', () => {
    expect(splitExt('.gitignore')).toEqual({ stem: '.gitignore', ext: '' });
  });
  it('без точки', () => {
    expect(splitExt('README')).toEqual({ stem: 'README', ext: '' });
  });
});

describe('conflictName', () => {
  const at = new Date(2026, 8, 21, 14, 3); // локальное время
  it('вставляет устройство и дату перед расширением, без двоеточий', () => {
    expect(conflictName('a/b/Заметка.md', 'Телефон', at)).toBe(
      'a/b/Заметка (конфликт Телефон 2026-09-21 14-03).md',
    );
  });
  it('файл без расширения', () => {
    expect(conflictName('Имя', 'Mac', at)).toBe('Имя (конфликт Mac 2026-09-21 14-03)');
  });
  it('ведущие нули в дате и времени', () => {
    expect(conflictName('x.md', 'PC', new Date(2026, 0, 5, 9, 7))).toBe(
      'x (конфликт PC 2026-01-05 09-07).md',
    );
  });
});
