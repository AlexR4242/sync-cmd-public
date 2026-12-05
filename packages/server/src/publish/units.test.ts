import { describe, expect, it } from 'vitest';
import { Lru } from './lru.js';
import { newSecret, parseCookies, signCookie, verifyCookie } from './secrets.js';

describe('секрет ссылки', () => {
  it('12 символов base32, каждый раз новый', () => {
    const a = newSecret();
    expect(a).toMatch(/^[a-z2-7]{12}$/);
    expect(new Set(Array.from({ length: 100 }, newSecret)).size).toBe(100);
  });
});

describe('cookie пароля', () => {
  const key = Buffer.alloc(32, 7);
  const now = 1_700_000_000_000;

  it('подпись проверяется; другая публикация, auth_version, срок, подделка — нет', () => {
    const v = signCookie(key, 'p1', 3, now + 1000);
    expect(verifyCookie(key, 'p1', 3, v, now)).toBe(true);
    expect(verifyCookie(key, 'p2', 3, v, now)).toBe(false);
    expect(verifyCookie(key, 'p1', 4, v, now)).toBe(false);
    expect(verifyCookie(key, 'p1', 3, v, now + 1000)).toBe(false);
    expect(verifyCookie(Buffer.alloc(32, 8), 'p1', 3, v, now)).toBe(false);
    expect(verifyCookie(key, 'p1', 3, `${now + 5000}.${v.split('.')[1]}`, now)).toBe(false);
    expect(verifyCookie(key, 'p1', 3, undefined, now)).toBe(false);
    expect(verifyCookie(key, 'p1', 3, 'мусор', now)).toBe(false);
  });

  it('разбор заголовка Cookie', () => {
    expect(parseCookies('a=1; pub_x=2.abc ; bad; c=')).toEqual(new Map([['a', '1'], ['pub_x', '2.abc'], ['c', '']]));
    expect(parseCookies(undefined).size).toBe(0);
  });
});

describe('кеш с бюджетом', () => {
  it('вытесняет давно не нужное; слишком большое не кладёт', () => {
    const c = new Lru<string, string>(10, (s) => s.length);
    c.set('a', 'aaaa');
    c.set('b', 'bbbb');
    expect(c.get('a')).toBe('aaaa'); // a стал свежее b
    c.set('c', 'cccc');
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBe('aaaa');
    expect(c.bytes).toBe(8);
    c.set('huge', 'x'.repeat(11));
    expect(c.get('huge')).toBeUndefined();
  });
});
