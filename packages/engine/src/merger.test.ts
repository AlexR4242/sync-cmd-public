import { describe, expect, it } from 'vitest';
import { decodeUtf8Strict, merge3 } from './merger.js';

const base = '# Покупки\n- молоко\n- хлеб\n';
const laptop = '# Покупки\n- молоко\n- хлеб\n- сыр\n';
const phone = '# Покупки\n- молоко\n- яблоки\n- хлеб\n';

describe('merge3', () => {
  it('«Покупки»: разные места сливаются в правильном порядке', () => {
    const r = merge3(base, phone, laptop, { json: false });
    expect(r).toEqual({ ok: true, text: '# Покупки\n- молоко\n- яблоки\n- хлеб\n- сыр\n' });
  });

  it('слияние симметрично', () => {
    const a = merge3(base, phone, laptop, { json: false });
    const b = merge3(base, laptop, phone, { json: false });
    expect(a).toEqual(b);
  });

  it('одна и та же строка изменена по-разному → conflict', () => {
    const r = merge3(base, base.replace('хлеб', 'хлеб чёрный'), base.replace('хлеб', 'хлеб белый'), { json: false });
    expect(r).toEqual({ ok: false, reason: 'conflict' });
  });

  it('local равен base → результат равен remote', () => {
    expect(merge3(base, base, laptop, { json: false })).toEqual({ ok: true, text: laptop });
  });

  it('обе стороны сделали одинаковую правку → она берётся один раз', () => {
    expect(merge3(base, laptop, laptop, { json: false })).toEqual({ ok: true, text: laptop });
  });

  it('CRLF сохраняется', () => {
    const b = 'a\r\nb\r\n';
    const l = 'a\r\nb\r\nc\r\n';
    const r = 'x\r\nb\r\n';
    expect(merge3(b, l, r, { json: false })).toEqual({ ok: true, text: 'x\r\nb\r\nc\r\n' });
  });

  it('без завершающего перевода строки не появляется лишних строк', () => {
    expect(merge3('a\nb', 'a\nb\nc', 'z\nb', { json: false })).toEqual({ ok: true, text: 'z\nb\nc' });
  });

  it('соседние строки без контекста: diff3 не может, посимвольный патч сливает', () => {
    expect(merge3('a\nb\nc', 'X\nb\nc', 'a\nY\nc', { json: false })).toEqual({ ok: true, text: 'X\nY\nc' });
  });

  it('разные слова в одной строке сливаются посимвольно', () => {
    const b = '- купить хлеб и молоко\n';
    const l = '- купить хлеб чёрный и молоко\n';
    const r = '- купить хлеб и молоко 2 л\n';
    expect(merge3(b, l, r, { json: false })).toEqual({ ok: true, text: '- купить хлеб чёрный и молоко 2 л\n' });
  });

  it('посимвольное слияние симметрично', () => {
    const b = '- купить хлеб и молоко\n';
    const l = '- купить хлеб чёрный и молоко\n';
    const r = '- купить хлеб и молоко 2 л\n';
    expect(merge3(b, l, r, { json: false })).toEqual(merge3(b, r, l, { json: false }));
  });

  it('одно и то же слово изменено по-разному → conflict', () => {
    const b = '- хлеб\n';
    expect(merge3(b, '- хлеб чёрный\n', '- хлеб белый\n', { json: false })).toEqual({ ok: false, reason: 'conflict' });
  });

  it('json: чистое слияние, но результат не парсится → invalid-json', () => {
    const b = '{\n"a": 1,\n"m": 0,\n"z": 0\n}';
    const l = '{\n"a": 1,\n"m": 0,\n"z": 0,\n"q": 1\n}';
    const r = '{\n"a": 1\n"m": 0,\n"z": 0\n}'; // убрана запятая
    const res = merge3(b, l, r, { json: true });
    expect(res.ok === false ? res.reason : 'ok').toBe('invalid-json');
  });

  it('json: валидный результат проходит', () => {
    const b = '{\n"a": 1,\n"m": 0,\n"z": 0\n}';
    const l = '{\n"a": 2,\n"m": 0,\n"z": 0\n}';
    const r = '{\n"a": 1,\n"m": 0,\n"z": 9\n}';
    expect(merge3(b, l, r, { json: true })).toEqual({ ok: true, text: '{\n"a": 2,\n"m": 0,\n"z": 9\n}' });
  });
});

describe('decodeUtf8Strict', () => {
  it('корректный UTF-8', () => expect(decodeUtf8Strict(new TextEncoder().encode('привет'))).toBe('привет'));
  it('битый UTF-8 → null', () => expect(decodeUtf8Strict(new Uint8Array([0xff, 0xfe, 0x41]))).toBeNull());
});
