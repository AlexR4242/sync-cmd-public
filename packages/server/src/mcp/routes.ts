import { CreateMcpTokenReqSchema, PatchMcpTokenReqSchema, type McpPermissions } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireSession, type AppContext } from '../app.js';
import { recordAudit } from '../audit.js';
import { AppError, bearer } from '../auth.js';
import { assertVaultRole } from '../rbac.js';
import { serverVersion } from '../version.js';

const RpcReqSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
});

function permList(p: McpPermissions): string {
  return (['read', 'create', 'edit', 'move', 'delete'] as const).filter((k) => p[k]).join(',');
}

/**
 * Админское управление MCP-токенами + Streamable HTTP транспорт MCP (/mcp).
 */
export const mcpRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const session = requireSession(ctx);

  // --- управление токенами в панели ------------------------------------------------------

  app.get<{ Params: { v: string } }>('/v1/vaults/:v/mcp-tokens', { preHandler: session }, async (req) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    return ctx.mcp.listTokens(req.params.v);
  });

  app.post<{ Params: { v: string } }>('/v1/vaults/:v/mcp-tokens', { preHandler: session }, async (req, reply) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const body = CreateMcpTokenReqSchema.parse(req.body);
    const created = await ctx.mcp.createToken(req.params.v, body);
    await recordAudit(ctx.db, ctx.now(), {
      event: 'mcp_token_created',
      actor: req.user!.login,
      ip: req.ip,
      vaultId: req.params.v,
      detail: `${created.name} (${permList(created.permissions)}${created.pathPrefix ? `:${created.pathPrefix}` : ''})`,
    });
    reply.code(201);
    return created;
  });

  app.patch<{ Params: { v: string; id: string } }>('/v1/vaults/:v/mcp-tokens/:id', { preHandler: session }, async (req) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const body = PatchMcpTokenReqSchema.parse(req.body);
    const updated = await ctx.mcp.updateToken(req.params.v, req.params.id, body);
    await recordAudit(ctx.db, ctx.now(), {
      event: 'mcp_token_updated',
      actor: req.user!.login,
      ip: req.ip,
      vaultId: req.params.v,
      detail: `${updated.name} (${permList(updated.permissions)}${updated.pathPrefix ? `:${updated.pathPrefix}` : ''})`,
    });
    return updated;
  });

  app.delete<{ Params: { v: string; id: string } }>('/v1/vaults/:v/mcp-tokens/:id', { preHandler: session }, async (req, reply) => {
    await assertVaultRole(ctx, req.user!.id, req.params.v, 'admin');
    const revoked = await ctx.mcp.revokeToken(req.params.v, req.params.id);
    if (revoked) {
      await recordAudit(ctx.db, ctx.now(), {
        event: 'mcp_token_revoked',
        actor: req.user!.login,
        ip: req.ip,
        vaultId: req.params.v,
        detail: req.params.id,
      });
    }
    reply.code(204);
    return null;
  });

  // --- JSON-RPC MCP endpoint -------------------------------------------------------------

  app.get('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST, DELETE').send({ error: 'Method Not Allowed' }));
  app.delete('/mcp', async (_req, reply) => reply.code(204).send());

  app.post('/mcp', async (req, reply) => {
    const rawToken = bearer(req.headers.authorization);
    if (!rawToken) {
      reply.header('www-authenticate', 'Bearer');
      throw new AppError(401, 'unauthorized', 'Bearer token required');
    }
    let auth;
    try {
      auth = await ctx.mcp.authenticate(rawToken);
    } catch (e) {
      if (e instanceof AppError && e.status === 401) reply.header('www-authenticate', 'Bearer');
      throw e;
    }

    const parsed = RpcReqSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC Request' },
      });
    }
    const rpc = parsed.data;
    // Уведомления (без id) подтверждаются 202 без тела по спецификации MCP Streamable HTTP.
    if (rpc.id === undefined) return reply.code(202).send();

    const ok = (result: unknown) => ({ jsonrpc: '2.0' as const, id: rpc.id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0' as const, id: rpc.id, error: { code, message } });

    switch (rpc.method) {
      case 'initialize':
        return ok({
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'sync-cmd-mcp', version: serverVersion() },
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: ctx.mcp.listTools(auth.permissions) });
      case 'tools/call': {
        const name = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
        const rawArgs = rpc.params?.arguments;
        if (!name || (rawArgs !== undefined && (typeof rawArgs !== 'object' || Array.isArray(rawArgs) || rawArgs === null))) {
          return fail(-32602, 'Invalid params for tools/call');
        }
        const args = (rawArgs as Record<string, unknown> | undefined) ?? {};
        return ok(await ctx.mcp.callTool(auth, name, args));
      }
      default:
        return fail(-32601, `Method not found: ${rpc.method}`);
    }
  });
};
