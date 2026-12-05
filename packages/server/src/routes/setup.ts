import { SETUP_TOKEN_HEADER, SetupDomainReqSchema, SetupPasswordReqSchema, type SetupStatusPublic } from '@sync-cmd/protocol';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../app.js';
import { AppError } from '../auth.js';
import type { RequestInfo } from '../setup/service.js';
import { createSession } from './auth.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function requestInfo(req: FastifyRequest): RequestInfo {
  const proxied = req.headers['x-forwarded-for'] !== undefined || req.headers['x-forwarded-proto'] !== undefined;
  return {
    // req.protocol учитывает trustProxy Fastify: подделанный снаружи X-Forwarded-Proto не делает запрос https.
    https: req.protocol === 'https',
    local: !proxied && LOOPBACK.has(req.socket.remoteAddress ?? ''),
    host: (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, ''),
  };
}

/**
 * Запросы, пришедшие в Caddy по http (спека публичного релиза 5.3). До настройки — редиректов нет
 * вовсе: мастер открыт как http://IP/?setup=... и сам своими запросами ходит на /v1/setup/*, а на
 * https переходит сам на шаге пароля — редирект с другим Origin увёл бы его собственный fetch
 * (заголовок x-setup-token) под CORS-preflight. После настройки — на свой адрес — на https;
 * IP или чужое имя — на панель. Прямые запросы (разработка, сервер владельца за своим
 * прокси) не трогаем.
 */
export function httpRedirectHook(ctx: AppContext) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (req.headers['x-forwarded-proto'] !== 'http') return;
    if (!(await ctx.setup.isConfigured())) return;
    const { host } = requestInfo(req);
    const s = await ctx.setup.settings();
    const path = req.url.startsWith('/') ? req.url : '/';
    if ((await ctx.setup.allowedTlsNames(s)).has(host)) return reply.redirect(`https://${host}${path}`, 308);
    if (s.domain) return reply.redirect(`https://${s.domain}/`, 308);
  };
}

export const setupRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const svc = ctx.setup;

  // Caddy спрашивает перед выдачей сертификата по требованию. Вне /v1: заголовка версии протокола у Caddy нет;
  // запрос снаружи (через прокси — есть x-forwarded-for или x-forwarded-proto) — не от Caddy.
  app.get<{ Querystring: { domain?: string } }>('/tls/allow', async (req, reply) => {
    if (req.headers['x-forwarded-for'] !== undefined || req.headers['x-forwarded-proto'] !== undefined) return reply.code(404).send();
    const domain = String(req.query.domain ?? '').toLowerCase();
    return (await svc.allowedTlsNames()).has(domain) ? reply.code(200).send('ok') : reply.code(404).send();
  });

  const tokenOf = (req: FastifyRequest): string | undefined => {
    const t = req.headers[SETUP_TOKEN_HEADER];
    return typeof t === 'string' ? t : undefined;
  };

  const checkSetupLimit = (req: FastifyRequest, reply: FastifyReply): string => {
    const key = `setup|${req.ip}`;
    const wait = ctx.limiter.check(key);
    if (wait > 0) {
      reply.header('retry-after', String(Math.ceil(wait / 1000)));
      throw new AppError(429, 'too-many-attempts', `retry in ${Math.ceil(wait / 1000)} s`);
    }
    return key;
  };

  /** После настройки мастера нет вовсе; до неё — только с секретом из терминала (под ограничителем перебора). */
  const guard = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (await svc.isConfigured()) throw new AppError(404, 'not-found');
    const key = checkSetupLimit(req, reply);
    if (!(await svc.tokenValid(tokenOf(req)))) {
      ctx.limiter.fail(key);
      throw new AppError(401, 'setup-token', 'setup token required');
    }
    ctx.limiter.ok(key);
  };

  app.get('/v1/setup/status', async (req, reply) => {
    if (await svc.isConfigured()) throw new AppError(404, 'not-found');
    const t = tokenOf(req);
    if (!t) return { configured: false } satisfies SetupStatusPublic;
    const key = checkSetupLimit(req, reply);
    if (!(await svc.tokenValid(t))) {
      ctx.limiter.fail(key);
      return { configured: false } satisfies SetupStatusPublic;
    }
    ctx.limiter.ok(key);
    return svc.status(requestInfo(req));
  });

  app.post('/v1/setup/domain', { preHandler: guard }, async (req) => {
    const res = await svc.saveDomains(SetupDomainReqSchema.parse(req.body));
    if (res.restart) ctx.requestRestart();
    return res;
  });

  app.post('/v1/setup/certificate', { preHandler: guard }, async () => svc.certificates());

  app.post('/v1/setup/password', { preHandler: guard }, async (req) => {
    const info = requestInfo(req);
    const { domain } = await svc.settings();
    if (!svc.isSecure(info, domain)) throw new AppError(403, 'https-required', 'open the https link to set the password');
    const { password } = SetupPasswordReqSchema.parse(req.body);
    const { userId } = await svc.createAdmin(password);
    return createSession(ctx, userId);
  });
};
