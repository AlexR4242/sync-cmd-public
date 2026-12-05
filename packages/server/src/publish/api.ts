import { CreatePublicationReqSchema, PatchPublicationReqSchema } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { requireSessionOrDevice, type AppContext } from '../app.js';
import { recordAudit } from '../audit.js';

/** REST публикаций (спека публикации 6.3): устройство этого хранилища или сессия панели. */
export const publishApiRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const reader = requireSessionOrDevice(ctx, 'read');
  const writer = requireSessionOrDevice(ctx, 'write');
  const svc = ctx.publish;
  const actorOf = (req: { user?: { id: string; login: string }; device?: { id: string } }) => (req.user ? req.user.login : `device:${req.device?.id ?? 'unknown'}`);

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/publications', { preHandler: reader }, async (req) => svc.list(req.params.v));

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/publications', { preHandler: writer }, async (req, reply) => {
    const { pub, created } = await svc.create(req.params.v, CreatePublicationReqSchema.parse(req.body));
    if (created) {
      await recordAudit(ctx.db, ctx.now(), { event: 'publish_created', actor: actorOf(req), ip: req.ip, vaultId: req.params.v, detail: pub.path });
    }
    reply.code(created ? 201 : 200);
    return svc.describe(pub);
  });

  app.patch<{ Params: { v: string; id: string } }>('/v1/vaults/:v/publications/:id', { preHandler: writer }, async (req) => {
    const patch = PatchPublicationReqSchema.parse(req.body);
    const updated = await svc.patch(req.params.v, req.params.id, patch);
    if ('rotate' in patch) {
      await recordAudit(ctx.db, ctx.now(), { event: 'publish_rotated', actor: actorOf(req), ip: req.ip, vaultId: req.params.v, detail: updated.path });
    }
    return svc.describe(updated);
  });

  app.delete<{ Params: { v: string; id: string } }>('/v1/vaults/:v/publications/:id', { preHandler: writer }, async (req, reply) => {
    const existing = await ctx.db
      .selectFrom('publications')
      .select('path')
      .where('vault_id', '=', req.params.v)
      .where('id', '=', req.params.id)
      .executeTakeFirst();
    await svc.remove(req.params.v, req.params.id);
    if (existing) {
      await recordAudit(ctx.db, ctx.now(), { event: 'publish_deleted', actor: actorOf(req), ip: req.ip, vaultId: req.params.v, detail: existing.path });
    }
    reply.code(204);
    return null;
  });
};
