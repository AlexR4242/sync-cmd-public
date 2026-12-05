/**
 * Настройка сервера из терминала — для install.sh и sync-cmd (спека публичного релиза 6.3). Запуск внутри контейнера:
 *   docker compose exec -T server node_modules/.bin/tsx packages/server/src/tools/setup.ts status
 *   echo 'пароль' | docker compose exec -T server node_modules/.bin/tsx packages/server/src/tools/setup.ts password
 */
import { join } from 'node:path';
import { loadConfig, parsePublishDomain } from '../config.js';
import { migrate } from '../db/migrations.js';
import { openDb } from '../db/open.js';
import { tlsProbe } from '../setup/cert.js';
import { runSetupCli } from '../setup/cli.js';
import { defaultLookup } from '../setup/dns.js';
import { SetupService } from '../setup/service.js';
import { readSetup } from '../setup/settings.js';

async function main(): Promise<number> {
  const config = loadConfig();
  const db = openDb(join(config.dataDir, 'db.sqlite'));
  try {
    await migrate(db);
    // Сервер работает с адресом публикации, который был в базе при его старте, — тот же, что сейчас в базе.
    const running = config.publish?.host ?? parsePublishDomain((await readSetup(db)).publishDomain ?? undefined)?.host ?? null;
    const svc = new SetupService({ db, config, lookup: defaultLookup(), probe: tlsProbe, runningPublishHost: running, now: () => Date.now() });
    const readStdin = async (): Promise<string> => {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    };
    return await runSetupCli(
      process.argv.slice(2),
      { svc, db },
      { out: (line) => process.stdout.write(`${line}\n`), err: (line) => process.stderr.write(`${line}\n`), readStdin },
    );
  } finally {
    await db.destroy();
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    // Сюда доходят только сбои до разбора команды (конфигурация, база): коротко и по-русски, в stderr.
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`Не удалось выполнить команду: ${msg}\n`);
    if (process.env.LOG_LEVEL === 'debug' && e instanceof Error && e.stack) process.stderr.write(`${e.stack}\n`);
    process.exit(1);
  },
);
