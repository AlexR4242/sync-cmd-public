import { describe, expect, it } from 'vitest';
import { resolveSubpath, stripHeading, type BlockInfo, type HeadingInfo } from './subpath.js';

const h = (level: number, text: string, line: number): HeadingInfo => ({ level, text, id: `h-${line}`, line });
const headings = [h(1, 'План', 0), h(2, 'Сроки', 2), h(3, 'Октябрь', 4), h(2, 'Команда: состав', 8), h(3, 'Сроки', 10), h(1, 'Итоги', 14)];
const blocks = new Map<string, BlockInfo>([['abc', { id: 'abc', lines: [20, 21] }]]);

describe('подпуть ссылки (повторяет поведение Obsidian 1.13.7, сверено тестами)', () => {
  it('заголовок по тексту без учёта регистра и знаков', () => {
    expect(resolveSubpath(headings, blocks, '#сроки')).toMatchObject({ type: 'heading', heading: { line: 2 }, next: { line: 8 } });
    expect(resolveSubpath(headings, blocks, '#Команда состав')).toMatchObject({ heading: { line: 8 }, next: { line: 14 } });
  });

  it('вложенный путь #A#B ищет B внутри A', () => {
    expect(resolveSubpath(headings, blocks, '#Команда: состав#Сроки')).toMatchObject({ heading: { line: 10 }, next: { line: 14 } });
  });

  it('раздел последнего заголовка идёт до конца', () => {
    expect(resolveSubpath(headings, blocks, '#Итоги')).toMatchObject({ heading: { line: 14 }, next: null });
  });

  it('блок #^id без учёта регистра; неизвестное — null', () => {
    expect(resolveSubpath(headings, blocks, '#^ABC')).toEqual({ type: 'block', block: { id: 'abc', lines: [20, 21] } });
    expect(resolveSubpath(headings, blocks, '#^нет')).toBeNull();
    expect(resolveSubpath(headings, blocks, '#Нет такого')).toBeNull();
    expect(resolveSubpath(headings, blocks, '#')).toBeNull();
  });

  it('stripHeading убирает знаки и схлопывает пробелы', () => {
    expect(stripHeading('  Команда:  состав [[x]] ')).toBe('Команда состав x');
    expect(stripHeading("Привет-мир_123 it's")).toBe("Привет-мир_123 it's");
    expect(stripHeading('a:b/c\\d[[x]]!?@#$%^&*()+=,;.<>{}|~e\r\nf')).toBe('a b c d x e f');
  });
});
