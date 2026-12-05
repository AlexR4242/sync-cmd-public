import { LiveClientEventSchema, WS_SUBPROTOCOL, isLiveEvent, type ClientEvent, type ServerEvent } from '@sync-cmd/protocol';
import websocket from '@fastify/websocket';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireDevice, type AppContext } from '../app.js';
import { tokenHash } from '../auth.js';

const AUTH_TIMEOUT = 5000;
const PING_INTERVAL = 30_000;
const PollQuery = z.object({ since: z.coerce.number().int().nonnegative().default(0), wait: z.coerce.number().min(0).max(25).default(25) });

/**
 * WS: первое сообщение — {type:'auth', token}; дальше сервер шлёт только {type:'changed', headSeq}.
 * Содержимое клиент забирает через /changes — канал не несёт данных, поэтому E2EE его не касается.
 */
export const eventRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  // Клиент, приславший субпротокол, ждёт его в ответе — иначе браузер рвёт соединение.
  await app.register(websocket, { options: { handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false) } });

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/events', { websocket: true }, (socket, req) => {
    const vaultId = req.params.v;
    let unsubscribe: (() => void) | null = null;
    let unregSocket: (() => void) | null = null;
    let authStarted = false;
    let closed = false;
    let missedPongs = 0;
    /** после auth — участник комнат живого редактирования */
    let participant: { id: string; name: string; readonly?: boolean; send: (e: ServerEvent) => void } | null = null;
    let canWrite = false;
    const send = (e: ServerEvent) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(e)); };

    const authTimer = setTimeout(() => socket.close(4401, 'auth timeout'), AUTH_TIMEOUT);
    const pingTimer = setInterval(() => {
      if (missedPongs >= 2) { socket.close(4000, 'no pong'); return; }
      missedPongs++;
      send({ type: 'ping' });
    }, PING_INTERVAL);

    socket.on('message', (raw) => {
      let msg: unknown;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      const typed = msg as { type?: unknown; token?: unknown };
      if (typed.type === 'pong') { missedPongs = 0; return; }
      if (isLiveEvent(typed as ClientEvent)) {
        // Живое редактирование: сервер только ретранслирует и хранит журнал комнаты (спека 15).
        if (!participant) return;
        const parsed = LiveClientEventSchema.safeParse(typed);
        if (!parsed.success) return;
        const e = parsed.data;
        switch (e.type) {
          case 'live:join': ctx.live.join(vaultId, e.path, participant); break;
          case 'live:leave': ctx.live.leave(vaultId, e.path, participant.id); break;
          case 'live:update':
            if (canWrite) ctx.live.update(vaultId, e.path, participant.id, e.data);
            break;
          case 'live:awareness': ctx.live.awareness(vaultId, e.path, participant.id, e.data); break;
          case 'live:state':
            if (canWrite) ctx.live.state(vaultId, e.path, participant.id, e.data);
            break;
        }
        return;
      }
      if (typed.type === 'auth' && !authStarted) {
        if (typeof typed.token !== 'string' || typed.token.length === 0) {
          socket.close(4401, 'unauthorized');
          return;
        }
        authStarted = true;
        const token = typed.token;
        void (async () => {
          try {
            const d = await ctx.db.selectFrom('devices').select(['id', 'vault_id', 'revoked_at', 'name', 'role']).where('token_hash', '=', tokenHash(token)).executeTakeFirst();
            if (closed || socket.readyState !== socket.OPEN) return;
            if (!d || d.revoked_at !== null || d.vault_id !== vaultId) { socket.close(4401, 'unauthorized'); return; }

            // Регистрируем сокет до повторной проверки в базе, чтобы отзыв/удаление между await не потеряли соединение.
            unregSocket = ctx.sockets.register(vaultId, d.id, () => {
              if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
                socket.close(4401, 'revoked');
              }
            });
            const [freshDev, head] = await Promise.all([
              ctx.db.selectFrom('devices').select('revoked_at').where('id', '=', d.id).executeTakeFirst(),
              ctx.db.selectFrom('vaults').select('head_seq').where('id', '=', vaultId).executeTakeFirst(),
            ]);
            if (closed || socket.readyState !== socket.OPEN) {
              unregSocket();
              unregSocket = null;
              return;
            }
            if (!freshDev || freshDev.revoked_at !== null || !head) {
              unregSocket();
              unregSocket = null;
              socket.close(4401, 'revoked');
              return;
            }

            clearTimeout(authTimer);
            canWrite = d.role !== 'read';
            participant = { id: d.id, name: d.name, readonly: !canWrite, send };
            const headSeq = Math.max(head.head_seq, ctx.hub.headSeq(vaultId));
            ctx.hub.setHead(vaultId, headSeq);
            send({ type: 'changed', headSeq });
            unsubscribe = ctx.hub.subscribe(vaultId, (h) => send({ type: 'changed', headSeq: h }));
          } catch {
            unregSocket?.();
            unregSocket = null;
            if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
              socket.close(4401, 'unauthorized');
            }
          }
        })();
      }
    });

    socket.on('close', () => {
      closed = true;
      clearTimeout(authTimer);
      clearInterval(pingTimer);
      unsubscribe?.();
      unsubscribe = null;
      unregSocket?.();
      unregSocket = null;
      if (participant) ctx.live.leaveAll(participant.id);
    });
  });

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/events/poll', { preHandler: requireDevice(ctx) }, async (req) => {
    const q = PollQuery.parse(req.query);
    const head = await ctx.db.selectFrom('vaults').select('head_seq').where('id', '=', req.params.v).executeTakeFirstOrThrow();
    ctx.hub.setHead(req.params.v, Math.max(head.head_seq, ctx.hub.headSeq(req.params.v)));
    const headSeq = await ctx.hub.waitFor(req.params.v, q.since, q.wait * 1000);
    return { headSeq };
  });
};
