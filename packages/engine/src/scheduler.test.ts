import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClockPort } from './ports.js';
import { Backoff, Debouncer } from './scheduler.js';

const clock: ClockPort = { now: () => Date.now() };

describe('Debouncer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('серия касаний за 1 с даёт один flush через 1.5 с после последнего', () => {
    const flushes: Set<string>[] = [];
    const d = new Debouncer(clock, { debounceMs: 1500, maxBatchDelayMs: 5000 }, (p) => flushes.push(p));
    for (let i = 0; i < 5; i++) {
      d.touch(`f${i}.md`);
      vi.advanceTimersByTime(200);
    }
    vi.advanceTimersByTime(1200); // 1000 + 1200 = 2200 < 800 + 1500
    expect(flushes).toHaveLength(0);
    vi.advanceTimersByTime(200);
    expect(flushes).toHaveLength(1);
    expect([...flushes[0]!].sort()).toEqual(['f0.md', 'f1.md', 'f2.md', 'f3.md', 'f4.md']);
  });

  it('непрерывные касания не откладывают flush дольше maxBatchDelayMs', () => {
    const flushes: Set<string>[] = [];
    const d = new Debouncer(clock, { debounceMs: 1500, maxBatchDelayMs: 5000 }, (p) => flushes.push(p));
    for (let i = 0; i < 8; i++) {
      d.touch('a.md');
      vi.advanceTimersByTime(1000);
    }
    expect(flushes.length).toBeGreaterThanOrEqual(1);
    const first = flushes[0]!;
    expect(first.has('a.md')).toBe(true);
  });

  it('flushNow отдаёт накопленное немедленно и сбрасывает таймер', () => {
    const flushes: Set<string>[] = [];
    const d = new Debouncer(clock, { debounceMs: 1500, maxBatchDelayMs: 5000 }, (p) => flushes.push(p));
    d.touch('a.md');
    d.flushNow();
    expect(flushes).toHaveLength(1);
    vi.advanceTimersByTime(5000);
    expect(flushes).toHaveLength(1);
  });

  it('flushNow без касаний ничего не вызывает', () => {
    const flush = vi.fn();
    new Debouncer(clock, { debounceMs: 1500, maxBatchDelayMs: 5000 }, flush).flushNow();
    expect(flush).not.toHaveBeenCalled();
  });
});

describe('Backoff', () => {
  it('удваивается от min до max и сбрасывается', () => {
    const b = new Backoff({ minMs: 2000, maxMs: 60000 });
    expect([b.next(), b.next(), b.next(), b.next(), b.next(), b.next()]).toEqual([2000, 4000, 8000, 16000, 32000, 60000]);
    expect(b.next()).toBe(60000);
    b.reset();
    expect(b.next()).toBe(2000);
  });
});
