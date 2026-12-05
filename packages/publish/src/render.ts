import type MarkdownIt from 'markdown-it';
import type { Token } from 'markdown-it';
import { parseLinktext, type VaultIndex } from './links.js';
import type { ParseEnv, RenderEnv, RenderHooks } from './markdown.js';
import { localTarget, type Parsed } from './note.js';
import { basename, isNotePath } from './paths.js';
import { sanitizeNoteHtml } from './sanitize.js';
import { resolveSubpath } from './subpath.js';

/** Что отрисовке нужно знать о публикации. Сервер собирает это из области (scope.ts) и кешей. */
export interface RenderContext {
  index: VaultIndex;
  /** адрес страницы заметки, если она видна на сайте; иначе null */
  noteHref(path: string): string | null;
  /** адрес файла, если он в области публикации; иначе null */
  fileHref(path: string): string | null;
  /** разобранная заметка — для якорей и встраиваний */
  parsed(path: string): Parsed | null;
}

export const MAX_EMBED_DEPTH = 3;
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp']);
const AUDIO = new Set(['mp3', 'm4a', 'ogg', 'wav', 'flac']);
const VIDEO = new Set(['mp4', 'webm', 'mov']);

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function extension(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** Как Obsidian подписывает ссылку без текста: «Заметка > Раздел». */
export function displayText(linktext: string): string {
  const { path, subpath } = parseLinktext(linktext);
  return [path.replace(/\.md$/i, ''), ...subpath.split('#').filter(Boolean)].filter(Boolean).join(' > ');
}

/** `![[схема.png|300]]`, `|300x200`, `|подпись|300`. */
function imageSize(alias: string | null, fallback: string): { alt: string; width?: number; height?: number } {
  if (!alias) return { alt: fallback };
  const parts = alias.split('|');
  const m = /^(\d+)(?:x(\d+))?$/.exec(parts[parts.length - 1]!.trim());
  if (!m) return { alt: alias };
  return { alt: parts.slice(0, -1).join('|').trim() || fallback, width: Number(m[1]), height: m[2] ? Number(m[2]) : undefined };
}

/** Готовый, очищенный HTML тела заметки (со встраиваниями и сносками). */
export function renderNote(md: MarkdownIt, ctx: RenderContext, path: string, parsed: Parsed): string {
  return sanitizeNoteHtml(new NoteRenderer(md, ctx).render(parsed.tokens, path, 0, [path]));
}

class NoteRenderer {
  private docs = 0;

  constructor(private readonly md: MarkdownIt, private readonly ctx: RenderContext) {}

  render(tokens: Token[], source: string, depth: number, stack: string[]): string {
    const env: RenderEnv = { hooks: this.hooks(source, depth, stack) };
    if (depth > 0) env.docId = `e${++this.docs}`;
    return this.md.renderer.render(tokens, this.md.options, env);
  }

  private hooks(source: string, depth: number, stack: string[]): RenderHooks {
    return {
      wikilink: (meta) => (meta.embed ? this.embed(meta.target, meta.alias, source, depth, stack) : this.link(meta.target, meta.alias ?? displayText(meta.target), source)),
      linkHref: (href) => {
        if (/^(https?:|mailto:)/i.test(href)) return { href, external: true };
        const t = localTarget(href);
        const url = t ? this.targetHref(t.path, t.subpath, source) : null;
        return url === null ? null : { href: url, external: false };
      },
      image: (src, alt, title) => {
        if (/^(https?:|data:image\/)/i.test(src)) return `<img src="${esc(src)}" alt="${esc(alt)}"${title ? ` title="${esc(title)}"` : ''} loading="lazy">`;
        const t = localTarget(src);
        return t ? this.embed(t.path + t.subpath, alt || null, source, depth, stack) : esc(alt);
      },
    };
  }

  private link(target: string, label: string, source: string): string {
    const { path, subpath } = parseLinktext(target);
    const href = this.targetHref(path, subpath, source);
    return href === null ? esc(label) : `<a class="internal-link" href="${esc(href)}">${esc(label)}</a>`;
  }

  private targetHref(path: string, subpath: string, source: string): string | null {
    const resolved = this.ctx.index.resolve(path, source);
    if (resolved === null) return null;
    if (!isNotePath(resolved)) return this.ctx.fileHref(resolved);
    const base = this.ctx.noteHref(resolved);
    return base === null ? null : base + this.anchor(resolved, subpath);
  }

  private anchor(path: string, subpath: string): string {
    if (!subpath) return '';
    const p = this.ctx.parsed(path);
    const t = p ? resolveSubpath(p.headings, p.blocks, subpath) : null;
    if (!t) return '';
    return `#${encodeURIComponent(t.type === 'heading' ? t.heading.id : t.block.id)}`;
  }

  private embed(linktext: string, alias: string | null, source: string, depth: number, stack: string[]): string {
    const { path, subpath } = parseLinktext(linktext);
    const resolved = this.ctx.index.resolve(path, source);
    const label = alias ?? displayText(linktext);
    if (resolved === null) return esc(label);
    if (isNotePath(resolved)) {
      const href = this.ctx.noteHref(resolved);
      const key = resolved + subpath;
      if (href === null || depth + 1 > MAX_EMBED_DEPTH || stack.includes(key)) return esc(label);
      const inner = this.embeddedNote(resolved, subpath, depth + 1, [...stack, key]);
      if (inner === null) return esc(label);
      return `<div class="embed"><div class="embed-title"><a class="internal-link" href="${esc(href + this.anchor(resolved, subpath))}">${esc(displayText(linktext))}</a></div>${inner}</div>`;
    }
    const href = this.ctx.fileHref(resolved);
    if (href === null) return esc(label);
    const ext = extension(resolved);
    if (IMAGE.has(ext)) {
      const { alt, width, height } = imageSize(alias, basename(resolved));
      return `<img src="${esc(href)}" alt="${esc(alt)}"${width ? ` width="${width}"` : ''}${height ? ` height="${height}"` : ''} loading="lazy">`;
    }
    if (AUDIO.has(ext)) return `<audio controls preload="metadata" src="${esc(href)}"></audio>`;
    if (VIDEO.has(ext)) return `<video controls preload="metadata" src="${esc(href)}"></video>`;
    return `<a class="internal-link file-link" href="${esc(href)}">${esc(alias ?? basename(resolved))}</a>`;
  }

  /** Встроенная заметка целиком или её раздел (`#Заголовок`, `#^блок`); null — раздела нет. */
  private embeddedNote(path: string, subpath: string, depth: number, stack: string[]): string | null {
    const p = this.ctx.parsed(path);
    if (!p) return null;
    if (!subpath) return this.render(p.tokens, path, depth, stack);
    const t = resolveSubpath(p.headings, p.blocks, subpath);
    if (!t) return null;
    const lines = p.body.split('\n');
    const [from, to] = t.type === 'heading' ? [t.heading.line, t.next ? t.next.line : lines.length] : t.block.lines;
    const env: ParseEnv = {};
    return this.render(this.md.parse(lines.slice(from, to).join('\n'), env), path, depth, stack);
  }
}
