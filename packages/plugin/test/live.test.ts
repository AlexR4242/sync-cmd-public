import { VaultCipher, deriveVaultKeys, webCrypto } from '@sync-cmd/engine';
import type { LiveClientEvent, LiveServerEvent } from '@sync-cmd/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { LiveRooms } from '../../server/src/live.js';
import { reconcileText } from '../src/live/reconcile.js';
import { LiveSession, type LiveLink } from '../src/live/session.js';

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('reconcileText — локальный текст примиряется с документом операциями, а не заменой', () => {
  const doc = () => { const d = new Y.Doc(); return d.getText('content'); };
  it('вставка, удаление, замена посередине', () => {
    const t = doc(); t.insert(0, 'abc');
    reconcileText(t, 'aXbc'); expect(t.toString()).toBe('aXbc');
    reconcileText(t, 'ac'); expect(t.toString()).toBe('ac');
    reconcileText(t, 'zzz'); expect(t.toString()).toBe('zzz');
  });
  it('пустой документ и пустой текст', () => {
    const t = doc();
    reconcileText(t, 'привет'); expect(t.toString()).toBe('привет');
    reconcileText(t, ''); expect(t.toString()).toBe('');
  });
  it('многострочная правка: нетронутые строки остаются теми же элементами (relative positions живы)', () => {
    const t = doc(); t.insert(0, 'строка 1\nстрока 2\nстрока 3\n');
    const before = Y.createRelativePositionFromTypeIndex(t, 20); // внутри «строка 3»
    reconcileText(t, 'строка 1 (изм.)\nстрока 2\nстрока 3\n');
    const after = Y.createAbsolutePositionFromRelativePosition(before, t.doc!)!;
    expect(t.toString().slice(after.index, after.index + 3)).toBe(t.toString().slice(27, 30));
  });
  it('повторный вызов с тем же текстом ничего не меняет', () => {
    const t = doc(); t.insert(0, 'x');
    let updates = 0; t.doc!.on('update', () => updates++);
    reconcileText(t, 'x');
    expect(updates).toBe(0);
  });
});

/** Поддельный сервер: настоящие LiveRooms плюс доставка сообщений по микротаскам. */
class FakeServer {
  readonly rooms = new LiveRooms();
  readonly links = new Map<string, LiveLink>();
  connect(id: string, name: string, inbox: (m: LiveServerEvent) => void): LiveLink {
    const participant = { id, name, send: (m: LiveServerEvent) => queueMicrotask(() => inbox(m)) };
    const link: LiveLink = {
      send: (m: LiveClientEvent) => queueMicrotask(() => {
        switch (m.type) {
          case 'live:join': this.rooms.join('v', m.path, participant); break;
          case 'live:leave': this.rooms.leave('v', m.path, id); break;
          case 'live:update': this.rooms.update('v', m.path, id, m.data); break;
          case 'live:awareness': this.rooms.awareness('v', m.path, id, m.data); break;
          case 'live:state': this.rooms.state('v', m.path, id, m.data); break;
        }
      }),
    };
    this.links.set(id, link);
    return link;
  }
}

async function open(server: FakeServer, id: string, name: string, text: () => string, cipher = VaultCipher.plain()): Promise<LiveSession> {
  let session: LiveSession | null = null;
  const link = server.connect(id, name, (m) => void session?.handle(m));
  session = new LiveSession({ path: 'n.md', deviceId: id, deviceName: name, link, cipher, getText: text, log });
  session.join();
  return session;
}

async function settle(): Promise<void> { for (let i = 0; i < 20; i++) await flush(); }

describe('LiveSession — сессия заметки', () => {
  let server: FakeServer;
  beforeEach(() => { server = new FakeServer(); });
  afterEach(() => { vi.useRealTimers(); });

  it('первый участник задаёт документ своим текстом и становится ready', async () => {
    const s = await open(server, 'a', 'PC', () => 'привет');
    await settle();
    expect(s.state).toBe('ready');
    expect(s.text.toString()).toBe('привет');
    expect(s.role()).toBeNull(); // один в комнате — ролей нет
  });

  it('второй получает журнал и примиряет свой текст: локальные правки сохраняются без дублей', async () => {
    const a = await open(server, 'a', 'PC', () => 'строка 1\nстрока 2\n');
    await settle();
    const b = await open(server, 'b', 'Phone', () => 'строка 1\nстрока 2 (телефон)\n');
    await settle();
    expect(b.state).toBe('ready');
    expect(b.text.toString()).toBe('строка 1\nстрока 2 (телефон)\n');
    expect(a.text.toString()).toBe('строка 1\nстрока 2 (телефон)\n'); // правка уехала первому
    expect(a.role()).toBe('leader'); expect(b.role()).toBe('follower');
    expect([...a.peers.values()]).toEqual(['Phone']);
  });

  it('правки после ready сходятся в обе стороны, в том числе одновременные', async () => {
    const a = await open(server, 'a', 'PC', () => 'abc');
    await settle();
    const b = await open(server, 'b', 'Phone', () => 'abc');
    await settle();
    a.text.insert(3, 'D'); b.text.insert(0, 'z');
    await settle();
    expect(a.text.toString()).toBe('zabcD');
    expect(b.text.toString()).toBe('zabcD');
  });

  it('присоединившийся к пустому журналу с соседом ждёт первое обновление, а не вставляет свой текст', async () => {
    // Сосед в комнате, но его начальное состояние ещё в пути.
    const rooms = server.rooms;
    rooms.join('v', 'n.md', { id: 'a', name: 'PC', send: () => undefined });
    const b = await open(server, 'b', 'Phone', () => 'мой текст');
    await settle();
    expect(b.state).toBe('joining');
    const init = new Y.Doc(); init.getText('content').insert(0, 'текст A');
    rooms.update('v', 'n.md', 'a', Buffer.from(Y.encodeStateAsUpdate(init)).toString('base64'));
    await settle();
    expect(b.state).toBe('ready');
    expect(b.text.toString()).toBe('мой текст'); // примирился со своим текстом
  });

  it('тишина соседа не приводит к самостоятельной инициализации — только повторный join', async () => {
    const rooms = server.rooms;
    rooms.join('v', 'n.md', { id: 'a', name: 'PC', send: () => undefined });
    const joins: number[] = [];
    let session: LiveSession | null = null;
    const link = server.connect('b', 'Phone', (m) => void session?.handle(m));
    const counting: LiveLink = { send: (m) => { if (m.type === 'live:join') joins.push(Date.now()); link.send(m); } };
    session = new LiveSession({ path: 'n.md', deviceId: 'b', deviceName: 'Phone', link: counting, cipher: VaultCipher.plain(), getText: () => 'мой текст', log, joinTimeoutMs: 30 });
    session.join();
    await settle();
    await new Promise((r) => setTimeout(r, 80));
    await settle();
    expect(session.state).toBe('joining');
    expect(session.text.toString()).toBe('');
    expect(joins.length).toBeGreaterThanOrEqual(2);
    await session.close();
  });

  it('live:init после исчезновения инициализатора: сессия задаёт состояние сама', async () => {
    const rooms = server.rooms;
    rooms.join('v', 'n.md', { id: 'a', name: 'PC', send: () => undefined });
    const b = await open(server, 'b', 'Phone', () => 'мой текст');
    await settle();
    expect(b.state).toBe('joining');
    rooms.leaveAll('a'); // сервер шлёт b live:init
    await settle();
    expect(b.state).toBe('ready');
    expect(b.text.toString()).toBe('мой текст');
    const c = await open(server, 'c', 'Tablet', () => 'мой текст');
    await settle();
    expect(c.text.toString()).toBe('мой текст'); // журнал заполнен состоянием b
  });

  it('awareness: имя и цвет соседа доезжают; leave снимает состояние и сообщает соседям', async () => {
    const a = await open(server, 'a', 'PC', () => 'x');
    await settle();
    const b = await open(server, 'b', 'Phone', () => 'x');
    await settle();
    const seen = [...a.awareness.getStates().values()].map((st) => (st as { user?: { name: string } }).user?.name);
    expect(seen).toContain('Phone');
    await b.close();
    await settle();
    expect([...a.peers.keys()]).toEqual([]);
    expect(a.role()).toBeNull();
    expect([...a.awareness.getStates().values()].some((st) => (st as { user?: { name: string } }).user?.name === 'Phone')).toBe(false);
  });

  it('compact: по просьбе сервера сессия шлёт полное состояние', async () => {
    const a = await open(server, 'a', 'PC', () => 'x');
    await settle();
    await a.handle({ type: 'live:compact', path: 'n.md' });
    await settle();
    const c = await open(server, 'c', 'T', () => 'x');
    await settle();
    expect(c.text.toString()).toBe('x');
  });

  it('E2EE: на проводе шифротекст, сходимость та же', async () => {
    const keys = await deriveVaultKeys(webCrypto, 'фраза', 'c2FsdA', { kdf: 'pbkdf2', iterations: 1000 });
    const cipher = VaultCipher.e2ee(webCrypto, keys);
    const a = await open(server, 'a', 'PC', () => 'секретный текст', cipher);
    await settle();
    const wire = (server.rooms as unknown as { rooms: Map<string, { log: string[]; path: string }> }).rooms;
    const room = [...wire.values()][0]!;
    expect(room.path).not.toBe('n.md');
    expect(Buffer.from(room.log[0]!, 'base64').toString('utf8')).not.toContain('секретный');
    const b = await open(server, 'b', 'Phone', () => 'секретный текст', cipher);
    await settle();
    b.text.insert(0, '! ');
    await settle();
    expect(a.text.toString()).toBe('! секретный текст');

    // Обновление, зашифрованное под другой путь, отбрасывается (AAD содержит wire-путь).
    const foreignCipher = await cipher.sealLive(Y.encodeStateAsUpdate(new Y.Doc()), 'live:other-path');
    await a.handle({ type: 'live:update', path: room.path, from: 'b', data: Buffer.from(foreignCipher).toString('base64') });
    expect(a.text.toString()).toBe('! секретный текст');
    expect(log.warn).toHaveBeenCalled();
  });
});
