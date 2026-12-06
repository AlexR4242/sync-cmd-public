import { randomUUID } from 'node:crypto';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, WS_SUBPROTOCOL, type VaultRole } from '@sync-cmd/protocol';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { ZodError } from 'zod';
import { AppError, LoginLimiter, bearer, hashPassword, tokenHash } from './auth.js';
import type { ServerConfig } from './config.js';
import type { Schema } from './db/schema.js';
import type { EventHub } from './hub.js';
import { LiveRooms } from './live.js';
import { mcpRoutes } from './mcp/routes.js';
import { McpService } from './mcp/service.js';
import { opsRoutes } from './ops/routes.js';
import { SocketRegistry } from './sockets.js';
import { authRoutes } from './routes/auth.js';
import { blobRoutes } from './routes/blobs.js';
import { commitRoutes } from './routes/commit.js';
import { eventRoutes } from './routes/events.js';
import { publishApiRoutes } from './publish/api.js';
import { PublishService } from './publish/service.js';
import { sendNotFound, siteRoutes } from './publish/site.js';
import { panelRoutes } from './routes/panel.js';
import { httpRedirectHook, setupRoutes } from './routes/setup.js';
import { stateRoutes } from './routes/state.js';
import { assertVaultRole } from './rbac.js';
import { staticRoutes } from './routes/static.js';
import { statusRoutes } from './routes/status.js';
import { userRoutes } from './routes/users.js';
import { vaultRoutes } from './routes/vaults.js';
import { tlsProbe, type TlsProbe } from './setup/cert.js';
import { defaultLookup, type DnsLookup } from './setup/dns.js';
import { SetupService } from './setup/service.js';
import type { ChunkStore } from './storage/chunkStore.js';
import { serverVersion } from './version.js';

export interface AppDeps {
  db: Kysely<Schema>;
  config: ServerConfig;
  store: ChunkStore;
  hub: EventHub;
  clock?: () => number;
  /** для тестов: подменить измерение свободного места */
  diskProbe?: () => Promise<{ free: number; total: number } | null>;
  /** мастер установки: DNS, проверка сертификата, перезапуск ради нового адреса публикации (по умолчанию — настоящие) */
  lookup?: DnsLookup;
  probe?: TlsProbe;
  requestRestart?: () => void;
  opsFetch?: typeof fetch;
  onOpsReload?: () => void;
}

export interface AppContext {
  db: Kysely<Schema>;
  config: ServerConfig;
  store: ChunkStore;
  hub: EventHub;
  /** комнаты живого редактирования (фаза 3) — только в памяти */
  live: LiveRooms;
  /** открытые WS-сокеты устройств — для мгновенного разрыва при отзыве */
  sockets: SocketRegistry;
  now: () => number;
  limiter: LoginLimiter;
  diskProbe?: () => Promise<{ free: number; total: number } | null>;
  /** публикация заметок: API и сайт на своём адресе */
  publish: PublishService;
  /** встроенный Remote MCP-сервер (/mcp) */
  mcp: McpService;
  /** мастер установки (спека публичного релиза 5.4–5.5) */
  setup: SetupService;
  /** перезапустить процесс сервера (новый адрес публикации) */
  requestRestart: () => void;
  opsFetch?: typeof fetch;
  onOpsReload?: () => void;
}

export type App = FastifyInstance;

declare module 'fastify' {
  interface FastifyRequest {
    user?: { id: string; login: string; isAdmin: boolean };
    device?: { id: string; vaultId: string; role: 'write' | 'read' };
  }
}

/** Первый запуск: если пользователей нет и задан ADMIN_PASSWORD — создаём admin. */
export async function ensureAdmin(db: Kysely<Schema>, config: ServerConfig): Promise<void> {
  const any = await db.selectFrom('users').select('id').limit(1).executeTakeFirst();
  if (any && config.adminPasswordReset && config.adminPassword) {
    // Пароль меняют из панели/плагина; env — только первичная установка и явный сброс, если пароль забыт.
    await db.updateTable('users').set({ password_hash: await hashPassword(config.adminPassword) }).where('login', '=', 'admin').execute();
    await db.deleteFrom('sessions').execute();
    return;
  }
  if (any || !config.adminPassword) return;
  await db
    .insertInto('users')
    .values({ id: randomUUID(), login: 'admin', password_hash: await hashPassword(config.adminPassword), is_admin: 1, created_at: Date.now() })
    .execute();
}

export const PANEL_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export async function buildApp(deps: AppDeps): Promise<App> {
  const now = deps.clock ?? (() => Date.now());
  const ctx: AppContext = {
    db: deps.db, config: deps.config, store: deps.store, hub: deps.hub, live: new LiveRooms(), sockets: new SocketRegistry(), now, limiter: new LoginLimiter(now), diskProbe: deps.diskProbe,
    publish: new PublishService(deps.db, deps.store, deps.config.publish, now),
    mcp: new McpService(deps.db, deps.store, deps.hub, deps.config, now, deps.diskProbe),
    setup: new SetupService({ db: deps.db, config: deps.config, lookup: deps.lookup ?? defaultLookup(), probe: deps.probe ?? tlsProbe, runningPublishHost: deps.config.publish?.host ?? null, now }),
    requestRestart: deps.requestRestart ?? (() => {}),
    opsFetch: deps.opsFetch,
    onOpsReload: deps.onOpsReload,
  };
  const app = Fastify({
    logger: deps.config.logLevel === 'silent' ? false : { level: deps.config.logLevel },
    bodyLimit: 5 * 1024 * 1024,
    // Снаружи в контейнер попадают только через Caddy (docker-сеть — частные адреса): адрес читателя — из X-Forwarded-For.
    trustProxy: 'loopback,uniquelocal',
  });

  // Пустое тело — это отсутствие тела, какой бы content-type ни стоял: requestUrl Obsidian на Android
  // подставляет к DELETE без тела application/x-www-form-urlencoded (Fastify отвечал 415, на JSON — 400).
  // Непустое тело неизвестного типа по-прежнему 415; свои типы (куски, форма входа) разбирают свои плагины.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') done(null, undefined);
    else parseJson(req, body as string, done);
  });
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    if ((body as Buffer).length === 0) done(null, undefined);
    else done(Object.assign(new Error('Unsupported Media Type'), { statusCode: 415 }), undefined);
  });

  // Пришедшее в Caddy по http — раньше всего остального: на свой адрес — на https (спека публичного релиза 5.3).
  app.addHook('onRequest', httpRedirectHook(ctx));

  // Сайт публикаций — на своём адресе: там отвечают только его страницы, API, панели и WebSocket нет (спека публикации 8).
  app.addHook('onRequest', async (req, reply) => {
    if (!ctx.publish.isSiteHost(req.headers.host) || req.routeOptions.config?.site) return;
    return sendNotFound(ctx.publish, reply);
  });

  app.get('/healthz', async () => ({
    ok: true,
    version: serverVersion(),
    configured: await ctx.setup.isConfigured(),
  }));

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return;
    // Браузерный WebSocket не умеет свои заголовки — для upgrade версия принимается субпротоколом.
    const isUpgrade = req.headers.upgrade?.toLowerCase() === 'websocket';
    const subprotocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    const v = req.headers[PROTOCOL_HEADER] ?? (isUpgrade && subprotocols.includes(WS_SUBPROTOCOL) ? String(PROTOCOL_VERSION) : undefined);
    if (v !== String(PROTOCOL_VERSION)) {
      reply.code(426).send({ error: `protocol version ${PROTOCOL_VERSION} required`, code: 'protocol-version' });
    }
  });

  // Отвергнутый upgrade: @fastify/websocket сам закрывает сокет только для дошедших до его хуков запросов.
  app.addHook('onResponse', async (req, reply) => {
    if (req.headers.upgrade?.toLowerCase() === 'websocket' && reply.statusCode !== 101) req.raw.socket.destroy();
  });

  // Заголовки безопасности по умолчанию (сайт публикаций выставляет свой более строгий CSP раньше).
  app.addHook('onSend', async (req, reply, payload) => {
    if (!reply.hasHeader('x-content-type-options')) reply.header('x-content-type-options', 'nosniff');
    if (!reply.hasHeader('x-frame-options')) reply.header('x-frame-options', 'DENY');
    if (!reply.hasHeader('referrer-policy')) reply.header('referrer-policy', 'no-referrer');
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', PANEL_CSP);
    if (req.protocol === 'https' && !reply.hasHeader('strict-transport-security')) {
      reply.header('strict-transport-security', 'max-age=31536000');
    }
    return payload;
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.message, code: err.code });
    if (err instanceof ZodError) return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad-request' });
    const e = err as Error & { statusCode?: number };
    const status = e.statusCode ?? 500;
    if (status >= 500) app.log.error(e);
    return reply.code(status).send({ error: status >= 500 ? 'internal error' : e.message, code: status >= 500 ? 'internal' : 'bad-request' });
  });

  await app.register(authRoutes, { ctx });
  await app.register(setupRoutes, { ctx });
  await app.register(userRoutes, { ctx });
  await app.register(vaultRoutes, { ctx });
  await app.register(blobRoutes, { ctx });
  await app.register(commitRoutes, { ctx });
  await app.register(stateRoutes, { ctx });
  await app.register(eventRoutes, { ctx });
  await app.register(statusRoutes, { ctx });
  await app.register(panelRoutes, { ctx });
  await app.register(publishApiRoutes, { ctx });
  await app.register(mcpRoutes, { ctx });
  await app.register(opsRoutes, { ctx });
  await app.register(siteRoutes, { ctx });
  await app.register(staticRoutes, { ctx });
  return app;
}

// --- guards ---------------------------------------------------------------------

export function requireSession(ctx: AppContext) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = bearer(req.headers.authorization);
    if (!token) throw new AppError(401, 'unauthorized');
    const s = await ctx.db
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select(['sessions.user_id', 'sessions.expires_at', 'users.login', 'users.is_admin'])
      .where('sessions.token_hash', '=', tokenHash(token))
      .executeTakeFirst();
    if (!s || s.expires_at < ctx.now()) throw new AppError(401, 'unauthorized');
    req.user = { id: s.user_id, login: s.login, isAdmin: s.is_admin === 1 };
  };
}

/** Device-токен обязан принадлежать vault из маршрута; last_seen_at обновляется на каждом запросе. */
export function requireDevice(ctx: AppContext) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = bearer(req.headers.authorization);
    if (!token) throw new AppError(401, 'unauthorized');
    const d = await ctx.db
      .selectFrom('devices')
      .select(['id', 'vault_id', 'revoked_at', 'role'])
      .where('token_hash', '=', tokenHash(token))
      .executeTakeFirst();
    if (!d || d.revoked_at !== null) throw new AppError(401, 'unauthorized');
    const { v } = req.params as { v?: string };
    if (v !== undefined && v !== d.vault_id) throw new AppError(403, 'forbidden');
    await ctx.db.updateTable('devices').set({ last_seen_at: ctx.now() }).where('id', '=', d.id).execute();
    req.device = { id: d.id, vaultId: d.vault_id, role: d.role === 'read' ? 'read' : 'write' };
  };
}

/**
 * Сессия ИЛИ устройство этого vault с проверкой минимальной роли (`read` / `write` / `admin`).
 */
export function requireSessionOrDevice(ctx: AppContext, minRole: VaultRole = 'read') {
  const session = requireSession(ctx);
  const device = requireDevice(ctx);
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      await session(req, reply);
      const { v } = req.params as { v?: string };
      if (v !== undefined) {
        const role = await assertVaultRole(ctx, req.user!.id, v, minRole);
        req.device = { id: 'panel', vaultId: v, role: role === 'read' ? 'read' : 'write' };
      }
    } catch (e) {
      if (e instanceof AppError && e.status !== 401) throw e;
      await device(req, reply);
      if (minRole === 'admin') throw new AppError(403, 'forbidden', 'admin role required');
      if (minRole === 'write' && req.device?.role === 'read') {
        throw new AppError(403, 'read-only', 'read-only device cannot modify vault');
      }
    }
  };
}
