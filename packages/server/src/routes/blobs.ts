import { createHmac } from 'node:crypto';
import { BlobCheckReqSchema, BlobFinalizeReqSchema, HashSchema, type BlobCheckRes, type BlobInfo } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import type { Kysely } from 'kysely';
import { requireSessionOrDevice, type AppContext } from '../app.js';
import { AppError } from '../auth.js';
import type { Schema } from '../db/schema.js';

/** 4 МиБ + nonce(12) + tag(16) GCM-обёртки при E2EE. */
export const CHUNK_LIMIT = 4 * 1024 * 1024 + 28;
const ZERO_KEY = Buffer.alloc(32);

/** Занято кусками — из таблицы, а не обходом диска. */
export async function usageBytes(db: Kysely<Schema>, vaultId?: string): Promise<number> {
  let q = db.selectFrom('chunks').select((eb) => eb.fn.coalesce(eb.fn.sum<number>('size'), eb.lit(0)).as('total'));
  if (vaultId) q = q.where('vault_id', '=', vaultId);
  const row = await q.executeTakeFirst();
  return Number(row?.total ?? 0);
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
    if (wanted.length === 0) return { missingChunks: [] } satisfies BlobCheckRes;
    const have = new Set(
      (await ctx.db.selectFrom('chunks').select('chunk_hash').where('vault_id', '=', req.params.v).where('chunk_hash', 'in', wanted).execute()).map((r) => r.chunk_hash),
    );
    return { missingChunks: wanted.filter((h) => !have.has(h)) } satisfies BlobCheckRes;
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
