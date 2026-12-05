import type { VaultRole } from '@sync-cmd/protocol';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { requireSession, type AppContext } from './app.js';
import { AppError } from './auth.js';
import type { Schema } from './db/schema.js';

export const ROLE_RANK: Record<VaultRole, number> = {
  read: 1,
  write: 2,
  admin: 3,
};

export async function getVaultRole(
  db: Kysely<Schema>,
  userId: string,
  vaultId: string,
): Promise<{ exists: boolean; role: VaultRole | null }> {
  const v = await db.selectFrom('vaults').select('user_id').where('id', '=', vaultId).executeTakeFirst();
  if (!v) return { exists: false, role: null };
  if (v.user_id === userId) return { exists: true, role: 'admin' };
  const m = await db
    .selectFrom('vault_members')
    .select('role')
    .where('vault_id', '=', vaultId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!m) return { exists: true, role: null };
  return { exists: true, role: m.role as VaultRole };
}

export async function assertVaultRole(
  ctx: Pick<AppContext, 'db'>,
  userId: string,
  vaultId: string,
  minRole: VaultRole = 'read',
): Promise<VaultRole> {
  const { exists, role } = await getVaultRole(ctx.db, userId, vaultId);
  if (!exists) throw new AppError(404, 'not-found', 'vault not found');
  if (!role || ROLE_RANK[role] < ROLE_RANK[minRole]) {
    throw new AppError(403, 'forbidden', `${minRole} role required`);
  }
  return role;
}

export function requireAdmin(ctx: AppContext) {
  const session = requireSession(ctx);
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await session(req, reply);
    if (!req.user?.isAdmin) throw new AppError(403, 'forbidden', 'administrator role required');
  };
}
