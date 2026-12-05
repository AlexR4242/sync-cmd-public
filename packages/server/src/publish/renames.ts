import type { CommitOp } from '@sync-cmd/protocol';
import type { Transaction } from 'kysely';
import type { PublicationsTable, Schema } from '../db/schema.js';

/** Сколько назад смотреть на переименования файлов исчезнувшей папки (коммиты одного переезда бывают разнесены). */
export const FOLDER_MOVE_WINDOW_MS = 10 * 60 * 1000;

const within = (folder: string, path: string): boolean => path === folder || path.startsWith(`${folder}/`);
const rel = (folder: string, path: string): string => (path === folder ? '' : path.slice(folder.length + 1));
/** LIKE здесь только предварительный фильтр: «%» и «_» в именах не экранируются, точная проверка — within(). */
const under = (folder: string): string => `${folder}/%`;

/**
 * Публикация идёт за переименованием (спека публикации 6.4). Заметка — по операции `rename` своего пути.
 * Папка — движок переносит её пофайлово, поэтому переезд узнаётся, когда исчезает последняя запись
 * старой папки: все переименования из неё ведут в одну новую папку, и в новой нет ничего чужого.
 * Автоматический перенос никогда не расширяет публикацию.
 */
export async function followRenames(trx: Transaction<Schema>, vaultId: string, applied: readonly CommitOp[], now: number): Promise<void> {
  if (applied.length === 0) return;
  const pubs = await trx.selectFrom('publications').selectAll().where('vault_id', '=', vaultId).execute();
  for (const pub of pubs) {
    if (pub.kind === 'note') {
      const r = applied.find((op) => op.op === 'rename' && op.fromPath === pub.path);
      if (r) await move(trx, pub, r.path, now);
      continue;
    }
    const touched = applied.some((op) => within(pub.path, op.path) || (op.op === 'rename' && within(pub.path, op.fromPath)));
    if (!touched || (await hasLive(trx, vaultId, pub.path))) continue;
    const target = await folderMoveTarget(trx, vaultId, pub.path, now);
    if (target !== null && !pubs.some((p) => p.kind === 'folder' && p.path === target)) await move(trx, pub, target, now);
  }
}

async function move(trx: Transaction<Schema>, pub: PublicationsTable, path: string, now: number): Promise<void> {
  await trx.updateTable('publications').set({ path, updated_at: now }).where('id', '=', pub.id).execute();
}

async function hasLive(trx: Transaction<Schema>, vaultId: string, folder: string): Promise<boolean> {
  const rows = await trx.selectFrom('entries').select('path').where('vault_id', '=', vaultId).where('deleted', '=', 0)
    .where((eb) => eb.or([eb('path', '=', folder), eb('path', 'like', under(folder))])).execute();
  return rows.some((r) => within(folder, r.path));
}

/** Новая папка для исчезнувшей `from`; null — переезд не распознан однозначно. */
async function folderMoveTarget(trx: Transaction<Schema>, vaultId: string, from: string, now: number): Promise<string | null> {
  const ops = await trx.selectFrom('oplog').select(['op', 'path', 'from_path']).where('vault_id', '=', vaultId).where('ts', '>=', now - FOLDER_MOVE_WINDOW_MS)
    .where((eb) => eb.or([eb('path', '=', from), eb('path', 'like', under(from)), eb('from_path', 'like', under(from))])).execute();
  const left = new Set<string>();
  let target: string | null = null;
  for (const o of ops) {
    if (o.op === 'rename' && o.from_path !== null && within(from, o.from_path)) {
      const r = rel(from, o.from_path);
      left.add(r);
      const q = r === '' ? o.path : o.path.endsWith(`/${r}`) ? o.path.slice(0, o.path.length - r.length - 1) : null;
      if (q === null || (target !== null && target !== q)) return null;
      target = q;
    } else if (o.op === 'delete' && within(from, o.path)) {
      left.add(rel(from, o.path));
    }
  }
  if (target === null || within(from, target) || within(target, from)) return null;
  // Папки внутри новой — те, что были в старой, или те, в которых лежат переехавшие файлы.
  const dirs = new Set<string>(['']);
  for (const r of left) {
    dirs.add(r);
    let d = r;
    while (d.includes('/')) {
      d = d.slice(0, d.lastIndexOf('/'));
      dirs.add(d);
    }
  }
  const live = await trx.selectFrom('entries').select(['path', 'kind']).where('vault_id', '=', vaultId).where('deleted', '=', 0)
    .where((eb) => eb.or([eb('path', '=', target), eb('path', 'like', under(target))])).execute();
  for (const e of live) {
    if (!within(target, e.path)) continue;
    const r = rel(target, e.path);
    if (e.kind === 'dir' ? !dirs.has(r) : !left.has(r)) return null;
  }
  return target;
}
