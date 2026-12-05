import type { Publication } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFiles, testWorld, zeroHash, type TestWorld } from '../testing/helpers.js';
import { SITE_CSP, parseRange } from './site.js';

const SITE = { host: 'pub.test' };

describe('сайт публикаций', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  let seqs: Record<string, number>;
  let folder: Publication;

  const publish = async (payload: unknown): Promise<Publication> => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/publications`, headers: dev, payload });
    expect(r.statusCode).toBe(201);
    return r.json() as Publication;
  };
  const get = (url: string, headers: Record<string, string> = {}) => w.app.inject({ method: 'GET', url, headers: { ...SITE, ...headers } });
  const path = (url: string): string => new URL(url).pathname;

  beforeAll(async () => {
    w = await testWorld({ PUBLISH_DOMAIN: 'http://pub.test' });
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    seqs = await putFiles(w, dev, {
      'Работа/План.md': '# План\n\nСм. [[Регламент]] и [[Бюджет]].\n\n![[схема.png]]\n\n%%тайная пометка%%',
      'Работа/Регламент.md': 'Правила. Договор подписать до пятницы.',
      'Работа/Черновик.md': '---\npublish: false\n---\nчерновик',
      'Личное/Бюджет.md': 'секрет',
      'assets/схема.png': 'PNGDATA',
      'assets/личное.png': 'PRIVATE',
      '.obsidian/app.json': '{"secret":1}',
    });
    folder = await publish({ kind: 'folder', path: 'Работа' });
  });
  afterAll(() => w.close());

  it('главная папки — список заметок; заметка — с деревом; ссылка вовне — текст; картинка — адрес из области', async () => {
    const home = await get(path(folder.url));
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(home.body).toContain('План');
    expect(home.body).toContain('Регламент');
    expect(home.body).not.toContain('Черновик');

    const note = await get(`${path(folder.url)}%D0%9F%D0%BB%D0%B0%D0%BD`);
    expect(note.statusCode).toBe(200);
    expect(note.body).toContain('<h1 class="pub-title">План</h1>');
    expect(note.body).toMatch(/<a class="internal-link" href="\/rabota-[a-z2-7]{12}\/%D0%A0%D0%B5%D0%B3%D0%BB%D0%B0%D0%BC%D0%B5%D0%BD%D1%82">Регламент<\/a> и Бюджет\./);
    expect(note.body).not.toContain('тайная пометка');
    const img = /<img src="([^"]+)"/.exec(note.body)![1]!;
    const file = await get(img);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('image/png');
    expect(file.body).toBe('PNGDATA');
  });

  it('всё чужое, скрытое и служебное — одинаковое «Не найдено»', async () => {
    const ref = path(folder.url);
    const privateHash = zeroHash(Buffer.from('PRIVATE'));
    const appHash = zeroHash(Buffer.from('{"secret":1}'));
    for (const url of [
      `${ref}%D0%A7%D0%B5%D1%80%D0%BD%D0%BE%D0%B2%D0%B8%D0%BA`, // Черновик — publish: false
      `${ref}..%2F%D0%9B%D0%B8%D1%87%D0%BD%D0%BE%D0%B5%2F%D0%91%D1%8E%D0%B4%D0%B6%D0%B5%D1%82`, // ../Личное/Бюджет
      `${ref}.f/${privateHash}/%D0%BB%D0%B8%D1%87%D0%BD%D0%BE%D0%B5.png`, // файл не из области
      `${ref}.f/${appHash}/app.json`,
      `${ref}.obsidian/app`,
      '/rabota-aaaaaaaaaaaa/',
      '/нет/',
      '/',
    ]) {
      const r = await get(url);
      expect(r.statusCode, url).toBe(404);
      expect(r.body).toContain('Не найдено');
    }
  });

  it('заголовки безопасности: noindex, no-referrer, nosniff; CSP у HTML', async () => {
    const r = await get(path(folder.url));
    expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toBe(SITE_CSP);
    const nf = await get('/nope/');
    expect(nf.headers['content-security-policy']).toBe(SITE_CSP);
    expect(nf.headers['x-robots-tag']).toBe('noindex, nofollow');
    const css = await get(/href="(\/\.s\/[^"]+)"/.exec(r.body)![1]!);
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
    expect((await get('/robots.txt')).body).toBe('User-agent: *\nDisallow: /\n');
  });

  it('на адресе сайта нет API и панели; на основном адресе нет сайта', async () => {
    expect((await get('/v1/vaults', { ...w.session })).statusCode).toBe(404);
    expect((await get('/healthz')).statusCode).toBe(404);
    expect((await get('/index.html')).statusCode).toBe(404);
    const main = await w.app.inject({ method: 'GET', url: path(folder.url), headers: { host: 'sync.test' } });
    expect(main.statusCode).toBe(404);
    expect(main.body).not.toContain('План');
    expect((await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: { ...w.session, host: 'sync.test' } })).statusCode).toBe(200);
  });

  it('ссылка без / и со старым именем — 301 на канонический адрес', async () => {
    const ref = path(folder.url).slice(1, -1);
    expect((await get(`/${ref}`)).headers.location).toBe(`/${ref}/`);
    const secret = ref.slice(-12);
    const old = await get(`/staroe-imya-${secret}/%D0%9F%D0%BB%D0%B0%D0%BD?x=1`);
    expect(old.statusCode).toBe(301);
    expect(old.headers.location).toBe(`/${ref}/%D0%9F%D0%BB%D0%B0%D0%BD?x=1`);
  });

  it('поиск — по заметкам публикации', async () => {
    const r = await get(`${path(folder.url)}.search?q=%D0%B4%D0%BE%D0%B3%D0%BE%D0%B2%D0%BE%D1%80`);
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('<mark>Договор</mark>');
    expect(r.body).not.toContain('секрет');
  });

  it('правка видна сразу после синхронизации', async () => {
    const url = `${path(folder.url)}%D0%A0%D0%B5%D0%B3%D0%BB%D0%B0%D0%BC%D0%B5%D0%BD%D1%82`;
    expect((await get(url)).body).toContain('Правила.');
    seqs = { ...seqs, ...(await putFiles(w, dev, { 'Работа/Регламент.md': 'Новые правила.' }, seqs)) };
    expect((await get(url)).body).toContain('Новые правила.');
  });

  it('ETag страницы — 304 без изменений', async () => {
    const r = await get(path(folder.url));
    expect((await get(path(folder.url), { 'if-none-match': r.headers.etag as string })).statusCode).toBe(304);
  });

  // Найдено живой проверкой: главная показывалась как «index» и дублировалась в дереве.
  it('главная из index: заголовок — имя публикации, в дереве её нет', async () => {
    seqs = { ...seqs, ...(await putFiles(w, dev, { 'Работа/index.md': 'Добро пожаловать' })) };
    const home = await get(path(folder.url));
    expect(home.body).toContain('<title>Работа</title>');
    expect(home.body).toContain('<h1 class="pub-title">Работа</h1>');
    expect(home.body).toContain('Добро пожаловать');
    expect(home.body).not.toMatch(/>index</);
    const byPath = await get(`${path(folder.url)}index`);
    expect(byPath.body).toContain('<h1 class="pub-title">Работа</h1>');
    const note = await get(`${path(folder.url)}%D0%9F%D0%BB%D0%B0%D0%BD`);
    expect(note.body).not.toMatch(/>index</);
  });
});

describe('пароль и новая ссылка', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  let pub: Publication;
  const get = (url: string, headers: Record<string, string> = {}) => w.app.inject({ method: 'GET', url, headers: { ...SITE, ...headers } });
  const login = (ref: string, password: string, next: string, ip = '203.0.113.7') => w.app.inject({
    method: 'POST', url: `${ref}.login`, headers: { ...SITE, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
    payload: new URLSearchParams({ password, next }).toString(),
  });

  beforeAll(async () => {
    w = await testWorld({ PUBLISH_DOMAIN: 'http://pub.test' });
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    await putFiles(w, dev, { 'Отчёт.md': 'Текст отчёта ![[фото.png]]', 'фото.png': 'IMG' });
    pub = (await w.app.inject({ method: 'POST', url: `${base}/publications`, headers: dev, payload: { kind: 'note', path: 'Отчёт.md', password: 'коллегам' } })).json() as Publication;
  });
  afterAll(() => w.close());

  it('без cookie — форма пароля, файлы — «Не найдено»', async () => {
    const ref = new URL(pub.url).pathname;
    const r = await get(ref);
    expect(r.statusCode).toBe(401);
    expect(r.body).toContain('защищена паролем');
    expect(r.body).not.toContain('Текст отчёта');
  });

  it('неверный пароль — 401; верный — cookie и переход назад; чужой next — на главную', async () => {
    const ref = new URL(pub.url).pathname;
    expect((await login(ref, 'не тот', ref)).statusCode).toBe(401);
    const ok = await login(ref, 'коллегам', ref);
    expect(ok.statusCode).toBe(303);
    expect(ok.headers.location).toBe(ref);
    const cookie = String(ok.headers['set-cookie']).split(';')[0]!;
    expect(String(ok.headers['set-cookie'])).toContain('HttpOnly; SameSite=Lax');
    const page = await get(ref, { cookie });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Текст отчёта');
    const img = /<img src="([^"]+)"/.exec(page.body)![1]!;
    expect((await get(img)).statusCode).toBe(404);
    expect((await get(img, { cookie })).body).toBe('IMG');
    expect((await login(ref, 'коллегам', 'https://evil.example/')).headers.location).toBe(ref);
  });

  it('смена пароля и новая ссылка гасят выданные cookie', async () => {
    let ref = new URL(pub.url).pathname;
    const cookie = String((await login(ref, 'коллегам', ref)).headers['set-cookie']).split(';')[0]!;
    await w.app.inject({ method: 'PATCH', url: `${base}/publications/${pub.id}`, headers: dev, payload: { password: 'новыйпароль' } });
    expect((await get(ref, { cookie })).statusCode).toBe(401);
    const cookie2 = String((await login(ref, 'новыйпароль', ref)).headers['set-cookie']).split(';')[0]!;
    const rotated = (await w.app.inject({ method: 'PATCH', url: `${base}/publications/${pub.id}`, headers: dev, payload: { rotate: true } })).json() as Publication;
    expect((await get(ref, { cookie: cookie2 })).statusCode).toBe(404); // старая ссылка
    ref = new URL(rotated.url).pathname;
    expect((await get(ref, { cookie: cookie2 })).statusCode).toBe(401); // новая — пароль заново
  });

  it('подбор: после 5 неудач с одного адреса — пауза, с другого адреса — можно', async () => {
    const list = (await w.app.inject({ method: 'GET', url: `${base}/publications`, headers: dev })).json() as { publications: Publication[] };
    const ref = new URL(list.publications[0]!.url).pathname;
    for (let i = 0; i < 5; i++) expect((await login(ref, 'мимо', ref, '198.51.100.1')).statusCode).toBe(401);
    expect((await login(ref, 'новыйпароль', ref, '198.51.100.1')).statusCode).toBe(429);
    expect((await login(ref, 'новыйпароль', ref, '198.51.100.2')).statusCode).toBe(303);
  });
});

describe('файлы: Range', () => {
  it('разбор заголовка', () => {
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange('bytes=0-3', 10)).toEqual([0, 3]);
    expect(parseRange('bytes=5-', 10)).toEqual([5, 9]);
    expect(parseRange('bytes=-3', 10)).toEqual([7, 9]);
    expect(parseRange('bytes=8-100', 10)).toEqual([8, 9]);
    expect(parseRange('bytes=10-', 10)).toBe('invalid');
    expect(parseRange('bytes=0-1,3-4', 10)).toBeNull();
  });

  it('206 из нескольких кусков', async () => {
    const w = await testWorld({ PUBLISH_DOMAIN: 'http://pub.test' });
    const dev = (await w.pairDevice('pc')).headers;
    const base = `/v1/vaults/${w.vaultId}`;
    const parts = [Buffer.from('0123456789'), Buffer.from('abcdefghij')];
    for (const p of parts) await w.app.inject({ method: 'PUT', url: `${base}/chunks/${zeroHash(p)}`, headers: { ...dev, 'content-type': 'application/octet-stream' }, payload: p });
    const whole = Buffer.concat(parts);
    await w.app.inject({ method: 'POST', url: `${base}/blobs`, headers: dev, payload: { hash: zeroHash(whole), size: 20, chunks: parts.map((p) => zeroHash(p)) } });
    await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops: [{ op: 'put', path: 'запись.mp3', kind: 'file', hash: zeroHash(whole), size: 20, mtime: 1, prevSeq: null }] } });
    await putFiles(w, dev, { 'Подкаст.md': '![[запись.mp3]]' });
    const pub = (await w.app.inject({ method: 'POST', url: `${base}/publications`, headers: dev, payload: { kind: 'note', path: 'Подкаст.md' } })).json() as Publication;
    const page = await w.app.inject({ method: 'GET', url: new URL(pub.url).pathname, headers: SITE });
    const src = /<audio controls preload="metadata" src="([^"]+)"/.exec(page.body)![1]!;
    const r = await w.app.inject({ method: 'GET', url: src, headers: { ...SITE, range: 'bytes=8-12' } });
    expect(r.statusCode).toBe(206);
    expect(r.headers['content-range']).toBe('bytes 8-12/20');
    expect(r.headers['content-type']).toBe('audio/mpeg');
    expect(r.body).toBe('89abc');
    await w.close();
  });
});

describe('публикации 2.0: slug, обратные ссылки, навигация, TTL, raw .md, индексация', () => {
  it('обратные ссылки, хлебные крошки, пред/след, скачать .md, slug, robots.txt и срок действия', async () => {
    let now = 1_000_000;
    const w = await testWorld({ PUBLISH_DOMAIN: 'http://pub.test', clock: () => now });
    const dev = (await w.pairDevice('pc')).headers;
    const base = `/v1/vaults/${w.vaultId}`;
    await putFiles(w, dev, {
      'Блог/Введение.md': 'Начало. См. [[Итоги]].\n%%скрыто%%',
      'Блог/Детали/Итоги.md': 'Конец.\n```js\nconsole.log(1);\n```',
    });
    const pub = (
      await w.app.inject({
        method: 'POST',
        url: `${base}/publications`,
        headers: dev,
        payload: { kind: 'folder', path: 'Блог', slug: 'team-blog', title: 'Блог команды', description: 'Заметки', robotsIndex: true },
      })
    ).json() as Publication;
    expect(pub.url).toBe('http://pub.test/team-blog/');

    // Ссылка без завершающего / редиректит на /team-blog/
    const redir = await w.app.inject({ method: 'GET', url: '/team-blog', headers: SITE });
    expect(redir.statusCode).toBe(301);
    expect(redir.headers.location).toBe('/team-blog/');

    // Страница с обратными ссылками, хлебными крошками, пред/след и index, follow
    const page = await w.app.inject({
      method: 'GET',
      url: '/team-blog/%D0%94%D0%B5%D1%82%D0%B0%D0%BB%D0%B8/%D0%98%D1%82%D0%BE%D0%B3%D0%B8',
      headers: SITE,
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers['x-robots-tag']).toBe('index, follow');
    expect(page.body).toContain('Ссылки сюда');
    expect(page.body).toContain('Введение');
    expect(page.body).toContain('pub-breadcrumbs');
    expect(page.body).toContain('Скачать .md');
    expect(page.body).toContain('Введение →');
    expect(page.body).toContain('<meta property="og:description" content="Заметки">');

    // Внешний SITE_JS отдаётся и содержит кнопку копирования кода
    const jsPath = /<script defer src="(\/\.s\/[^"]+)"/.exec(page.body)![1]!;
    const js = await w.app.inject({ method: 'GET', url: jsPath, headers: SITE });
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain('pub-copy-btn');

    // robots.txt открывает только публикации с robotsIndex: true
    const robots = await w.app.inject({ method: 'GET', url: '/robots.txt', headers: SITE });
    expect(robots.body).toContain('Allow: /team-blog/');

    // ?raw=1 отдаёт чистый markdown без %%комментариев%%
    const raw = await w.app.inject({ method: 'GET', url: '/team-blog/%D0%92%D0%B2%D0%B5%D0%B4%D0%B5%D0%BD%D0%B8%D0%B5?raw=1', headers: SITE });
    expect(raw.statusCode).toBe(200);
    expect(raw.headers['content-type']).toContain('text/markdown');
    expect(raw.body).toContain('Начало.');
    expect(raw.body).not.toContain('скрыто');

    // Срок действия истёк -> 404
    await w.app.inject({ method: 'PATCH', url: `${base}/publications/${pub.id}`, headers: dev, payload: { expiresAt: now + 5000 } });
    now += 6000;
    const expired = await w.app.inject({ method: 'GET', url: '/team-blog/', headers: SITE });
    expect(expired.statusCode).toBe(404);
    await w.close();
  });
});
