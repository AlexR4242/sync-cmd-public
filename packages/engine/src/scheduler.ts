import type { ClockPort } from './ports.js';

/**
 * Дебаунс по путям: Obsidian сохраняет через ~2 с после остановки ввода, и без
 * дебаунса каждая пауза в печати превращалась бы в ревизию на сервере.
 * Касание продлевает ожидание на debounceMs, но не дальше maxBatchDelayMs
 * от первого касания — поток правок по многим файлам всё равно уезжает батчами.
 */
export class Debouncer {
  private pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firstTouchAt: number | null = null;

  constructor(
    private readonly clock: ClockPort,
    private readonly opts: { debounceMs: number; maxBatchDelayMs: number },
    private readonly flush: (paths: Set<string>) => void,
  ) {}

  touch(path: string): void {
    this.pending.add(path);
    const now = this.clock.now();
    if (this.firstTouchAt === null) this.firstTouchAt = now;
    const deadline = Math.min(now + this.opts.debounceMs, this.firstTouchAt + this.opts.maxBatchDelayMs);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(), Math.max(0, deadline - now));
  }

  flushNow(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.fire();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
    this.firstTouchAt = null;
  }

  private fire(): void {
    this.timer = null;
    this.firstTouchAt = null;
    if (this.pending.size === 0) return;
    const batch = this.pending;
    this.pending = new Set();
    this.flush(batch);
  }
}

/** Экспоненциальная пауза между попытками после сетевой ошибки: 2, 4, 8 … 60 с. */
export class Backoff {
  private attempt = 0;

  constructor(private readonly opts: { minMs: number; maxMs: number }) {}

  next(): number {
    const ms = Math.min(this.opts.maxMs, this.opts.minMs * 2 ** this.attempt);
    this.attempt++;
    return ms;
  }

  reset(): void {
    this.attempt = 0;
  }
}
