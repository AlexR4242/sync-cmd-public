import { VaultPatchReqSchema, type EntriesRes, type UsageRes } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireSession, requireSessionOrDevice, type AppContext } from '../app.js';
import { listAudit } from '../audit.js';
import { toEntryState } from '../commit.js';
import { assertVaultRole, requireAdmin } from '../rbac.js';
import { loadVault } from './vaults.js';

const EntriesQuery = z.object({
  prefix: z.string().default(''),
  deleted: z.coerce.number().int().min(0).max(1).default(0),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

const AuditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Эндпоинты панели и CLI: список путей, раскладка занятого места, настройки vault. */
export const panelRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const reader = requireSessionOrDevice(ctx);
  const session = requireSession(ctx);

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/entries', { preHandler: reader }, async (req) => {
    const q = EntriesQuery.parse(req.query);
    let query = ctx.db.selectFrom('entries').selectAll().where('vault_id', '=', req.params.v).where('deleted', '=', q.deleted).orderBy('path').limit(q.limit + 1);
    // Корзина — то, что пользователь удалил: tombstone от переименования (та же seq, что у rename) не показываем.
    if (q.deleted === 1) {
      query = query.where((eb) => eb.not(eb.exists(
        eb.selectFrom('oplog').select('oplog.seq').whereRef('oplog.vault_id', '=', 'entries.vault_id').whereRef('oplog.seq', '=', 'entries.seq').where('oplog.op', '=', 'rename').whereRef('oplog.from_path', '=', 'entries.path'),
      )));
    }
    if (q.prefix) query = query.where('path', 'like', `${q.prefix.replace(/[%_\\]/g, '\\$&')}%`);
    if (q.cursor !== undefined) query = query.where('path', '>', q.cursor);
    const rows = await query.execute();
    const page = rows.slice(0, q.limit);
    const res: EntriesRes = { entries: page.map(toEntryState), cursor: rows.length > q.limit ? page[page.length - 1]!.path : null };
    return res;
  });

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/usage', { preHandler: reader }, async (req) => {
    const v = req.params.v;
    const blobs = new Map((await ctx.db.selectFrom('blobs').select(['hash', 'size']).where('vault_id', '=', v).execute()).map((b) => [b.hash, b.size]));
    const entries = await ctx.db.selectFrom('entries').select(['path', 'hash', 'deleted']).where('vault_id', '=', v).execute();
    const live = new Set<string>();
    const trashPaths = new Set<string>();
    for (const e of entries) {
      if (e.deleted === 0 && e.hash) live.add(e.hash);
      if (e.deleted === 1) trashPaths.add(e.path);
    }
    const trash = new Set<string>();
    const textHist = new Set<string>();
    const binHist = new Set<string>();
    const ops = await ctx.db.selectFrom('oplog').select(['path', 'hash', 'text', 'op']).where('vault_id', '=', v).where('op', '!=', 'delete').execute();
    for (const o of ops) {
      if (!o.hash || live.has(o.hash)) continue;
      if (trashPaths.has(o.path)) trash.add(o.hash);
      else if (o.text === 1) textHist.add(o.hash);
      else binHist.add(o.hash);
    }
    for (const h of trash) { textHist.delete(h); binHist.delete(h); }
    const sum = (set: Set<string>): number => [...set].reduce((n, h) => n + (blobs.get(h) ?? 0), 0);
    const chunks = await ctx.db.selectFrom('chunks').select((eb) => eb.fn.coalesce(eb.fn.sum<number>('size'), eb.lit(0)).as('total')).where('vault_id', '=', v).executeTakeFirst();
    const res: UsageRes = { latestBytes: sum(live), textHistoryBytes: sum(textHist), binaryHistoryBytes: sum(binHist), trashBytes: sum(trash), chunksBytes: Number(chunks?.total ?? 0) };
    return res;
  });

  app.patch<{ Params: { v: string } }>('/v1/vaults/:v', { preHandler: session }, async (req) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const body = VaultPatchReqSchema.parse(req.body);
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.retention) {
      patch.retention_text_days = body.retention.textDays;
      patch.retention_binary_versions = body.retention.binaryVersions;
      patch.retention_binary_days = body.retention.binaryDays;
      patch.retention_trash_days = body.retention.trashDays;
    }
    if (Object.keys(patch).length > 0) await ctx.db.updateTable('vaults').set(patch).where('id', '=', req.params.v).execute();
    return loadVault(ctx.db, req.params.v);
  });

  app.get('/v1/audit', { preHandler: requireAdmin(ctx) }, async (req) => {
    const q = AuditQuery.parse(req.query);
    return { entries: await listAudit(ctx.db, q.limit) };
  });
};
