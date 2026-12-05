import { createHash } from 'node:crypto';
import { SITE_CSS, SITE_JS, basename, extension, notePathFromUrl, secretOf } from '@sync-cmd/publish';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../app.js';
import { verifyPassword } from '../auth.js';
import type { PublicationsTable } from '../db/schema.js';
import { COOKIE_TTL_MS, cookieName, parseCookies, signCookie, verifyCookie } from './secrets.js';
import type { PubView, PublishService } from './service.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** маршрут сайта публикаций: отвечает только на его адресе */
    site?: boolean;
  }
}

/** Сайт: свои стили и прогрессивный скрипт, картинки — свои и внешние https, медиа — свои. */
export const SITE_CSP = "default-src 'none'; img-src 'self' https: data:; media-src 'self'; style-src 'self'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8',
};

/** Заголовки каждого ответа сайта; CSP — у HTML и SVG (открытый напрямую SVG — тоже документ). */
export function applySiteHeaders(reply: FastifyReply): void {
  if (!reply.hasHeader('x-robots-tag')) reply.header('x-robots-tag', 'noindex, nofollow');
  reply.header('referrer-policy', 'no-referrer');
  reply.header('x-content-type-options', 'nosniff');
  const type = String(reply.getHeader('content-type') ?? '');
  if (type.startsWith('text/html') || type.startsWith('image/svg+xml')) reply.header('content-security-policy', SITE_CSP);
}

/** Одна и та же страница для всего несуществующего и запрещённого. */
export function sendNotFound(svc: PublishService, reply: FastifyReply): FastifyReply {
  reply.type('text/html; charset=utf-8').header('cache-control', 'private, no-cache');
  applySiteHeaders(reply);
  return reply.code(404).send(svc.notFoundHtml());
}

/** `Range: bytes=…` — один диапазон; null — отдать файл целиком; 'invalid' — 416. */
export function parseRange(header: string | undefined, size: number): [number, number] | null | 'invalid' {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start > end || start >= size ? 'invalid' : [start, end];
}

export const siteRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const svc = ctx.publish;
  if (!svc.config) return;
  const host = new RegExp(`^${svc.config.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(:\\d+)?$`, 'i');
  const opts = { constraints: { host }, config: { site: true } };

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 8192 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    applySiteHeaders(reply);
    return payload;
  });
  app.setErrorHandler((err, req, reply) => {
    req.log.error(err);
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');
    return reply.code(500).send(svc.errorHtml());
  });

  const notFound = (reply: FastifyReply): FastifyReply => sendNotFound(svc, reply);

  const html = (req: FastifyRequest, reply: FastifyReply, status: number, body: string, robotsIndex = false): FastifyReply => {
    reply.type('text/html; charset=utf-8').header('cache-control', 'private, no-cache');
    reply.header('x-robots-tag', robotsIndex && status === 200 ? 'index, follow' : 'noindex, nofollow');
    if (status === 200) {
      const etag = `W/"${createHash('sha1').update(body).digest('base64url')}"`;
      reply.header('etag', etag);
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    }
    return reply.code(status).send(body);
  };

  /** Публикация по slug или ref; null — «Не найдено»: нет, снята, истекла, путь пропал/скрыт, E2EE. */
  const load = async (ref: string): Promise<{ pub: PublicationsTable; view: PubView } | null> => {
    let pub = await svc.bySlug(ref);
    if (!pub) {
      const secret = secretOf(ref);
      pub = secret ? await svc.bySecret(secret) : undefined;
    }
    if (!pub || (pub.expires_at !== null && ctx.now() >= pub.expires_at)) return null;
    const view = await svc.view(pub);
    return view && view.scope.status === 'ok' ? { pub, view } : null;
  };

  const authorized = async (req: FastifyRequest, pub: PublicationsTable): Promise<boolean> => {
    if (pub.password_hash === null) return true;
    return verifyCookie(await svc.cookieKey(), pub.id, pub.auth_version, parseCookies(req.headers.cookie).get(cookieName(pub.id)), ctx.now());
  };

  const sendFile = async (req: FastifyRequest, reply: FastifyReply, view: PubView, rest: string): Promise<FastifyReply> => {
    const m = /^([0-9a-f]{64})\/([^/]+)$/.exec(rest);
    if (!m) return notFound(reply);
    let name: string;
    try {
      name = decodeURIComponent(m[2]!).normalize('NFC');
    } catch {
      return notFound(reply);
    }
    const path = svc.fileByHash(view, m[1]!, name);
    if (path === null) return notFound(reply);
    const f = view.state.files.get(path)!;
    const type = TYPES[extension(path)];
    reply.type(type ?? 'application/octet-stream')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .header('etag', `"${f.hash}"`)
      .header('accept-ranges', 'bytes')
      .header('content-disposition', `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`);
    if (req.headers['if-none-match'] === `"${f.hash}"`) return reply.code(304).send();
    const range = parseRange(req.headers.range, f.size);
    if (range === 'invalid') return reply.code(416).header('content-range', `bytes */${f.size}`).send();
    if (f.size === 0) return reply.header('content-length', 0).send('');
    const [start, end] = range ?? [0, f.size - 1];
    if (range) reply.code(206).header('content-range', `bytes ${start}-${end}/${f.size}`);
    return reply.header('content-length', end - start + 1).send(svc.reader.stream(view.state.vaultId, f.hash, start, end));
  };

  const page = async (req: FastifyRequest<{ Params: { ref: string } }>, reply: FastifyReply): Promise<FastifyReply> => {
    const q = req.url.indexOf('?');
    const pathname = q < 0 ? req.url : req.url.slice(0, q);
    const search = q < 0 ? '' : req.url.slice(q);
    const slash = pathname.indexOf('/', 1);
    const rawRef = pathname.slice(1, slash);
    const rest = pathname.slice(slash + 1);
    const found = await load(req.params.ref);
    if (!found) return notFound(reply);
    const { pub, view } = found;
    if (rawRef !== view.ref) return reply.redirect(`/${view.ref}/${rest}${search}`, 301);
    if (!(await authorized(req, pub))) {
      if (rest.startsWith('.f/')) return notFound(reply);
      return html(req, reply, 401, svc.loginHtml(view, pathname + search, null));
    }
    if (rest === '.login') return reply.redirect(view.site.base, 303);
    if (rest.startsWith('.f/')) return sendFile(req, reply, view, rest.slice(3));
    if (rest === '.search') {
      if (view.kind !== 'folder') return notFound(reply);
      const query = (req.query as { q?: unknown }).q;
      return html(req, reply, 200, svc.searchHtml(view, typeof query === 'string' ? query : ''), false);
    }
    const rawWanted = (req.query as { raw?: unknown }).raw === '1';
    if (rest === '') {
      if (rawWanted) {
        const mdPath = view.kind === 'note' ? view.root : view.home;
        if (!mdPath || view.parsed.get(mdPath)?.oversized) return notFound(reply);
        reply.type('text/markdown; charset=utf-8')
          .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(basename(mdPath))}`);
        return reply.send(svc.rawMarkdown(view, mdPath));
      }
      return html(req, reply, 200, svc.homeHtml(view), view.site.robotsIndex);
    }
    if (view.kind !== 'folder') return notFound(reply);
    const path = notePathFromUrl(view.root, rest);
    if (path === null || !view.visible.has(path)) return notFound(reply);
    if (rawWanted) {
      if (view.parsed.get(path)?.oversized) return notFound(reply);
      reply.type('text/markdown; charset=utf-8')
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(basename(path))}`);
      return reply.send(svc.rawMarkdown(view, path));
    }
    return html(req, reply, 200, svc.noteHtml(view, path), view.site.robotsIndex);
  };

  app.get('/robots.txt', opts, async (_req, reply) => {
    const allowed = await svc.listIndexableRefs(ctx.now());
    const text = allowed.length === 0
      ? 'User-agent: *\nDisallow: /\n'
      : `User-agent: *\nDisallow: /\n${allowed.map((r) => `Allow: /${r}/\n`).join('')}`;
    return reply.type('text/plain; charset=utf-8').send(text);
  });
  app.get('/favicon.ico', opts, async (_req, reply) => reply.code(204).send());
  app.get<{ Params: { file: string } }>('/.s/:file', opts, async (req, reply) => {
    if (req.params.file === `site.${svc.cssVersion}.css`) {
      return reply.type('text/css; charset=utf-8').header('cache-control', 'public, max-age=31536000, immutable').send(SITE_CSS);
    }
    if (req.params.file === `site.${svc.jsVersion}.js`) {
      return reply.type('application/javascript; charset=utf-8').header('cache-control', 'public, max-age=31536000, immutable').send(SITE_JS);
    }
    return notFound(reply);
  });
  app.get<{ Params: { ref: string } }>('/:ref', opts, async (req, reply) => ((await load(req.params.ref)) ? reply.redirect(`/${req.params.ref}/`, 301) : notFound(reply)));
  app.get<{ Params: { ref: string } }>('/:ref/', opts, page);
  app.get<{ Params: { ref: string } }>('/:ref/*', opts, page);

  app.post<{ Params: { ref: string } }>('/:ref/.login', opts, async (req, reply) => {
    const found = await load(req.params.ref);
    if (!found) return notFound(reply);
    const { pub, view } = found;
    const body = (req.body ?? {}) as { password?: unknown; next?: unknown };
    const base = view.site.base;
    // Только внутрь этой же публикации: иначе форма стала бы открытым редиректом.
    const next = typeof body.next === 'string' && body.next.startsWith(base) && !/[\\\s]/.test(body.next) && !body.next.includes('//') ? body.next : base;
    if (pub.password_hash === null) return reply.redirect(next, 303);
    const key = `pub|${pub.id}|${req.ip}`;
    const wait = ctx.limiter.check(key);
    if (wait > 0) return html(req, reply, 429, svc.loginHtml(view, next, `Слишком много попыток. Попробуйте через ${Math.ceil(wait / 1000)} с.`));
    if (typeof body.password !== 'string' || !(await verifyPassword(pub.password_hash, body.password))) {
      ctx.limiter.fail(key);
      return html(req, reply, 401, svc.loginHtml(view, next, 'Неверный пароль.'));
    }
    ctx.limiter.ok(key);
    const expires = ctx.now() + COOKIE_TTL_MS;
    const value = signCookie(await svc.cookieKey(), pub.id, pub.auth_version, expires);
    reply.header('set-cookie', `${cookieName(pub.id)}=${value}; Path=/; Max-Age=${COOKIE_TTL_MS / 1000}; HttpOnly; SameSite=Lax${req.protocol === 'https' ? '; Secure' : ''}`);
    return reply.redirect(next, 303);
  });
};
