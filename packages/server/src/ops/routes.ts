import { OpsConfigUpdateSchema } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import type { AppContext } from '../app.js';
import { recordAudit } from '../audit.js';
import { AppError } from '../auth.js';
import { requireAdmin } from '../rbac.js';
import { sendOpsAlert } from './alerts.js';
import { runBackupOnce } from './backup.js';
import { mergeOpsConfig, readOpsConfig, toPublicOpsConfig, updateOpsConfig } from './config.js';

export const opsRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const admin = requireAdmin(ctx);

  app.get('/v1/ops/config', { preHandler: admin }, async () => {
    return toPublicOpsConfig(await readOpsConfig(ctx.db));
  });

  app.put('/v1/ops/config', { preHandler: admin }, async (req) => {
    const patch = OpsConfigUpdateSchema.parse(req.body);
    if (patch.telegramBot?.vaultId) {
      const vault = await ctx.db
        .selectFrom('vaults')
        .select(['id', 'e2ee'])
        .where('id', '=', patch.telegramBot.vaultId)
        .executeTakeFirst();
      if (!vault) throw new AppError(404, 'not-found', 'telegramBot target vault not found');
      if (vault.e2ee === 1) throw new AppError(409, 'e2ee', 'telegram bot cannot target an E2EE vault');
    }

    const next = await updateOpsConfig(ctx.db, async (cur) => {
      const merged = mergeOpsConfig(cur, patch);
      if (merged.telegramBot.vaultId && merged.telegramBot.vaultId !== patch.telegramBot?.vaultId) {
        const vault = await ctx.db
          .selectFrom('vaults')
          .select(['id', 'e2ee'])
          .where('id', '=', merged.telegramBot.vaultId)
          .executeTakeFirst();
        if (!vault) throw new AppError(404, 'not-found', 'telegramBot target vault not found');
        if (vault.e2ee === 1) throw new AppError(409, 'e2ee', 'telegram bot cannot target an E2EE vault');
      }
      return merged;
    });
    ctx.onOpsReload?.();
    await recordAudit(ctx.db, ctx.now(), {
      event: 'ops_config_updated',
      actor: req.user!.login,
      ip: req.ip,
      detail: `backup=${next.backup.enabled}, s3=${next.s3.enabled}, alerts=${next.alerts.enabled}, tg=${next.telegramBot.enabled}`,
    });
    return toPublicOpsConfig(next);
  });

  app.post('/v1/ops/backup/run', { preHandler: admin }, async () => {
    return runBackupOnce({
      db: ctx.db,
      dataDir: ctx.config.dataDir,
      now: ctx.now,
      fetchFn: ctx.opsFetch,
    });
  });

  app.post('/v1/ops/alerts/test', { preHandler: admin }, async () => {
    const cfg = await readOpsConfig(ctx.db);
    if (!cfg.alerts.enabled) {
      return { ok: false, results: [] };
    }
    const results = await sendOpsAlert(
      cfg.alerts,
      {
        title: 'Sync.CMD Test Alert',
        body: 'Test notification from Sync.CMD admin panel.',
        level: 'info',
        ts: ctx.now(),
      },
      ctx.opsFetch,
    );
    return { ok: results.length > 0 && results.every((r) => r.ok), results };
  });
};
