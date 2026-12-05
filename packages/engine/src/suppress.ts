import type { ClockPort } from './ports.js';

/**
 * Защита от эха: плагин записал файл → Obsidian прислал событие modify →
 * без реестра движок принял бы свою же запись за правку пользователя.
 * Перед записью регистрируем ожидаемый хеш; совпавшее событие проглатывается один раз.
 */
export class SuppressRegistry {
  private readonly expected = new Map<string, { hash: string | null; at: number }>();

  constructor(private readonly clock: ClockPort, private readonly windowMs = 5000) {}

  expect(path: string, hash: string | null): void {
    this.expected.set(path, { hash, at: this.clock.now() });
  }

  shouldSuppress(path: string, hash: string | null): boolean {
    const e = this.expected.get(path);
    if (!e) return false;
    if (this.clock.now() - e.at > this.windowMs) {
      this.expected.delete(path);
      return false;
    }
    if (e.hash !== hash) return false;
    this.expected.delete(path);
    return true;
  }
}
