import { randomUUID } from 'node:crypto';
import {
  CreatePairingReqSchema,
  CreateVaultReqSchema,
  DevicePatchReqSchema,
  PairReqSchema,
  VaultDeleteReqSchema,
  type DeviceInfo,
  type PairRes,
  type PairingRes,
  type Platform,
  type VaultDeleteRes,
  type VaultInfo,
  type VaultRole,
} from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import type { Kysely } from 'kysely';
import { requireSession, requireSessionOrDevice, type AppContext } from '../app.js';
import { recordAudit } from '../audit.js';
import { AppError, newPairingCode, newToken, normalizePairingCode, tokenHash } from '../auth.js';
import type { Schema } from '../db/schema.js';
import { assertVaultRole, getVaultRole } from '../rbac.js';
import type { ChunkStore } from '../storage/chunkStore.js';

const PAIRING_TTL = 10 * 60 * 1000;
const DEVICE_PAIRING_LIMIT = 5;
const DEVICE_PAIRING_WINDOW_MS = 10 * 60 * 1000;
const DEVICE_PAIRING_MAP_CAP = 1000;

/** Полное удаление хранилища: сначала куски с диска, потом строки в базе (и публикации) одной транзакцией. */
export async function deleteVault(db: Kysely<Schema>, store: ChunkStore, vaultId: string): Promise<VaultDeleteRes> {
  const chunks = await db.selectFrom('chunks').select(['chunk_hash', 'size']).where('vault_id', '=', vaultId).execute();
  let freedBytes = 0;
  for (const c of chunks) {
    await store.delete(vaultId, c.chunk_hash);
    freedBytes += c.size;
  }
  await db.transaction().execute(async (trx) => {
    for (const table of ['mcp_tokens', 'publications', 'vault_members', 'blob_chunks', 'chunks', 'blobs', 'oplog', 'entries', 'pairing_codes', 'devices'] as const) {
      await trx.deleteFrom(table).where('vault_id', '=', vaultId).execute();
    }
    await trx.deleteFrom('vaults').where('id', '=', vaultId).execute();
  });
  return { deletedChunks: chunks.length, freedBytes };
}

/**
 * Вычистить с сервера пути по префиксу: записи, историю, блобы и куски. Нужно, когда на сервер
 * попало лишнее (например, папка плагина до того, как заработало исключение). Необратимо.
 * history_floor поднимается: отставшие устройства получат 410 и сделают полный ресинк,
 * а не примут исчезновение путей за удаление файлов.
 */
export async function purgePaths(db: Kysely<Schema>, store: ChunkStore, vaultId: string, prefix: string): Promise<{ paths: number; deletedChunks: number; freedBytes: number }> {
  const like = `${prefix.replace(/[%_\\]/g, '\\$&')}%`;
  const entries = await db.selectFrom('entries').select('path').where('vault_id', '=', vaultId).where('path', 'like', like).execute();
  const ops = await db.selectFrom('oplog').select(['seq', 'hash']).where('vault_id', '=', vaultId).where('path', 'like', like).execute();
  let floor = 0;
  await db.transaction().execute(async (trx) => {
    for (const o of ops) {
      floor = Math.max(floor, o.seq);
      if (o.hash) await trx.updateTable('blobs').set((eb) => ({ refcount: eb('refcount', '-', 1) })).where('vault_id', '=', vaultId).where('hash', '=', o.hash).execute();
    }
    await trx.deleteFrom('oplog').where('vault_id', '=', vaultId).where('path', 'like', like).execute();
    await trx.deleteFrom('entries').where('vault_id', '=', vaultId).where('path', 'like', like).execute();
    if (floor > 0) await trx.updateTable('vaults').set((eb) => ({ history_floor: eb.fn('max', [eb.ref('history_floor'), eb.val(floor)]) })).where('id', '=', vaultId).execute();
  });

  // Блобы без ссылок — сразу, вместе с кусками: ждать отсрочки GC здесь незачем.
  const dead = await db.selectFrom('blobs').select(['hash', 'size']).where('vault_id', '=', vaultId).where('refcount', '<=', 0).execute();
  let deletedChunks = 0;
  let freedBytes = 0;
  for (const blob of dead) {
    const chunks = await db.selectFrom('blob_chunks').select('chunk_hash').where('vault_id', '=', vaultId).where('blob_hash', '=', blob.hash).execute();
    for (const c of chunks) {
      const row = await db.selectFrom('chunks').select(['refcount', 'size']).where('vault_id', '=', vaultId).where('chunk_hash', '=', c.chunk_hash).executeTakeFirst();
      if (!row) continue;
      if (row.refcount <= 1) {
        await store.delete(vaultId, c.chunk_hash);
        await db.deleteFrom('chunks').where('vault_id', '=', vaultId).where('chunk_hash', '=', c.chunk_hash).execute();
        deletedChunks++;
        freedBytes += row.size;
      } else {
        await db.updateTable('chunks').set((eb) => ({ refcount: eb('refcount', '-', 1) })).where('vault_id', '=', vaultId).where('chunk_hash', '=', c.chunk_hash).execute();
      }
    }
    await db.deleteFrom('blob_chunks').where('vault_id', '=', vaultId).where('blob_hash', '=', blob.hash).execute();
    await db.deleteFrom('blobs').where('vault_id', '=', vaultId).where('hash', '=', blob.hash).execute();
  }
  return { paths: entries.length, deletedChunks, freedBytes };
}

export async function loadVault(db: Kysely<Schema>, id: string): Promise<VaultInfo> {
  const v = await db.selectFrom('vaults').select(['id', 'name', 'e2ee', 'head_seq', 'created_at', 'kdf_salt', 'kdf_params', 'key_check']).where('id', '=', id).executeTakeFirst();
  if (!v) throw new AppError(404, 'not-found', 'vault not found');
  const files = await db.selectFrom('entries').select((eb) => eb.fn.countAll<number>().as('n')).where('vault_id', '=', id).where('deleted', '=', 0).where('kind', '=', 'file').executeTakeFirstOrThrow();
  return {
    id: v.id, name: v.name, e2ee: v.e2ee === 1, headSeq: v.head_seq, createdAt: v.created_at, fileCount: Number(files.n),
    kdfSalt: v.kdf_salt, kdfParams: v.kdf_params ? (JSON.parse(v.kdf_params) as Record<string, unknown>) : null, keyCheck: v.key_check,
  };
}

export const vaultRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const session = requireSession(ctx);
  const either = requireSessionOrDevice(ctx);
  const devicePairingHits = new Map<string, number[]>();

  const consumeDevicePairingQuota = (deviceId: string, now: number): number => {
    const cutoff = now - DEVICE_PAIRING_WINDOW_MS;
    if (devicePairingHits.size >= DEVICE_PAIRING_MAP_CAP && !devicePairingHits.has(deviceId)) {
      for (const [k, stamps] of devicePairingHits) {
        if (!stamps.some((t) => t > cutoff)) devicePairingHits.delete(k);
      }
      if (devicePairingHits.size >= DEVICE_PAIRING_MAP_CAP) {
        const oldest = devicePairingHits.keys().next().value;
        if (oldest !== undefined) devicePairingHits.delete(oldest);
      }
    }
    const recent = (devicePairingHits.get(deviceId) ?? []).filter((t) => t > cutoff);
    if (recent.length >= DEVICE_PAIRING_LIMIT) {
      devicePairingHits.set(deviceId, recent);
      return Math.max(1000, recent[0]! + DEVICE_PAIRING_WINDOW_MS - now);
    }
    recent.push(now);
    devicePairingHits.set(deviceId, recent);
    return 0;
  };

  app.get('/v1/vaults', { preHandler: session }, async (req) => {
    const uid = req.user!.id;
    const rows = await ctx.db
      .selectFrom('vaults')
      .leftJoin('vault_members', (join) => join.onRef('vault_members.vault_id', '=', 'vaults.id').on('vault_members.user_id', '=', uid))
      .select(['vaults.id', 'vaults.name', 'vaults.e2ee', 'vaults.head_seq', 'vaults.created_at', 'vaults.user_id', 'vault_members.role as member_role'])
      .select((eb) => eb.selectFrom('entries').select(eb.fn.countAll<number>().as('n')).whereRef('entries.vault_id', '=', 'vaults.id').where('entries.deleted', '=', 0).where('entries.kind', '=', 'file').as('file_count'))
      .select((eb) => eb.selectFrom('devices').select(eb.fn.countAll<number>().as('n')).whereRef('devices.vault_id', '=', 'vaults.id').where('devices.revoked_at', 'is', null).as('device_count'))
      .where((eb) => eb.or([eb('vaults.user_id', '=', uid), eb('vault_members.user_id', 'is not', null)]))
      .orderBy('vaults.created_at')
      .execute();
    return rows.map((v): VaultInfo => ({
      id: v.id,
      name: v.name,
      e2ee: v.e2ee === 1,
      headSeq: v.head_seq,
      createdAt: v.created_at,
      fileCount: Number(v.file_count ?? 0),
      deviceCount: Number(v.device_count ?? 0),
      role: (v.user_id === uid ? 'admin' : v.member_role) as VaultRole,
    }));
  });

  app.post('/v1/vaults', { preHandler: session }, async (req, reply) => {
    const body = CreateVaultReqSchema.parse(req.body);
    if (body.e2ee && (!body.kdfSalt || !body.kdfParams || !body.keyCheck)) throw new AppError(400, 'bad-request', 'e2ee vault requires kdfSalt, kdfParams, keyCheck');
    const id = randomUUID();
    await ctx.db
      .insertInto('vaults')
      .values({
        id, user_id: req.user!.id, name: body.name, e2ee: body.e2ee ? 1 : 0,
        kdf_salt: body.kdfSalt ?? null, kdf_params: body.kdfParams ? JSON.stringify(body.kdfParams) : null, key_check: body.keyCheck ?? null,
        head_seq: 0, history_floor: 0, retention_text_days: 90, retention_binary_versions: 2, retention_binary_days: 14, retention_trash_days: 30,
        created_at: ctx.now(),
      })
      .execute();
    await recordAudit(ctx.db, ctx.now(), { event: 'vault_created', actor: req.user!.login, ip: req.ip, vaultId: id, detail: body.name });
    reply.code(201);
    return { ...(await loadVault(ctx.db, id)), role: 'admin' as const };
  });

  app.get<{ Params: { v: string } }>('/v1/vaults/:v', { preHandler: either }, async (req) => {
    const vault = await loadVault(ctx.db, req.params.v);
    if (req.user) {
      const role = await assertVaultRole(ctx, req.user.id, vault.id, 'read');
      return { ...vault, role };
    }
    return { ...vault, ...(req.device ? { role: req.device.role } : {}) };
  });

  /**
   * Удаление хранилища со всем содержимым: записи, история, блобы, куски на диске, устройства.
   * Необратимо, поэтому требует точного имени в теле запроса; файлы на устройствах остаются.
   */
  app.delete<{ Params: { v: string } }>('/v1/vaults/:v', { preHandler: session }, async (req) => {
    const body = VaultDeleteReqSchema.parse(req.body);
    const vault = await loadVault(ctx.db, req.params.v);
    await assertVaultRole(ctx, req.user!.id, vault.id, 'admin');
    if (body.name !== vault.name) throw new AppError(400, 'bad-request', 'name does not match');
    ctx.live.leaveVault(vault.id);
    ctx.sockets.kickVault(vault.id);
    const res = await deleteVault(ctx.db, ctx.store, vault.id);
    ctx.live.leaveVault(vault.id);
    ctx.sockets.kickVault(vault.id);
    ctx.hub.notify(vault.id, 0);
    await recordAudit(ctx.db, ctx.now(), { event: 'vault_deleted', actor: req.user!.login, ip: req.ip, vaultId: vault.id, detail: vault.name });
    return res;
  });

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/pairing', { preHandler: either }, async (req, reply) => {
    const body = CreatePairingReqSchema.parse(req.body ?? {});
    const v = req.params.v;
    let userId: string | null;
    let role: 'write' | 'read';
    let actor: string;

    if (req.user) {
      const userRole = await assertVaultRole(ctx, req.user.id, v, 'read');
      role = body?.role ?? (userRole === 'read' ? 'read' : 'write');
      if (userRole === 'read' && role !== 'read') {
        throw new AppError(403, 'forbidden', 'read member can only create read-only pairing codes');
      }
      userId = req.user.id;
      actor = req.user.login;
    } else {
      const dev = req.device!;
      if (dev.role !== 'write') {
        throw new AppError(403, 'read-only', 'read-only device cannot create pairing codes');
      }
      const wait = consumeDevicePairingQuota(dev.id, ctx.now());
      if (wait > 0) {
        reply.header('retry-after', String(Math.ceil(wait / 1000)));
        throw new AppError(429, 'too-many-attempts', `retry in ${Math.ceil(wait / 1000)} s`);
      }
      const parentDev = await ctx.db
        .selectFrom('devices')
        .select(['name', 'user_id'])
        .where('id', '=', dev.id)
        .executeTakeFirstOrThrow();
      userId = parentDev.user_id;
      if (userId !== null) {
        const cur = await getVaultRole(ctx.db, userId, v);
        if (!cur.exists || !cur.role || cur.role === 'read') {
          throw new AppError(403, 'forbidden', 'vault owner role no longer permits creating pairing codes');
        }
      }
      role = body?.role ?? 'write';
      actor = `device:${parentDev.name}`;
    }

    const code = newPairingCode();
    const expiresAt = ctx.now() + PAIRING_TTL;
    await ctx.db
      .insertInto('pairing_codes')
      .values({ code_hash: tokenHash(code), vault_id: v, user_id: userId, role, expires_at: expiresAt, used_at: null })
      .execute();
    await recordAudit(ctx.db, ctx.now(), { event: 'pairing_created', actor, ip: req.ip, vaultId: v, detail: role });
    reply.code(201);
    const res: PairingRes = { code, expiresAt };
    return res;
  });

  app.post('/v1/pair', async (req, reply) => {
    const key = `pair|${req.ip}`;
    const wait = ctx.limiter.check(key);
    if (wait > 0) {
      reply.header('retry-after', String(Math.ceil(wait / 1000)));
      throw new AppError(429, 'too-many-attempts', `retry in ${Math.ceil(wait / 1000)} s`);
    }
    const body = PairReqSchema.parse(req.body);
    const codeHash = tokenHash(normalizePairingCode(body.code));
    const token = newToken();
    const deviceId = randomUUID();
    const now = ctx.now();

    const outcome = await ctx.db.transaction().execute(async (trx) => {
      // Атомарно помечаем код использованным только если он ещё не потрачен и не просрочен.
      const upd = await trx
        .updateTable('pairing_codes')
        .set({ used_at: now })
        .where('code_hash', '=', codeHash)
        .where('used_at', 'is', null)
        .where('expires_at', '>=', now)
        .executeTakeFirst();
      if (Number(upd.numUpdatedRows) !== 1) {
        const existing = await trx.selectFrom('pairing_codes').select(['used_at']).where('code_hash', '=', codeHash).executeTakeFirst();
        return { ok: false as const, reason: existing ? ('gone' as const) : ('not-found' as const) };
      }
      const pc = await trx.selectFrom('pairing_codes').select(['vault_id', 'user_id', 'role']).where('code_hash', '=', codeHash).executeTakeFirstOrThrow();
      let effectiveRole: 'write' | 'read' = pc.role === 'read' ? 'read' : 'write';
      if (pc.user_id !== null) {
        const cur = await getVaultRole(trx, pc.user_id, pc.vault_id);
        if (!cur.exists || !cur.role) return { ok: false as const, reason: 'gone' as const };
        if (cur.role === 'read') effectiveRole = 'read';
      }
      await trx
        .insertInto('devices')
        .values({
          id: deviceId,
          vault_id: pc.vault_id,
          user_id: pc.user_id,
          role: effectiveRole,
          name: body.deviceName,
          platform: body.platform,
          token_hash: tokenHash(token),
          created_at: now,
          last_seen_at: null,
          last_seq: 0,
          revoked_at: null,
        })
        .execute();
      return { ok: true as const, vaultId: pc.vault_id, role: effectiveRole };
    });

    if (!outcome.ok) {
      ctx.limiter.fail(key);
      if (outcome.reason === 'not-found') throw new AppError(404, 'not-found', 'unknown pairing code');
      throw new AppError(410, 'gone', 'pairing code expired or used');
    }

    ctx.limiter.ok(key);
    await recordAudit(ctx.db, now, { event: 'device_paired', actor: body.deviceName, ip: req.ip, vaultId: outcome.vaultId, detail: body.platform });
    reply.code(201);
    const res: PairRes = {
      deviceToken: token,
      deviceId,
      vaultId: outcome.vaultId,
      vault: { ...(await loadVault(ctx.db, outcome.vaultId)), role: outcome.role },
    };
    return res;
  });

  // Устройство того же vault тоже читает список — чтобы показывать имена соседей в истории.
  app.get<{ Params: { v: string } }>('/v1/vaults/:v/devices', { preHandler: either }, async (req) => {
    if (req.user) await assertVaultRole(ctx, req.user.id, req.params.v, 'read');
    const rows = await ctx.db.selectFrom('devices').selectAll().where('vault_id', '=', req.params.v).orderBy('created_at').execute();
    return rows.map((d): DeviceInfo => ({
      id: d.id,
      name: d.name,
      platform: d.platform as Platform,
      createdAt: d.created_at,
      lastSeenAt: d.last_seen_at,
      lastSeq: d.last_seq,
      revoked: d.revoked_at !== null,
      userId: d.user_id ?? null,
      role: d.role === 'read' ? 'read' : 'write',
    }));
  });

  app.patch<{ Params: { v: string; d: string } }>('/v1/vaults/:v/devices/:d', { preHandler: session }, async (req, reply) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const body = DevicePatchReqSchema.parse(req.body);
    const dev = await ctx.db
      .selectFrom('devices')
      .select(['name', 'role'])
      .where('id', '=', req.params.d)
      .where('vault_id', '=', req.params.v)
      .executeTakeFirst();
    if (!dev) throw new AppError(404, 'not-found', 'device not found');
    if (dev.role !== body.role) {
      await ctx.db.updateTable('devices').set({ role: body.role }).where('id', '=', req.params.d).where('vault_id', '=', req.params.v).execute();
      // Понижение до read вступает в силу сразу: закрываем live-сессии и WS.
      if (body.role === 'read') {
        ctx.live.leaveAll(req.params.d);
        ctx.sockets.kickDevice(req.params.d);
      }
      await recordAudit(ctx.db, ctx.now(), {
        event: 'device_role_changed', actor: req.user!.login, ip: req.ip, vaultId: req.params.v,
        detail: `${dev.name}: ${dev.role} -> ${body.role}`,
      });
    }
    reply.code(204);
    return null;
  });

  app.delete<{ Params: { v: string; d: string } }>('/v1/vaults/:v/devices/:d', { preHandler: session }, async (req, reply) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const dev = await ctx.db
      .selectFrom('devices')
      .select(['name', 'revoked_at'])
      .where('id', '=', req.params.d)
      .where('vault_id', '=', req.params.v)
      .executeTakeFirst();
    await ctx.db.updateTable('devices').set({ revoked_at: ctx.now() }).where('id', '=', req.params.d).where('vault_id', '=', req.params.v).execute();
    // Сразу закрываем активные WS-каналы и выводим из комнат живого редактирования, не дожидаясь реконнекта.
    ctx.live.leaveAll(req.params.d);
    ctx.sockets.kickDevice(req.params.d);
    if (dev && dev.revoked_at === null) {
      await recordAudit(ctx.db, ctx.now(), { event: 'device_revoked', actor: req.user!.login, ip: req.ip, vaultId: req.params.v, detail: dev.name });
    }
    reply.code(204);
    return null;
  });

};
