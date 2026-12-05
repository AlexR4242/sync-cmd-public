import type { Kysely } from 'kysely';
import type { Schema } from './db/schema.js';
import type { ChunkStore } from './storage/chunkStore.js';

export interface GcOptions {
  retentionTextDays: number;
  retentionBinaryVersions: number;
  retentionBinaryDays: number;
  retentionTrashDays: number;
  graceDays: number;
  batch: number;
}

export const DEFAULT_GC: GcOptions = {
  retentionTextDays: 90,
  retentionBinaryVersions: 2,
  retentionBinaryDays: 14,
  retentionTrashDays: 30,
  graceDays: 7,
  batch: 500,
};

export interface GcReport { prunedOplog: number; deletedChunks: number; freedBytes: number }

const DAY = 24 * 3600 * 1000;

/**
 * refcount блоба = число строк oplog (put/rename), которые на него ссылаются.
 * Поэтому история держит блобы живыми, а освобождает их только удаление строк здесь.
 * Всё батчами, чтобы не держать write-lock дольше миллисекунд.
 */
export async function runGc(db: Kysely<Schema>, store: ChunkStore, vaultId: string, opts: GcOptions, now: number): Promise<GcReport> {
  const report: GcReport = { prunedOplog: 0, deletedChunks: 0, freedBytes: 0 };

  // 1. Старые версии: всё, кроме последней строки на путь.
  const paths = await db.selectFrom('oplog').select('path').distinct().where('vault_id', '=', vaultId).execute();
  for (const { path } of paths) {
    const rows = await db.selectFrom('oplog').select(['seq', 'op', 'hash', 'ts', 'text']).where('vault_id', '=', vaultId).where('path', '=', path).orderBy('seq', 'desc').execute();
    const older = rows.slice(1);
    const text = rows[0]!.text === 1;
    const toPrune = older.filter((r, i) => {
      if (text) return r.ts < now - opts.retentionTextDays * DAY;
      return i + 1 >= opts.retentionBinaryVersions || r.ts < now - opts.retentionBinaryDays * DAY;
    });
    report.prunedOplog += await pruneOplogRows(db, vaultId, toPrune, now, opts.batch);
  }

  // 2. Корзина: tombstone старше срока — вместе со всей историей пути.
  const tombs = await db.selectFrom('entries').select('path').where('vault_id', '=', vaultId).where('deleted', '=', 1).where('ts', '<', now - opts.retentionTrashDays * DAY).execute();
  let floor = 0;
  for (const { path } of tombs) {
    const rows = await db.selectFrom('oplog').select(['seq', 'op', 'hash', 'ts']).where('vault_id', '=', vaultId).where('path', '=', path).execute();
    for (const r of rows) floor = Math.max(floor, r.seq);
    report.prunedOplog += await pruneOplogRows(db, vaultId, rows, now, opts.batch);
    await db.deleteFrom('entries').where('vault_id', '=', vaultId).where('path', '=', path).execute();
  }
  if (floor > 0) {
    await db.updateTable('vaults').set((eb) => ({ history_floor: eb.fn('max', [eb.ref('history_floor'), eb.val(floor)]) })).where('id', '=', vaultId).execute();
  }

  // 3. Блобы без ссылок после отсрочки → куски.
  const deadBlobs = await db.selectFrom('blobs').select(['hash', 'size']).where('vault_id', '=', vaultId).where('refcount', '<=', 0).where('last_ref_at', '<', now - opts.graceDays * DAY).execute();
  for (const blob of deadBlobs) {
    await db.transaction().execute(async (trx) => {
      const chunks = await trx.selectFrom('blob_chunks').select('chunk_hash').where('vault_id', '=', vaultId).where('blob_hash', '=', blob.hash).execute();
      for (const c of chunks) {
        await trx.updateTable('chunks').set((eb) => ({ refcount: eb('refcount', '-', 1) })).where('vault_id', '=', vaultId).where('chunk_hash', '=', c.chunk_hash).execute();
      }
      await trx.deleteFrom('blob_chunks').where('vault_id', '=', vaultId).where('blob_hash', '=', blob.hash).execute();
      await trx.deleteFrom('blobs').where('vault_id', '=', vaultId).where('hash', '=', blob.hash).execute();
    });
  }

  // 4. Куски без ссылок (в т.ч. залитые, но так и не финализированные) после отсрочки.
  const deadChunks = await db.selectFrom('chunks').select(['chunk_hash', 'size']).where('vault_id', '=', vaultId).where('refcount', '<=', 0).where('created_at', '<', now - opts.graceDays * DAY).execute();
  for (const c of deadChunks) {
    await store.delete(vaultId, c.chunk_hash);
    await db.deleteFrom('chunks').where('vault_id', '=', vaultId).where('chunk_hash', '=', c.chunk_hash).execute();
    report.deletedChunks++;
    report.freedBytes += c.size;
  }

  return report;
}

async function pruneOplogRows(db: Kysely<Schema>, vaultId: string, rows: { seq: number; op: string; hash: string | null }[], now: number, batch: number): Promise<number> {
  let pruned = 0;
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    await db.transaction().execute(async (trx) => {
      for (const r of slice) {
        if (r.hash && r.op !== 'delete') {
          await trx.updateTable('blobs').set((eb) => ({ refcount: eb('refcount', '-', 1), last_ref_at: now })).where('vault_id', '=', vaultId).where('hash', '=', r.hash).execute();
        }
      }
      await trx.deleteFrom('oplog').where('vault_id', '=', vaultId).where('seq', 'in', slice.map((r) => r.seq)).execute();
    });
    pruned += slice.length;
  }
  return pruned;
}

/** Retention vault'а с поправкой на уровень заполнения: при warn история вложений ужимается до одной версии. */
export async function gcOptionsFor(db: Kysely<Schema>, vaultId: string, level: 'ok' | 'warn' | 'stop'): Promise<GcOptions> {
  const v = await db.selectFrom('vaults').select(['retention_text_days', 'retention_binary_versions', 'retention_binary_days', 'retention_trash_days']).where('id', '=', vaultId).executeTakeFirstOrThrow();
  return {
    retentionTextDays: v.retention_text_days,
    retentionBinaryVersions: level === 'ok' ? v.retention_binary_versions : 1,
    retentionBinaryDays: v.retention_binary_days,
    retentionTrashDays: v.retention_trash_days,
    graceDays: DEFAULT_GC.graceDays,
    batch: DEFAULT_GC.batch,
  };
}
