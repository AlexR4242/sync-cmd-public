import type { StatusRes } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { requireSessionOrDevice, type AppContext } from '../app.js';
import { currentLevel } from '../level.js';
import { usageBytes } from './blobs.js';

export const statusRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  app.get<{ Params: { v: string } }>('/v1/vaults/:v/status', { preHandler: requireSessionOrDevice(ctx) }, async (req) => {
    const [lvl, vaultUsage, v] = await Promise.all([
      currentLevel(ctx),
      usageBytes(ctx.db, req.params.v),
      ctx.db.selectFrom('vaults').select(['retention_text_days', 'retention_binary_versions', 'retention_binary_days', 'retention_trash_days']).where('id', '=', req.params.v).executeTakeFirstOrThrow(),
    ]);
    const res: StatusRes = {
      dataBytes: vaultUsage,
      quotaBytes: ctx.config.maxDataBytes,
      freeDiskBytes: lvl.disk?.free ?? 0,
      level: lvl.level,
      warnings: lvl.warnings,
      retention: { textDays: v.retention_text_days, binaryVersions: v.retention_binary_versions, binaryDays: v.retention_binary_days, trashDays: v.retention_trash_days },
    };
    return res;
  });
};
