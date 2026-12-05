import type { LiveRole, LoggerPort, VaultCipher } from '@sync-cmd/engine';
import type { LiveClientEvent, LiveServerEvent } from '@sync-cmd/protocol';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { reconcileText } from './reconcile.js';

/** Отправка сообщений комнаты (уже в проводном виде: путь — toWire, данные — base64). */
export interface LiveLink {
  send(msg: LiveClientEvent): void;
}

export interface LiveSessionOptions {
  path: string;
  deviceId: string;
  deviceName: string;
  link: LiveLink;
  cipher: VaultCipher;
  /** текущий текст редактора — для начального состояния и примирения при присоединении */
  getText: () => string;
  log: LoggerPort;
  /** сколько ждать первое обновление от соседа, прежде чем повторить join */
  joinTimeoutMs?: number;
}

const REMOTE = 'remote';
const CLOSING = 'closing';
const PALETTE = ['#e06c75', '#61afef', '#98c379', '#d19a66', '#c678dd', '#56b6c2', '#e5c07b', '#f78c6c'];

function colorFor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

function toB64(u: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000)); // без переполнения стека на больших обновлениях
  return btoa(bin);
}
const fromB64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * Сессия живого редактирования одной заметки: Y.Doc + awareness + протокол комнаты (спека 15.2).
 * Чистый модуль — без Obsidian и CodeMirror, привязка к редактору снаружи.
 *
 * Присоединение: join → peers. Комната новая (init) — документ задаётся текстом редактора.
 * Иначе применяем журнал, а если он пуст — ждём первое обновление соседа (или live:init от сервера,
 * если сосед пропал). После этого локальный текст примиряется с документом операциями.
 */
export class LiveSession {
  readonly doc = new Y.Doc();
  readonly text: Y.Text;
  readonly awareness: Awareness;
  /** соседи по комнате: id → имя */
  readonly peers = new Map<string, string>();
  state: 'joining' | 'ready' | 'closed' = 'joining';
  onPeers: ((role: LiveRole) => void) | null = null;
  private readonly readyListeners = new Set<() => void>();

  /** путь в проводном виде (при E2EE — шифротекст); вычисляется асинхронно */
  readonly wire: Promise<string>;
  private joinTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  private readonly opts: LiveSessionOptions;

  constructor(opts: LiveSessionOptions) {
    this.opts = opts;
    this.wire = opts.cipher.toWire(opts.path);
    this.text = this.doc.getText('content');
    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalStateField('user', { name: opts.deviceName, color: colorFor(opts.deviceId), colorLight: `${colorFor(opts.deviceId)}55` });
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE || this.state === 'closed') return;
      void this.sendData('live:update', update);
    });
    this.awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin === REMOTE || origin === CLOSING || this.state === 'closed') return;
      void this.sendData('live:awareness', encodeAwarenessUpdate(this.awareness, [...added, ...updated, ...removed]));
    });
  }

  /** Вход в комнату (и повторный после переподключения: журнал применяется идемпотентно). */
  join(): void {
    void this.wire.then((path) => { if (this.state !== 'closed') this.opts.link.send({ type: 'live:join', path }); });
  }

  /** Канал оборвался: сервер уже вывел нас из комнаты, соседи неизвестны до повторного join. */
  disconnected(): void {
    if (this.peers.size === 0) return;
    this.peers.clear();
    this.onPeers?.(null);
  }

  /** Вызвать, когда документ готов к привязке (сразу, если уже готов). */
  whenReady(cb: () => void): void {
    if (this.state === 'ready') cb();
    else if (this.state === 'joining') this.readyListeners.add(cb);
  }

  role(): LiveRole {
    if (this.peers.size === 0) return null;
    const min = [...this.peers.keys(), this.opts.deviceId].sort()[0];
    return min === this.opts.deviceId ? 'leader' : 'follower';
  }

  async handle(msg: LiveServerEvent): Promise<void> {
    if (msg.path !== (await this.wire) || this.state === 'closed') return;
    switch (msg.type) {
      case 'live:peers': {
        this.peers.clear();
        for (const p of msg.peers) this.peers.set(p.id, p.name);
        this.opts.log.info('live: room joined', { path: this.opts.path, peers: msg.peers.map((p) => p.name), updates: msg.updates.length, init: msg.init });
        for (const u of msg.updates) await this.applyRemote(u);
        if (this.state === 'joining') {
          if (msg.init) this.initialize();
          else if (msg.updates.length > 0) this.becomeReady();
          else this.waitForFirstUpdate();
        } else if (this.state === 'ready') {
          // Переподключение: наши офлайн-правки соседи не видели, а журнал мог пропасть (рестарт сервера) —
          // отдаём полное состояние, соседи применят идемпотентно.
          void this.sendData('live:update', Y.encodeStateAsUpdate(this.doc));
          this.announceAwareness();
        }
        this.onPeers?.(this.role());
        return;
      }
      case 'live:init':
        if (this.state === 'joining') this.initialize();
        else void this.sendData('live:update', Y.encodeStateAsUpdate(this.doc));
        return;
      case 'live:joined':
        this.peers.set(msg.peer.id, msg.peer.name);
        this.announceAwareness();
        this.onPeers?.(this.role());
        return;
      case 'live:left':
        this.peers.delete(msg.id);
        this.onPeers?.(this.role());
        return;
      case 'live:update':
        await this.applyRemote(msg.data);
        if (this.state === 'joining') this.becomeReady();
        return;
      case 'live:awareness':
        try { applyAwarenessUpdate(this.awareness, await this.open(msg.data), REMOTE); } catch (e) { this.opts.log.warn('live: bad awareness', { error: (e as Error).message }); }
        return;
      case 'live:compact':
        void this.sendData('live:state', Y.encodeStateAsUpdate(this.doc));
        return;
    }
  }

  /** Выход из комнаты: соседям уезжает снятие awareness, документ уничтожается. */
  async close(): Promise<void> {
    if (this.state === 'closed' || this.closing) return;
    this.closing = true;
    if (this.joinTimer) clearTimeout(this.joinTimer);
    // Снятие своего курсора уходит до leave: после leave сервер сообщения от нас уже не ретранслирует.
    removeAwarenessStates(this.awareness, [this.doc.clientID], CLOSING);
    await this.sendData('live:awareness', encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
    this.state = 'closed';
    this.opts.link.send({ type: 'live:leave', path: await this.wire });
    this.awareness.destroy();
    this.doc.destroy();
  }

  // --- внутреннее ---------------------------------------------------------------------

  /** Комната новая или инициализатор пропал: наше состояние становится базой комнаты. */
  private initialize(): void {
    if (this.text.length === 0 && this.opts.getText().length > 0) {
      this.doc.transact(() => this.text.insert(0, this.opts.getText()), 'init');
    } else {
      // Документ пуст и текст пуст, либо документ уже жил (переподключение) — журнал всё равно нужен соседям.
      void this.sendData('live:update', Y.encodeStateAsUpdate(this.doc));
    }
    this.becomeReady();
  }

  /**
   * Сосед есть, а журнала нет: ждём его первое обновление. Самим задавать состояние нельзя —
   * два независимых начальных текста склеились бы в один документ. Если тишина затянулась,
   * просим комнату заново (сервер пришлёт журнал или, если сосед пропал, поручит инициализацию).
   */
  private waitForFirstUpdate(): void {
    if (this.joinTimer) clearTimeout(this.joinTimer);
    this.joinTimer = setTimeout(() => {
      if (this.state !== 'joining') return;
      this.opts.log.warn('live: no state from peers yet, re-joining', { path: this.opts.path });
      this.join();
    }, this.opts.joinTimeoutMs ?? 10_000);
  }

  private becomeReady(): void {
    if (this.state !== 'joining') return;
    if (this.joinTimer) { clearTimeout(this.joinTimer); this.joinTimer = null; }
    const local = this.opts.getText();
    this.opts.log.info('live: ready', { path: this.opts.path, doc: this.text.length, editor: local.length, same: this.text.toString() === local });
    reconcileText(this.text, local);
    this.state = 'ready';
    this.announceAwareness();
    for (const cb of this.readyListeners) cb();
    this.readyListeners.clear();
  }

  private announceAwareness(): void {
    // Повторная установка своего состояния заставляет awareness разослать его новым соседям.
    this.awareness.setLocalState({ ...this.awareness.getLocalState() });
  }

  private async applyRemote(b64: string): Promise<void> {
    try {
      Y.applyUpdate(this.doc, await this.open(b64), REMOTE);
    } catch (e) {
      this.opts.log.warn('live: bad update', { error: (e as Error).message });
    }
  }

  private async sendData(type: 'live:update' | 'live:awareness' | 'live:state', bytes: Uint8Array): Promise<void> {
    if (this.state === 'closed') return;
    try {
      const path = await this.wire;
      const data = toB64(await this.opts.cipher.sealLive(bytes, `live:${path}`));
      this.opts.link.send({ type, path, data });
    } catch (e) {
      this.opts.log.warn('live: send failed', { error: (e as Error).message });
    }
  }

  private async open(b64: string): Promise<Uint8Array> {
    const path = await this.wire;
    return this.opts.cipher.openLive(fromB64(b64), `live:${path}`);
  }
}
