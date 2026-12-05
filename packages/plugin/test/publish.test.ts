import { NetworkError, type RestClient, type RestRequest } from '@sync-cmd/engine';
import type { Publication } from '@sync-cmd/protocol';
import { describe, expect, it } from 'vitest';
import { PublishApi, PublishError } from '../src/publish/api.js';
import { coveringPublication, describePublication, describePublishError, isHiddenPath, isPublishFalse, ownPublication, plural } from '../src/publish/logic.js';

const pub = (over: Partial<Publication>): Publication => ({
  id: 'id', kind: 'folder', path: 'Работа', url: 'https://pub.example.com/rabota-aaaaaaaaaaaa/', hasPassword: false,
  status: 'ok', notes: 3, hiddenNotes: 0, createdAt: 1, updatedAt: 1, ...over,
});

describe('где видна заметка — для значка в шапке', () => {
  const pubs = [
    pub({ id: 'f1', path: 'Работа' }),
    pub({ id: 'f2', path: 'Работа/Проекты' }),
    pub({ id: 'n1', kind: 'note', path: 'Работа/Проекты/План.md' }),
    pub({ id: 'gone', path: 'Архив', status: 'missing' }),
  ];

  it('собственная публикация заметки важнее папки; иначе ближайшая папка', () => {
    expect(coveringPublication(pubs, 'Работа/Проекты/План.md', false)?.id).toBe('n1');
    expect(coveringPublication(pubs, 'Работа/Проекты/Другое.md', false)?.id).toBe('f2');
    expect(coveringPublication(pubs, 'Работа/Регламент.md', false)?.id).toBe('f1');
  });

  it('не видна: publish: false, скрытый путь, вне публикаций, пропавшая публикация, «Работа-2»', () => {
    expect(coveringPublication(pubs, 'Работа/Проекты/План.md', true)).toBeNull();
    expect(coveringPublication(pubs, 'Работа/.скрытое/x.md', false)).toBeNull();
    expect(coveringPublication(pubs, 'Личное/Бюджет.md', false)).toBeNull();
    expect(coveringPublication(pubs, 'Архив/Старое.md', false)).toBeNull();
    expect(coveringPublication(pubs, 'Работа-2/x.md', false)).toBeNull();
  });

  it('своя публикация — по виду и пути', () => {
    expect(ownPublication(pubs, 'folder', 'Работа')?.id).toBe('f1');
    expect(ownPublication(pubs, 'note', 'Работа')).toBeNull();
  });

  it('publish: false — булево или строка', () => {
    expect([false, 'false', ' FALSE ', true, 'no', undefined, null, 0].map(isPublishFalse)).toEqual([true, true, true, false, false, false, false, false]);
    expect(isHiddenPath('.obsidian/app.json')).toBe(true);
    expect(isHiddenPath('Работа/План.md')).toBe(false);
  });
});

describe('тексты', () => {
  it('описание публикации', () => {
    expect(describePublication(pub({ notes: 14, hiddenNotes: 2, hasPassword: true }))).toBe('Папка · 14 заметок · 2 скрыты свойством publish: false · с паролем');
    expect(describePublication(pub({ kind: 'note', path: 'a.md' }))).toBe('Заметка · без пароля');
    expect(describePublication(pub({ status: 'missing' }))).toMatch(/^Папка не найдена на сервере/);
    expect(describePublication(pub({ kind: 'note', status: 'hidden' }))).toBe('Скрыта свойством publish: false');
  });

  it('склонение', () => {
    expect([1, 2, 5, 11, 21, 22, 25, 112].map((n) => plural(n, 'заметка', 'заметки', 'заметок'))).toEqual([
      '1 заметка', '2 заметки', '5 заметок', '11 заметок', '21 заметка', '22 заметки', '25 заметок', '112 заметок',
    ]);
  });

  it('ошибки по-человечески', () => {
    expect(describePublishError('offline')).toMatch(/Нет связи/);
    expect(describePublishError('hidden')).toMatch(/publish: false/);
    expect(describePublishError('e2ee')).toMatch(/зашифровано/);
    expect(describePublishError('http-502')).toBe('Сервер ответил ошибкой (http-502).');
    // bad-request приходит на любое отклонённое действие, не только на публикацию (снятие на Android показывало «нельзя опубликовать»)
    expect(describePublishError('bad-request', 'Unsupported Media Type')).toBe('Сервер не принял запрос: Unsupported Media Type');
    expect(describePublishError('bad-request')).toBe('Сервер не принял запрос.');
  });
});

describe('API публикаций', () => {
  function fake(status: number, body: unknown, fail?: Error): { rest: RestClient; calls: RestRequest[] } {
    const calls: RestRequest[] = [];
    return {
      calls,
      rest: {
        async request(req) {
          calls.push(req);
          if (fail) throw fail;
          return { status, json: () => body, bytes: () => new Uint8Array() };
        },
      },
    };
  }

  it('запросы: путь, метод, тело', async () => {
    const f = fake(200, pub({}));
    const api = new PublishApi(f.rest, 'v1');
    await api.create('folder', 'Работа');
    await api.create('note', 'a.md', 'коллегам');
    await api.setPassword('p1', null);
    await api.rotate('p1');
    await api.rebind('p1', 'Job');
    expect(f.calls.map((c) => [c.method, c.path, c.json])).toEqual([
      ['POST', '/vaults/v1/publications', { kind: 'folder', path: 'Работа' }],
      ['POST', '/vaults/v1/publications', { kind: 'note', path: 'a.md', password: 'коллегам' }],
      ['PATCH', '/vaults/v1/publications/p1', { password: null }],
      ['PATCH', '/vaults/v1/publications/p1', { rotate: true }],
      ['PATCH', '/vaults/v1/publications/p1', { path: 'Job' }],
    ]);
  });

  it('ошибка сервера — код из ответа; нет сети — offline', async () => {
    await expect(new PublishApi(fake(404, { error: 'x', code: 'path-not-found' }).rest, 'v1').create('folder', 'Нет')).rejects.toMatchObject({ code: 'path-not-found' });
    await expect(new PublishApi(fake(502, null).rest, 'v1').list()).rejects.toMatchObject({ code: 'http-502' });
    const offline = new PublishApi(fake(0, null, new NetworkError('ECONNREFUSED')).rest, 'v1');
    await expect(offline.list()).rejects.toBeInstanceOf(PublishError);
    await expect(offline.list()).rejects.toMatchObject({ code: 'offline' });
  });

  it('снятие — 204 без тела', async () => {
    await expect(new PublishApi(fake(204, null).rest, 'v1').remove('p1')).resolves.toBeUndefined();
  });
});
