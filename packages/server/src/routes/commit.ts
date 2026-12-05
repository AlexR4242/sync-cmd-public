import { CommitReqSchema, type CommitRes } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { requireSessionOrDevice, type AppContext } from '../app.js';
import { applyCommit } from '../commit.js';
import { currentLevel } from '../level.js';

export const commitRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  app.post<{ Params: { v: string } }>('/v1/vaults/:v/commit', { preHandler: requireSessionOrDevice(ctx, 'write') }, async (req, reply) => {
    const body = CommitReqSchema.parse(req.body);
    const level = (await currentLevel(ctx)).level;
    const vault = await ctx.db.selectFrom('vaults').select('e2ee').where('id', '=', req.params.v).executeTakeFirstOrThrow();
    const out = await applyCommit(ctx.db, { vaultId: req.params.v, deviceId: req.device!.id, ops: body.ops, now: ctx.now(), level, e2ee: vault.e2ee === 1 });
    if (out.results.some((r) => 'seq' in r)) {
      if (req.device!.id !== 'panel') await ctx.db.updateTable('devices').set({ last_seq: out.headSeq }).where('id', '=', req.device!.id).execute();
      ctx.hub.notify(req.params.v, out.headSeq);
    }
    reply.code(out.ok ? 200 : 409);
    const res: CommitRes = { headSeq: out.headSeq, results: out.results };
    return res;
  });
};
