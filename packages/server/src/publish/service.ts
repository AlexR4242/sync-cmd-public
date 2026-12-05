import { createHash, randomUUID } from 'node:crypto';
import {
  SITE_CSS, SITE_JS, TOO_LARGE_HTML, basename, buildTree, computeScope, createMarkdown, errorPage, fileUrl, homeNote, isHiddenPath, isInside, isNotePath,
  listPage, loginPage, makeRef, notFoundPage, notePage, noteTitle, noteUrl, publicationName, relativeTo, renderNote, searchDocs, searchPage,
  type BreadcrumbItem, type NavLink, type Parsed, type PublicationKind, type RenderContext, type Scope, type SiteInfo, type TreeNode,
} from '@sync-cmd/publish';
import { normalizePath, validatePath, type CreatePublicationReq, type PatchPublicationReq, type Publication, type PublicationListRes } from '@sync-cmd/protocol';
import type { Kysely } from 'kysely';
import { AppError, hashPassword } from '../auth.js';
import type { PublishConfig } from '../config.js';
import type { PublicationsTable, Schema } from '../db/schema.js';
import type { ChunkStore } from '../storage/chunkStore.js';
import { Lru } from './lru.js';
import { VaultReader, type VaultState } from './reader.js';
import { loadCookieKey, newSecret } from './secrets.js';

/** Всё, что нужно сайту о публикации на текущей версии хранилища. */
export interface PubView {
  /** меняется вместе с путём, секретом и версией хранилища — по нему живут кеши страниц */
  key: string;
  kind: PublicationKind;
  root: string;
  state: VaultState;
  scope: Scope;
  visible: Set<string>;
  parsed: Map<string, Parsed>;
  ref: string;
  site: SiteInfo;
  /** главная папки (index или заметка с именем папки); её заголовок — имя публикации, в дереве её нет */
  home: string | null;
  tree: TreeNode[] | null;
  backlinks: Map<string, string[]>;
  order: string[];
}

const PAGES_BUDGET = 24 * 1024 * 1024;
const RESERVED_SLUGS = new Set(['connect', 'panel', 'healthz', 'mcp', 'v1']);

function flattenTree(nodes: readonly TreeNode[] | null): string[] {
  if (!nodes) return [];
  const out: string[] = [];
  for (const n of nodes) {
    if (n.type === 'note') out.push(n.path);
    else out.push(...flattenTree(n.children));
  }
  return out;
}

function excerpt(text: string): string | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > 160 ? `${clean.slice(0, 157)}…` : clean;
}

export class PublishService {
  readonly md = createMarkdown();
  readonly cssVersion = createHash('sha256').update(SITE_CSS).digest('hex').slice(0, 10);
  readonly jsVersion = createHash('sha256').update(SITE_JS).digest('hex').slice(0, 10);
  readonly reader: VaultReader;
  private readonly views = new Map<string, PubView>();
  private readonly pages = new Lru<string, string>(PAGES_BUDGET, (s) => s.length * 2);
  private cookieKeyCache: Buffer | null = null;

  constructor(private readonly db: Kysely<Schema>, store: ChunkStore, readonly config: PublishConfig | null, private readonly now: () => number) {
    this.reader = new VaultReader(db, store, this.md);
  }

  get cssHref(): string {
    return `/.s/site.${this.cssVersion}.css`;
  }

  get jsHref(): string {
    return `/.s/site.${this.jsVersion}.js`;
  }

  /** Запрос пришёл на адрес сайта публикаций (заголовок Host, порт не важен). */
  isSiteHost(host: string | undefined): boolean {
    return this.config !== null && (host ?? '').toLowerCase().replace(/:\d+$/, '') === this.config.host;
  }

  async cookieKey(): Promise<Buffer> {
    this.cookieKeyCache ??= await loadCookieKey(this.db);
    return this.cookieKeyCache;
  }

  // --- API для плагина и панели ------------------------------------------------------------

  async list(vaultId: string): Promise<PublicationListRes> {
    if (!this.config) return { enabled: false, reason: 'disabled', baseUrl: null, publications: [] };
    if (await this.isE2ee(vaultId)) return { enabled: false, reason: 'e2ee', baseUrl: this.config.url, publications: [] };
    const rows = await this.db.selectFrom('publications').selectAll().where('vault_id', '=', vaultId).orderBy('created_at').execute();
    const publications: Publication[] = [];
    for (const r of rows) publications.push(await this.describe(r));
    return { enabled: true, reason: null, baseUrl: this.config.url, publications };
  }

  async create(vaultId: string, req: CreatePublicationReq): Promise<{ pub: PublicationsTable; created: boolean }> {
    await this.assertEnabled(vaultId);
    const path = await this.checkPath(vaultId, req.kind, req.path);
    const existing = await this.db.selectFrom('publications').selectAll().where('vault_id', '=', vaultId).where('kind', '=', req.kind).where('path', '=', path).executeTakeFirst();
    if (existing) return { pub: existing, created: false };
    const slug = await this.checkSlug(req.slug ?? null, null);
    const now = this.now();
    const pub: PublicationsTable = {
      id: randomUUID(), vault_id: vaultId, kind: req.kind, path, secret: newSecret(),
      password_hash: req.password ? await hashPassword(req.password) : null, auth_version: 1,
      title: req.title?.trim() || null, description: req.description?.trim() || null,
      expires_at: req.expiresAt ?? null, slug, robots_index: req.robotsIndex ? 1 : 0,
      created_at: now, updated_at: now,
    };
    await this.db.insertInto('publications').values(pub).execute();
    return { pub, created: true };
  }

  async patch(vaultId: string, id: string, req: PatchPublicationReq): Promise<PublicationsTable> {
    await this.assertEnabled(vaultId);
    const pub = await this.get(vaultId, id);
    const next: PublicationsTable = { ...pub, updated_at: this.now() };
    if ('password' in req) {
      next.password_hash = req.password === null ? null : await hashPassword(req.password);
      next.auth_version = pub.auth_version + 1;
    } else if ('rotate' in req) {
      next.secret = newSecret();
      next.slug = null;
      next.auth_version = pub.auth_version + 1;
    } else if ('path' in req) {
      next.path = await this.checkPath(vaultId, pub.kind as PublicationKind, req.path);
      const clash = await this.db.selectFrom('publications').select('id').where('vault_id', '=', vaultId).where('kind', '=', pub.kind).where('path', '=', next.path).where('id', '!=', id).executeTakeFirst();
      if (clash) throw new AppError(409, 'exists', 'this path is already published');
    } else {
      if (req.title !== undefined) next.title = req.title === null ? null : (req.title.trim() || null);
      if (req.description !== undefined) next.description = req.description === null ? null : (req.description.trim() || null);
      if (req.expiresAt !== undefined) next.expires_at = req.expiresAt;
      if (req.slug !== undefined) next.slug = await this.checkSlug(req.slug, id);
      if (req.robotsIndex !== undefined) next.robots_index = req.robotsIndex ? 1 : 0;
    }
    await this.db.updateTable('publications').set(next).where('id', '=', id).execute();
    return next;
  }

  /** Снять с публикации; повторное снятие — не ошибка. */
  async remove(vaultId: string, id: string): Promise<void> {
    await this.db.deleteFrom('publications').where('vault_id', '=', vaultId).where('id', '=', id).execute();
  }

  async describe(pub: PublicationsTable): Promise<Publication> {
    const view = await this.view(pub);
    const ref = pub.slug ?? makeRef(pub.path, pub.secret);
    return {
      id: pub.id, kind: pub.kind as PublicationKind, path: pub.path, url: `${this.config?.url ?? ''}/${ref}/`,
      hasPassword: pub.password_hash !== null,
      title: pub.title, description: pub.description, expiresAt: pub.expires_at,
      slug: pub.slug, robotsIndex: pub.robots_index === 1,
      status: view?.scope.status ?? 'missing',
      notes: view?.scope.notes.length ?? 0, hiddenNotes: view?.scope.hiddenNotes ?? 0, createdAt: pub.created_at, updatedAt: pub.updated_at,
    };
  }

  private async checkSlug(slug: string | null, selfId: string | null): Promise<string | null> {
    if (slug === null) return null;
    if (RESERVED_SLUGS.has(slug)) throw new AppError(400, 'bad-request', 'reserved slug');
    let q = this.db.selectFrom('publications').select('id').where('slug', '=', slug);
    if (selfId !== null) q = q.where('id', '!=', selfId);
    const clash = await q.executeTakeFirst();
    if (clash) throw new AppError(409, 'exists', 'slug is already in use');
    return slug;
  }

  private async isE2ee(vaultId: string): Promise<boolean> {
    const v = await this.db.selectFrom('vaults').select('e2ee').where('id', '=', vaultId).executeTakeFirst();
    if (!v) throw new AppError(404, 'not-found', 'vault not found');
    return v.e2ee === 1;
  }

  private async assertEnabled(vaultId: string): Promise<void> {
    if (!this.config) throw new AppError(409, 'publish-disabled', 'publishing is not configured on this server');
    if (await this.isE2ee(vaultId)) throw new AppError(409, 'e2ee', 'an encrypted vault cannot be published');
  }

  private async get(vaultId: string, id: string): Promise<PublicationsTable> {
    const pub = await this.db.selectFrom('publications').selectAll().where('vault_id', '=', vaultId).where('id', '=', id).executeTakeFirst();
    if (!pub) throw new AppError(404, 'not-found', 'publication not found');
    return pub;
  }

  /** Путь, который можно опубликовать этим видом: есть на сервере, нужного вида, не скрытый, не `publish: false`. */
  private async checkPath(vaultId: string, kind: PublicationKind, raw: string): Promise<string> {
    const path = normalizePath(raw);
    if (validatePath(path) !== null || isHiddenPath(path)) throw new AppError(400, 'bad-request', 'this path cannot be published');
    const state = await this.reader.state(vaultId);
    if (!state) throw new AppError(409, 'e2ee', 'an encrypted vault cannot be published');
    // Папка — это и запись-папка, и просто путь, внутри которого что-то лежит.
    const isFolder = state.entries.some((e) => (e.kind === 'dir' && e.path === path) || isInside(path, e.path));
    if (kind === 'note') {
      if (isFolder || (state.files.has(path) && !isNotePath(path))) throw new AppError(400, 'bad-request', 'a note publication needs an .md file');
      if (!state.files.has(path)) throw new AppError(404, 'path-not-found', 'this note is not on the server yet');
      const parsed = await this.reader.parsed(state, path);
      if (parsed && !parsed.publish) throw new AppError(409, 'hidden', 'the note has publish: false');
    } else {
      if (state.files.has(path)) throw new AppError(400, 'bad-request', 'a folder publication needs a folder');
      if (!isFolder) throw new AppError(404, 'path-not-found', 'this folder is not on the server yet');
    }
    return path;
  }

  // --- сайт ----------------------------------------------------------------------------------

  async bySecret(secret: string): Promise<PublicationsTable | undefined> {
    return this.db.selectFrom('publications').selectAll().where('secret', '=', secret).executeTakeFirst();
  }

  async bySlug(slug: string): Promise<PublicationsTable | undefined> {
    return this.db.selectFrom('publications').selectAll().where('slug', '=', slug).executeTakeFirst();
  }

  async listIndexableRefs(now: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('publications')
      .selectAll()
      .where('robots_index', '=', 1)
      .where('password_hash', 'is', null)
      .execute();
    const out: string[] = [];
    for (const p of rows) {
      if (p.expires_at !== null && p.expires_at <= now) continue;
      const view = await this.view(p);
      if (view && view.scope.status === 'ok') out.push(view.ref);
    }
    return out;
  }

  /** null — хранилище зашифровано или удалено. Область считается заново только при смене версии хранилища. */
  async view(pub: PublicationsTable): Promise<PubView | null> {
    const state = await this.reader.state(pub.vault_id);
    if (!state) return null;
    const ref = pub.slug ?? makeRef(pub.path, pub.secret);
    const key = JSON.stringify([pub.kind, pub.path, pub.secret, pub.slug ?? '', pub.title ?? '', pub.description ?? '', pub.password_hash ? 1 : 0, pub.robots_index, state.head]);
    const cached = this.views.get(pub.id);
    if (cached && cached.key === key) return cached;
    const kind = pub.kind as PublicationKind;
    const candidates = kind === 'note'
      ? [pub.path]
      : state.entries.filter((e) => e.kind === 'file' && isInside(pub.path, e.path) && isNotePath(e.path) && !isHiddenPath(e.path)).map((e) => e.path);
    const parsed = new Map<string, Parsed>();
    for (const p of candidates) {
      const n = await this.reader.parsed(state, p);
      if (n) parsed.set(p, n);
    }
    const scope = computeScope({ kind, path: pub.path, entries: state.entries, index: state.index, parsed: (p) => parsed.get(p) ?? null });
    const home = kind === 'folder' ? homeNote(pub.path, scope.notes) : null;
    const tree = kind === 'folder' ? buildTree(pub.path, scope.notes.filter((n) => n !== home)) : null;
    const backlinks = new Map<string, Set<string>>();
    for (const src of scope.notes) {
      const p = parsed.get(src);
      if (!p) continue;
      for (const link of p.refs) {
        const target = state.index.resolve(link.path, src);
        if (!target || target === src || !parsed.has(target) || !scope.notes.includes(target)) continue;
        let set = backlinks.get(target);
        if (!set) { set = new Set(); backlinks.set(target, set); }
        set.add(src);
      }
    }
    const order = [...(home ? [home] : []), ...flattenTree(tree)];
    const view: PubView = {
      key, kind, root: pub.path, state, scope, visible: new Set(scope.notes), parsed, ref,
      site: {
        base: `/${ref}/`,
        name: pub.title?.trim() || publicationName(pub.path),
        folder: kind === 'folder',
        cssHref: this.cssHref,
        jsHref: this.jsHref,
        description: pub.description,
        robotsIndex: pub.robots_index === 1 && pub.password_hash === null,
      },
      home,
      tree,
      backlinks: new Map([...backlinks].map(([k, v]) => [k, [...v].sort((a, b) => a.localeCompare(b, 'ru'))])),
      order,
    };
    this.views.set(pub.id, view);
    return view;
  }

  href(view: PubView, path: string): string {
    return noteUrl(view.ref, view.kind, view.root, path);
  }

  /** Главная папки называется именем публикации, а не «index». */
  private title(view: PubView, path: string): string {
    return path === view.home ? view.site.name : noteTitle(path);
  }

  private breadcrumbs(view: PubView, path: string): BreadcrumbItem[] {
    if (view.kind !== 'folder' || path === view.home) return [];
    const rel = relativeTo(view.root, path);
    if (!rel) return [];
    const segs = rel.split('/');
    const items: BreadcrumbItem[] = [{ label: view.site.name, href: view.site.base }];
    for (let i = 0; i < segs.length - 1; i++) items.push({ label: segs[i]!, href: null });
    items.push({ label: this.title(view, path), href: null });
    return items;
  }

  rawMarkdown(view: PubView, path: string): string {
    return view.parsed.get(path)?.body ?? '';
  }

  noteHtml(view: PubView, path: string): string {
    const cacheKey = `${view.key}|n|${path}`;
    const hit = this.pages.get(cacheKey);
    if (hit) return hit;
    const parsed = view.parsed.get(path)!;
    const ctx: RenderContext = {
      index: view.state.index,
      noteHref: (p) => (view.visible.has(p) ? this.href(view, p) : null),
      fileHref: (p) => {
        const f = view.state.files.get(p);
        return f && view.scope.files.has(p) ? fileUrl(view.ref, f.hash, p) : null;
      },
      parsed: (p) => view.parsed.get(p) ?? null,
    };
    const idx = view.order.indexOf(path);
    const prevPath = idx > 0 ? view.order[idx - 1]! : null;
    const nextPath = idx >= 0 && idx < view.order.length - 1 ? view.order[idx + 1]! : null;
    const backlinks: NavLink[] = (view.backlinks.get(path) ?? []).map((p) => ({ title: this.title(view, p), href: this.href(view, p) }));
    const noteHref = this.href(view, path);
    const canonicalUrl = this.config?.url ? `${this.config.url}${noteHref}` : undefined;
    const html = notePage({
      site: view.site, title: this.title(view, path), bodyHtml: parsed.oversized ? TOO_LARGE_HTML : renderNote(this.md, ctx, path, parsed),
      headings: parsed.headings, tree: view.tree, current: view.kind === 'folder' ? path : null, href: (p) => this.href(view, p),
      breadcrumbs: this.breadcrumbs(view, path),
      backlinks,
      prev: prevPath ? { title: this.title(view, prevPath), href: this.href(view, prevPath) } : null,
      next: nextPath ? { title: this.title(view, nextPath), href: this.href(view, nextPath) } : null,
      rawHref: parsed.oversized ? undefined : `${noteHref}?raw=1`,
      description: view.site.description ?? excerpt(parsed.text),
      canonicalUrl,
    });
    this.pages.set(cacheKey, html);
    return html;
  }

  homeHtml(view: PubView): string {
    if (view.kind === 'note') return this.noteHtml(view, view.root);
    return view.home ? this.noteHtml(view, view.home) : listPage(view.site, view.tree ?? [], (p) => this.href(view, p));
  }

  searchHtml(view: PubView, query: string): string {
    const docs = view.scope.notes.map((p) => ({ path: p, title: this.title(view, p), text: view.parsed.get(p)!.text }));
    return searchPage(view.site, view.tree ?? [], (p) => this.href(view, p), query, searchDocs(docs, query));
  }

  loginHtml(view: PubView, next: string, error: string | null): string {
    return loginPage(view.site, next, error);
  }

  /** Файл из области публикации по хешу и имени; null — такого там нет. */
  fileByHash(view: PubView, hash: string, name: string): string | null {
    for (const p of view.scope.files) if (view.state.files.get(p)?.hash === hash && basename(p) === name) return p;
    return null;
  }

  notFoundHtml(): string {
    return notFoundPage(this.cssHref);
  }

  errorHtml(): string {
    return errorPage(this.cssHref);
  }

  nowMs(): number {
    return this.now();
  }
}
