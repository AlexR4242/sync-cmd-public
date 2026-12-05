import { describe, expect, it } from 'vitest';
import { VaultIndex } from './links.js';
import { createMarkdown } from './markdown.js';
import { parseNote, type Parsed } from './note.js';
import { renderNote, type RenderContext } from './render.js';

const md = createMarkdown();

/** Мини-сайт: заметки (путь → текст), видимые заметки и файлы; адреса — /r/… */
function site(notes: Record<string, string>, visible: string[], files: string[] = [], other: string[] = []) {
  const parsed = new Map<string, Parsed>(Object.entries(notes).map(([p, raw]) => [p, parseNote(md, raw)]));
  const ctx: RenderContext = {
    index: new VaultIndex([...Object.keys(notes), ...files, ...other]),
    noteHref: (p) => (visible.includes(p) ? `/r/${encodeURI(p.replace(/\.md$/, ''))}` : null),
    fileHref: (p) => (files.includes(p) ? `/r/.f/h${files.indexOf(p)}/${encodeURIComponent(p.split('/').pop()!)}` : null),
    parsed: (p) => parsed.get(p) ?? null,
  };
  return (path: string) => renderNote(md, ctx, path, parsed.get(path)!);
}

describe('ссылки', () => {
  const render = site({
    'Работа/План.md': 'См. [[Регламент#Сроки|регламент]], [[Бюджет]], [[Нет такой]] и [[#Итоги]].\n\n## Итоги',
    'Работа/Регламент.md': '# Регламент\n\n## Сроки',
    'Личное/Бюджет.md': 'секрет',
  }, ['Работа/План.md', 'Работа/Регламент.md']);

  it('в область — ссылка с якорем раздела; вне области и в никуда — обычный текст', () => {
    const html = render('Работа/План.md');
    expect(html).toContain('<a class="internal-link" href="/r/%D0%A0%D0%B0%D0%B1%D0%BE%D1%82%D0%B0/%D0%A0%D0%B5%D0%B3%D0%BB%D0%B0%D0%BC%D0%B5%D0%BD%D1%82#h-%D1%81%D1%80%D0%BE%D0%BA%D0%B8">регламент</a>');
    expect(html).toContain(', Бюджет, Нет такой и ');
    expect(html).not.toContain('Личное');
    expect(html).toContain('>Итоги</a>');
    expect(html).toContain('<h2 id="h-итоги">Итоги</h2>');
  });
});

describe('markdown-ссылки и картинки', () => {
  const render = site({
    'a.md': '[план](b.md#Сроки) [сайт](https://example.com) [obs](obsidian://open?vault=x) [файл](assets/Договор%20поставки.pdf) [js](javascript:alert(1))\n\n![](https://example.com/x.png) ![фото|200](assets/фото.jpg)',
    'b.md': '## Сроки',
  }, ['a.md', 'b.md'], ['assets/Договор поставки.pdf', 'assets/фото.jpg']);

  it('локальные — по правилам Obsidian, внешние — с rel, прочие схемы — текстом', () => {
    const html = render('a.md');
    expect(html).toContain('<a href="/r/b#h-%D1%81%D1%80%D0%BE%D0%BA%D0%B8" class="internal-link">план</a>');
    expect(html).toContain('<a href="https://example.com" class="external-link" rel="noopener noreferrer">сайт</a>');
    expect(html).toContain(' obs ');
    expect(html).toContain('<a href="/r/.f/h0/%D0%94%D0%BE%D0%B3%D0%BE%D0%B2%D0%BE%D1%80%20%D0%BF%D0%BE%D1%81%D1%82%D0%B0%D0%B2%D0%BA%D0%B8.pdf" class="internal-link">файл</a>');
    expect(html).not.toContain('href="javascript'); // markdown-it не делает такую ссылку ссылкой — остаётся текст
    expect(html).toContain('<img src="https://example.com/x.png" alt="" loading="lazy" />');
    expect(html).toContain('<img src="/r/.f/h1/%D1%84%D0%BE%D1%82%D0%BE.jpg" alt="фото" width="200" loading="lazy" />');
  });
});

describe('встраивания', () => {
  const render = site({
    'a.md': '![[схема.png|300]]\n\n![[запись.mp3]]\n\n![[видео.mp4]]\n\n![[отчёт.pdf]]\n\n![[тайна.png]]\n\n![[b]]\n\n![[b#Второй]]\n\n![[b#^blk]]\n\n![[Скрытая]]\n\n![[a]]',
    'b.md': '# Первый\n\nтекст первого\n\n# Второй\n\nтекст второго\n\nабзац с якорем ^blk',
    'Скрытая.md': 'не показывать',
  }, ['a.md', 'b.md'], ['схема.png', 'запись.mp3', 'видео.mp4', 'отчёт.pdf'], ['тайна.png']);

  it('картинки с размером, аудио и видео с плеером, прочее — ссылка на файл', () => {
    const html = render('a.md');
    expect(html).toContain('<img src="/r/.f/h0/%D1%81%D1%85%D0%B5%D0%BC%D0%B0.png" alt="схема.png" width="300" loading="lazy" />');
    expect(html).toContain('<audio controls preload="metadata" src="/r/.f/h1/');
    expect(html).toContain('<video controls preload="metadata" src="/r/.f/h2/');
    expect(html).toContain('<a class="internal-link file-link" href="/r/.f/h3/%D0%BE%D1%82%D1%87%D1%91%D1%82.pdf">отчёт.pdf</a>');
    expect(html).not.toContain('.f/h4'); // тайна.png не в области
    expect(html).toContain('тайна.png');
  });

  it('заметка — целиком, разделом или блоком; вне области и сама себя — текстом', () => {
    const html = render('a.md');
    expect(html).toContain('<div class="embed"><div class="embed-title"><a class="internal-link" href="/r/b">b</a></div><h1 id="h-первый">Первый</h1>');
    expect(html).toMatch(/href="\/r\/b#h-%D0%B2%D1%82%D0%BE%D1%80%D0%BE%D0%B9">b &gt; Второй<\/a><\/div><h1 id="h-второй">Второй<\/h1>\s*<p>текст второго<\/p>\s*<p id="b-blk">абзац с якорем<\/p>\s*<\/div>/);
    expect(html).toMatch(/b &gt; \^blk<\/a><\/div><p id="b-blk">абзац с якорем<\/p>\s*<\/div>/);
    expect(html).toContain('Скрытая');
    expect(html).not.toContain('не показывать');
    expect(html.match(/class="embed"/g)).toHaveLength(3);
  });
});

describe('синтаксис Obsidian', () => {
  const render = site({
    'a.md': [
      '> [!warning] Осторожно',
      '> текст внутри',
      '',
      '> [!tip]- Свёрнутый',
      '> скрыто',
      '',
      '- [ ] купить',
      '- [x] сделано',
      '',
      'Текст #тег и #123 и ==важное==[^1]',
      '',
      '[^1]: сноска',
      '',
      '```js',
      'const x = 1;',
      '```',
      '',
      '| a | b |',
      '|--:|:-:|',
      '| 1 | 2 |',
    ].join('\n'),
  }, ['a.md']);
  const html = render('a.md');

  it('callout — блок с типом и заголовком; сворачиваемый — details', () => {
    expect(html).toContain('<div class="callout" data-callout="warning"><div class="callout-title">Осторожно</div><div class="callout-content">\n<p>текст внутри</p>\n</div></div>');
    expect(html).toContain('<details class="callout" data-callout="tip"><summary class="callout-title">Свёрнутый</summary>');
  });

  it('задачи — галочки только для чтения', () => {
    expect(html).toContain('<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled /> купить</li>');
    expect(html).toContain('<li class="task-list-item" data-task="x"><input type="checkbox" class="task-list-item-checkbox" disabled checked /> сделано</li>');
  });

  it('теги, выделение, сноски, подсветка кода, выравнивание в таблице — классами, без style', () => {
    expect(html).toContain('<span class="tag">#тег</span> и #123 и <mark>важное</mark>');
    expect(html).toContain('<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>');
    expect(html).toContain('<li id="fn1" class="footnote-item">');
    expect(html).toContain('<code class="language-js"><span class="hljs-keyword">const</span>');
    expect(html).toContain('<th class="align-right">a</th>');
    expect(html).not.toContain('style=');
  });
});

describe('HTML внутри заметок', () => {
  const render = site({
    'a.md': '<div class="x" style="color:red" onclick="alert(1)" id="evil">div</div>\n\n<script>alert(1)</script>\n\n<iframe src="https://evil.example"></iframe>\n\n<span>текст</span> <img src="https://example.com/i.png" onerror="alert(1)"> <a href="javascript:alert(1)">клик</a>\n\n<input type="text" value="x"> <input type="checkbox" checked>',
  }, ['a.md']);
  const html = render('a.md');

  it('скрипты, фреймы, стили, обработчики и чужие классы и id вырезаются', () => {
    expect(html).toContain('<div>div</div>');
    expect(html).not.toMatch(/script|iframe|onclick|onerror|style=|evil|javascript/);
    expect(html).toContain('<span>текст</span> <img src="https://example.com/i.png" /> <a>клик</a>');
    expect(html).not.toContain('type="text"');
    expect(html).toContain('<input type="checkbox" checked disabled />');
  });
});
