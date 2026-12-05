import type { CommitOp, Publication } from '@sync-cmd/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { putFiles, testWorld, zeroHash, type TestWorld } from '../testing/helpers.js';

/** Переименования так, как их передаёт движок: файлы — rename, папки — удаление старой и создание новой. */
describe('публикация идёт за переименованием', () => {
  let w: TestWorld;
  let dev: Record<string, string>;
  let base: string;
  let seqs: Record<string, number>;

  const commit = async (ops: CommitOp[]): Promise<Record<string, number>> => {
    const r = await w.app.inject({ method: 'POST', url: `${base}/commit`, headers: dev, payload: { baseSeq: 0, ops } });
    expect(r.statusCode).toBe(200);
    return Object.fromEntries((r.json().results as { path: string; seq: number }[]).map((x) => [x.path, x.seq]));
  };
  const dir = (path: string): CommitOp => ({ op: 'put', path, kind: 'dir', hash: null, size: 0, mtime: 1, prevSeq: null });
  const rename = (fromPath: string, path: string, text: string): CommitOp => ({
    op: 'rename', fromPath, path, kind: 'file', hash: zeroHash(Buffer.from(text)), size: Buffer.byteLength(text), mtime: 1, prevSeq: seqs[fromPath]!,
  });
  const publish = async (kind: 'note' | 'folder', path: string): Promise<Publication> =>
    (await w.app.inject({ method: 'POST', url: `${base}/publications`, headers: dev, payload: { kind, path } })).json() as Publication;
  const pubs = async (): Promise<Publication[]> => (await w.app.inject({ method: 'GET', url: `${base}/publications`, headers: dev })).json().publications;

  beforeEach(async () => {
    w = await testWorld({ PUBLISH_DOMAIN: 'http://pub.test' });
    dev = (await w.pairDevice('pc')).headers;
    base = `/v1/vaults/${w.vaultId}`;
    seqs = { ...(await commit([dir('Работа'), dir('Работа/Проекты'), dir('Архив')])), ...(await putFiles(w, dev, { 'Работа/План.md': 'план', 'Работа/Проекты/Запуск.md': 'запуск', 'Архив/Старое.md': 'старое', 'Заметка.md': 'одна' })) };
  });

  it('заметка: rename своего пути — публикация на новом пути, ссылка та же', async () => {
    const p = await publish('note', 'Заметка.md');
    await commit([rename('Заметка.md', 'Папка/Заметка-2.md', 'одна')]);
    const [after] = await pubs();
    expect(after).toMatchObject({ id: p.id, path: 'Папка/Заметка-2.md', status: 'ok' });
    expect(after!.url.slice(-14)).toBe(p.url.slice(-14)); // секрет тот же, slug — по новому имени
  });

  it('папка: все файлы уехали в новую, старая удалена — публикация переехала', async () => {
    const p = await publish('folder', 'Работа');
    await commit([
      dir('Job'), dir('Job/Проекты'),
      rename('Работа/План.md', 'Job/План.md', 'план'),
      rename('Работа/Проекты/Запуск.md', 'Job/Проекты/Запуск.md', 'запуск'),
      { op: 'delete', path: 'Работа/Проекты', prevSeq: seqs['Работа/Проекты']! },
      { op: 'delete', path: 'Работа', prevSeq: seqs['Работа']! },
    ]);
    expect(await pubs()).toMatchObject([{ id: p.id, path: 'Job', status: 'ok', notes: 2 }]);
  });

  it('переезд по частям в разных коммитах тоже распознаётся', async () => {
    await publish('folder', 'Работа');
    await commit([dir('Job'), rename('Работа/План.md', 'Job/План.md', 'план')]);
    expect((await pubs())[0]!.path).toBe('Работа');
    await commit([
      dir('Job/Проекты'), rename('Работа/Проекты/Запуск.md', 'Job/Проекты/Запуск.md', 'запуск'),
      { op: 'delete', path: 'Работа/Проекты', prevSeq: seqs['Работа/Проекты']! }, { op: 'delete', path: 'Работа', prevSeq: seqs['Работа']! },
    ]);
    expect((await pubs())[0]!.path).toBe('Job');
  });

  it('влили в папку со своим содержимым — не переезжает, «не найдено»', async () => {
    await publish('folder', 'Работа');
    await commit([
      dir('Архив/Проекты'),
      rename('Работа/План.md', 'Архив/План.md', 'план'),
      rename('Работа/Проекты/Запуск.md', 'Архив/Проекты/Запуск.md', 'запуск'),
      { op: 'delete', path: 'Работа/Проекты', prevSeq: seqs['Работа/Проекты']! },
      { op: 'delete', path: 'Работа', prevSeq: seqs['Работа']! },
    ]);
    expect(await pubs()).toMatchObject([{ path: 'Работа', status: 'missing', notes: 0 }]);
  });

  it('файлы разъехались по разным папкам — не переезжает; вручную привязать можно, ссылка та же', async () => {
    const p = await publish('folder', 'Работа');
    await commit([
      dir('A'), dir('B/Проекты'),
      rename('Работа/План.md', 'A/План.md', 'план'),
      rename('Работа/Проекты/Запуск.md', 'B/Проекты/Запуск.md', 'запуск'),
      { op: 'delete', path: 'Работа/Проекты', prevSeq: seqs['Работа/Проекты']! },
      { op: 'delete', path: 'Работа', prevSeq: seqs['Работа']! },
    ]);
    expect((await pubs())[0]).toMatchObject({ path: 'Работа', status: 'missing' });
    const r = await w.app.inject({ method: 'PATCH', url: `${base}/publications/${p.id}`, headers: dev, payload: { path: 'B' } });
    expect(r.json()).toMatchObject({ id: p.id, path: 'B', status: 'ok', notes: 1 });
    expect((r.json() as Publication).url.slice(-14)).toBe(p.url.slice(-14));
  });

  it('удалённая и восстановленная папка — снова работает', async () => {
    await publish('folder', 'Архив');
    await commit([{ op: 'delete', path: 'Архив/Старое.md', prevSeq: seqs['Архив/Старое.md']! }, { op: 'delete', path: 'Архив', prevSeq: seqs['Архив']! }]);
    expect((await pubs())[0]).toMatchObject({ path: 'Архив', status: 'missing' });
    await putFiles(w, dev, { 'Архив/Старое.md': 'старое' });
    expect((await pubs())[0]).toMatchObject({ path: 'Архив', status: 'ok', notes: 1 });
  });
});
