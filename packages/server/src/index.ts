import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { buildApp, ensureAdmin } from './app.js';
import { pruneHousekeeping } from './audit.js';
import { loadConfig, parsePublishDomain } from './config.js';
import { migrate } from './db/migrations.js';
import { openDb } from './db/open.js';
import { gcOptionsFor, runGc } from './gc.js';
import { EventHub } from './hub.js';
import { computeLevel, freeDiskBytes } from './level.js';
import { BackupScheduler } from './ops/backup.js';
import { TelegramCaptureBot } from './ops/telegramBot.js';
import { usageBytes } from './routes/blobs.js';
import { ensureSetupToken, readSetup } from './setup/settings.js';
import { FsChunkStore } from './storage/fsChunkStore.js';

const GC_INTERVAL = 24 * 3600 * 1000;

async function main(): Promise<void> {
  const config = loadConfig();
  await mkdir(config.dataDir, { recursive: true });
  const db = openDb(join(config.dataDir, 'db.sqlite'));
  await migrate(db);
  await ensureAdmin(db, config);
  // Адрес публикации из мастера установки (спека публичного релиза 5.4): PUBLISH_DOMAIN главнее.
  if (!config.publishFromEnv) config.publish = parsePublishDomain((await readSetup(db)).publishDomain ?? undefined);
  // Пока нет администратора, сервер ждёт мастера: секрет настройки создаётся до первого запроса.
  const token = await ensureSetupToken(db);

  const store = new FsChunkStore(config.dataDir);
  const hub = new EventHub();
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  const backupScheduler = new BackupScheduler({ db, dataDir: config.dataDir, now: () => Date.now() }, 60_000, (e) => app?.log.error(e, 'backup scheduler error'));
  const tgBot = new TelegramCaptureBot({
    db,
    store,
    hub,
    config,
    now: () => Date.now(),
    onLog: (lvl, msg) => app?.log[lvl](msg),
  });
  let stopping = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    app?.log.info({ reason }, 'останавливаю сервер');
    backupScheduler.stop();
    await tgBot.stop().catch(() => {});
    // Под keep-alive соединением от Caddy app.close() может не успеть завершиться — выходим принудительно.
    setTimeout(() => process.exit(0), 5000).unref();
    try {
      await app?.close();
    } finally {
      await db.destroy();
    }
    process.exit(0);
  };
  // Новый адрес публикации включается перезапуском: выходим штатно, Docker (restart: unless-stopped) поднимает сервер снова.
  const requestRestart = (): void => { setTimeout(() => void shutdown('restart'), 500); };
  app = await buildApp({ db, config, store, hub, requestRestart, onOpsReload: () => tgBot.reload() });

  const gcAll = async (): Promise<void> => {
    const usage = await usageBytes(db);
    const { level } = computeLevel(usage, config.maxDataBytes, await freeDiskBytes(config.dataDir));
    const vaults = await db.selectFrom('vaults').select('id').execute();
    for (const { id } of vaults) {
      try {
        const report = await runGc(db, store, id, await gcOptionsFor(db, id, level), Date.now());
        app.log.info({ vault: id, ...report }, 'gc done');
      } catch (e) {
        app.log.error(e, 'gc failed');
      }
    }
    try {
      await pruneHousekeeping(db, Date.now());
    } catch (e) {
      app.log.error(e, 'housekeeping failed');
    }
  };

  await app.listen({ port: config.port, host: '0.0.0.0' });
  backupScheduler.start();
  tgBot.start();
  if (token) app.log.warn({ setupUrl: `http://${config.publicIp ?? '<IP сервера>'}/?setup=${token}` }, 'сервер не настроен: откройте ссылку в браузере или запустите мастер установки');
  setTimeout(() => void gcAll(), 60_000);
  setInterval(() => void gcAll(), GC_INTERVAL);

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
