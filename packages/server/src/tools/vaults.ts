/**
 * Обслуживание хранилищ прямо на сервере, без пароля панели (у кого есть доступ к серверу —
 * у того и так есть всё). Запуск внутри контейнера:
 *   docker compose exec server node_modules/.bin/tsx packages/server/src/tools/vaults.ts list
 *   docker compose exec server node_modules/.bin/tsx packages/server/src/tools/vaults.ts rm <id> [<id>…]
 */
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { migrate } from '../db/migrations.js';
import { openDb } from '../db/open.js';
import { deleteVault, purgePaths } from '../routes/vaults.js';
import { FsChunkStore } from '../storage/fsChunkStore.js';

const fmt = (n: number): string => (n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} КБ` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} МБ` : `${(n / 1024 ** 3).toFixed(2)} ГБ`);

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const config = loadConfig();
  const db = openDb(join(config.dataDir, 'db.sqlite'));
  await migrate(db);
  const store = new FsChunkStore(config.dataDir);

  if (cmd === 'list') {
    const rows = await db
      .selectFrom('vaults')
      .select(['id', 'name', 'e2ee', 'head_seq', 'created_at'])
      .select((eb) => eb.selectFrom('entries').select(eb.fn.countAll<number>().as('n')).whereRef('entries.vault_id', '=', 'vaults.id').where('entries.deleted', '=', 0).as('files'))
      .select((eb) => eb.selectFrom('blobs').select((b) => b.fn.sum<number>('blobs.size').as('s')).whereRef('blobs.vault_id', '=', 'vaults.id').as('bytes'))
      .orderBy('created_at')
      .execute();
    for (const r of rows) {
      const when = new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' ');
      const devs = await db.selectFrom('devices').select('name').where('vault_id', '=', r.id).where('revoked_at', 'is', null).execute();
      console.log(`${r.id}  ${when} UTC  файлов: ${String(r.files ?? 0).padStart(4)}  ${fmt(Number(r.bytes ?? 0)).padStart(9)}  ${r.e2ee ? 'E2EE ' : '     '} ${r.name}${devs.length ? `  [${devs.map((d) => d.name).join(', ')}]` : '  [без устройств]'}`);
    }
  } else if (cmd === 'rm' && args.length > 0) {
    for (const id of args) {
      const v = await db.selectFrom('vaults').select(['id', 'name']).where('id', '=', id).executeTakeFirst();
      if (!v) { console.log(`${id} — не найдено, пропускаю`); continue; }
      const res = await deleteVault(db, store, id);
      console.log(`удалено «${v.name}» (${id}): кусков ${res.deletedChunks}, освобождено ${fmt(res.freedBytes)}`);
    }
  } else if (cmd === 'files' && args[0]) {
    const rows = await db.selectFrom('entries').select(['path', 'size', 'ts']).where('vault_id', '=', args[0]).where('deleted', '=', 0).orderBy('seq', 'desc').limit(Number(args[1] ?? 15)).execute();
    for (const r of rows) console.log(new Date(r.ts).toISOString().slice(11, 19), String(r.size).padStart(9), r.path);
  } else if (cmd === 'purge' && args.length === 2) {
    const res = await purgePaths(db, store, args[0]!, args[1]!);
    console.log(`вычищено путей: ${res.paths}, кусков: ${res.deletedChunks}, освобождено ${fmt(res.freedBytes)}`);
  } else {
    console.log('использование: vaults.ts list | vaults.ts files <id> [N] | vaults.ts purge <id> <префикс пути> | vaults.ts rm <id> [<id>…]');
    process.exitCode = 2;
  }
  await db.destroy();
}

await main();
