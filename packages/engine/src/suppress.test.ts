import { describe, expect, it } from 'vitest';
import { SuppressRegistry } from './suppress.js';

const H = 'a'.repeat(64);

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe('SuppressRegistry', () => {
  it('совпавший хеш подавляется ровно один раз', () => {
    const c = fakeClock();
    const s = new SuppressRegistry(c, 5000);
    s.expect('a.md', H);
    expect(s.shouldSuppress('a.md', H)).toBe(true);
    expect(s.shouldSuppress('a.md', H)).toBe(false);
  });

  it('другой хеш — не подавляется, запись остаётся', () => {
    const c = fakeClock();
    const s = new SuppressRegistry(c, 5000);
    s.expect('a.md', H);
    expect(s.shouldSuppress('a.md', 'b'.repeat(64))).toBe(false);
    expect(s.shouldSuppress('a.md', H)).toBe(true);
  });

  it('истёкшее окно — не подавляется', () => {
    const c = fakeClock();
    const s = new SuppressRegistry(c, 5000);
    s.expect('a.md', H);
    c.advance(5001);
    expect(s.shouldSuppress('a.md', H)).toBe(false);
  });

  it('null-хеш (удаление, папка) сравнивается как значение', () => {
    const c = fakeClock();
    const s = new SuppressRegistry(c, 5000);
    s.expect('d', null);
    expect(s.shouldSuppress('d', null)).toBe(true);
  });
});
