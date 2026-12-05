import { Backoff, NetworkError, type EventStream, type LoggerPort, type RestClient, type RestRequest, type RestResponse, type TransportPort } from '@sync-cmd/engine';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type ClientEvent, type ServerEvent } from '@sync-cmd/protocol';
import WebSocket from 'ws';

/** Транспорт для Node: fetch + ws. Используется живыми e2e-проверками и CLI (фаза 2). */
export class FetchRest implements RestClient {
  constructor(private readonly baseUrl: string, private readonly token: () => string | null) {}

  async request(req: RestRequest): Promise<RestResponse> {
    const url = new URL(`/v1${req.path}`, this.baseUrl);
    for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), ...req.headers };
    const token = this.token();
    if (token) headers.authorization = `Bearer ${token}`;
    let body: string | Uint8Array | undefined;
    if (req.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(req.json); }
    if (req.body !== undefined) { headers['content-type'] = 'application/octet-stream'; body = req.body; }
    let res: Response;
    try {
      res = await fetch(url, { method: req.method, headers, body: body as BodyInit | undefined });
    } catch (e) {
      throw new NetworkError((e as Error).message);
    }
    const raw = new Uint8Array(await res.arrayBuffer());
    return {
      status: res.status,
      json: () => (raw.length ? JSON.parse(new TextDecoder().decode(raw)) : null),
      bytes: () => raw,
    };
  }
}

export class NodeWsEvents implements EventStream {
  private ws: WebSocket | null = null;
  private stopped = true;
  private readonly backoff = new Backoff({ minMs: 1000, maxMs: 30000 });
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly baseUrl: string, private readonly vaultId: string, private readonly token: () => string | null, private readonly log: LoggerPort) {}

  connect(onEvent: (e: ServerEvent) => void, onState: (s: 'open' | 'closed') => void): void {
    this.stopped = false;
    const open = (): void => {
      if (this.stopped) return;
      const url = new URL(`/v1/vaults/${this.vaultId}/events`, this.baseUrl);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(url.toString(), { headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } });
      this.ws = ws;
      let authed = false;
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: this.token() ?? '' } satisfies ClientEvent)));
      ws.on('message', (d) => {
        const e = JSON.parse(d.toString()) as ServerEvent;
        if (e.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' } satisfies ClientEvent)); return; }
        if (!authed) { authed = true; this.backoff.reset(); onState('open'); }
        onEvent(e);
      });
      ws.on('close', () => { onState('closed'); if (!this.stopped) this.timer = setTimeout(open, this.backoff.next()); });
      ws.on('error', (e) => this.log.warn('ws error', { error: e.message }));
    };
    open();
  }

  disconnect(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
  }
}

export function nodeTransport(baseUrl: string, vaultId: string, token: () => string | null, log: LoggerPort): TransportPort {
  return { rest: new FetchRest(baseUrl, token), events: new NodeWsEvents(baseUrl, vaultId, token, log) };
}
