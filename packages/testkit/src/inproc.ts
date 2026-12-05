import { NetworkError, type EventStream, type RestClient, type RestRequest, type RestResponse, type TransportPort } from '@sync-cmd/engine';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type ServerEvent } from '@sync-cmd/protocol';
import type { EventHub } from '@sync-cmd/server/src/hub.js';
import type { FastifyInstance } from 'fastify';

/**
 * Инъекция сбоев для симулятора. Все поля можно менять на лету между шагами сценария.
 */
export class FaultInjector {
  /** нет сети: любой запрос — NetworkError, события не доставляются */
  offline = false;
  /** каждый n-й запрос падает NetworkError (после того как дошёл до сервера, если dropAfter) */
  dropEveryNth?: number;
  /** ответ дошёл до сервера, но клиент его не получил — эмуляция обрыва после коммита */
  dropAfter = false;
  /** PUT этих кусков один раз падает сетевой ошибкой */
  readonly failChunkPutOnce = new Set<string>();
  /** произвольный перехват перед запросом (для точечной инъекции сбоев в тестах) */
  onBefore?: (req: RestRequest) => void | Promise<void>;
  private counter = 0;

  async before(req: RestRequest): Promise<void> {
    if (this.offline) throw new NetworkError('offline');
    if (this.onBefore) await this.onBefore(req);
    if (req.method === 'PUT' && req.path.includes('/chunks/')) {
      const hash = req.path.slice(req.path.lastIndexOf('/') + 1);
      if (this.failChunkPutOnce.delete(hash)) throw new NetworkError(`injected chunk failure ${hash.slice(0, 8)}`);
    }
    if (this.dropEveryNth && ++this.counter % this.dropEveryNth === 0 && !this.dropAfter) throw new NetworkError('injected drop');
  }

  async after(req: RestRequest): Promise<void> {
    if (this.dropEveryNth && this.dropAfter && this.counter % this.dropEveryNth === 0) throw new NetworkError('injected drop after');
    void req;
  }
}

/** REST через app.inject и события напрямую из hub — сервер и клиент в одном процессе. */
export class InProcTransport implements TransportPort {
  readonly rest: RestClient;
  readonly events: EventStream;
  private unsubscribe: (() => void) | null = null;

  constructor(app: FastifyInstance, hub: EventHub, vaultId: string, token: string, readonly faults = new FaultInjector()) {
    this.rest = {
      request: async (req: RestRequest): Promise<RestResponse> => {
        await this.faults.before(req);
        const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), authorization: `Bearer ${token}`, ...req.headers };
        let payload: unknown;
        if (req.json !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(req.json); }
        if (req.body !== undefined) { headers['content-type'] = 'application/octet-stream'; payload = Buffer.from(req.body); }
        const res = await app.inject({ method: req.method, url: `/v1${req.path}`, query: req.query, headers, payload: payload as string | Buffer | undefined });
        await this.faults.after(req);
        const raw = res.rawPayload;
        return {
          status: res.statusCode,
          json: () => (raw.length ? JSON.parse(raw.toString('utf8')) : null),
          bytes: () => new Uint8Array(raw),
        };
      },
    };
    let onEventCb: ((e: ServerEvent) => void) | null = null;
    this.events = {
      connect: (onEvent, onState) => {
        onEventCb = onEvent;
        this.unsubscribe?.();
        this.unsubscribe = hub.subscribe(vaultId, (headSeq) => {
          if (!this.faults.offline && onEventCb) onEventCb({ type: 'changed', headSeq });
        });
        onState('open');
      },
      disconnect: () => {
        this.unsubscribe?.();
        this.unsubscribe = null;
        onEventCb = null;
      },
    };
  }
}
