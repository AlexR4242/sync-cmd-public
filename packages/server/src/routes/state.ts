import type { ChangesRes, HistoryRes, OplogEntry, SnapshotRes } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireSessionOrDevice, type AppContext } from '../app.js';
import { AppError } from '../auth.js';
import { toEntryState } from '../commit.js';
import type { OplogTable } from '../db/schema.js';

const ChangesQuery = z.object({
  since: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});
const SnapshotQuery = z.object({
  headSeq: z.coerce.number().int().nonnegative().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});
const HistoryQuery = z.object({ path: z.string().min(1), limit: z.coerce.number().int().min(1).max(1000).default(100) });

export function toOplog(r: OplogTable): OplogEntry {
  return {
    seq: r.seq, op: r.op as OplogEntry['op'], path: r.path, fromPath: r.from_path, kind: r.kind as OplogEntry['kind'],
    hash: r.hash, size: r.size, mtime: r.mtime, prevSeq: r.prev_seq, deviceId: r.device_id, ts: r.ts,
  };
}

export const stateRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const device = requireSessionOrDevice(ctx);

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/changes', { preHandler: device }, async (req) => {
    const q = ChangesQuery.parse(req.query);
    const v = req.params.v;
    const vault = await ctx.db.selectFrom('vaults').select(['head_seq', 'history_floor']).where('id', '=', v).executeTakeFirstOrThrow();
    // GC удалил пути из истории целиком (корзина): клиент, отставший ниже пола, не узнал бы об удалениях.
    if (q.since < vault.history_floor) throw new AppError(410, 'history-gone', 'history before since was pruned; full resync required');
    // since — то, что устройство уже применило: это и есть его курсор для панели (коммиты двигают его отдельно).
    if (req.device!.id !== 'panel' && q.since > 0) {
      await ctx.db.updateTable('devices').set((eb) => ({ last_seq: eb.fn('max', ['last_seq', eb.val(q.since)]) })).where('id', '=', req.device!.id).execute();
    }
    const rows = await ctx.db.selectFrom('oplog').selectAll().where('vault_id', '=', v).where('seq', '>', q.since).orderBy('seq').limit(q.limit + 1).execute();
    const more = rows.length > q.limit;
    const res: ChangesRes = { ops: rows.slice(0, q.limit).map(toOplog), headSeq: vault.head_seq, more };
    return res;
  });

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/snapshot', { preHandler: device }, async (req) => {
    const q = SnapshotQuery.parse(req.query);
    const v = req.params.v;
    const headSeq = q.headSeq ?? (await ctx.db.selectFrom('vaults').select('head_seq').where('id', '=', v).executeTakeFirstOrThrow()).head_seq;
    let query = ctx.db.selectFrom('entries').selectAll().where('vault_id', '=', v).where('deleted', '=', 0).where('seq', '<=', headSeq).orderBy('path').limit(q.limit + 1);
    if (q.cursor !== undefined) query = query.where('path', '>', q.cursor);
    const rows = await query.execute();
    const page = rows.slice(0, q.limit);
    const res: SnapshotRes = { entries: page.map(toEntryState), headSeq, cursor: rows.length > q.limit ? page[page.length - 1]!.path : null };
    return res;
  });

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/history', { preHandler: device }, async (req) => {
    const q = HistoryQuery.parse(req.query);
    const rows = await ctx.db.selectFrom('oplog').selectAll().where('vault_id', '=', req.params.v).where('path', '=', q.path).orderBy('seq', 'desc').limit(q.limit).execute();
    const res: HistoryRes = { versions: rows.map(toOplog) };
    return res;
  });
};
