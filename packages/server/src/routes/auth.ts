import { LoginReqSchema, PasswordChangeReqSchema, type LoginRes, type MeRes } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { requireSession, type AppContext } from '../app.js';
import { recordAudit } from '../audit.js';
import { AppError, bearer, hashPassword, newToken, tokenHash, verifyPassword } from '../auth.js';

const SESSION_TTL = 7 * 24 * 3600 * 1000;

/** Сессия панели: вход по паролю и окончание мастера установки. */
export async function createSession(ctx: AppContext, userId: string): Promise<LoginRes> {
  const token = newToken();
  const expiresAt = ctx.now() + SESSION_TTL;
  await ctx.db.insertInto('sessions').values({ token_hash: tokenHash(token), user_id: userId, expires_at: expiresAt }).execute();
  return { sessionToken: token, expiresAt };
}

export const authRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  app.post('/v1/auth/login', async (req, reply) => {
    const body = LoginReqSchema.parse(req.body);
    const key = `login|${req.ip}|${body.login}`;
    const wait = ctx.limiter.check(key);
    if (wait > 0) {
      reply.header('retry-after', String(Math.ceil(wait / 1000)));
      throw new AppError(429, 'too-many-attempts', `retry in ${Math.ceil(wait / 1000)} s`);
    }
    const user = await ctx.db.selectFrom('users').select(['id', 'password_hash']).where('login', '=', body.login).executeTakeFirst();
    if (!user || !(await verifyPassword(user.password_hash, body.password))) {
      ctx.limiter.fail(key);
      await recordAudit(ctx.db, ctx.now(), { event: 'login_fail', actor: body.login, ip: req.ip });
      throw new AppError(401, 'unauthorized', 'wrong login or password');
    }
    ctx.limiter.ok(key);
    await recordAudit(ctx.db, ctx.now(), { event: 'login_ok', actor: body.login, ip: req.ip });
    return createSession(ctx, user.id);
  });

  /** Смена пароля по текущему паролю (без сессии — как логин, с тем же ограничителем перебора). Все сессии закрываются. */
  app.post('/v1/auth/password', async (req, reply) => {
    const body = PasswordChangeReqSchema.parse(req.body);
    const key = `login|${req.ip}|${body.login}`;
    const wait = ctx.limiter.check(key);
    if (wait > 0) {
      reply.header('retry-after', String(Math.ceil(wait / 1000)));
      throw new AppError(429, 'too-many-attempts', `retry in ${Math.ceil(wait / 1000)} s`);
    }
    const user = await ctx.db.selectFrom('users').select(['id', 'password_hash']).where('login', '=', body.login).executeTakeFirst();
    if (!user || !(await verifyPassword(user.password_hash, body.current))) {
      ctx.limiter.fail(key);
      await recordAudit(ctx.db, ctx.now(), { event: 'login_fail', actor: body.login, ip: req.ip, detail: 'password_change' });
      throw new AppError(401, 'unauthorized', 'wrong login or password');
    }
    ctx.limiter.ok(key);
    await ctx.db.updateTable('users').set({ password_hash: await hashPassword(body.next) }).where('id', '=', user.id).execute();
    await ctx.db.deleteFrom('sessions').where('user_id', '=', user.id).execute();
    await recordAudit(ctx.db, ctx.now(), { event: 'password_change', actor: body.login, ip: req.ip });
    reply.code(204);
    return null;
  });

  app.get('/v1/auth/me', { preHandler: requireSession(ctx) }, async (req): Promise<MeRes> => ({
    id: req.user!.id,
    login: req.user!.login,
    isAdmin: req.user!.isAdmin,
  }));

  /** Завершить текущую сессию (используется и при одноразовом входе из плагина). */
  app.post('/v1/auth/logout', { preHandler: requireSession(ctx) }, async (req, reply) => {
    const token = bearer(req.headers.authorization);
    if (token) await ctx.db.deleteFrom('sessions').where('token_hash', '=', tokenHash(token)).execute();
    reply.code(204);
    return null;
  });

  /** Завершить все открытые сессии панели (включая текущую). */
  app.post('/v1/auth/logout-all', { preHandler: requireSession(ctx) }, async (req, reply) => {
    await ctx.db.deleteFrom('sessions').where('user_id', '=', req.user!.id).execute();
    await recordAudit(ctx.db, ctx.now(), { event: 'logout_all', actor: req.user!.login, ip: req.ip });
    reply.code(204);
    return null;
  });
};
