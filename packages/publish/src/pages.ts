import type { SearchHit } from './search.js';
import type { HeadingInfo } from './subpath.js';
import type { TreeNode } from './tree.js';

/** Общее для всех страниц публикации. */
export interface SiteInfo {
  /** корень публикации: `/<ref>/` */
  base: string;
  /** имя публикации — имя папки или заметки */
  name: string;
  /** у папки есть дерево и поиск */
  folder: boolean;
  cssHref: string;
  /** опциональный скрипт улучшений (тема, копирование кода) */
  jsHref?: string;
  description?: string | null;
  robotsIndex?: boolean;
}

export interface BreadcrumbItem {
  label: string;
  href: string | null;
}

export interface NavLink {
  title: string;
  href: string;
}

export interface NotePage {
  site: SiteInfo;
  title: string;
  /** очищенный HTML тела заметки */
  bodyHtml: string;
  headings: readonly HeadingInfo[];
  /** дерево папки; null — у публикации-заметки */
  tree: TreeNode[] | null;
  /** путь текущей заметки — выделяется в дереве */
  current: string | null;
  href(path: string): string;
  breadcrumbs?: readonly BreadcrumbItem[];
  backlinks?: readonly NavLink[];
  prev?: NavLink | null;
  next?: NavLink | null;
  rawHref?: string;
  description?: string | null;
  canonicalUrl?: string;
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Текст заголовка для оглавления: без `[[…]]`, `**`, `==` и прочей разметки. */
export function headingLabel(text: string): string {
  return text.replace(/!?\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_m, target: string, alias: string | undefined) => alias ?? target).replace(/\*\*|__|==|~~|`/g, '').trim();
}

function layout(o: {
  title: string;
  cssHref: string;
  body: string;
  jsHref?: string;
  description?: string | null;
  robotsIndex?: boolean;
  canonicalUrl?: string;
}): string {
  const robots = o.robotsIndex ? 'index, follow' : 'noindex, nofollow';
  const desc = o.description?.trim() ?? '';
  const meta = [
    `<meta name="robots" content="${robots}">`,
    desc ? `<meta name="description" content="${esc(desc)}">` : '',
    `<meta property="og:type" content="article">`,
    `<meta property="og:title" content="${esc(o.title)}">`,
    desc ? `<meta property="og:description" content="${esc(desc)}">` : '',
    o.canonicalUrl ? `<meta property="og:url" content="${esc(o.canonicalUrl)}">` : '',
    `<meta name="twitter:card" content="summary">`,
    o.canonicalUrl ? `<link rel="canonical" href="${esc(o.canonicalUrl)}">` : '',
  ].filter(Boolean).join('\n');
  const script = o.jsHref ? `\n<script defer src="${esc(o.jsHref)}"></script>` : '';
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${meta}
<meta name="referrer" content="no-referrer">
<title>${esc(o.title)}</title>
<link rel="stylesheet" href="${esc(o.cssHref)}">${script}
</head>
<body>
${o.body}
</body>
</html>
`;
}

function header(site: SiteInfo, query = ''): string {
  const search = site.folder
    ? `<form class="pub-search" action="${esc(site.base)}.search" method="get" role="search"><input type="search" name="q" value="${esc(query)}" placeholder="Поиск" aria-label="Поиск по публикации"></form>`
    : '';
  const themeBtn = site.jsHref ? `<button type="button" class="pub-theme-btn" aria-label="Переключить тему">Тема: авто</button>` : '';
  return `<header class="pub-header"><a class="pub-name" href="${esc(site.base)}">${esc(site.name)}</a>${search}${themeBtn}</header>`;
}

function treeHtml(nodes: readonly TreeNode[], current: string | null, href: (path: string) => string): string {
  const items = nodes.map((n) => {
    if (n.type === 'note') {
      const cur = n.path === current ? ' class="current" aria-current="page"' : '';
      return `<li class="tree-note"><a href="${esc(href(n.path))}"${cur}>${esc(n.name)}</a></li>`;
    }
    const open = current !== null && current.startsWith(`${n.path}/`) ? ' open' : '';
    return `<li class="tree-folder"><details${open}><summary>${esc(n.name)}</summary>${treeHtml(n.children, current, href)}</details></li>`;
  });
  return `<ul>${items.join('')}</ul>`;
}

function outlineHtml(headings: readonly HeadingInfo[]): string {
  if (headings.length < 2) return '';
  const min = Math.min(...headings.map((h) => h.level));
  const items = headings.map((h) => `<li class="lvl-${h.level - min + 1}"><a href="#${esc(encodeURIComponent(h.id))}">${esc(headingLabel(h.text))}</a></li>`);
  return `<nav class="pub-outline" aria-label="На этой странице"><div class="pub-side-title">На этой странице</div><ul>${items.join('')}</ul></nav>`;
}

/** Страница с деревом (у папки), заметкой по центру и оглавлением справа. */
function page(o: {
  site: SiteInfo;
  title: string;
  main: string;
  tree: TreeNode[] | null;
  current: string | null;
  href: (path: string) => string;
  outline: string;
  query?: string;
  description?: string | null;
  canonicalUrl?: string;
}): string {
  const tree = o.tree ? `<nav class="pub-tree" aria-label="Заметки"><div class="pub-side-title">Заметки</div>${treeHtml(o.tree, o.current, o.href)}</nav>` : '';
  const toggles = [
    tree ? '<input type="checkbox" id="pub-tree-toggle" class="pub-toggle">' : '',
    o.outline ? '<input type="checkbox" id="pub-outline-toggle" class="pub-toggle">' : '',
  ].join('');
  const bar = tree || o.outline
    ? `<div class="pub-mobile-bar">${tree ? '<label for="pub-tree-toggle">Заметки</label>' : ''}${o.outline ? '<label for="pub-outline-toggle">На этой странице</label>' : ''}</div>`
    : '';
  const cls = ['pub-layout', tree ? '' : 'no-tree', o.outline ? '' : 'no-outline'].filter(Boolean).join(' ');
  return layout({
    title: o.title === o.site.name ? o.site.name : `${o.title} · ${o.site.name}`,
    cssHref: o.site.cssHref,
    jsHref: o.site.jsHref,
    description: o.description ?? o.site.description,
    robotsIndex: o.site.robotsIndex,
    canonicalUrl: o.canonicalUrl,
    body: `${header(o.site, o.query)}
<div class="${cls}">${toggles}${bar}${tree}<main class="pub-main">${o.main}</main>${o.outline}</div>`,
  });
}

function breadcrumbsHtml(items: readonly BreadcrumbItem[] | undefined): string {
  if (!items || items.length < 2) return '';
  const parts = items.map((it) => (it.href ? `<a href="${esc(it.href)}">${esc(it.label)}</a>` : `<span>${esc(it.label)}</span>`));
  return `<nav class="pub-breadcrumbs" aria-label="Навигация">${parts.join('<span aria-hidden="true">/</span>')}</nav>`;
}

function backlinksHtml(items: readonly NavLink[] | undefined): string {
  if (!items || items.length === 0) return '';
  return `<section class="pub-backlinks"><h2>Ссылки сюда</h2><ul>${items.map((b) => `<li><a href="${esc(b.href)}">${esc(b.title)}</a></li>`).join('')}</ul></section>`;
}

function prevNextHtml(prev: NavLink | null | undefined, next: NavLink | null | undefined): string {
  if (!prev && !next) return '';
  const p = prev ? `<a class="prev" href="${esc(prev.href)}">← ${esc(prev.title)}</a>` : '<span></span>';
  const n = next ? `<a class="next" href="${esc(next.href)}">${esc(next.title)} →</a>` : '';
  return `<nav class="pub-prevnext" aria-label="Соседние заметки">${p}${n}</nav>`;
}

export function notePage(p: NotePage): string {
  const actions = p.rawHref ? `<div class="pub-note-actions"><a class="pub-raw-link" href="${esc(p.rawHref)}">Скачать .md</a></div>` : '';
  return page({
    site: p.site, title: p.title, tree: p.tree, current: p.current, href: p.href, outline: outlineHtml(p.headings),
    description: p.description, canonicalUrl: p.canonicalUrl,
    main: `<article class="markdown">${breadcrumbsHtml(p.breadcrumbs)}<h1 class="pub-title">${esc(p.title)}</h1>${actions}\n${p.bodyHtml}${backlinksHtml(p.backlinks)}${prevNextHtml(p.prev, p.next)}</article>`,
  });
}

/** Главная папки без index: список всех заметок. */
export function listPage(site: SiteInfo, tree: TreeNode[], href: (path: string) => string): string {
  const main = tree.length === 0
    ? `<article class="markdown"><h1 class="pub-title">${esc(site.name)}</h1><p class="pub-muted">Здесь пока нет заметок.</p></article>`
    : `<article class="markdown pub-list"><h1 class="pub-title">${esc(site.name)}</h1>${treeHtml(tree, null, href)}</article>`;
  return page({ site, title: site.name, main, tree, current: null, href, outline: '' });
}

export function searchPage(site: SiteInfo, tree: TreeNode[], href: (path: string) => string, query: string, hits: readonly SearchHit[]): string {
  const results = hits.length === 0
    ? `<p class="pub-muted">${query.trim() ? 'Ничего не найдено.' : 'Введите запрос.'}</p>`
    : `<ol class="pub-results">${hits.map((h) => `<li><a href="${esc(href(h.path))}">${esc(h.title)}</a><p>${h.snippet}</p></li>`).join('')}</ol>`;
  return page({
    site, title: 'Поиск', tree, current: null, href, outline: '', query,
    main: `<article class="markdown"><h1 class="pub-title">Поиск${query.trim() ? `: ${esc(query.trim())}` : ''}</h1>${results}</article>`,
  });
}

export function loginPage(site: SiteInfo, next: string, error: string | null): string {
  return layout({
    title: site.name,
    cssHref: site.cssHref,
    body: `<main class="pub-center"><h1>${esc(site.name)}</h1><p class="pub-muted">Эта публикация защищена паролем.</p>
<form class="pub-login" method="post" action="${esc(site.base)}.login"><input type="hidden" name="next" value="${esc(next)}"><input type="password" name="password" required autofocus aria-label="Пароль" placeholder="Пароль"><button type="submit">Открыть</button></form>
${error ? `<p class="pub-error">${esc(error)}</p>` : ''}</main>`,
  });
}

/** Одна и та же страница для неизвестной, снятой, устаревшей ссылки и пути вне публикации. */
export function notFoundPage(cssHref: string): string {
  return layout({ title: 'Не найдено', cssHref, body: '<main class="pub-center"><h1>Не найдено</h1><p class="pub-muted">Такой страницы нет. Возможно, ссылка устарела.</p></main>' });
}

export function errorPage(cssHref: string): string {
  return layout({ title: 'Ошибка', cssHref, body: '<main class="pub-center"><h1>Что-то пошло не так</h1><p class="pub-muted">Попробуйте обновить страницу чуть позже.</p></main>' });
}

export const TOO_LARGE_HTML = '<p class="pub-muted">Заметка слишком большая для показа.</p>';
