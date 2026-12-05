import { describe, expect, it } from 'vitest';
import { isJsonPath, isTextPath, looksText } from './textkind.js';

describe('textkind', () => {
  it('расширения без учёта регистра', () => {
    expect(isTextPath('a.MD')).toBe(true);
    expect(isTextPath('Папка/заметка.canvas')).toBe(true);
    expect(isTextPath('x.svg')).toBe(false);
    expect(isTextPath('x.png')).toBe(false);
  });
  it('json-подобные', () => {
    expect(isJsonPath('a.json')).toBe(true);
    expect(isJsonPath('a.canvas')).toBe(true);
    expect(isJsonPath('a.md')).toBe(false);
  });
  it('NUL в начале — не текст', () => {
    expect(looksText(new Uint8Array([0x61, 0x00, 0x62]))).toBe(false);
    expect(looksText(new TextEncoder().encode('привет'))).toBe(true);
  });
});
