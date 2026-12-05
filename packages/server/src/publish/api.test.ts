import type { Publication, PublicationListRes } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFiles, testWorld, type TestWorld } from '../testing/helpers.js';

describe('API публикаций', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  const post = (payload: unknown, headers = dev) => w.app.inject({ method: 'POST', url: `${base}/publications`, headers, payload });
  const list = async (headers = dev) => (await w.app.inject({ method: 'GET', url: `${base}/publications`, headers })).json() as PublicationListRes;

  beforeAll(async () => {
    w = await testWorld({ PUBLISH_DOMAIN: 'http://pub.test' });
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    await putFiles(w, dev, {
      'Работа/План.md': 'план',
      'Работа/Черновик.md': '---\npublish: false\n---\nчерновик',
      'Заметка.md': 'одна',
      'assets/схема.png': 'PNG',
    });
  });
  afterAll(() => w.close());

  it('публикация папки: ссылка на сайт, счётчики, повтор — та же публикация', async () => {
    const r = await post({ kind: 'folder', path: 'Работа' });
    expect(r.statusCode).toBe(201);
    const p = r.json() as Publication;
    expect(p).toMatchObject({ kind: 'folder', path: 'Работа', hasPassword: false, status: 'ok', notes: 1, hiddenNotes: 1 });
    expect(p.url).toMatch(/^http:\/\/pub\.test\/rabota-[a-z2-7]{12}\/$/);
    const again = await post({ kind: 'folder', path: 'Работа' });
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(p.id);
  });

  it('список — для устройства и для панели', async () => {
    const l = await list();
    expect(l).toMatchObject({ enabled: true, reason: null, baseUrl: 'http://pub.test' });
    expect(l.publications.map((p) => p.path)).toEqual(['Работа']);
    expect((await list(w.session)).publications).toHaveLength(1);
  });

  it('ошибки: нет пути, не тот вид, скрытая заметка, скрытый путь, короткий пароль', async () => {
    expect((await post({ kind: 'folder', path: 'Нет' })).json()).toMatchObject({ code: 'path-not-found' });
    expect((await post({ kind: 'note', path: 'Нет.md' })).json()).toMatchObject({ code: 'path-not-found' });
    expect((await post({ kind: 'note', path: 'Работа' })).json()).toMatchObject({ code: 'bad-request' });
    expect((await post({ kind: 'folder', path: 'Заметка.md' })).json()).toMatchObject({ code: 'bad-request' });
    expect((await post({ kind: 'note', path: 'assets/схема.png' })).json()).toMatchObject({ code: 'bad-request' });
    expect((await post({ kind: 'note', path: 'Работа/Черновик.md' })).json()).toMatchObject({ code: 'hidden' });
    expect((await post({ kind: 'folder', path: '.obsidian' })).statusCode).toBe(400);
    expect((await post({ kind: 'note', path: 'Заметка.md', password: '123' })).statusCode).toBe(400);
  });

  it('пароль, новая ссылка, снятие', async () => {
    const p = (await post({ kind: 'note', path: 'Заметка.md', password: 'коллегам' })).json() as Publication;
    expect(p.hasPassword).toBe(true);
    const patch = (payload: unknown) => w.app.inject({ method: 'PATCH', url: `${base}/publications/${p.id}`, headers: dev, payload });
    expect((await patch({ password: null })).json()).toMatchObject({ hasPassword: false });
    const rotated = (await patch({ rotate: true })).json() as Publication;
    expect(rotated.url).not.toBe(p.url);
    expect((await patch({ rotate: true, password: null })).statusCode).toBe(400);

    const meta = (await patch({ title: 'Заголовок', description: 'Описание', slug: 'my-note', robotsIndex: true, expiresAt: Date.now() + 60_000 })).json() as Publication;
    expect(meta).toMatchObject({ title: 'Заголовок', description: 'Описание', slug: 'my-note', robotsIndex: true });
    expect(meta.url).toBe('http://pub.test/my-note/');
    expect((await patch({ slug: 'panel' })).statusCode).toBe(400);
    const rotatedAfterSlug = (await patch({ rotate: true })).json() as Publication;
    expect(rotatedAfterSlug.slug).toBeNull();
    expect(rotatedAfterSlug.url).not.toBe('http://pub.test/my-note/');

    expect((await w.app.inject({ method: 'DELETE', url: `${base}/publications/${p.id}`, headers: dev })).statusCode).toBe(204);
    expect((await w.app.inject({ method: 'DELETE', url: `${base}/publications/${p.id}`, headers: dev })).statusCode).toBe(204);
    expect((await patch({ rotate: true })).statusCode).toBe(404);
  });

  // requestUrl Obsidian на Android подставляет к DELETE без тела content-type: application/x-www-form-urlencoded
  // (найдено на эмуляторе): пустое тело — это отсутствие тела, какой бы тип ни стоял.
  it.each(['application/x-www-form-urlencoded', 'application/json'])('снятие без тела с content-type %s — тоже 204', async (type) => {
    const p = (await post({ kind: 'note', path: 'Заметка.md' })).json() as Publication;
    const r = await w.app.inject({ method: 'DELETE', url: `${base}/publications/${p.id}`, headers: { ...dev, 'content-type': type, 'content-length': '0' } });
    expect(r.statusCode).toBe(204);
    expect((await list()).publications.map((x) => x.path)).not.toContain('Заметка.md');
  });

  it('непустое тело неизвестного типа — по-прежнему 415', async () => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/publications`, headers: { ...dev, 'content-type': 'text/csv' }, payload: 'kind,path' });
    expect(r.statusCode).toBe(415);
  });

  it('чужое устройство — 403', async () => {
    const other = await w.createVault('другое');
    const r = await w.app.inject({ method: 'GET', url: `${base}/publications`, headers: { 'x-protocol-version': '1', authorization: `Bearer ${other.token}` } });
    expect(r.statusCode).toBe(403);
  });

  it('удаление хранилища удаляет и публикации', async () => {
    const r = await w.app.inject({ method: 'DELETE', url: base, headers: w.session, payload: { name: 'test' } });
    expect(r.statusCode).toBe(200);
    expect(await w.db.selectFrom('publications').selectAll().execute()).toEqual([]);
  });
});

describe('когда публиковать нельзя', () => {
  it('PUBLISH_DOMAIN не задан — выключено', async () => {
    const w = await testWorld();
    const dev = (await w.pairDevice('pc')).headers;
    await putFiles(w, dev, { 'a.md': 'x' });
    const url = `/v1/vaults/${w.vaultId}/publications`;
    expect((await w.app.inject({ method: 'GET', url, headers: dev })).json()).toEqual({ enabled: false, reason: 'disabled', baseUrl: null, publications: [] });
    expect((await w.app.inject({ method: 'POST', url, headers: dev, payload: { kind: 'note', path: 'a.md' } })).json()).toMatchObject({ code: 'publish-disabled' });
    await w.close();
  });

  it('хранилище с E2EE — нельзя', async () => {
    const w = await testWorld({ PUBLISH_DOMAIN: 'pub.test' }, { e2ee: true });
    const dev = (await w.pairDevice('pc')).headers;
    const url = `/v1/vaults/${w.vaultId}/publications`;
    expect((await w.app.inject({ method: 'GET', url, headers: dev })).json()).toMatchObject({ enabled: false, reason: 'e2ee' });
    expect((await w.app.inject({ method: 'POST', url, headers: dev, payload: { kind: 'folder', path: 'x' } })).json()).toMatchObject({ code: 'e2ee' });
    await w.close();
  });
});
