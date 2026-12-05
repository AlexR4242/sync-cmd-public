import type { SyncStatus } from '@sync-cmd/engine';
import { describe, expect, it } from 'vitest';
import { formatProgress, statusLine } from '../src/ui/statusLine.js';

const st = (over: Partial<SyncStatus> = {}): SyncStatus => ({
  state: 'idle', lastSyncAt: null, pending: 0, waitingWifi: 0, lastError: null, conflicts: 0, ...over,
});
const at = (h: number, m: number) => new Date(2026, 8, 22, h, m).getTime();

describe('строка состояния в настройках', () => {
  it('движок не запущен — по настройкам видно, почему', () => {
    expect(statusLine(null, { paused: false, paired: false })).toMatchObject({ tone: 'off', text: 'Не подключено' });
    expect(statusLine(null, { paused: true, paired: true })).toMatchObject({ tone: 'off', text: 'Пауза' });
    expect(statusLine(null, { paused: false, paired: true }).text).toBe('Запускается…');
  });

  it('синхронизировано: время последнего цикла', () => {
    const r = statusLine(st({ lastSyncAt: at(18, 42) }), { paused: false, paired: true, now: at(18, 45) });
    expect(r.tone).toBe('ok');
    expect(r.text).toMatch(/^Синхронизировано · 18:42$/);
  });

  it('идёт синхронизация: видно, сколько осталось', () => {
    expect(statusLine(st({ state: 'syncing' }), { paused: false, paired: true }).text).toBe('Синхронизация…');
    expect(statusLine(st({ state: 'syncing', pending: 12 }), { paused: false, paired: true })).toMatchObject({
      tone: 'busy', text: 'Синхронизация… осталось 12',
    });
  });

  it('ошибки и предупреждения объясняются текстом, а не значком', () => {
    expect(statusLine(st({ state: 'offline' }), { paused: false, paired: true })).toMatchObject({
      tone: 'warn', text: 'Нет связи с сервером — повторю сам',
    });
    expect(statusLine(st({ state: 'error', lastError: 'boom' }), { paused: false, paired: true })).toMatchObject({
      tone: 'error', text: 'Ошибка: boom',
    });
    expect(statusLine(st({ state: 'unpaired' }), { paused: false, paired: true }).tone).toBe('error');
  });

  it('хвост: отложенные вложения и конфликты за сессию', () => {
    const r = statusLine(st({ lastSyncAt: at(9, 5), waitingWifi: 3, conflicts: 2 }), { paused: false, paired: true, now: at(9, 30) });
    expect(r.text).toBe('Синхронизировано · 09:05 · ждут Wi-Fi: 3 · конфликтов: 2');
  });

  it('нажали «Синхронизировать»: строка держится в «идёт» даже если цикл мгновенный', () => {
    // Иначе на маленьком хранилище синхронизация успевает пройти за миг и кажется, что кнопка не сработала.
    const now = at(15, 0);
    const busy = statusLine(st({ lastSyncAt: now }), { paused: false, paired: true, now, busyUntil: now + 600 });
    expect(busy).toMatchObject({ tone: 'busy', text: 'Синхронизация…' });
    const after = statusLine(st({ lastSyncAt: now }), { paused: false, paired: true, now: now + 700, busyUntil: now + 600 });
    expect(after).toMatchObject({ tone: 'ok', text: 'Синхронизировано только что' });
  });

  it('время 24-часовое и с нулями: формат хоста в строку не протекает', () => {
    // В Obsidian этот же код показывал «Синхронизировано · 1:5» вместо 19:05 —
    // Electron отдаёт своё представление времени, полагаться на него нельзя.
    const orig = Date.prototype.toLocaleTimeString;
    Date.prototype.toLocaleTimeString = () => '1:5';
    try {
      const r = statusLine(st({ lastSyncAt: at(19, 5) }), { paused: false, paired: true, now: at(19, 40) });
      expect(r.text).toBe('Синхронизировано · 19:05');
      const midnight = statusLine(st({ lastSyncAt: at(0, 0) }), { paused: false, paired: true, now: at(8, 0) });
      expect(midnight.text).toBe('Синхронизировано · 00:00');
    } finally {
      Date.prototype.toLocaleTimeString = orig;
    }
  });

  it('только что синхронизировано — отдельная подсказка, что нажатие сработало', () => {
    const now = at(12, 0);
    const fresh = statusLine(st({ lastSyncAt: now }), { paused: false, paired: true, now: now + 2000 });
    expect(fresh.text).toBe('Синхронизировано только что');
    const old = statusLine(st({ lastSyncAt: now }), { paused: false, paired: true, now: now + 60_000 });
    expect(old.text).toBe('Синхронизировано · 12:00');
  });

  it('показывает процент, скорость и ETA по прогрессу передачи', () => {
    const start = at(12, 0);
    const line = formatProgress(
      {
        phase: 'download',
        done: 2,
        total: 4,
        bytesDone: 5 * 1024 * 1024,
        bytesTotal: 10 * 1024 * 1024,
        startedAt: start,
      },
      start + 5000,
    );
    expect(line).toBe('скачивание 2/4 · 5.0/10.0 МБ (50% · 1.0 МБ/с · ~5 с)');

    const res = statusLine(
      st({
        state: 'syncing',
        progress: { phase: 'upload', done: 1, total: 2, bytesDone: 2 * 1024 * 1024, bytesTotal: 4 * 1024 * 1024, startedAt: start },
      }),
      { paused: false, paired: true, now: start + 2000 },
    );
    expect(res.text).toContain('выгрузка 1/2');
    expect(res.text).toContain('50%');
  });
});
