import { describe, expect, it } from 'vitest';
import { createMarkdown } from './markdown.js';
import { localTarget, oversizedNote, parseNote, publishFlag, splitFrontmatter, stripComments } from './note.js';

const md = createMarkdown();

describe('свойства', () => {
  it('только в самом начале, между двумя ---', () => {
    expect(splitFrontmatter('---\npublish: false\n---\nТекст')).toEqual({ yaml: 'publish: false', body: 'Текст' });
    expect(splitFrontmatter('Текст\n---\na: 1\n---')).toEqual({ yaml: null, body: 'Текст\n---\na: 1\n---' });
    expect(splitFrontmatter('---\nнезакрытые')).toEqual({ yaml: null, body: '---\nнезакрытые' });
    expect(splitFrontmatter('---\r\ntags: [a]\r\n---\r\nТекст')).toEqual({ yaml: 'tags: [a]\r', body: 'Текст' });
  });

  it('publish: false скрывает, остальное — нет', () => {
    expect(publishFlag('publish: false')).toBe(false);
    expect(publishFlag('publish: "False"')).toBe(false);
    expect(publishFlag('publish: true')).toBe(true);
    expect(publishFlag('publish: no')).toBe(true); // YAML 1.2: no — это строка «no», а не false
    expect(publishFlag('tags: [a]')).toBe(true);
    expect(publishFlag(': битый: yaml: [')).toBe(true);
    expect(publishFlag(null)).toBe(true);
  });
});

describe('%%комментарии%%', () => {
  it('строчные и многострочные вырезаются', () => {
    expect(stripComments('Видно %%тайна%% видно')).toBe('Видно  видно');
    expect(stripComments('до %%тайна\nещё тайна%% после')).toBe('до \n после');
    expect(stripComments('%%\nблок\n\nтайны\n%%\nвидно')).toBe('\n\n\n\n\nвидно');
  });

  it('незакрытый — до конца заметки', () => {
    expect(stripComments('видно %%тайна\n\nи это тоже')).toBe('видно \n\n');
  });

  it('в коде — не комментарий', () => {
    expect(stripComments('```\na %% b %% c\n```\nd %%x%% e')).toBe('```\na %% b %% c\n```\nd  e');
    expect(stripComments('`%%код%%` и %%тайна%%')).toBe('`%%код%%` и ');
    expect(stripComments('~~~~\n%%\n~~~\n%%\n~~~~\nвидно')).toBe('~~~~\n%%\n~~~\n%%\n~~~~\nвидно');
  });
});

describe('разбор заметки', () => {
  it('ссылки и встраивания — для области публикации', () => {
    const p = parseNote(md, [
      'См. [[Регламент#Сроки|регламент]] и [[Отчёт]].',
      '![[схема.png|300]]',
      '[pdf](assets/Договор%20поставки.pdf) и [сайт](https://example.com)',
      '![](img/фото.jpg) ![внешняя](https://example.com/x.png)',
      '> [!note] Про [[Бюджет]]',
      '> текст',
    ].join('\n'));
    expect(p.refs).toEqual([
      { kind: 'link', path: 'Регламент', subpath: '#Сроки' },
      { kind: 'link', path: 'Отчёт', subpath: '' },
      { kind: 'embed', path: 'схема.png', subpath: '' },
      { kind: 'link', path: 'assets/Договор поставки.pdf', subpath: '' },
      { kind: 'embed', path: 'img/фото.jpg', subpath: '' },
      { kind: 'link', path: 'Бюджет', subpath: '' },
    ]);
  });

  it('заголовки с якорями и строками, повторы получают номер', () => {
    const p = parseNote(md, '# План\n\n## Сроки\n\nтекст\n\n## Сроки\n');
    expect(p.headings).toEqual([
      { level: 1, text: 'План', id: 'h-план', line: 0 },
      { level: 2, text: 'Сроки', id: 'h-сроки', line: 2 },
      { level: 2, text: 'Сроки', id: 'h-сроки-2', line: 6 },
    ]);
  });

  it('блоки ^id: в конце абзаца, у пункта списка и отдельной строкой после таблицы', () => {
    const p = parseNote(md, 'Абзац с якорем ^abc\n\n- пункт ^Item-1\n- другой\n\n| a |\n|---|\n| 1 |\n\n^tbl\n');
    expect([...p.blocks.keys()]).toEqual(['abc', 'item-1', 'tbl']);
    expect(p.blocks.get('abc')).toEqual({ id: 'b-abc', lines: [0, 1] });
    expect(p.blocks.get('item-1')).toEqual({ id: 'b-item-1', lines: [2, 3] });
    expect(p.blocks.get('tbl')).toEqual({ id: 'b-tbl', lines: [5, 10] }); // таблица вместе со строкой ^tbl
  });

  it('свойства и комментарии не попадают ни в текст, ни в токены', () => {
    const p = parseNote(md, '---\npublish: false\nsecret: x\n---\nВидно %%тайна%%\n');
    expect(p.publish).toBe(false);
    expect(p.body).toBe('Видно \n');
    expect(p.text).toBe('Видно');
  });

  // Найдено живой проверкой: куски вокруг ссылок склеивались через пробел — «регламент .» в отрывках поиска.
  it('текст для поиска — без лишних пробелов вокруг ссылок, ячейки таблицы через пробел', () => {
    expect(parseNote(md, 'См. [[Регламент|регламент]]. Бюджет — в [[Бюджет]].').text).toBe('См. регламент. Бюджет — в Бюджет.');
    expect(parseNote(md, '| a | b |\n|---|---|\n| 1 | 2 |').text).toBe('a b\n1 2');
    expect(parseNote(md, 'по**лу**жирный').text).toBe('полужирный');
    // заголовок callout'а — своей строкой, <br> — перевод строки (иначе «ОсторожноСроки»)
    expect(parseNote(md, '> [!warning] Осторожно\n> Сроки жёсткие').text).toBe('Осторожно\nСроки жёсткие');
    expect(parseNote(md, '| строка<br>ещё |\n|---|').text).toBe('строка\nещё');
  });

  it('текст для поиска — без разметки', () => {
    const p = parseNote(md, '# Заголовок\n\n**Жирный** и [[Ссылка|подпись]] #тег\n\n```js\nconst x = 1;\n```');
    expect(p.text).toBe('Заголовок\nЖирный и подпись #тег\nconst x = 1;');
  });
});

describe('локальные markdown-ссылки', () => {
  it('декодируются; внешние и схемы — не локальные', () => {
    expect(localTarget('Моя%20заметка.md#Раздел')).toEqual({ path: 'Моя заметка.md', subpath: '#Раздел' });
    expect(localTarget('https://x.ru')).toBeNull();
    expect(localTarget('obsidian://open?vault=x')).toBeNull();
    expect(localTarget('//evil.example')).toBeNull();
    expect(localTarget('%E0%A4%A')).toEqual({ path: '%E0%A4%A', subpath: '' });
  });
});

describe('слишком большая заметка', () => {
  it('не разбирается, но publish: false из начала файла действует', () => {
    expect(oversizedNote('---\npublish: false\n---\nдлинный текст')).toMatchObject({ publish: false, oversized: true, tokens: [], refs: [], text: '' });
    expect(oversizedNote('просто текст').publish).toBe(true);
    expect(parseNote(md, 'обычная').oversized).toBe(false);
  });
});
