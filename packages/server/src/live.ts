import { LIVE_LOG_LIMIT, type LivePeer, type LiveServerEvent } from '@sync-cmd/protocol';

export interface Participant {
  id: string;
  name: string;
  readonly?: boolean;
  send(msg: LiveServerEvent): void;
}

interface Room {
  vaultId: string;
  path: string;
  members: Map<string, Participant>;
  /** обновления Yjs с момента создания комнаты (непрозрачные base64) — для присоединяющихся позже */
  log: string[];
  logBytes: number;
  compactRequested: boolean;
}

/**
 * Комнаты живого редактирования: только в памяти, живут пока в них есть участники.
 * Сервер ретранслирует update/awareness и хранит журнал update'ов, чтобы присоединившийся
 * позже получил состояние документа без помощи соседей. Содержимое не разбирается (E2EE).
 */
export class LiveRooms {
  private readonly rooms = new Map<string, Room>();

  private key(vaultId: string, path: string): string {
    return `${vaultId}\u0000${path}`;
  }

  size(): number {
    return this.rooms.size;
  }

  join(vaultId: string, path: string, p: Participant): void {
    const key = this.key(vaultId, path);
    let room = this.rooms.get(key);
    if (!room) {
      room = { vaultId, path, members: new Map(), log: [], logBytes: 0, compactRequested: false };
      this.rooms.set(key, room);
    }
    const rejoin = room.members.has(p.id);
    room.members.set(p.id, p);
    const peers: LivePeer[] = [...room.members.values()].filter((m) => m.id !== p.id).map((m) => ({ id: m.id, name: m.name }));
    const activeWriters = [...room.members.values()].filter((m) => m.id !== p.id && !m.readonly).length;
    // Начальное состояние задаёт первый пишущий участник в новой комнате (read-only не инициирует документ).
    p.send({ type: 'live:peers', path, peers, updates: [...room.log], init: !p.readonly && activeWriters === 0 && room.log.length === 0 });
    if (!rejoin) this.broadcast(room, p.id, { type: 'live:joined', path, peer: { id: p.id, name: p.name } });
  }

  leave(vaultId: string, path: string, id: string): void {
    const key = this.key(vaultId, path);
    const room = this.rooms.get(key);
    if (!room?.members.delete(id)) return;
    if (room.members.size === 0) { this.rooms.delete(key); return; }
    this.broadcast(room, id, { type: 'live:left', path, id });
    // Ушёл, не оставив состояния: инициализация поручается оставшемуся пишущему участнику с минимальным id.
    if (room.log.length === 0) {
      const next = [...room.members.entries()]
        .filter(([, m]) => !m.readonly)
        .map(([k]) => k)
        .sort()[0];
      if (next) room.members.get(next)!.send({ type: 'live:init', path });
    }
  }

  /** Обрыв сокета: участник исчезает из всех комнат vault'а. */
  leaveAll(id: string): void {
    for (const room of [...this.rooms.values()]) if (room.members.has(id)) this.leave(room.vaultId, room.path, id);
  }

  /** Удаление хранилища: все комнаты этого vault очищаются. */
  leaveVault(vaultId: string): void {
    for (const [key, room] of [...this.rooms.entries()]) {
      if (room.vaultId === vaultId) this.rooms.delete(key);
    }
  }

  update(vaultId: string, path: string, from: string, data: string): void {
    const room = this.member(vaultId, path, from);
    if (!room) return;
    room.log.push(data);
    room.logBytes += data.length;
    this.broadcast(room, from, { type: 'live:update', path, from, data });
    if (room.logBytes > LIVE_LOG_LIMIT && !room.compactRequested) {
      room.compactRequested = true;
      const leader = [...room.members.keys()].sort()[0]!;
      room.members.get(leader)!.send({ type: 'live:compact', path });
    }
  }

  awareness(vaultId: string, path: string, from: string, data: string): void {
    const room = this.member(vaultId, path, from);
    if (room) this.broadcast(room, from, { type: 'live:awareness', path, from, data });
  }

  /** Полное состояние документа заменяет журнал: новые участники получат одно сообщение вместо истории. */
  state(vaultId: string, path: string, from: string, data: string): void {
    const room = this.member(vaultId, path, from);
    if (!room) return;
    room.log = [data];
    room.logBytes = data.length;
    room.compactRequested = false;
  }

  private member(vaultId: string, path: string, id: string): Room | null {
    const room = this.rooms.get(this.key(vaultId, path));
    return room?.members.has(id) ? room : null;
  }

  private broadcast(room: Room, except: string, msg: LiveServerEvent): void {
    for (const m of room.members.values()) if (m.id !== except) m.send(msg);
  }
}
