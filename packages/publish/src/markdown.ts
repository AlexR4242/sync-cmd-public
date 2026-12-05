// Типы плагинов markdown-it нужны и программам, которые берут этот пакет исходниками (сервер), — поэтому ссылка, а не include.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./shims.d.ts" />
import hljs from 'highlight.js/lib/common';
import MarkdownIt, { type StateCore, type StateInline, type Token } from 'markdown-it';
import footnote from 'markdown-it-footnote';
import mark from 'markdown-it-mark';
import { stripHeading, type BlockInfo, type HeadingInfo } from './subpath.js';

/** `[[цель|текст]]` и `![[цель|текст]]`: цель — как написана, вместе с `#подпутём`. */
export interface WikiMeta {
  target: string;
  alias: string | null;
  embed: boolean;
}

export interface CalloutMeta {
  type: string;
  /** '' — не сворачивается; '+' — свёрнут, но открыт; '-' — свёрнут */
  fold: '' | '+' | '-';
}

/** Что разбор кладёт в env: заголовки и блоки с `^id` — для оглавления, якорей и встраиваний. */
export interface ParseEnv {
  headings?: HeadingInfo[];
  blocks?: Map<string, BlockInfo>;
}

/**
 * Отрисовка ссылок зависит от публикации (что в области, какие адреса), поэтому правила
 * рендерера спрашивают её у env. Без hooks ссылки выводятся обычным текстом.
 */
export interface RenderHooks {
  wikilink(meta: WikiMeta): string;
  /** href для markdown-ссылки или null — показать текст без ссылки */
  linkHref(href: string): { href: string; external: boolean } | null;
  /** markdown-картинка `![alt](src)` с локальным или внешним адресом */
  image(src: string, alt: string, title: string): string;
}

export interface RenderEnv {
  hooks?: RenderHooks;
  /** префикс якорей сносок: у встроенной заметки свои сноски */
  docId?: string;
  /** внутри непоказанной ссылки — </a> тоже не выводится */
  linkOpen?: boolean[];
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function highlight(code: string, lang: string): string {
  const language = lang.trim().toLowerCase();
  if (!language || !hljs.getLanguage(language)) return '';
  try {
    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return '';
  }
}

/** Markdown как в режиме чтения Obsidian: GFM, переносы строк как есть, сноски, `==выделение==` и синтаксис Obsidian. */
export function createMarkdown(): MarkdownIt {
  const md = new MarkdownIt({ html: true, linkify: true, breaks: true, typographer: false, highlight });
  // «План.md» не должен становиться ссылкой на сайт в зоне .md — только явные http(s):// и mailto:
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
  md.use(footnote).use(mark);
  wikilinks(md);
  tags(md);
  callouts(md);
  md.core.ruler.after('inline', 'obsidian_tasks', tasks);
  md.core.ruler.after('obsidian_tasks', 'obsidian_blocks', blockIds);
  md.core.ruler.after('obsidian_blocks', 'obsidian_headings', headingIds);
  md.core.ruler.after('obsidian_headings', 'obsidian_table_align', tableAlign);
  renderRules(md);
  return md;
}

// --- [[ссылки]] и ![[встраивания]] -------------------------------------------------------

function wikilinks(md: MarkdownIt): void {
  md.inline.ruler.before('link', 'obsidian_link', (state: StateInline, silent: boolean): boolean => {
    const src = state.src;
    let pos = state.pos;
    const embed = src.charCodeAt(pos) === 0x21 /* ! */;
    if (embed) pos++;
    if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false;
    const end = src.indexOf(']]', pos + 2);
    if (end < 0 || end > state.posMax) return false;
    const inner = src.slice(pos + 2, end);
    if (inner.trim() === '' || inner.includes('\n') || inner.includes('[[')) return false;
    if (!silent) {
      // В таблицах «|» внутри ссылки экранируют: [[цель\|текст]].
      const bar = inner.search(/\\?\|/);
      const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
      const alias = bar < 0 ? null : inner.slice(bar + (inner[bar] === '\\' ? 2 : 1)).trim();
      const token = state.push('obsidian_link', '', 0);
      token.meta = { target, alias: alias === '' ? null : alias, embed } satisfies WikiMeta;
      token.content = inner;
    }
    state.pos = end + 2;
    return true;
  });
}

// --- #теги -----------------------------------------------------------------------------------

const TAG_CHAR = /[\p{L}\p{N}_\-/]/u;

function tags(md: MarkdownIt): void {
  md.inline.ruler.push('obsidian_tag', (state: StateInline, silent: boolean): boolean => {
    const src = state.src;
    const pos = state.pos;
    if (src.charCodeAt(pos) !== 0x23 /* # */) return false;
    if (pos > 0 && !/\s/.test(src[pos - 1]!)) return false;
    let end = pos + 1;
    while (end < state.posMax && TAG_CHAR.test(src[end]!)) end++;
    const name = src.slice(pos + 1, end);
    if (name === '' || /^[\d/]+$/.test(name)) return false;
    if (!silent) state.push('obsidian_tag', '', 0).content = name;
    state.pos = end;
    return true;
  });
}

// --- > [!callout] -----------------------------------------------------------------------------

const CALLOUT_HEAD = /^\[!([^\]\s]+)\]([+-]?)[ \t]*(.*)$/;

function callouts(md: MarkdownIt): void {
  // После разбора блоков и до разбора строк: заголовок callout'а убирается из текста абзаца.
  md.core.ruler.after('block', 'obsidian_callout', (state: StateCore): void => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const open = tokens[i]!;
      if (open.type !== 'blockquote_open') continue;
      const inline = tokens[i + 2];
      if (tokens[i + 1]?.type !== 'paragraph_open' || inline?.type !== 'inline') continue;
      const nl = inline.content.indexOf('\n');
      const head = CALLOUT_HEAD.exec((nl < 0 ? inline.content : inline.content.slice(0, nl)).trim());
      if (!head) continue;
      const meta: CalloutMeta = { type: head[1]!.toLowerCase(), fold: head[2] as CalloutMeta['fold'] };
      const title = head[3]!.trim() || head[1]!.charAt(0).toUpperCase() + head[1]!.slice(1).toLowerCase();
      const titleTokens: Token[] = [];
      state.md.inline.parse(title, state.md, state.env, titleTokens);
      open.type = 'obsidian_callout_open';
      open.meta = meta;
      open.children = titleTokens;
      if (nl < 0) tokens.splice(i + 1, 3); // абзац состоял из одного заголовка
      else inline.content = inline.content.slice(nl + 1);
      let depth = 0;
      for (let j = i; j < tokens.length; j++) {
        depth += tokens[j]!.nesting;
        if (depth === 0) {
          tokens[j]!.type = 'obsidian_callout_close';
          tokens[j]!.meta = meta;
          break;
        }
      }
    }
  });
}

// --- - [ ] задачи ----------------------------------------------------------------------------

function tasks(state: StateCore): void {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i]!;
    if (inline.type !== 'inline' || tokens[i - 1]!.type !== 'paragraph_open' || tokens[i - 2]!.type !== 'list_item_open') continue;
    const first = inline.children?.[0];
    if (first?.type !== 'text') continue;
    const m = /^\[(.)\](?:[ \t]+|$)/.exec(first.content);
    if (!m) continue;
    first.content = first.content.slice(m[0].length);
    const box = new state.Token('obsidian_task', 'input', 0);
    box.meta = { status: m[1]! };
    inline.children!.unshift(box);
    const li = tokens[i - 2]!;
    li.attrJoin('class', 'task-list-item');
    if (m[1] !== ' ') li.attrSet('data-task', m[1]!);
  }
}

// --- ^блоки -----------------------------------------------------------------------------------

const BLOCK_ID = /(?:^|\s)\^([A-Za-z0-9-]+)\s*$/;

/** `текст ^id` — якорь у абзаца (или пункта списка); `^id` отдельной строкой — у предыдущего блока. */
function blockIds(state: StateCore): void {
  const tokens = state.tokens;
  const blocks = new Map<string, BlockInfo>();
  for (let i = 1; i < tokens.length; i++) {
    const inline = tokens[i]!;
    const last = inline.children?.[inline.children.length - 1];
    if (inline.type !== 'inline' || last?.type !== 'text') continue;
    const m = BLOCK_ID.exec(last.content);
    if (!m) continue;
    const id = m[1]!.toLowerCase();
    last.content = last.content.slice(0, m.index);
    const own = tokens[i - 1]!;
    const standalone = own.type === 'paragraph_open' && inline.children!.every((c) => c.type === 'text' && c.content.trim() === '');
    let target: Token | undefined = own.type === 'paragraph_open' && tokens[i - 2]?.type === 'list_item_open' ? tokens[i - 2] : own;
    let startLine = target?.map?.[0];
    if (standalone) {
      own.hidden = true;
      tokens[i + 1]!.hidden = true;
      target = previousBlock(tokens, i - 1);
      startLine = target?.map?.[0];
    }
    if (!target || startLine === undefined) continue;
    const endLine = (standalone ? own.map?.[1] : target.map?.[1]) ?? startLine + 1;
    const anchor = target.attrGet('id') ?? `b-${id}`;
    target.attrSet('id', anchor);
    blocks.set(id, { id: anchor, lines: [startLine, endLine] });
  }
  (state.env as ParseEnv).blocks = blocks;
}

/** Открывающий токен блока, который закончился прямо перед tokens[openIdx]. */
function previousBlock(tokens: Token[], openIdx: number): Token | undefined {
  const level = tokens[openIdx]!.level;
  let j = openIdx - 1;
  while (j >= 0 && tokens[j]!.level !== level) j--;
  if (j < 0) return undefined;
  if (tokens[j]!.nesting === 0) return tokens[j]; // fence, code_block, hr, html_block
  if (tokens[j]!.nesting !== -1) return undefined;
  let depth = 0;
  for (; j >= 0; j--) {
    depth += tokens[j]!.nesting;
    if (depth === 0) return tokens[j];
  }
  return undefined;
}

// --- заголовки --------------------------------------------------------------------------------

function headingIds(state: StateCore): void {
  const used = new Map<string, number>();
  const headings: HeadingInfo[] = [];
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i]!;
    if (open.type !== 'heading_open') continue;
    const text = tokens[i + 1]?.content ?? '';
    const base = `h-${stripHeading(text).toLowerCase().replace(/ /g, '-')}`;
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    const id = open.attrGet('id') ?? (n === 0 ? base : `${base}-${n + 1}`);
    open.attrSet('id', id);
    headings.push({ level: Number(open.tag.slice(1)), text, id, line: open.map?.[0] ?? 0 });
  }
  (state.env as ParseEnv).headings = headings;
}

// --- выравнивание в таблицах ---------------------------------------------------------------------

/** markdown-it выравнивает ячейки атрибутом style, а CSP сайта inline-стили запрещает — переводим в класс. */
function tableAlign(state: StateCore): void {
  for (const t of state.tokens) {
    if ((t.type !== 'th_open' && t.type !== 'td_open') || !t.attrs) continue;
    const align = /text-align:(left|right|center)/.exec(t.attrGet('style') ?? '');
    t.attrs = t.attrs.filter(([k]) => k !== 'style');
    if (align) t.attrJoin('class', `align-${align[1]}`);
  }
}

// --- правила отрисовки ----------------------------------------------------------------------------

function renderRules(md: MarkdownIt): void {
  const r = md.renderer.rules;
  const env = (e: unknown): RenderEnv => e as RenderEnv;

  r.obsidian_link = (tokens, idx, _o, e) => {
    const meta = tokens[idx]!.meta as WikiMeta;
    const hooks = env(e).hooks;
    return hooks ? hooks.wikilink(meta) : esc(meta.alias ?? meta.target);
  };

  r.obsidian_tag = (tokens, idx) => `<span class="tag">#${esc(tokens[idx]!.content)}</span>`;

  r.obsidian_task = (tokens, idx) => {
    const status = (tokens[idx]!.meta as { status: string }).status;
    return `<input type="checkbox" class="task-list-item-checkbox" disabled${status === ' ' ? '' : ' checked'}> `;
  };

  r.obsidian_callout_open = (tokens, idx, options, e, self) => {
    const t = tokens[idx]!;
    const meta = t.meta as CalloutMeta;
    const title = self.renderInline(t.children ?? [], options, e);
    const type = esc(meta.type);
    if (meta.fold === '') return `<div class="callout" data-callout="${type}"><div class="callout-title">${title}</div><div class="callout-content">\n`;
    return `<details class="callout" data-callout="${type}"${meta.fold === '+' ? ' open' : ''}><summary class="callout-title">${title}</summary><div class="callout-content">\n`;
  };

  r.obsidian_callout_close = (tokens, idx) => ((tokens[idx]!.meta as CalloutMeta).fold === '' ? '</div></div>\n' : '</div></details>\n');

  // Markdown-ссылки: href решает публикация; непоказанная ссылка остаётся текстом.
  r.link_open = (tokens, idx, _options, e) => {
    const t = tokens[idx]!;
    const ev = env(e);
    ev.linkOpen ??= [];
    const target = ev.hooks ? ev.hooks.linkHref(t.attrGet('href') ?? '') : null;
    ev.linkOpen.push(target !== null);
    if (!target) return '';
    const attrs: [string, string][] = [['href', target.href], ['class', target.external ? 'external-link' : 'internal-link']];
    if (target.external) attrs.push(['rel', 'noopener noreferrer']);
    const title = t.attrGet('title');
    if (title) attrs.push(['title', title]);
    return `<a ${attrs.map(([k, v]) => `${k}="${esc(v)}"`).join(' ')}>`;
  };
  r.link_close = (_tokens, _idx, _o, e) => (env(e).linkOpen?.pop() ? '</a>' : '');

  r.image = (tokens, idx, options, e, self) => {
    const t = tokens[idx]!;
    const alt = self.renderInlineAsText(t.children ?? [], options, e);
    const hooks = env(e).hooks;
    const src = t.attrGet('src') ?? '';
    return hooks ? hooks.image(src, alt, t.attrGet('title') ?? '') : esc(alt);
  };
}
