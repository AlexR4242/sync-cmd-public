import { createHmac } from 'node:crypto';
import {
  BATCH_WIRE_LIMIT,
  BlobBatchGetReqSchema,
  BlobCheckReqSchema,
  BlobFinalizeReqSchema,
  HashSchema,
  decodeBlobBatch,
  encodeBlobBatch,
  type BatchBlobItem,
  type BlobBatchUploadRes,
  type BlobCheckRes,
  type BlobInfo,
} from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import type { Kysely } from 'kysely';
import { requireSessionOrDevice, type AppContext } from '../app.js';
import { AppError } from '../auth.js';
import type { Schema } from '../db/schema.js';

/** 4 МиБ + nonce(12) + tag(16) GCM-обёртки при E2EE. */
export const CHUNK_LIMIT = 4 * 1024 * 1024 + 28;
const ZERO_KEY = Buffer.alloc(32);
const SQLITE_IN_CHUNK = 500;
const SQLITE_INSERT_CHUNK = 100;
const IO_POOL_LIMIT = 16;
const BATCH_HEADER_BYTES = 8;
const BATCH_ENTRY_HEADER_BYTES = 36;

/** Занято кусками — из таблицы, а не обходом диска. */
export async function usageBytes(db: Kysely<Schema>, vaultId?: string): Promise<number> {
  let q = db.selectFrom('chunks').select((eb) => eb.fn.coalesce(eb.fn.sum<number>('size'), eb.lit(0)).as('total'));
  if (vaultId) q = q.where('vault_id', '=', vaultId);
  const row = await q.executeTakeFirst();
  return Number(row?.total ?? 0);
}

async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

async function queryExistingChunkSizes(db: Kysely<Schema>, vaultId: string, hashes: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < hashes.length; i += SQLITE_IN_CHUNK) {
    const slice = hashes.slice(i, i + SQLITE_IN_CHUNK);
    const rows = await db
      .selectFrom('chunks')
      .select(['chunk_hash', 'size'])
      .where('vault_id', '=', vaultId)
      .where('chunk_hash', 'in', slice)
      .execute();
    for (const r of rows) out.set(r.chunk_hash, r.size);
  }
  return out;
}

async function queryExistingBlobs(db: Kysely<Schema>, vaultId: string, hashes: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < hashes.length; i += SQLITE_IN_CHUNK) {
    const slice = hashes.slice(i, i + SQLITE_IN_CHUNK);
    const rows = await db
      .selectFrom('blobs')
      .select('hash')
      .where('vault_id', '=', vaultId)
      .where('hash', 'in', slice)
      .execute();
    for (const r of rows) out.add(r.hash);
  }
  return out;
}

export const blobRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const reader = requireSessionOrDevice(ctx, 'read');
  const writer = requireSessionOrDevice(ctx, 'write');
  const store = ctx.store;

  // Тело куска — сырые байты; парсер регистрируется на этом плагине.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: CHUNK_LIMIT }, (_req, body, done) => done(null, body));

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/blobs/check', { preHandler: reader }, async (req) => {
    const body = BlobCheckReqSchema.parse(req.body);
    const wanted = [...new Set(body.blobs.flatMap((b) => b.chunks))];
    const haveChunks = wanted.length > 0 ? await queryExistingChunkSizes(ctx.db, req.params.v, wanted) : new Map<string, number>();
    const missingChunks = wanted.filter((h) => !haveChunks.has(h));
    if (!body.includeMissingBlobs) return { missingChunks } satisfies BlobCheckRes;
    const wantedBlobs = [...new Set(body.blobs.map((b) => b.hash))];
    const haveBlobs = wantedBlobs.length > 0 ? await queryExistingBlobs(ctx.db, req.params.v, wantedBlobs) : new Set<string>();
    return { missingChunks, missingBlobs: wantedBlobs.filter((h) => !haveBlobs.has(h)) } satisfies BlobCheckRes;
  });

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/blobs/batch', { preHandler: writer }, async (req, reply) => {
    const raw = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(raw)) throw new AppError(400, 'bad-request', 'binary body expected');

    let items: BatchBlobItem[];
    try {
      items = decodeBlobBatch(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    } catch (e) {
      throw new AppError(400, 'bad-request', (e as Error).message);
    }
    if (items.length === 0) {
      reply.code(200);
      return { stored: 0, skipped: 0 } satisfies BlobBatchUploadRes;
    }

    const unique = new Map<string, Uint8Array>();
    for (const item of items) {
      const prev = unique.get(item.hash);
      if (prev) {
        if (Buffer.compare(Buffer.from(prev.buffer, prev.byteOffset, prev.byteLength), Buffer.from(item.data.buffer, item.data.byteOffset, item.data.byteLength)) !== 0) {
          throw new AppError(400, 'hash-mismatch', 'conflicting duplicate hash in batch');
        }
        continue;
      }
      unique.set(item.hash, item.data);
    }

    const v = req.params.v;
    const vault = await ctx.db.selectFrom('vaults').select('e2ee').where('id', '=', v).executeTakeFirstOrThrow();
    if (vault.e2ee === 0) {
      for (const [hash, bytes] of unique) {
        if (createHmac('sha256', ZERO_KEY).update(bytes).digest('hex') !== hash) {
          throw new AppError(400, 'hash-mismatch', 'chunk hash does not match body');
        }
      }
    }

    const allHashes = [...unique.keys()];
    const existingChunks = await queryExistingChunkSizes(ctx.db, v, allHashes);
    for (const [hash, bytes] of unique) {
      const existingSize = existingChunks.get(hash);
      if (existingSize !== undefined && existingSize !== bytes.length) {
        throw new AppError(422, 'size-mismatch', `chunk ${hash} size ${existingSize}, batch says ${bytes.length}`);
      }
    }

    const newChunks = [...unique.entries()].filter(([h]) => !existingChunks.has(h));
    if (newChunks.length > 0) {
      const addedBytes = newChunks.reduce((sum, [, b]) => sum + b.length, 0);
      if ((await usageBytes(ctx.db)) + addedBytes > ctx.config.maxDataBytes) {
        throw new AppError(507, 'quota', 'server storage quota exceeded');
      }
      await runPool(newChunks, IO_POOL_LIMIT, async ([h, bytes]) => {
        await store.put(v, h, bytes);
      });
    }

    const now = ctx.now();
    const stored = await ctx.db.transaction().execute(async (trx) => {
      for (let i = 0; i < newChunks.length; i += SQLITE_INSERT_CHUNK) {
        const slice = newChunks.slice(i, i + SQLITE_INSERT_CHUNK);
        await trx
          .insertInto('chunks')
          .values(slice.map(([hash, bytes]) => ({ vault_id: v, chunk_hash: hash, size: bytes.length, refcount: 0, created_at: now })))
          .onConflict((oc) => oc.doNothing())
          .execute();
      }

      const existingInTrx = new Set<string>();
      for (let i = 0; i < allHashes.length; i += SQLITE_IN_CHUNK) {
        const slice = allHashes.slice(i, i + SQLITE_IN_CHUNK);
        const rows = await trx.selectFrom('blobs').select('hash').where('vault_id', '=', v).where('hash', 'in', slice).execute();
        for (const r of rows) existingInTrx.add(r.hash);
      }

      const toInsert = allHashes.filter((h) => !existingInTrx.has(h));
      for (let i = 0; i < toInsert.length; i += SQLITE_INSERT_CHUNK) {
        const slice = toInsert.slice(i, i + SQLITE_INSERT_CHUNK);
        await trx
          .insertInto('blobs')
          .values(slice.map((h) => ({ vault_id: v, hash: h, size: unique.get(h)!.length, chunk_count: 1, refcount: 0, created_at: now, last_ref_at: now })))
          .execute();
        await trx
          .insertInto('blob_chunks')
          .values(slice.map((h) => ({ vault_id: v, blob_hash: h, idx: 0, chunk_hash: h })))
          .execute();
      }

      for (let i = 0; i < toInsert.length; i += SQLITE_IN_CHUNK) {
        const slice = toInsert.slice(i, i + SQLITE_IN_CHUNK);
        await trx
          .updateTable('chunks')
          .set((eb) => ({ refcount: eb('refcount', '+', 1) }))
          .where('vault_id', '=', v)
          .where('chunk_hash', 'in', slice)
          .execute();
      }
      return toInsert.length;
    });

    const skipped = unique.size - stored;
    reply.code(stored > 0 ? 201 : 200);
    return { stored, skipped } satisfies BlobBatchUploadRes;
  });

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/blobs/batch-get', { preHandler: reader }, async (req, reply) => {
    const body = BlobBatchGetReqSchema.parse(req.body);
    const v = req.params.v;
    const requested: string[] = [];
    const seen = new Set<string>();
    for (const h of body.hashes) {
      if (!seen.has(h)) {
        seen.add(h);
        requested.push(h);
      }
    }

    const byHash = new Map<string, { hash: string; size: number; chunkHash: string }>();
    for (let i = 0; i < requested.length; i += SQLITE_IN_CHUNK) {
      const slice = requested.slice(i, i + SQLITE_IN_CHUNK);
      const rows = await ctx.db
        .selectFrom('blobs')
        .innerJoin('blob_chunks', (join) => join.onRef('blob_chunks.vault_id', '=', 'blobs.vault_id').onRef('blob_chunks.blob_hash', '=', 'blobs.hash'))
        .select(['blobs.hash', 'blobs.size', 'blob_chunks.chunk_hash'])
        .where('blobs.vault_id', '=', v)
        .where('blobs.hash', 'in', slice)
        .where('blobs.chunk_count', '=', 1)
        .where('blob_chunks.idx', '=', 0)
        .execute();
      for (const r of rows) {
        byHash.set(r.hash, { hash: r.hash, size: r.size, chunkHash: r.chunk_hash });
      }
    }

    const selected: { hash: string; chunkHash: string }[] = [];
    let wireBytes = BATCH_HEADER_BYTES;
    for (const h of requested) {
      const row = byHash.get(h);
      if (!row) continue;
      const entryBytes = BATCH_ENTRY_HEADER_BYTES + row.size;
      if (wireBytes + entryBytes > BATCH_WIRE_LIMIT) break;
      wireBytes += entryBytes;
      selected.push({ hash: row.hash, chunkHash: row.chunkHash });
    }

    const loaded = new Array<BatchBlobItem | null>(selected.length).fill(null);
    await runPool(selected.map((item, idx) => ({ ...item, idx })), IO_POOL_LIMIT, async ({ hash, chunkHash, idx }) => {
      const data = await store.get(v, chunkHash);
      if (data) loaded[idx] = { hash, data };
    });

    const packed = loaded.filter((x): x is BatchBlobItem => x !== null);
    const encoded = encodeBlobBatch(packed);
    reply.header('content-type', 'application/octet-stream');
    return reply.send(Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength));
  });

  app.put<{ Params: { v: string; h: string } }>('/v1/vaults/:v/chunks/:h', { preHandler: writer }, async (req, reply) => {
    const hash = HashSchema.parse(req.params.h);
    const data = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(data)) throw new AppError(400, 'bad-request', 'binary body expected');
    const exists = await ctx.db.selectFrom('chunks').select('chunk_hash').where('vault_id', '=', req.params.v).where('chunk_hash', '=', hash).executeTakeFirst();
    if (exists) { reply.code(200); return { ok: true }; }

    const vault = await ctx.db.selectFrom('vaults').select('e2ee').where('id', '=', req.params.v).executeTakeFirstOrThrow();
    if (vault.e2ee === 0 && createHmac('sha256', ZERO_KEY).update(data).digest('hex') !== hash) {
      throw new AppError(400, 'hash-mismatch', 'chunk hash does not match body');
    }
    if ((await usageBytes(ctx.db)) + data.length > ctx.config.maxDataBytes) {
      throw new AppError(507, 'quota', 'server storage quota exceeded');
    }
    await store.put(req.params.v, hash, data);
    await ctx.db
      .insertInto('chunks')
      .values({ vault_id: req.params.v, chunk_hash: hash, size: data.length, refcount: 0, created_at: ctx.now() })
      .onConflict((oc) => oc.doNothing())
      .execute();
    reply.code(201);
    return { ok: true };
  });

  app.get<{ Params: { v: string; h: string } }>('/v1/vaults/:v/chunks/:h', { preHandler: reader }, async (req, reply) => {
    const hash = HashSchema.parse(req.params.h);
    const data = await store.get(req.params.v, hash);
    if (!data) throw new AppError(404, 'not-found', 'chunk not found');
    reply.header('content-type', 'application/octet-stream');
    return reply.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  });

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/blobs', { preHandler: writer }, async (req, reply) => {
    const body = BlobFinalizeReqSchema.parse(req.body);
    const v = req.params.v;
    const existing = await ctx.db.selectFrom('blobs').select('hash').where('vault_id', '=', v).where('hash', '=', body.hash).executeTakeFirst();
    if (existing) { reply.code(200); return body satisfies BlobInfo; }

    const rows = await ctx.db.selectFrom('chunks').select(['chunk_hash', 'size']).where('vault_id', '=', v).where('chunk_hash', 'in', body.chunks).execute();
    const sizes = new Map(rows.map((r) => [r.chunk_hash, r.size]));
    let total = 0;
    for (const c of body.chunks) {
      const s = sizes.get(c);
      if (s === undefined) throw new AppError(422, 'missing-chunk', `chunk ${c} not uploaded`);
      total += s;
    }
    if (total !== body.size) throw new AppError(422, 'size-mismatch', `chunks sum to ${total}, blob says ${body.size}`);

    await ctx.db.transaction().execute(async (trx) => {
      await trx.insertInto('blobs').values({ vault_id: v, hash: body.hash, size: body.size, chunk_count: body.chunks.length, refcount: 0, created_at: ctx.now(), last_ref_at: ctx.now() }).execute();
      await trx.insertInto('blob_chunks').values(body.chunks.map((c, idx) => ({ vault_id: v, blob_hash: body.hash, idx, chunk_hash: c }))).execute();
      for (const c of body.chunks) {
        await trx.updateTable('chunks').set((eb) => ({ refcount: eb('refcount', '+', 1) })).where('vault_id', '=', v).where('chunk_hash', '=', c).execute();
      }
    });
    reply.code(201);
    return body satisfies BlobInfo;
  });

  app.get<{ Params: { v: string; h: string } }>('/v1/vaults/:v/blobs/:h', { preHandler: reader }, async (req) => {
    const hash = HashSchema.parse(req.params.h);
    const blob = await ctx.db.selectFrom('blobs').select('size').where('vault_id', '=', req.params.v).where('hash', '=', hash).executeTakeFirst();
    if (!blob) throw new AppError(404, 'not-found', 'blob not found');
    const chunks = await ctx.db.selectFrom('blob_chunks').select('chunk_hash').where('vault_id', '=', req.params.v).where('blob_hash', '=', hash).orderBy('idx').execute();
    return { hash, size: blob.size, chunks: chunks.map((c) => c.chunk_hash) } satisfies BlobInfo;
  });
};
