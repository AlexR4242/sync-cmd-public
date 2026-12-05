import type MarkdownIt from 'markdown-it';
import type { Token } from 'markdown-it';
import { parse as parseYaml } from 'yaml';
import { parseLinktext } from './links.js';
import type { ParseEnv, WikiMeta } from './markdown.js';
import type { BlockInfo, HeadingInfo } from './subpath.js';

/** Ссылка из заметки: цель как в Obsidian (путь + подпуть); по ним считается, какие файлы видны на сайте. */
export interface Ref {
  kind: 'link' | 'embed';
  path: string;
  subpath: string;
}

/** Разобранная заметка — не зависит от публикации, поэтому кешируется по хешу содержимого. */
export interface Parsed {
  /** false — свойство `publish: false`: заметка не показывается ни в одной публикации */
  publish: boolean;
  /** больше предела размера: в дереве есть, вместо текста — сообщение */
  oversized: boolean;
  /** текст без свойств и комментариев — по нему считаются строки заголовков и блоков */
  body: string;
  tokens: Token[];
  headings: HeadingInfo[];
  blocks: Map<string, BlockInfo>;
  refs: Ref[];
  /** текст без разметки — для поиска */
  text: string;
}

/** Свойства (frontmatter) — только в самом начале: `---` первой строкой и закрывающая `---`. */
export function splitFrontmatter(src: string): { yaml: string | null; body: string } {
  if (!/^---[ \t]*\r?(\n|$)/.test(src)) return { yaml: null, body: src };
  const lines = src.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*\r?$/.test(lines[i]!)) return { yaml: lines.slice(1, i).join('\n'), body: lines.slice(i + 1).join('\n') };
  }
  return { yaml: null, body: src };
}

/** `publish: false` (или строка "false") скрывает заметку; битый YAML ничего не скрывает — как в Obsidian, он просто не читается. */
export function publishFlag(yaml: string | null): boolean {
  if (yaml === null) return true;
  try {
    const props = parseYaml(yaml) as unknown;
    if (props === null || typeof props !== 'object' || Array.isArray(props)) return true;
    const v = (props as Record<string, unknown>).publish;
    return !(v === false || (typeof v === 'string' && v.trim().toLowerCase() === 'false'));
  } catch {
    return true;
  }
}

/** Теги из поля `tags` во frontmatter; битый YAML возвращает пустой список. */
export function frontmatterTags(yaml: string | null): string[] {
  if (yaml === null) return [];
  try {
    const props = parseYaml(yaml) as unknown;
    if (!props || typeof props !== 'object' || Array.isArray(props)) return [];
    const raw = (props as Record<string, unknown>).tags;
    const out: string[] = [];
    const pushTag = (t: string) => {
      const clean = t.trim().replace(/^#/, '');
      if (clean) out.push(clean);
    };
    if (Array.isArray(raw)) {
      for (const item of raw) if (typeof item === 'string') pushTag(item);
    } else if (typeof raw === 'string') {
      for (const part of raw.split(/[\s,]+/)) pushTag(part);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * `%%комментарии%%` не попадают на сайт никогда: вырезаются до разбора — строчные, многострочные
 * и незакрытые (до конца заметки, как в Obsidian). Внутри блоков кода и `кода` — не комментарий.
 */
export function stripComments(src: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  let inComment = false;
  for (const line of src.split('\n')) {
    if (!inComment) {
      const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence !== null) {
        out.push(line);
        if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null;
        continue;
      }
      if (f) {
        fence = f[1]!;
        out.push(line);
        continue;
      }
    }
    let res = '';
    let i = 0;
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf('%%', i);
        if (end < 0) break;
        inComment = false;
        i = end + 2;
        continue;
      }
      if (line[i] === '`') {
        const run = /^`+/.exec(line.slice(i))![0];
        const close = line.indexOf(run, i + run.length);
        if (close < 0) {
          res += line.slice(i);
          break;
        }
        res += line.slice(i, close + run.length);
        i = close + run.length;
        continue;
      }
      if (line.startsWith('%%', i)) {
        inComment = true;
        i += 2;
        continue;
      }
      res += line[i];
      i++;
    }
    out.push(res);
  }
  return out.join('\n');
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Локальная ли markdown-ссылка (путь в хранилище), и её цель после декодирования `%20` и т. п. */
export function localTarget(href: string): { path: string; subpath: string } | null {
  if (href === '' || SCHEME.test(href) || href.startsWith('//')) return null;
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // битая кодировка — берём как есть
  }
  return parseLinktext(decoded);
}

/** Обход токенов с вложенными; leave — после вложенных (заголовок callout'а лежит в children его открытия). */
function walk(tokens: readonly Token[], visit: (t: Token) => void, leave?: (t: Token) => void): void {
  for (const t of tokens) {
    visit(t);
    if (t.children) walk(t.children, visit, leave);
    leave?.(t);
  }
}

function collectRefs(tokens: readonly Token[]): Ref[] {
  const refs: Ref[] = [];
  walk(tokens, (t) => {
    if (t.type === 'obsidian_link') {
      const meta = t.meta as WikiMeta;
      refs.push({ kind: meta.embed ? 'embed' : 'link', ...parseLinktext(meta.target) });
    } else if (t.type === 'link_open' || t.type === 'image') {
      const target = localTarget(t.attrGet(t.type === 'image' ? 'src' : 'href') ?? '');
      if (target) refs.push({ kind: t.type === 'image' ? 'embed' : 'link', ...target });
    }
  });
  return refs;
}

function plainText(tokens: readonly Token[]): string {
  const parts: string[] = [];
  walk(tokens, (t) => {
    switch (t.type) {
      case 'text':
      case 'code_inline':
        parts.push(t.content);
        break;
      case 'obsidian_tag':
        parts.push(`#${t.content}`);
        break;
      case 'obsidian_link': {
        const meta = t.meta as WikiMeta;
        if (!meta.embed) parts.push(meta.alias ?? meta.target);
        break;
      }
      case 'fence':
      case 'code_block':
        parts.push(`\n${t.content}\n`);
        break;
      case 'html_inline':
        if (/^<br\s*\/?>$/i.test(t.content)) parts.push('\n');
        break;
      case 'th_close':
      case 'td_close':
        parts.push(' ');
        break;
      case 'softbreak':
      case 'hardbreak':
      case 'paragraph_close':
      case 'heading_close':
      case 'list_item_close':
      case 'tr_close':
        parts.push('\n');
        break;
    }
  }, (t) => {
    if (t.type === 'obsidian_callout_open') parts.push('\n');
  });
  // Куски склеиваются как есть: пробелы вокруг ссылок и выделений уже стоят в соседнем тексте.
  return parts.join('').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{2,}/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
}

/** Разбор заметки целиком: свойства, комментарии, токены, заголовки, блоки, ссылки, текст для поиска. */
export function parseNote(md: MarkdownIt, raw: string): Parsed {
  const { yaml, body: withComments } = splitFrontmatter(raw.replace(/^\u{FEFF}/u, ''));
  const body = stripComments(withComments);
  const env: ParseEnv = {};
  const tokens = md.parse(body, env);
  return {
    publish: publishFlag(yaml),
    oversized: false,
    body,
    tokens,
    headings: env.headings ?? [],
    blocks: env.blocks ?? new Map(),
    refs: collectRefs(tokens),
    text: plainText(tokens),
  };
}

/**
 * Заметка больше предела не разбирается: по началу файла (`head`) читаются только свойства —
 * `publish: false` действует и здесь, — а на странице вместо текста сообщение.
 */
export function oversizedNote(head: string): Parsed {
  return {
    publish: publishFlag(splitFrontmatter(head.replace(/^\u{FEFF}/u, '')).yaml),
    oversized: true,
    body: '',
    tokens: [],
    headings: [],
    blocks: new Map(),
    refs: [],
    text: '',
  };
}
