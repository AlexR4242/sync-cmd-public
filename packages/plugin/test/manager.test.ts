import { VaultCipher } from '@sync-cmd/engine';
import type { LiveClientEvent, LiveServerEvent } from '@sync-cmd/protocol';
import { describe, expect, it, vi } from 'vitest';
import { LiveRooms } from '../../server/src/live.js';
import { LiveManager, type LiveChannel } from '../src/live/manager.js';

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

/** Канал одного устройства поверх общих LiveRooms. */
function channel(rooms: LiveRooms, id: string, name: string): LiveChannel & { drop: () => void; restore: () => void } {
  let liveCb: ((m: LiveServerEvent) => void) | null = null;
  let stateCb: ((s: 'open' | 'closed') => void) | null = null;
  let open = true;
  const participant = { id, name, send: (m: LiveServerEvent) => queueMicrotask(() => liveCb?.(m)) };
  return {
    liveAvailable: () => open,
    onLive: (cb) => { liveCb = cb; },
    onLiveState: (cb) => { stateCb = cb; },
    sendLive: (m: LiveClientEvent) => {
      if (!open) return;
      queueMicrotask(() => {
        switch (m.type) {
          case 'live:join': rooms.join('v', m.path, participant); break;
          case 'live:leave': rooms.leave('v', m.path, id); break;
          case 'live:update': rooms.update('v', m.path, id, m.data); break;
          case 'live:awareness': rooms.awareness('v', m.path, id, m.data); break;
          case 'live:state': rooms.state('v', m.path, id, m.data); break;
        }
      });
    },
    drop: () => { open = false; rooms.leaveAll(id); stateCb?.('closed'); },
    restore: () => { open = true; stateCb?.('open'); },
  };
}

function manager(rooms: LiveRooms, id: string, name: string) {
  const ch = channel(rooms, id, name);
  const roles: [string, string | null][] = [];
  const m = new LiveManager({ channel: ch, cipher: VaultCipher.plain(), deviceId: id, deviceName: name, log, setRole: (p, r) => roles.push([p, r]) });
  return { m, ch, roles };
}

describe('LiveManager — сессии по путям, роли для движка, переподключение', () => {
  it('одна сессия на путь при нескольких редакторах; роли уходят в движок; последний release закрывает', async () => {
    const rooms = new LiveRooms();
    const A = manager(rooms, 'a', 'PC');
    const B = manager(rooms, 'b', 'Phone');
    const s1 = A.m.open('n.md', () => 'текст');
    const s2 = A.m.open('n.md', () => 'текст');
    expect(s1).toBe(s2);
    await flush();
    B.m.open('n.md', () => 'текст');
    await flush();
    expect(A.roles.at(-1)).toEqual(['n.md', 'leader']);
    expect(B.roles.at(-1)).toEqual(['n.md', 'follower']);
    expect(A.m.peerCount()).toBe(1);
    A.m.release('n.md');
    await flush();
    expect(rooms.size()).toBe(1); // ещё один редактор держит сессию
    A.m.release('n.md');
    await flush();
    expect(A.m.get('n.md')).not.toBeNull(); // закрытие отложено: Obsidian мог пересоздать редактор
    expect(A.m.open('n.md', () => 'текст')).toBe(s1); // та же сессия, закрытие отменено
    A.m.release('n.md');
    await new Promise((r) => setTimeout(r, 1700));
    await flush();
    expect(A.m.get('n.md')).toBeNull();
    expect(A.roles.at(-1)).toEqual(['n.md', null]);
    expect(B.roles.at(-1)).toEqual(['n.md', null]); // B остался один — ролей нет
    expect(B.m.peerCount()).toBe(0);
  });

  it('обрыв канала и восстановление: сессии переоткрываются, документ сохраняется', async () => {
    const rooms = new LiveRooms();
    const A = manager(rooms, 'a', 'PC');
    const B = manager(rooms, 'b', 'Phone');
    const sa = A.m.open('n.md', () => 'abc'); await flush();
    const sb = B.m.open('n.md', () => 'abc'); await flush();
    A.ch.drop(); // сокет упал: сервер вывел a из комнат
    await flush();
    expect(B.roles.at(-1)).toEqual(['n.md', null]);
    sa.text.insert(3, 'D'); // офлайн-правка
    A.ch.restore();
    await flush();
    expect(rooms.size()).toBe(1);
    expect(A.roles.at(-1)).toEqual(['n.md', 'leader']);
    sa.text.insert(0, 'z');
    await flush();
    expect(sb.text.toString()).toBe('zabcD'); // офлайн-правка догнала соседа вместе с новой
  });

  it('канал недоступен (long-poll) → сессии не открываются, dispose ничего не ломает', () => {
    const rooms = new LiveRooms();
    const A = manager(rooms, 'a', 'PC');
    A.ch.drop();
    expect(A.m.open('n.md', () => 'x')).toBeNull();
    A.m.dispose();
  });
});
