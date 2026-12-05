import { Backoff, NetworkError, type EventStream, type LoggerPort, type RestClient, type RestRequest, type RestResponse, type TransportPort } from '@sync-cmd/engine';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, WS_SUBPROTOCOL, isLiveEvent, type ClientEvent, type LiveClientEvent, type LiveServerEvent, type ServerEvent } from '@sync-cmd/protocol';
import { requestUrl } from 'obsidian';

/** REST через requestUrl: обходит CORS и одинаково работает на десктопе и мобильных. */
export class RequestUrlRest implements RestClient {
  constructor(private readonly baseUrl: string, private readonly token: () => string | null) {}

  async request(req: RestRequest): Promise<RestResponse> {
    const url = new URL(`/v1${req.path}`, this.baseUrl);
    for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), ...req.headers };
    const token = this.token();
    if (token) headers.authorization = `Bearer ${token}`;
    let body: string | ArrayBuffer | undefined;
    if (req.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(req.json); }
    if (req.body !== undefined) {
      headers['content-type'] = 'application/octet-stream';
      body = req.body.buffer.slice(req.body.byteOffset, req.body.byteOffset + req.body.byteLength) as ArrayBuffer;
    }
    let res;
    try {
      res = await requestUrl({ url: url.toString(), method: req.method, headers, body, throw: false });
    } catch (e) {
      throw new NetworkError((e as Error).message);
    }
    return {
      status: res.status,
      json: () => (res.text.length ? JSON.parse(res.text) : null),
      bytes: () => new Uint8Array(res.arrayBuffer),
    };
  }
}

const WS_FAILURES_BEFORE_POLL = 3;
const POLL_WAIT_S = 25;
/** Сервер шлёт ping каждые 30 с; тишина дольше двух интервалов — соединение мертво (смена сети, сон). */
const WS_SILENCE_MS = 75_000;

export interface WsDeps {
  makeSocket?: (url: string, protocols: string[]) => WebSocket;
  /** Подписка на смену сети (online/offline, тип соединения); возвращает отписку. */
  onNetworkChange?: (cb: () => void) => () => void;
}

/** По умолчанию — события окна: WebView Android и Electron шлют online/offline при смене сети. */
function windowNetworkChange(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const conn = (navigator as Navigator & { connection?: EventTarget }).connection;
  window.addEventListener('online', cb);
  window.addEventListener('offline', cb);
  conn?.addEventListener('change', cb);
  return () => {
    window.removeEventListener('online', cb);
    window.removeEventListener('offline', cb);
    conn?.removeEventListener('change', cb);
  };
}

/**
 * События: WebSocket с реконнектом; после трёх неудач подряд — long-poll через REST.
 * Сервер шлёт только номер headSeq — канал не несёт данных.
 */
export class WsEvents implements EventStream {
  private ws: WebSocket | null = null;
  private stopped = true;
  private failures = 0;
  private readonly backoff = new Backoff({ minMs: 2000, maxMs: 60000 });
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastHead = 0;
  private onEvent: ((e: ServerEvent) => void) | null = null;
  private onState: ((s: 'open' | 'closed') => void) | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeNetwork: (() => void) | null = null;
  /** живое редактирование: сообщения комнат и состояние канала (только WebSocket, не long-poll) */
  private liveHandler: ((m: LiveServerEvent) => void) | null = null;
  private liveStateHandler: ((s: 'open' | 'closed') => void) | null = null;
  private liveOpen = false;
  private transportMode: 'ws' | 'poll' | 'closed' = 'closed';
  private readonly makeSocket: (url: string, protocols: string[]) => WebSocket;
  private readonly onNetworkChange: (cb: () => void) => () => void;

  constructor(
    private readonly baseUrl: string,
    private readonly vaultId: string,
    private readonly token: () => string | null,
    private readonly rest: RestClient,
    private readonly log: LoggerPort,
    deps: WsDeps = {},
  ) {
    this.makeSocket = deps.makeSocket ?? ((url, protocols) => new WebSocket(url, protocols));
    this.onNetworkChange = deps.onNetworkChange ?? windowNetworkChange;
  }

  connect(onEvent: (e: ServerEvent) => void, onState: (s: 'open' | 'closed') => void): void {
    this.onEvent = onEvent;
    this.onState = onState;
    this.stopped = false;
    this.unsubscribeNetwork = this.onNetworkChange(() => this.reconnectNow('network change'));
    this.openWs();
  }

  disconnect(): void {
    this.stopped = true;
    this.unsubscribeNetwork?.();
    this.unsubscribeNetwork = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.clearSilence();
    this.ws?.close();
    this.ws = null;
    this.transportMode = 'closed';
    this.setLiveOpen(false);
  }

  /** Текущий режим канала событий: WebSocket, long-poll или отключено. */
  mode(): 'ws' | 'poll' | 'closed' { return this.transportMode; }

  // --- живое редактирование --------------------------------------------------------------

  onLive(cb: (m: LiveServerEvent) => void): void { this.liveHandler = cb; }
  onLiveState(cb: (s: 'open' | 'closed') => void): void { this.liveStateHandler = cb; }
  /** Канал есть только при открытом и авторизованном WebSocket; в long-poll живого режима нет. */
  liveAvailable(): boolean { return this.liveOpen; }

  sendLive(msg: LiveClientEvent): void {
    if (!this.liveOpen || !this.ws || this.ws.readyState !== this.ws.OPEN) return;
    try { this.ws.send(JSON.stringify(msg)); } catch (e) { this.log.warn('live: send failed', { error: (e as Error).message }); }
  }

  private setLiveOpen(open: boolean): void {
    if (this.liveOpen === open) return;
    this.liveOpen = open;
    this.liveStateHandler?.(open ? 'open' : 'closed');
  }

  /** Смена сети или тишина: старый сокет может висеть мёртвым минутами — закрываем и открываем заново. */
  private reconnectNow(reason: string): void {
    if (this.stopped) return;
    this.log.info('events: reconnect', { reason });
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.clearSilence();
    this.failures = 0;
    this.backoff.reset();
    const old = this.ws;
    this.ws = null;
    this.transportMode = 'closed';
    if (old) { old.onclose = null; old.close(); this.onState?.('closed'); this.setLiveOpen(false); }
    this.openWs();
  }

  private armSilence(): void {
    this.clearSilence();
    this.silenceTimer = setTimeout(() => this.reconnectNow('no messages from server'), WS_SILENCE_MS);
  }

  private clearSilence(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  private openWs(): void {
    if (this.stopped) return;
    const token = this.token();
    if (!token) return;
    const url = new URL(`/v1/vaults/${this.vaultId}/events`, this.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try {
      ws = this.makeSocket(url.toString(), [WS_SUBPROTOCOL]); // версия протокола: заголовки браузерному WebSocket недоступны
    } catch (e) {
      this.log.warn('websocket unavailable', { error: (e as Error).message });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let authed = false;
    ws.onopen = () => {
      const auth: ClientEvent = { type: 'auth', token };
      ws.send(JSON.stringify(auth));
      this.armSilence();
    };
    ws.onmessage = (m) => {
      this.armSilence();
      let e: ServerEvent;
      try { e = JSON.parse(String(m.data)) as ServerEvent; } catch { return; }
      if (e.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' } satisfies ClientEvent)); return; }
      if (!authed) { authed = true; this.failures = 0; this.backoff.reset(); this.transportMode = 'ws'; this.onState?.('open'); this.setLiveOpen(true); }
      if (isLiveEvent(e)) { this.liveHandler?.(e as LiveServerEvent); return; }
      if (e.type === 'changed') { this.lastHead = Math.max(this.lastHead, e.headSeq); this.onEvent?.(e); }
    };
    ws.onclose = () => {
      if (this.ws === ws) { this.ws = null; this.clearSilence(); this.transportMode = 'closed'; this.setLiveOpen(false); }
      if (!authed) this.failures++;
      this.onState?.('closed');
      this.scheduleReconnect();
    };
    ws.onerror = () => { /* onclose придёт следом */ };
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.failures >= WS_FAILURES_BEFORE_POLL) { void this.pollLoop(); return; }
    this.timer = setTimeout(() => this.openWs(), this.backoff.next());
  }

  /** Резервный канал: long-poll держит запрос до 25 с, сервер отвечает при появлении нового seq. */
  private async pollLoop(): Promise<void> {
    this.log.info('events: falling back to long-poll');
    this.transportMode = 'poll';
    this.onState?.('open');
    while (!this.stopped) {
      try {
        const res = await this.rest.request({ method: 'GET', path: `/vaults/${this.vaultId}/events/poll`, query: { since: String(this.lastHead), wait: String(POLL_WAIT_S) } });
        if (res.status === 401) { this.transportMode = 'closed'; this.onState?.('closed'); return; }
        if (res.status === 200) {
          const { headSeq } = res.json() as { headSeq: number };
          if (headSeq > this.lastHead) { this.lastHead = headSeq; this.onEvent?.({ type: 'changed', headSeq }); }
          continue;
        }
      } catch { /* сеть пропала — ждём и пробуем снова */ }
      await new Promise((r) => { this.timer = setTimeout(r, this.backoff.next()); });
      // Периодически пробуем вернуться на WebSocket.
      if (!this.stopped && this.failures >= WS_FAILURES_BEFORE_POLL) { this.failures = 0; this.transportMode = 'closed'; this.openWs(); return; }
    }
  }
}

export function makeTransport(baseUrl: string, vaultId: string, token: () => string | null, log: LoggerPort): TransportPort & { events: WsEvents } {
  const rest = new RequestUrlRest(baseUrl, token);
  return { rest, events: new WsEvents(baseUrl, vaultId, token, rest, log) };
}
