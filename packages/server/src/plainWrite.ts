import { createHmac } from 'node:crypto';
import { pathKey, type CommitOp, type CommitResultErr, type CommitResultOk } from '@sync-cmd/protocol';
import type { Kysely } from 'kysely';
import { AppError } from './auth.js';
import { applyCommit } from './commit.js';
import type { ServerConfig } from './config.js';
import type { Schema } from './db/schema.js';
import type { EventHub } from './hub.js';
import { currentLevel } from './level.js';
import { usageBytes } from './routes/blobs.js';
import type { ChunkStore } from './storage/chunkStore.js';

const CHUNK_SIZE = 4 * 1024 * 1024;
const ZERO_KEY = Buffer.alloc(32);

export function zeroHmacHex(data: Buffer): string {
  return createHmac('sha256', ZERO_KEY).update(data).digest('hex');
}

export interface PlainWriteDeps {
  db: Kysely<Schema>;
  store: ChunkStore;
  hub: EventHub;
  config: ServerConfig;
  now: () => number;
  diskProbe?: () => Promise<{ free: number; total: number } | null>;
}

export interface PlainWriteInput {
  vaultId: string;
  path: string;
  data: Buffer | string;
  prevSeq: number | null;
  actorId: string;
  text?: boolean;
}

/**
 * Низкоуровневая запись файла в нешифрованное (plaintext) хранилище на сервере.
 * Используется MCP-инструментами и встроенным Telegram-ботом захвата заметок.
 */
export async function writePlainFile(deps: PlainWriteDeps, input: PlainWriteInput): Promise<number> {
  const vault = await deps.db.selectFrom('vaults').select('e2ee').where('id', '=', input.vaultId).executeTakeFirst();
  if (!vault) throw new AppError(404, 'not-found', 'vault not found');
  if (vault.e2ee === 1) throw new AppError(409, 'e2ee', 'plaintext server write is not available for encrypted vaults');

  const data = typeof input.data === 'string' ? Buffer.from(input.data, 'utf8') : input.data;
  const blobHash = zeroHmacHex(data);
  const now = deps.now();

  const chunks: { hash: string; buf: Buffer }[] = [];
  if (data.length <= CHUNK_SIZE) {
    chunks.push({ hash: blobHash, buf: data });
  } else {
    for (let off = 0; off < data.length; off += CHUNK_SIZE) {
      const part = data.subarray(off, Math.min(off + CHUNK_SIZE, data.length));
      chunks.push({ hash: zeroHmacHex(part), buf: part });
    }
  }

  for (const ch of chunks) {
    const exists = await deps.db
      .selectFrom('chunks')
      .select('chunk_hash')
      .where('vault_id', '=', input.vaultId)
      .where('chunk_hash', '=', ch.hash)
      .executeTakeFirst();
    if (exists) continue;
    if ((await usageBytes(deps.db)) + ch.buf.length > deps.config.maxDataBytes) {
      throw new Error('server storage quota exceeded');
    }
    await deps.store.put(input.vaultId, ch.hash, ch.buf);
    await deps.db
      .insertInto('chunks')
      .values({ vault_id: input.vaultId, chunk_hash: ch.hash, size: ch.buf.length, refcount: 0, created_at: now })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  await deps.db.transaction().execute(async (trx) => {
    const existingBlob = await trx
      .selectFrom('blobs')
      .select('hash')
      .where('vault_id', '=', input.vaultId)
      .where('hash', '=', blobHash)
      .executeTakeFirst();
    if (existingBlob) return;

    await trx
      .insertInto('blobs')
      .values({
        vault_id: input.vaultId,
        hash: blobHash,
        size: data.length,
        chunk_count: chunks.length,
        refcount: 0,
        created_at: now,
        last_ref_at: now,
      })
      .execute();
    await trx
      .insertInto('blob_chunks')
      .values(chunks.map((c, idx) => ({ vault_id: input.vaultId, blob_hash: blobHash, idx, chunk_hash: c.hash })))
      .execute();
    for (const c of chunks) {
      await trx
        .updateTable('chunks')
        .set((eb) => ({ refcount: eb('refcount', '+', 1) }))
        .where('vault_id', '=', input.vaultId)
        .where('chunk_hash', '=', c.hash)
        .execute();
    }
  });

  const level = (await currentLevel({ db: deps.db, config: deps.config, diskProbe: deps.diskProbe })).level;
  const out = await applyCommit(deps.db, {
    vaultId: input.vaultId,
    deviceId: input.actorId,
    ops: [{
      op: 'put',
      path: input.path,
      kind: 'file',
      hash: blobHash,
      size: data.length,
      mtime: now,
      prevSeq: input.prevSeq,
      ...(input.text !== undefined ? { text: input.text } : {}),
    }],
    now,
    level,
    e2ee: false,
  });
  const res = out.results[0]!;
  if (!('seq' in res)) throw new Error(`commit failed: ${res.status}`);
  deps.hub.notify(input.vaultId, out.headSeq);
  return res.seq;
}

/**
 * Создать или перезаписать файл по пути, автоматически определяя текущий prevSeq (удобно для ботов захвата).
 */
export async function commitPlainFile(
  deps: PlainWriteDeps,
  input: Omit<PlainWriteInput, 'prevSeq'> & { overwrite?: boolean },
): Promise<{ path: string; seq: number }> {
  const existing = await deps.db
    .selectFrom('entries')
    .select(['path', 'deleted', 'seq', 'kind'])
    .where('vault_id', '=', input.vaultId)
    .where('path_key', '=', pathKey(input.path))
    .executeTakeFirst();

  if (existing && existing.deleted === 0) {
    if (!input.overwrite) throw new AppError(409, 'exists', `file already exists: ${existing.path}`);
    if (existing.kind !== 'file') throw new AppError(409, 'conflict', `path is a folder: ${existing.path}`);
  }
  const targetPath = existing && existing.deleted === 0 ? existing.path : input.path;
  const prevSeq = existing && existing.path === targetPath ? existing.seq : null;
  const seq = await writePlainFile(deps, {
    vaultId: input.vaultId,
    path: targetPath,
    data: input.data,
    prevSeq,
    actorId: input.actorId,
    text: input.text,
  });
  return { path: targetPath, seq };
}

/** Выполнить произвольные CommitOp (rename, delete, put папки/файла) в нешифрованное хранилище. */
export async function commitPlainOps(
  deps: PlainWriteDeps,
  input: { vaultId: string; actorId: string; ops: CommitOp[] },
): Promise<{ headSeq: number; results: (CommitResultOk | CommitResultErr)[] }> {
  const vault = await deps.db.selectFrom('vaults').select('e2ee').where('id', '=', input.vaultId).executeTakeFirst();
  if (!vault) throw new AppError(404, 'not-found', 'vault not found');
  if (vault.e2ee === 1) throw new AppError(409, 'e2ee', 'plaintext server write is not available for encrypted vaults');

  const level = (await currentLevel({ db: deps.db, config: deps.config, diskProbe: deps.diskProbe })).level;
  const out = await applyCommit(deps.db, {
    vaultId: input.vaultId,
    deviceId: input.actorId,
    ops: input.ops,
    now: deps.now(),
    level,
    e2ee: false,
  });
  if (out.results.some((r) => 'seq' in r)) deps.hub.notify(input.vaultId, out.headSeq);
  return { headSeq: out.headSeq, results: out.results };
}
