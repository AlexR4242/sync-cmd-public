import { isTextPath, pathKey, validatePath, type CommitOp, type CommitResultErr, type CommitResultOk, type EntryState } from '@sync-cmd/protocol';
import type { Kysely, Transaction } from 'kysely';
import type { EntriesTable, Schema } from './db/schema.js';
import { followRenames } from './publish/renames.js';

export interface CommitArgs {
  vaultId: string;
  deviceId: string;
  ops: CommitOp[];
  now: number;
  level: 'ok' | 'warn' | 'stop';
  /** E2EE: path_key и text приходят от клиента — по зашифрованному проводу сервер их вычислить не может */
  e2ee: boolean;
}

export interface CommitOutcome {
  ok: boolean;
  headSeq: number;
  results: (CommitResultOk | CommitResultErr)[];
}

export function toEntryState(row: EntriesTable): EntryState {
  return {
    path: row.path, kind: row.kind as EntryState['kind'], hash: row.hash, size: row.size, mtime: row.mtime,
    deleted: row.deleted === 1, seq: row.seq, deviceId: row.device_id, ts: row.ts,
  };
}

/**
 * Одна транзакция на батч. Каждая операция проверяется независимо: конфликт по
 * одному пути не отменяет остальные. Порядок seq — порядок успешных операций.
 */
export async function applyCommit(db: Kysely<Schema>, args: CommitArgs): Promise<CommitOutcome> {
  return db.transaction().execute(async (trx) => {
    const vault = await trx.selectFrom('vaults').select('head_seq').where('id', '=', args.vaultId).executeTakeFirstOrThrow();
    let head = vault.head_seq;
    const results: (CommitResultOk | CommitResultErr)[] = [];

    for (const op of args.ops) {
      const r = await applyOne(trx, args, op, () => ++head);
      results.push(r);
    }

    await trx.updateTable('vaults').set({ head_seq: head }).where('id', '=', args.vaultId).execute();
    // Публикация идёт за переименованием своей заметки или папки — в той же транзакции.
    await followRenames(trx, args.vaultId, args.ops.filter((_op, i) => 'seq' in results[i]!), args.now);
    return { ok: results.every((r) => 'seq' in r), headSeq: head, results };
  });
}

async function applyOne(
  trx: Transaction<Schema>,
  args: CommitArgs,
  op: CommitOp,
  nextSeq: () => number,
): Promise<CommitResultOk | CommitResultErr> {
  const { vaultId, deviceId, now, e2ee } = args;
  const err = (status: CommitResultErr['status'], server: EntriesTable | undefined): CommitResultErr => ({ path: op.path, status, server: server ? toEntryState(server) : null });

  if (validatePath(op.path) !== null) return err('bad-path', undefined);
  if (op.op === 'rename' && validatePath(op.fromPath) !== null) return err('bad-path', undefined);
  if (e2ee && op.op !== 'delete' && !op.pathKey) return err('bad-path', undefined);

  const cur = await trx.selectFrom('entries').selectAll().where('vault_id', '=', vaultId).where('path', '=', op.path).executeTakeFirst();

  if (op.op === 'delete') {
    if (!cur || cur.deleted === 1 || cur.seq !== op.prevSeq) return err('conflict', cur);
    const seq = nextSeq();
    await trx.updateTable('entries').set({ deleted: 1, seq, device_id: deviceId, ts: now }).where('vault_id', '=', vaultId).where('path', '=', op.path).execute();
    await trx.insertInto('oplog').values({ vault_id: vaultId, seq, op: 'delete', path: op.path, from_path: null, kind: cur.kind, hash: cur.hash, size: cur.size, mtime: cur.mtime, prev_seq: op.prevSeq, device_id: deviceId, ts: now, text: cur.text }).execute();
    return { path: op.path, seq };
  }

  // put / rename
  const text = op.text ?? (e2ee ? false : isTextPath(op.path));
  if (op.kind === 'file') {
    if (args.level === 'stop' && !text) return err('quota', cur);
    const blob = await trx.selectFrom('blobs').select('hash').where('vault_id', '=', vaultId).where('hash', '=', op.hash!).executeTakeFirst();
    if (!blob) return err('missing-blob', cur);
  }

  const key = e2ee ? op.pathKey! : pathKey(op.path);
  let from: EntriesTable | undefined;
  if (op.op === 'rename') {
    from = await trx.selectFrom('entries').selectAll().where('vault_id', '=', vaultId).where('path', '=', op.fromPath).executeTakeFirst();
    if (!from || from.deleted === 1 || from.seq !== op.prevSeq) return err('conflict', from);
    if (from.path_key !== key && cur && cur.deleted === 0) return err('conflict', cur);
  } else {
    const liveCur = cur && cur.deleted === 0 ? cur : undefined;
    const okPrev = liveCur ? liveCur.seq === op.prevSeq : op.prevSeq === null || op.prevSeq === cur?.seq;
    if (!okPrev) return err('conflict', cur);
  }

  // Коллизия регистра: другой живой путь с тем же path_key (кроме переименования самого себя).
  const collider = await trx.selectFrom('entries').selectAll().where('vault_id', '=', vaultId).where('path_key', '=', key).where('path', '!=', op.path).executeTakeFirst();
  if (collider && collider.deleted === 0 && !(op.op === 'rename' && collider.path === op.fromPath)) return err('collision', collider);

  const seq = nextSeq();
  const row: EntriesTable = { vault_id: vaultId, path: op.path, path_key: key, kind: op.kind, hash: op.hash, size: op.size, mtime: op.mtime, deleted: 0, seq, device_id: deviceId, ts: now, text: text ? 1 : 0 };

  if (op.op === 'rename' && from) {
    if (from.path_key === key) {
      // Только регистр: строка одна, меняем path на месте.
      await trx.updateTable('entries').set({ path: op.path, kind: op.kind, hash: op.hash, size: op.size, mtime: op.mtime, seq, device_id: deviceId, ts: now, text: text ? 1 : 0 }).where('vault_id', '=', vaultId).where('path', '=', op.fromPath).execute();
    } else {
      await trx.updateTable('entries').set({ deleted: 1, seq, device_id: deviceId, ts: now }).where('vault_id', '=', vaultId).where('path', '=', op.fromPath).execute();
      if (collider && collider.deleted === 1) await trx.deleteFrom('entries').where('vault_id', '=', vaultId).where('path', '=', collider.path).execute();
      await upsertEntry(trx, row);
    }
  } else {
    if (collider && collider.deleted === 1) await trx.deleteFrom('entries').where('vault_id', '=', vaultId).where('path', '=', collider.path).execute();
    await upsertEntry(trx, row);
  }
  // refcount = число строк oplog, ссылающихся на блоб: история держит его живым, освобождает только GC.
  if (op.hash) await acquireBlob(trx, vaultId, op.hash, now);

  await trx.insertInto('oplog').values({
    vault_id: vaultId, seq, op: op.op, path: op.path, from_path: op.op === 'rename' ? op.fromPath : null,
    kind: op.kind, hash: op.hash, size: op.size, mtime: op.mtime, prev_seq: op.prevSeq, device_id: deviceId, ts: now, text: text ? 1 : 0,
  }).execute();
  return { path: op.path, seq };
}

async function upsertEntry(trx: Transaction<Schema>, row: EntriesTable): Promise<void> {
  await trx
    .insertInto('entries')
    .values(row)
    .onConflict((oc) => oc.columns(['vault_id', 'path']).doUpdateSet({
      path_key: row.path_key, kind: row.kind, hash: row.hash, size: row.size, mtime: row.mtime, deleted: 0, seq: row.seq, device_id: row.device_id, ts: row.ts, text: row.text,
    }))
    .execute();
}

async function acquireBlob(trx: Transaction<Schema>, vaultId: string, hash: string, now: number): Promise<void> {
  await trx.updateTable('blobs').set((eb) => ({ refcount: eb('refcount', '+', 1), last_ref_at: now })).where('vault_id', '=', vaultId).where('hash', '=', hash).execute();
}
