import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { connectPageUrl } from '@sync-cmd/protocol';
import type { FastifyPluginAsync } from 'fastify';
import QRCode from 'qrcode';
import { requireSessionOrDevice, type AppContext } from '../app.js';
import { AppError } from '../auth.js';
import { assertVaultRole } from '../rbac.js';

const here = dirname(fileURLToPath(import.meta.url));

/** Адрес сервера для QR: из мастера установки, иначе — как пришёл запрос (сервер владельца за своим прокси). */
export function qrOrigin(domain: string | null, headers: Record<string, string | string[] | undefined>, protocol: string): string {
  if (domain) return `https://${domain}`;
  return `${String(headers['x-forwarded-proto'] ?? protocol)}://${String(headers['x-forwarded-host'] ?? headers.host)}`;
}

/** Админка фазы 1 — одна статичная страница; QR для кода подключения рисует сервер, чтобы страница не тянула зависимостей. */
export const staticRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  await app.register(fastifyStatic, { root: join(here, '..', '..', 'public'), prefix: '/' });

  // Страница подключения по QR (спека публичного релиза 4.4): без входа в панель, код — после «#».
  app.get('/connect', async (_req, reply) => reply.sendFile('connect/index.html'));

  app.get<{ Params: { v: string; code: string } }>('/v1/vaults/:v/pairing/:code/qr.svg', { preHandler: requireSessionOrDevice(ctx, 'read') }, async (req, reply) => {
    if (req.user) {
      await assertVaultRole(ctx, req.user.id, req.params.v, 'read');
    } else if (req.device?.role !== 'write') {
      throw new AppError(403, 'read-only', 'read-only device cannot fetch pairing QR');
    }
    const { domain } = await ctx.setup.settings();
    const payload = connectPageUrl(qrOrigin(domain, req.headers, req.protocol), req.params.code);
    const svg = await QRCode.toString(payload, { type: 'svg', margin: 1, width: 240 });
    reply.header('content-type', 'image/svg+xml');
    return reply.send(svg);
  });
};
