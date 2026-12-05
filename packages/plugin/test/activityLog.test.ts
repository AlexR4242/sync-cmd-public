import { describe, expect, it } from 'vitest';
import { ActivityLog, formatActivityAction } from '../src/activityLog.js';

describe('ActivityLog', () => {
  it('хранит события в обратном порядке и ограничивает размер буфера', () => {
    const log = new ActivityLog(3);
    log.push({ ts: 1, action: 'upload', path: 'a.md', size: 10 });
    log.push({ ts: 2, action: 'download', path: 'b.md', size: 20 });
    log.push({ ts: 3, action: 'merge', path: 'c.md' });
    log.push({ ts: 4, action: 'error', path: '', detail: 'timeout' });

    expect(log.size).toBe(3);
    expect(log.entries().map((e) => e.ts)).toEqual([4, 3, 2]);
    expect(log.errors().map((e) => e.action)).toEqual(['error']);
  });

  it('очищается и форматирует названия действий', () => {
    const log = new ActivityLog();
    log.push({ ts: 10, action: 'conflict', path: 'note.md', detail: 'copy.md' });
    expect(log.errors()).toHaveLength(1);
    log.clear();
    expect(log.size).toBe(0);
    expect(formatActivityAction('download')).toBe('Скачан');
    expect(formatActivityAction('conflict')).toBe('Конфликт');
  });
});
