import { LIVE_LOG_LIMIT, type LiveServerEvent } from '@sync-cmd/protocol';
import { describe, expect, it } from 'vitest';
import { LiveRooms, type Participant } from './live.js';

function participant(id: string, name = id): Participant & { inbox: LiveServerEvent[] } {
  const inbox: LiveServerEvent[] = [];
  return { id, name, send: (m) => { inbox.push(m); }, inbox };
}

describe('LiveRooms — комнаты живого редактирования в памяти', () => {
  it('первый участник получает пустых соседей и пустой журнал, второй — первого и журнал', () => {
    const rooms = new LiveRooms();
    const a = participant('a', 'PC');
    const b = participant('b', 'Phone');
    rooms.join('v', 'n.md', a);
    expect(a.inbox).toEqual([{ type: 'live:peers', path: 'n.md', peers: [], updates: [], init: true }]);
    rooms.update('v', 'n.md', 'a', 'AQ==');
    rooms.join('v', 'n.md', b);
    expect(b.inbox).toEqual([{ type: 'live:peers', path: 'n.md', peers: [{ id: 'a', name: 'PC' }], updates: ['AQ=='], init: false }]);
    expect(a.inbox.at(-1)).toEqual({ type: 'live:joined', path: 'n.md', peer: { id: 'b', name: 'Phone' } });
  });

  it('update ретранслируется остальным и копится в журнале; awareness — только ретранслируется', () => {
    const rooms = new LiveRooms();
    const a = participant('a'); const b = participant('b');
    rooms.join('v', 'n.md', a); rooms.join('v', 'n.md', b);
    a.inbox.length = 0; b.inbox.length = 0;
    rooms.update('v', 'n.md', 'a', 'AQ==');
    rooms.awareness('v', 'n.md', 'a', 'Ag==');
    expect(b.inbox).toEqual([
      { type: 'live:update', path: 'n.md', from: 'a', data: 'AQ==' },
      { type: 'live:awareness', path: 'n.md', from: 'a', data: 'Ag==' },
    ]);
    expect(a.inbox).toEqual([]);
    const c = participant('c');
    rooms.join('v', 'n.md', c);
    expect((c.inbox[0] as { updates: string[] }).updates).toEqual(['AQ==']);
  });

  it('leave уведомляет остальных; пустая комната удаляется вместе с журналом', () => {
    const rooms = new LiveRooms();
    const a = participant('a'); const b = participant('b');
    rooms.join('v', 'n.md', a); rooms.join('v', 'n.md', b);
    rooms.update('v', 'n.md', 'a', 'AQ==');
    rooms.leave('v', 'n.md', 'a');
    expect(b.inbox.at(-1)).toEqual({ type: 'live:left', path: 'n.md', id: 'a' });
    rooms.leave('v', 'n.md', 'b');
    expect(rooms.size()).toBe(0);
    const c = participant('c');
    rooms.join('v', 'n.md', c);
    expect((c.inbox[0] as { updates: string[] }).updates).toEqual([]); // журнал не пережил пустую комнату
  });

  it('leaveAll при обрыве сокета выводит участника из всех комнат', () => {
    const rooms = new LiveRooms();
    const a = participant('a'); const b = participant('b');
    rooms.join('v', 'n.md', a); rooms.join('v', 'm.md', a); rooms.join('v', 'n.md', b);
    rooms.leaveAll('a');
    expect(b.inbox.at(-2)).toEqual({ type: 'live:left', path: 'n.md', id: 'a' });
    expect(b.inbox.at(-1)).toEqual({ type: 'live:init', path: 'n.md' }); // журнал пуст — b задаёт состояние
    expect(rooms.size()).toBe(1);
  });

  it('комнаты разных vault с одним путём не пересекаются', () => {
    const rooms = new LiveRooms();
    const a = participant('a'); const b = participant('b');
    rooms.join('v1', 'n.md', a); rooms.join('v2', 'n.md', b);
    rooms.update('v1', 'n.md', 'a', 'AQ==');
    expect(b.inbox).toHaveLength(1); // только свой peers
    expect((b.inbox[0] as { peers: unknown[] }).peers).toEqual([]);
  });

  it('повторный join того же участника не плодит дублей', () => {
    const rooms = new LiveRooms();
    const a = participant('a'); const b = participant('b');
    rooms.join('v', 'n.md', a); rooms.join('v', 'n.md', b); rooms.join('v', 'n.md', a);
    expect((a.inbox.at(-1) as { peers: unknown[] }).peers).toEqual([{ id: 'b', name: 'b' }]);
    rooms.update('v', 'n.md', 'b', 'AQ==');
    expect(a.inbox.filter((m) => m.type === 'live:update')).toHaveLength(1);
  });

  it('журнал больше лимита → compact участнику с минимальным id; state заменяет журнал', () => {
    const rooms = new LiveRooms();
    const a = participant('b'); const b = participant('a');
    rooms.join('v', 'n.md', a); rooms.join('v', 'n.md', b);
    const big = 'A'.repeat(LIVE_LOG_LIMIT / 2 + 8);
    rooms.update('v', 'n.md', 'b', big);
    expect(a.inbox.some((m) => m.type === 'live:compact')).toBe(false);
    rooms.update('v', 'n.md', 'b', big);
    expect(b.inbox.at(-1)).toEqual({ type: 'live:compact', path: 'n.md' }); // b — минимальный id ('a')
    expect(a.inbox.some((m) => m.type === 'live:compact')).toBe(false);
    rooms.state('v', 'n.md', 'a', 'BASE64STATE=');
    const c = participant('c');
    rooms.join('v', 'n.md', c);
    expect((c.inbox[0] as { updates: string[] }).updates).toEqual(['BASE64STATE=']);
  });

  it('инициализатор пропал, не прислав состояния → поручение переходит оставшемуся с минимальным id', () => {
    const rooms = new LiveRooms();
    const a = participant('a'); const b = participant('b'); const c = participant('c');
    rooms.join('v', 'n.md', a); rooms.join('v', 'n.md', c); rooms.join('v', 'n.md', b);
    expect((c.inbox[0] as { init: boolean }).init).toBe(false);
    rooms.leaveAll('a');
    expect(b.inbox.at(-1)).toEqual({ type: 'live:init', path: 'n.md' });
    expect(c.inbox.some((m) => m.type === 'live:init')).toBe(false);
    rooms.update('v', 'n.md', 'b', 'AQ==');
    rooms.leave('v', 'n.md', 'b'); // журнал уже есть — новых поручений нет
    expect(c.inbox.some((m) => m.type === 'live:init')).toBe(false);
  });

  it('сообщения от не-участника игнорируются', () => {
    const rooms = new LiveRooms();
    const a = participant('a');
    rooms.join('v', 'n.md', a);
    rooms.update('v', 'n.md', 'ghost', 'AQ==');
    rooms.state('v', 'n.md', 'ghost', 'AQ==');
    const c = participant('c');
    rooms.join('v', 'n.md', c);
    expect((c.inbox[0] as { updates: string[] }).updates).toEqual([]);
  });
});
