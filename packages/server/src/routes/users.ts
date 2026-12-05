import { randomUUID } from 'node:crypto';
import {
  CreateUserReqSchema,
  UpsertMemberReqSchema,
  type UserInfo,
  type VaultMember,
  type VaultRole,
} from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { requireSession, type AppContext } from '../app.js';
import { recordAudit } from '../audit.js';
import { AppError, hashPassword } from '../auth.js';
import { assertVaultRole, requireAdmin } from '../rbac.js';

export const userRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const admin = requireAdmin(ctx);
  const session = requireSession(ctx);

  // --- пользователи сервера (только админ) ----------------------------------------------

  app.get('/v1/users', { preHandler: admin }, async () => {
    const rows = await ctx.db
      .selectFrom('users')
      .select(['id', 'login', 'is_admin', 'created_at'])
      .orderBy('created_at')
      .execute();
    return rows.map((u): UserInfo => ({
      id: u.id,
      login: u.login,
      isAdmin: u.is_admin === 1,
      createdAt: u.created_at,
    }));
  });

  app.post('/v1/users', { preHandler: admin }, async (req, reply) => {
    const body = CreateUserReqSchema.parse(req.body);
    const exists = await ctx.db.selectFrom('users').select('id').where('login', '=', body.login).executeTakeFirst();
    if (exists) throw new AppError(409, 'exists', 'user login already exists');
    const row = {
      id: randomUUID(),
      login: body.login,
      password_hash: await hashPassword(body.password),
      is_admin: body.isAdmin ? 1 : 0,
      created_at: ctx.now(),
    };
    await ctx.db.insertInto('users').values(row).execute();
    await recordAudit(ctx.db, ctx.now(), {
      event: 'user_created',
      actor: req.user!.login,
      ip: req.ip,
      detail: `${row.login} (admin=${row.is_admin})`,
    });
    reply.code(201);
    const res: UserInfo = { id: row.id, login: row.login, isAdmin: row.is_admin === 1, createdAt: row.created_at };
    return res;
  });

  app.delete<{ Params: { id: string } }>('/v1/users/:id', { preHandler: admin }, async (req, reply) => {
    if (req.params.id === req.user!.id) throw new AppError(400, 'bad-request', 'cannot delete active admin');
    const target = await ctx.db.selectFrom('users').select(['id', 'login']).where('id', '=', req.params.id).executeTakeFirst();
    if (!target) throw new AppError(404, 'not-found', 'user not found');
    const owned = await ctx.db.selectFrom('vaults').select('id').where('user_id', '=', target.id).executeTakeFirst();
    if (owned) throw new AppError(409, 'conflict', 'user still owns vaults');

    const devs = await ctx.db.selectFrom('devices').select('id').where('user_id', '=', target.id).where('revoked_at', 'is', null).execute();
    await ctx.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('pairing_codes').where('user_id', '=', target.id).where('used_at', 'is', null).execute();
      await trx.updateTable('devices').set({ revoked_at: ctx.now() }).where('user_id', '=', target.id).execute();
      await trx.deleteFrom('vault_members').where('user_id', '=', target.id).execute();
      await trx.deleteFrom('sessions').where('user_id', '=', target.id).execute();
      await trx.deleteFrom('users').where('id', '=', target.id).execute();
    });
    for (const d of devs) {
      ctx.live.leaveAll(d.id);
      ctx.sockets.kickDevice(d.id);
    }
    await recordAudit(ctx.db, ctx.now(), { event: 'user_deleted', actor: req.user!.login, ip: req.ip, detail: target.login });
    reply.code(204);
    return null;
  });

  // --- участники общего vault (admin этого vault) ---------------------------------------

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/members', { preHandler: session }, async (req) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const vault = await ctx.db.selectFrom('vaults').select(['user_id', 'created_at']).where('id', '=', req.params.v).executeTakeFirstOrThrow();
    const owner = await ctx.db.selectFrom('users').select(['id', 'login', 'created_at']).where('id', '=', vault.user_id).executeTakeFirstOrThrow();
    const rows = await ctx.db
      .selectFrom('vault_members')
      .innerJoin('users', 'users.id', 'vault_members.user_id')
      .select(['vault_members.user_id', 'users.login', 'vault_members.role', 'vault_members.created_at'])
      .where('vault_members.vault_id', '=', req.params.v)
      .orderBy('vault_members.created_at')
      .execute();

    const list: VaultMember[] = [
      { userId: owner.id, login: owner.login, role: 'admin', isOwner: true, createdAt: vault.created_at },
      ...rows.map((r): VaultMember => ({
        userId: r.user_id,
        login: r.login,
        role: r.role as VaultRole,
        isOwner: false,
        createdAt: r.created_at,
      })),
    ];
    return list;
  });

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/members', { preHandler: session }, async (req) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const body = UpsertMemberReqSchema.parse(req.body);
    const vault = await ctx.db.selectFrom('vaults').select('user_id').where('id', '=', req.params.v).executeTakeFirstOrThrow();
    const target = await ctx.db.selectFrom('users').select(['id', 'login']).where('login', '=', body.login).executeTakeFirst();
    if (!target) throw new AppError(404, 'not-found', 'user not found');
    if (target.id === vault.user_id) throw new AppError(400, 'bad-request', 'owner already has admin role');

    const now = ctx.now();
    await ctx.db
      .insertInto('vault_members')
      .values({ vault_id: req.params.v, user_id: target.id, role: body.role, created_at: now })
      .onConflict((oc) => oc.columns(['vault_id', 'user_id']).doUpdateSet({ role: body.role }))
      .execute();
    if (body.role === 'read') {
      const devs = await ctx.db
        .selectFrom('devices')
        .select('id')
        .where('vault_id', '=', req.params.v)
        .where('user_id', '=', target.id)
        .where('revoked_at', 'is', null)
        .execute();
      await ctx.db
        .updateTable('pairing_codes')
        .set({ role: 'read' })
        .where('vault_id', '=', req.params.v)
        .where('user_id', '=', target.id)
        .where('used_at', 'is', null)
        .execute();
      await ctx.db
        .updateTable('devices')
        .set({ role: 'read' })
        .where('vault_id', '=', req.params.v)
        .where('user_id', '=', target.id)
        .execute();
      for (const d of devs) {
        ctx.live.leaveAll(d.id);
        ctx.sockets.kickDevice(d.id);
      }
    }
    await recordAudit(ctx.db, now, {
      event: 'member_updated',
      actor: req.user!.login,
      ip: req.ip,
      vaultId: req.params.v,
      detail: `${target.login}:${body.role}`,
    });
    const res: VaultMember = { userId: target.id, login: target.login, role: body.role, isOwner: false, createdAt: now };
    return res;
  });

  app.delete<{ Params: { v: string; userId: string } }>('/v1/vaults/:v/members/:userId', { preHandler: session }, async (req, reply) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const vault = await ctx.db.selectFrom('vaults').select('user_id').where('id', '=', req.params.v).executeTakeFirstOrThrow();
    if (req.params.userId === vault.user_id) throw new AppError(400, 'bad-request', 'cannot remove vault owner');

    const devs = await ctx.db
      .selectFrom('devices')
      .select('id')
      .where('vault_id', '=', req.params.v)
      .where('user_id', '=', req.params.userId)
      .where('revoked_at', 'is', null)
      .execute();
    await ctx.db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('pairing_codes')
        .where('vault_id', '=', req.params.v)
        .where('user_id', '=', req.params.userId)
        .where('used_at', 'is', null)
        .execute();
      await trx.deleteFrom('vault_members').where('vault_id', '=', req.params.v).where('user_id', '=', req.params.userId).execute();
      await trx
        .updateTable('devices')
        .set({ revoked_at: ctx.now() })
        .where('vault_id', '=', req.params.v)
        .where('user_id', '=', req.params.userId)
        .execute();
    });
    for (const d of devs) {
      ctx.live.leaveAll(d.id);
      ctx.sockets.kickDevice(d.id);
    }
    await recordAudit(ctx.db, ctx.now(), {
      event: 'member_removed',
      actor: req.user!.login,
      ip: req.ip,
      vaultId: req.params.v,
      detail: req.params.userId,
    });
    reply.code(204);
    return null;
  });
};
