import type { LiveRole, LoggerPort, VaultCipher } from '@sync-cmd/engine';
import type { LiveClientEvent, LiveServerEvent } from '@sync-cmd/protocol';
import { LiveSession } from './session.js';

/** Канал комнат: WebSocket плагина (в long-poll режиме недоступен). */
export interface LiveChannel {
  liveAvailable(): boolean;
  sendLive(msg: LiveClientEvent): void;
  onLive(cb: (m: LiveServerEvent) => void): void;
  onLiveState(cb: (s: 'open' | 'closed') => void): void;
}

export interface LiveManagerDeps {
  channel: LiveChannel;
  cipher: VaultCipher;
  deviceId: string;
  deviceName: string;
  log: LoggerPort;
  /** роль пути для движка (runner.setLiveRole) */
  setRole: (path: string, role: LiveRole) => void;
  /** что-то изменилось (соседи появились/ушли) — обновить статус */
  onChange?: () => void;
  /** канал (пере)открылся — редакторы могут присоединяться к комнатам */
  onChannelOpen?: () => void;
}

interface Entry {
  session: LiveSession;
  refs: number;
  role: LiveRole;
  /** отложенное закрытие: Obsidian пересоздаёт редактор той же заметки — сессию лучше переиспользовать */
  closing: ReturnType<typeof setTimeout> | null;
}

const LINGER_MS = 1500;

/**
 * Сессии живого редактирования по путям: одна на заметку, сколько бы редакторов её ни показывало.
 * Держит роли путей в движке в согласии с составом комнат и переоткрывает комнаты после переподключения.
 */
export class LiveManager {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly deps: LiveManagerDeps) {
    // Сессий мало (открытые заметки): каждая сама проверяет, её ли это путь.
    deps.channel.onLive((m) => { for (const e of this.entries.values()) void e.session.handle(m); });
    deps.channel.onLiveState((s) => {
      for (const e of this.entries.values()) {
        if (s === 'open') e.session.join();
        else e.session.disconnected();
      }
      if (s === 'open') deps.onChannelOpen?.();
    });
  }

  /** null — канала нет (long-poll) или это не текст. Повторный open того же пути возвращает ту же сессию. */
  open(path: string, getText: () => string): LiveSession | null {
    const existing = this.entries.get(path);
    if (existing) {
      existing.refs++;
      if (existing.closing) { clearTimeout(existing.closing); existing.closing = null; }
      return existing.session;
    }
    if (!this.deps.channel.liveAvailable()) return null;
    const { channel, cipher, deviceId, deviceName, log } = this.deps;
    const session = new LiveSession({ path, deviceId, deviceName, link: { send: (m) => channel.sendLive(m) }, cipher, getText, log });
    const entry: Entry = { session, refs: 1, role: null, closing: null };
    this.entries.set(path, entry);
    session.onPeers = (role) => this.setRole(path, entry, role);
    session.whenReady(() => this.deps.onChange?.());
    session.join();
    return session;
  }

  /** Сессия по пути, если уже открыта. */
  get(path: string): LiveSession | null {
    return this.entries.get(path)?.session ?? null;
  }

  release(path: string): void {
    const entry = this.entries.get(path);
    if (!entry || entry.refs === 0) return;
    if (--entry.refs > 0) return;
    if (entry.closing) return;
    entry.closing = setTimeout(() => this.closeNow(path, entry), LINGER_MS);
  }

  private closeNow(path: string, entry: Entry): void {
    if (this.entries.get(path) !== entry || entry.refs > 0) return;
    this.entries.delete(path);
    void entry.session.close();
    this.setRole(path, entry, null);
    this.deps.onChange?.();
  }

  /** Сколько соседей сейчас редактируют открытые здесь заметки. */
  peerCount(): number {
    let n = 0;
    for (const e of this.entries.values()) n += e.session.peers.size;
    return n;
  }

  dispose(): void {
    for (const [path, e] of [...this.entries]) {
      if (e.closing) clearTimeout(e.closing);
      e.refs = 0;
      this.closeNow(path, e);
    }
  }

  private setRole(path: string, entry: Entry, role: LiveRole): void {
    if (entry.role === role) return;
    entry.role = role;
    this.deps.setRole(path, role);
    this.deps.onChange?.();
  }
}
