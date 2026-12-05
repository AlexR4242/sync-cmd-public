import { describe, expect, it } from 'vitest';
import { VaultIndex, parseLinktext } from './links.js';

// Ожидания — повторяет поведение Obsidian 1.13.7, сверено тестами.
const vault = new VaultIndex([
  'План.md',
  'Работа/План.md',
  'Работа/Проекты/План.md',
  'Работа/Регламент.md',
  'Личное/Бюджет.md',
  'assets/схема.png',
  'Работа/assets/схема.png',
  'Заметка с пробелами.md',
  'Архив/2024/Отчёт.md',
  'x/Отчёт.md',
  '.obsidian/app.json',
  'Работа/.скрытое/тайна.md',
]);

describe('разрешение ссылок как в Obsidian', () => {
  it('уникальное имя — где бы ни лежало, без учёта регистра и без .md', () => {
    expect(vault.resolve('Регламент', 'Личное/Бюджет.md')).toBe('Работа/Регламент.md');
    expect(vault.resolve('регламент', 'Личное/Бюджет.md')).toBe('Работа/Регламент.md');
    expect(vault.resolve('Регламент.md', 'Личное/Бюджет.md')).toBe('Работа/Регламент.md');
    expect(vault.resolve('Заметка с пробелами', 'План.md')).toBe('Заметка с пробелами.md');
  });

  // Так Obsidian и пишет «кратчайшие» ссылки: у файла в корне — голое имя, у остальных — с папкой.
  it('имя, совпадающее с файлом в корне, ведёт в корень — откуда бы ни ссылались', () => {
    expect(vault.resolve('План', 'Работа/Регламент.md')).toBe('План.md');
    expect(vault.resolve('План', 'Работа/Проекты/Другое.md')).toBe('План.md');
    expect(vault.resolve('Работа/План', 'Личное/Бюджет.md')).toBe('Работа/План.md');
  });

  it('одинаковые имена не в корне: сначала кандидаты из папки источника, внутри групп — короче путь', () => {
    const v = new VaultIndex(['Работа/Задачи.md', 'Работа/Проекты/Задачи.md', 'Личное/Задачи.md']);
    expect(v.candidates('Задачи', 'Работа/Регламент.md')).toEqual(['Работа/Задачи.md', 'Работа/Проекты/Задачи.md', 'Личное/Задачи.md']);
    expect(v.resolve('Задачи', 'Личное/Бюджет.md')).toBe('Личное/Задачи.md');
    expect(v.resolve('Задачи', 'Работа/Проекты/Другое.md')).toBe('Работа/Проекты/Задачи.md');
    // Папка источника сравнивается как начало строки, без «/» — как в Obsidian.
    expect(v.resolve('Задачи', 'Раб/x.md')).toBe('Работа/Задачи.md');
  });

  it('полный путь и частичный путь', () => {
    expect(vault.resolve('Работа/Проекты/План', 'План.md')).toBe('Работа/Проекты/План.md');
    expect(vault.resolve('Проекты/План', 'Личное/Бюджет.md')).toBe('Работа/Проекты/План.md');
    expect(vault.resolve('/План', 'Работа/Регламент.md')).toBe('План.md');
    expect(vault.resolve('/Проекты/План', 'Работа/Регламент.md')).toBeNull();
  });

  it('относительные ./ и ../ считаются от папки источника', () => {
    expect(vault.resolve('./План', 'Работа/Регламент.md')).toBe('Работа/План.md');
    expect(vault.resolve('./a/../План', 'Работа/Регламент.md')).toBe('Работа/План.md');
    expect(vault.resolve('../План', 'Работа/Проекты/Другое.md')).toBe('Работа/План.md');
    expect(vault.resolve('./../План', 'Работа/Проекты/Другое.md')).toBe('Работа/План.md');
    expect(vault.resolve('../../План', 'Работа/Проекты/Другое.md')).toBe('План.md');
    expect(vault.resolve('../../../План', 'Работа/Проекты/Другое.md')).toBe('План.md');
  });

  it('точка в имени заметки без .md разрешается в файл .md', () => {
    const dotted = new VaultIndex(['v1.2.md', 'Работа/релиз.2026.md', 'Личное/релиз.2026.md']);
    expect(dotted.resolve('v1.2', 'План.md')).toBe('v1.2.md');
    expect(dotted.resolve('релиз.2026', 'Работа/Регламент.md')).toBe('Работа/релиз.2026.md');
  });

  it('вложения — по имени с расширением', () => {
    expect(vault.resolve('схема.png', 'Личное/Бюджет.md')).toBe('assets/схема.png');
    expect(vault.resolve('схема.png', 'Работа/Регламент.md')).toBe('Работа/assets/схема.png');
    expect(vault.resolve('assets/схема.png', 'Работа/Регламент.md')).toBe('assets/схема.png');
  });

  it('окончание пути сравнивается строкой, как в Obsidian: «2024/Отчёт» совпадает только с Архив/2024', () => {
    expect(vault.resolve('2024/Отчёт', 'План.md')).toBe('Архив/2024/Отчёт.md');
    expect(vault.candidates('Отчёт', 'План.md')).toEqual(['x/Отчёт.md', 'Архив/2024/Отчёт.md']);
  });

  it('пустая ссылка — сама заметка; неизвестное и скрытое — null', () => {
    expect(vault.resolve('', 'Работа/Регламент.md')).toBe('Работа/Регламент.md');
    expect(vault.resolve('Нет такой', 'План.md')).toBeNull();
    expect(vault.resolve('app.json', 'План.md')).toBeNull();
    expect(vault.resolve('тайна', 'Работа/Регламент.md')).toBeNull();
  });
});

describe('parseLinktext', () => {
  it('путь до первого #, подпуть — с ним', () => {
    expect(parseLinktext('План#Сроки')).toEqual({ path: 'План', subpath: '#Сроки' });
    expect(parseLinktext('План#Раздел#Подраздел')).toEqual({ path: 'План', subpath: '#Раздел#Подраздел' });
    expect(parseLinktext('#Сроки')).toEqual({ path: '', subpath: '#Сроки' });
    expect(parseLinktext('План')).toEqual({ path: 'План', subpath: '' });
  });
});
