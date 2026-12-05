import { describe, expect, it } from 'vitest';
import { SITE_CSS } from './css.js';
import { SITE_JS } from './js.js';
import { listPage, loginPage, notFoundPage, notePage, searchPage, type SiteInfo } from './pages.js';
import { normalizeForSearch, searchDocs } from './search.js';
import { buildTree, homeNote } from './tree.js';
import { fileUrl, makeRef, notePathFromUrl, noteUrl, secretOf, slugify } from './urls.js';

describe('дерево и главная', () => {
  const notes = ['Р/Б.md', 'Р/а/Я.md', 'Р/а/б/В.md', 'Р/Заметка 10.md', 'Р/Заметка 9.md', 'Р/Р.md'];

  it('папки, затем заметки; по алфавиту с числами', () => {
    const tree = buildTree('Р', notes);
    expect(tree.map((n) => `${n.type}:${n.name}`)).toEqual(['folder:а', 'note:Б', 'note:Заметка 9', 'note:Заметка 10', 'note:Р']);
    const a = tree[0]!;
    expect(a.type === 'folder' && a.children.map((n) => n.name)).toEqual(['б', 'Я']);
  });

  it('главная — index, иначе заметка с именем папки, иначе нет', () => {
    expect(homeNote('Р', [...notes, 'Р/Index.md'])).toBe('Р/Index.md');
    expect(homeNote('Р', notes)).toBe('Р/Р.md');
    expect(homeNote('Р', ['Р/а/Р.md'])).toBeNull();
  });
});

describe('поиск', () => {
  const docs = [
    { path: 'a.md', title: 'Договор поставки', text: 'Сроки поставки и оплата.' },
    { path: 'b.md', title: 'План', text: 'Подписать договора до пятницы. Ёлка в офисе.' },
    { path: 'c.md', title: 'Разное', text: 'Ничего про это <b>тег</b>.' },
  ];

  it('начало слова, все слова запроса, без регистра, ё = е; название выше', () => {
    expect(searchDocs(docs, 'ДОГОВОР').map((h) => h.path)).toEqual(['a.md', 'b.md']);
    expect(searchDocs(docs, 'договор пятниц').map((h) => h.path)).toEqual(['b.md']);
    expect(searchDocs(docs, 'елка').map((h) => h.path)).toEqual(['b.md']);
    expect(searchDocs(docs, 'овор')).toEqual([]);
    expect(searchDocs(docs, '  ')).toEqual([]);
  });

  it('отрывок экранирован, найденное — в <mark>', () => {
    expect(searchDocs(docs, 'тег')[0]!.snippet).toBe('Ничего про это &lt;b&gt;<mark>тег</mark>&lt;/b&gt;.');
    expect(searchDocs(docs, 'договор')[1]!.snippet).toBe('Подписать <mark>договор</mark>а до пятницы. Ёлка в офисе.');
  });

  it('нормализация не меняет длину строки', () => {
    expect(normalizeForSearch('ЁЖ İ')).toHaveLength('ЁЖ İ'.length);
  });
});

describe('адреса', () => {
  it('slug из имени, ссылка — slug-секрет, секрет находится из ссылки', () => {
    expect(slugify('Рабочие заметки')).toBe('rabochie-zametki');
    expect(slugify('Щука & Co. 2026!')).toBe('shchuka-co-2026');
    expect(slugify('日本')).toBe('');
    expect(makeRef('Работа/Рабочие заметки', 'k3fzxq2m7p4d')).toBe('rabochie-zametki-k3fzxq2m7p4d');
    expect(makeRef('日本.md', 'k3fzxq2m7p4d')).toBe('k3fzxq2m7p4d');
    expect(secretOf('rabochie-zametki-k3fzxq2m7p4d')).toBe('k3fzxq2m7p4d');
    expect(secretOf('k3fzxq2m7p4d')).toBe('k3fzxq2m7p4d');
    expect(secretOf('старое-имя-k3fzxq2m7p4d')).toBeNull();
    expect(secretOf('rabochie-zametki-K3FZXQ2M7P4D')).toBeNull();
    expect(secretOf('.search')).toBeNull();
  });

  it('адрес заметки и файла', () => {
    expect(noteUrl('r-k3fzxq2m7p4d', 'folder', 'Работа', 'Работа/Проекты/План запуска.md')).toBe('/r-k3fzxq2m7p4d/%D0%9F%D1%80%D0%BE%D0%B5%D0%BA%D1%82%D1%8B/%D0%9F%D0%BB%D0%B0%D0%BD%20%D0%B7%D0%B0%D0%BF%D1%83%D1%81%D0%BA%D0%B0');
    expect(noteUrl('r-k3fzxq2m7p4d', 'note', 'Работа/План.md', 'Работа/План.md')).toBe('/r-k3fzxq2m7p4d/');
    expect(fileUrl('r-k3fzxq2m7p4d', 'ab'.repeat(32), 'assets/схема 1.png')).toBe(`/r-k3fzxq2m7p4d/.f/${'ab'.repeat(32)}/%D1%81%D1%85%D0%B5%D0%BC%D0%B0%201.png`);
  });

  it('путь из адреса: декодируется и проверяется', () => {
    expect(notePathFromUrl('Работа', '%D0%9F%D1%80%D0%BE%D0%B5%D0%BA%D1%82%D1%8B/%D0%9F%D0%BB%D0%B0%D0%BD')).toBe('Работа/Проекты/План.md');
    for (const bad of ['..%2F..%2FЛичное%2FБюджет', '%2e%2e/x', '.obsidian/app', 'a//b', 'a/%2F', '%E0%A4%A', 'x/.скрытое', 'a\\b']) {
      expect(notePathFromUrl('Работа', bad)).toBeNull();
    }
  });
});

describe('страницы', () => {
  const site: SiteInfo = { base: '/r-k3fzxq2m7p4d/', name: 'Рабочие <заметки>', folder: true, cssHref: '/.s/site.abc.css' };
  const href = (p: string) => `/r-k3fzxq2m7p4d/${p}`;

  it('заметка: дерево с текущей, оглавление, поиск; всё экранировано; без скриптов', () => {
    const html = notePage({
      site, title: 'План', bodyHtml: '<p>тело</p>', current: 'Р/а/План.md', href,
      headings: [{ level: 2, text: 'Сроки **важно**', id: 'h-сроки-важно', line: 0 }, { level: 3, text: '[[Регламент|Правила]]', id: 'h-x', line: 2 }],
      tree: [{ type: 'folder', name: 'а', path: 'Р/а', children: [{ type: 'note', name: 'План', path: 'Р/а/План.md' }] }],
    });
    expect(html).toContain('<title>План · Рабочие &lt;заметки&gt;</title>');
    expect(html).toContain('<details open><summary>а</summary>');
    expect(html).toContain('class="current" aria-current="page"');
    expect(html).toContain('<li class="lvl-1"><a href="#h-%D1%81%D1%80%D0%BE%D0%BA%D0%B8-%D0%B2%D0%B0%D0%B6%D0%BD%D0%BE">Сроки важно</a></li><li class="lvl-2"><a href="#h-x">Правила</a></li>');
    expect(html).toContain('action="/r-k3fzxq2m7p4d/.search"');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).not.toMatch(/<script|style=/);
  });

  it('заметка без заголовков — без оглавления; публикация-заметка — без дерева и поиска', () => {
    const html = notePage({ site: { ...site, folder: false }, title: 'План', bodyHtml: '', current: null, href, headings: [], tree: null });
    expect(html).toContain('class="pub-layout no-tree no-outline"');
    expect(html).not.toContain('pub-search');
  });

  it('список, поиск, пароль, не найдено', () => {
    expect(listPage(site, [], href)).toContain('Здесь пока нет заметок');
    expect(searchPage(site, [], href, 'x', [])).toContain('Ничего не найдено');
    expect(searchPage(site, [], href, 'x', [{ path: 'a.md', title: 'A', snippet: '<mark>x</mark>' }])).toContain('<li><a href="/r-k3fzxq2m7p4d/a.md">A</a><p><mark>x</mark></p></li>');
    const login = loginPage(site, '/r-k3fzxq2m7p4d/План', 'Неверный пароль');
    expect(login).toContain('action="/r-k3fzxq2m7p4d/.login"');
    expect(login).toContain('name="next" value="/r-k3fzxq2m7p4d/План"');
    expect(login).toContain('Неверный пароль');
    expect(notFoundPage('/.s/x.css')).toContain('Не найдено');
    expect(notFoundPage('/.s/x.css')).not.toContain('Рабочие');
  });

  it('Публикации 2.0: OG-теги, крошки, обратные ссылки, пред/след, .md, тема, индексация и печать', () => {
    const html = notePage({
      site: { ...site, jsHref: '/.s/site.123.js', description: 'Краткое описание', robotsIndex: true },
      title: 'План',
      bodyHtml: '<pre><code>const x = 1;</code></pre>',
      current: 'Р/а/План.md',
      href,
      headings: [],
      tree: null,
      breadcrumbs: [{ label: 'Рабочие <заметки>', href: '/r-k3fzxq2m7p4d/' }, { label: 'а', href: null }, { label: 'План', href: null }],
      backlinks: [{ title: 'Итоги', href: '/r-k3fzxq2m7p4d/Итоги' }],
      prev: { title: 'Введение', href: '/r-k3fzxq2m7p4d/Введение' },
      next: { title: 'Бюджет', href: '/r-k3fzxq2m7p4d/Бюджет' },
      rawHref: '/r-k3fzxq2m7p4d/План?raw=1',
      canonicalUrl: 'https://pub.example/r/Plan',
    });
    expect(html).toContain('<meta name="robots" content="index, follow">');
    expect(html).toContain('<meta property="og:description" content="Краткое описание">');
    expect(html).toContain('<meta property="og:url" content="https://pub.example/r/Plan">');
    expect(html).toContain('pub-theme-btn');
    expect(html).toContain('pub-breadcrumbs');
    expect(html).toContain('Скачать .md');
    expect(html).toContain('Ссылки сюда');
    expect(html).toContain('← Введение');
    expect(html).toContain('Бюджет →');
    expect(html).toContain('<script defer src="/.s/site.123.js"></script>');
    expect(SITE_CSS).toContain('@media print');
    expect(SITE_JS).toContain('pub-copy-btn');
  });
});
