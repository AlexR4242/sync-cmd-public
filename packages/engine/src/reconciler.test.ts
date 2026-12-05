import type { EntryState } from '@sync-cmd/protocol';
import { describe, expect, it } from 'vitest';
import { classifyLocal, classifyRemote, detectLocalRenames, ownEchoBases, reconcile, type ReconcileInput } from './reconciler.js';
import type { Action, LocalStat, PathEntry } from './types.js';

const H1 = '1'.repeat(64);
const H2 = '2'.repeat(64);
const H3 = '3'.repeat(64);
const ME = 'dev-me';
const OTHER = 'dev-other';

const base = (path: string, hash: string | null, seq: number, over: Partial<PathEntry> = {}): PathEntry => ({
  path, kind: hash === null ? 'dir' : 'file', hash, size: hash === null ? 0 : 10, seq, localMtime: 1000, localSize: 10, materialized: true, ...over,
});
const local = (path: string, hash: string | null, over: Partial<LocalStat> = {}): LocalStat => ({
  path, kind: hash === null ? 'dir' : 'file', size: hash === null ? 0 : 10, mtime: 2000, hash, ...over,
});
const remote = (path: string, hash: string | null, seq: number, over: Partial<EntryState> = {}): EntryState => ({
  path, kind: hash === null ? 'dir' : 'file', hash, size: hash === null ? 0 : 10, mtime: 3000, deleted: false, seq, deviceId: OTHER, ts: 1, ...over,
});
const tomb = (path: string, seq: number): EntryState => ({ path, kind: 'file', hash: null, size: 0, mtime: 0, deleted: true, seq, deviceId: OTHER, ts: 1 });

function run(parts: { base?: PathEntry[]; local?: [string, LocalStat | undefined][]; remote?: EntryState[] }): Action[] {
  const input: ReconcileInput = {
    base: new Map((parts.base ?? []).map((b) => [b.path, b])),
    local: new Map(parts.local ?? []),
    remote: new Map((parts.remote ?? []).map((r) => [r.path, r])),
    deviceId: ME,
  };
  return reconcile(input);
}
const only = (actions: Action[], path: string) => actions.filter((a) => a.path === path);

describe('classifyLocal', () => {
  it('нет base, есть файл → new', () => expect(classifyLocal(undefined, local('a', H1), true)).toBe('new'));
  it('есть base, файла нет → missing', () => expect(classifyLocal(base('a', H1, 1), undefined, true)).toBe('missing'));
  it('хеш совпал → same', () => expect(classifyLocal(base('a', H1, 1), local('a', H1), true)).toBe('same'));
  it('хеш отличается → modified', () => expect(classifyLocal(base('a', H1, 1), local('a', H2), true)).toBe('modified'));
  it('не сканировался → same', () => expect(classifyLocal(base('a', H1, 1), undefined, false)).toBe('same'));
  it('не материализован и отсутствует → same', () =>
    expect(classifyLocal(base('a', H1, 1, { materialized: false }), undefined, true)).toBe('same'));
});

describe('classifyRemote', () => {
  it('нет изменений на сервере → same', () => expect(classifyRemote(base('a', H1, 1), undefined)).toBe('same'));
  it('нет base, есть запись → new', () => expect(classifyRemote(undefined, remote('a', H1, 5))).toBe('new'));
  it('tombstone при base → deleted', () => expect(classifyRemote(base('a', H1, 1), tomb('a', 5))).toBe('deleted'));
  it('tombstone без base → same', () => expect(classifyRemote(undefined, tomb('a', 5))).toBe('same'));
  it('тот же хеш → same, другой → modified', () => {
    expect(classifyRemote(base('a', H1, 1), remote('a', H1, 5))).toBe('same');
    expect(classifyRemote(base('a', H1, 1), remote('a', H2, 5))).toBe('modified');
  });
});

describe('матрица решений', () => {
  it('same/same без remote → ничего', () => {
    expect(run({ base: [base('a', H1, 1)], local: [['a', local('a', H1)]] })).toEqual([]);
  });
  it('same/same с remote (тот же хеш, новый seq) → adopt', () => {
    const r = remote('a', H1, 7);
    expect(run({ base: [base('a', H1, 1)], local: [['a', local('a', H1)]], remote: [r] })).toEqual([{ type: 'adopt', path: 'a', entry: r }]);
  });
  it('same/modified → download', () => {
    const r = remote('a', H2, 7);
    expect(run({ base: [base('a', H1, 1)], local: [['a', local('a', H1)]], remote: [r] })).toEqual([{ type: 'download', path: 'a', entry: r }]);
  });
  it('same/deleted → deleteLocal', () => {
    expect(run({ base: [base('a', H1, 1)], local: [['a', local('a', H1)]], remote: [tomb('a', 7)] })).toEqual([{ type: 'deleteLocal', path: 'a', seq: 7 }]);
  });
  it('нет base, локально нет, remote new → download', () => {
    const r = remote('a', H1, 7);
    expect(run({ local: [['a', undefined]], remote: [r] })).toEqual([{ type: 'download', path: 'a', entry: r }]);
  });
  it('modified/same → upload с prevSeq из base', () => {
    expect(run({ base: [base('a', H1, 4)], local: [['a', local('a', H2)]] })).toEqual([
      { type: 'upload', path: 'a', kind: 'file', hash: H2, size: 10, mtime: 2000, prevSeq: 4 },
    ]);
  });
  it('modified/modified с разными хешами → conflict', () => {
    const b = base('a', H1, 4);
    const l = local('a', H2);
    const r = remote('a', H3, 9);
    expect(run({ base: [b], local: [['a', l]], remote: [r] })).toEqual([{ type: 'conflict', path: 'a', local: l, remote: r, base: b }]);
  });
  it('modified/modified с одинаковыми хешами → adopt', () => {
    const r = remote('a', H2, 9);
    expect(run({ base: [base('a', H1, 4)], local: [['a', local('a', H2)]], remote: [r] })).toEqual([{ type: 'adopt', path: 'a', entry: r }]);
  });
  it('modified/deleted → resurrect с prevSeq tombstone', () => {
    expect(run({ base: [base('a', H1, 4)], local: [['a', local('a', H2)]], remote: [tomb('a', 9)] })).toEqual([
      { type: 'resurrect', path: 'a', kind: 'file', hash: H2, size: 10, mtime: 2000, prevSeq: 9 },
    ]);
  });
  it('missing/same → uploadDelete', () => {
    expect(run({ base: [base('a', H1, 4)], local: [['a', undefined]] })).toEqual([{ type: 'uploadDelete', path: 'a', prevSeq: 4 }]);
  });
  it('missing/modified → remote побеждает: download', () => {
    const r = remote('a', H2, 9);
    expect(run({ base: [base('a', H1, 4)], local: [['a', undefined]], remote: [r] })).toEqual([{ type: 'download', path: 'a', entry: r }]);
  });
  it('missing/deleted → adopt tombstone (снимок забывает путь)', () => {
    const t = tomb('a', 9);
    expect(run({ base: [base('a', H1, 4)], local: [['a', undefined]], remote: [t] })).toEqual([{ type: 'adopt', path: 'a', entry: t }]);
  });
  it('new/same → upload с prevSeq null', () => {
    expect(run({ local: [['a', local('a', H1)]] })).toEqual([{ type: 'upload', path: 'a', kind: 'file', hash: H1, size: 10, mtime: 2000, prevSeq: null }]);
  });
  it('new поверх чужого tombstone → upload с prevSeq null', () => {
    expect(run({ local: [['a', local('a', H1)]], remote: [tomb('a', 9)] })).toEqual([
      { type: 'upload', path: 'a', kind: 'file', hash: H1, size: 10, mtime: 2000, prevSeq: null },
    ]);
  });
  it('new/new с одинаковым хешем → adopt', () => {
    const r = remote('a', H1, 9);
    expect(run({ local: [['a', local('a', H1)]], remote: [r] })).toEqual([{ type: 'adopt', path: 'a', entry: r }]);
  });
  it('new/new с разными хешами → conflict без base', () => {
    const l = local('a', H1);
    const r = remote('a', H2, 9);
    expect(run({ local: [['a', l]], remote: [r] })).toEqual([{ type: 'conflict', path: 'a', local: l, remote: r, base: null }]);
  });
  it('новая папка локально → upload kind dir', () => {
    expect(run({ local: [['d', local('d', null)]] })).toEqual([{ type: 'upload', path: 'd', kind: 'dir', hash: null, size: 0, mtime: 2000, prevSeq: null }]);
  });
});

describe('эхо собственных коммитов', () => {
  it('эхо без локальных изменений → только adopt', () => {
    const r = remote('a', H2, 9, { deviceId: ME });
    expect(run({ base: [base('a', H1, 4)], local: [['a', local('a', H2)]], remote: [r] })).toEqual([{ type: 'adopt', path: 'a', entry: r }]);
  });
  it('эхо, а локально уже новая правка → adopt + upload поверх нашего seq', () => {
    const r = remote('a', H2, 9, { deviceId: ME });
    const actions = run({ base: [base('a', H1, 4)], local: [['a', local('a', H3)]], remote: [r] });
    expect(actions).toContainEqual({ type: 'adopt', path: 'a', entry: r });
    expect(actions).toContainEqual({ type: 'upload', path: 'a', kind: 'file', hash: H3, size: 10, mtime: 2000, prevSeq: 9 });
  });
  it('эхо, а файл локально переехал → adopt + uploadRename', () => {
    const r = remote('a', H2, 9, { deviceId: ME });
    const actions = run({ base: [base('a', H1, 4)], local: [['a', undefined], ['b', local('b', H2)]], remote: [r] });
    expect(actions).toContainEqual({ type: 'adopt', path: 'a', entry: r });
    expect(actions).toContainEqual({ type: 'uploadRename', fromPath: 'a', path: 'b', kind: 'file', hash: H2, size: 10, mtime: 2000, prevSeq: 9 });
  });
  it('эхо для непросканированного пути → только adopt', () => {
    const r = remote('a', H2, 9, { deviceId: ME });
    expect(run({ base: [base('a', H1, 4)], remote: [r] })).toEqual([{ type: 'adopt', path: 'a', entry: r }]);
  });
});

describe('переименования', () => {
  it('detectLocalRenames: пропавший и новый с одним хешем → пара', () => {
    const input: ReconcileInput = {
      base: new Map([['old/a.md', base('old/a.md', H1, 4)]]),
      local: new Map([['old/a.md', undefined], ['new/a.md', local('new/a.md', H1)]]),
      remote: new Map(),
      deviceId: ME,
    };
    expect(detectLocalRenames(input)).toEqual([{ from: 'old/a.md', to: 'new/a.md' }]);
  });

  it('локальное перемещение папки из 3 файлов → 3 uploadRename, ничего лишнего', () => {
    const actions = run({
      base: [base('d/1.md', H1, 1), base('d/2.md', H2, 2), base('d/3.md', H3, 3)],
      local: [['d/1.md', undefined], ['d/2.md', undefined], ['d/3.md', undefined],
        ['e/1.md', local('e/1.md', H1)], ['e/2.md', local('e/2.md', H2)], ['e/3.md', local('e/3.md', H3)]],
    });
    expect(actions.map((a) => a.type).sort()).toEqual(['uploadRename', 'uploadRename', 'uploadRename']);
    expect(actions).toContainEqual({ type: 'uploadRename', fromPath: 'd/2.md', path: 'e/2.md', kind: 'file', hash: H2, size: 10, mtime: 2000, prevSeq: 2 });
  });

  it('удалённое переименование при нетронутом локальном файле → renameLocal', () => {
    const rB = remote('b.md', H1, 8);
    const actions = run({
      base: [base('a.md', H1, 4)],
      local: [['a.md', local('a.md', H1)], ['b.md', undefined]],
      remote: [tomb('a.md', 7), rB],
    });
    expect(actions).toEqual([{ type: 'renameLocal', fromPath: 'a.md', path: 'b.md', entry: rB }]);
  });

  it('удалённое переименование при локально изменённом файле → renameLocal + upload нового пути', () => {
    const rB = remote('b.md', H1, 8);
    const actions = run({
      base: [base('a.md', H1, 4)],
      local: [['a.md', local('a.md', H2)], ['b.md', undefined]],
      remote: [tomb('a.md', 7), rB],
    });
    expect(actions).toContainEqual({ type: 'renameLocal', fromPath: 'a.md', path: 'b.md', entry: rB });
    expect(only(actions, 'b.md')).toContainEqual({ type: 'upload', path: 'b.md', kind: 'file', hash: H2, size: 10, mtime: 2000, prevSeq: 8 });
    expect(actions).toHaveLength(2);
  });

  it('локальное переименование, когда сервер тем временем изменил исходник → без uploadRename', () => {
    const actions = run({
      base: [base('a.md', H1, 4)],
      local: [['a.md', undefined], ['b.md', local('b.md', H1)]],
      remote: [remote('a.md', H2, 9)],
    });
    expect(actions.some((a) => a.type === 'uploadRename')).toBe(false);
    expect(only(actions, 'a.md')[0]?.type).toBe('download');
    expect(only(actions, 'b.md')[0]?.type).toBe('upload');
  });
});

describe('ведомый живого редактирования (liveFollow): один писатель на путь', () => {
  const follow = (parts: Parameters<typeof run>[0]) => {
    const input: ReconcileInput = {
      base: new Map((parts.base ?? []).map((b) => [b.path, b])),
      local: new Map(parts.local ?? []),
      remote: new Map((parts.remote ?? []).map((r) => [r.path, r])),
      deviceId: ME,
      liveFollow: new Set(['n.md']),
    };
    return reconcile(input);
  };

  it('локальная правка без изменений на сервере → ничего не выгружаем', () => {
    expect(follow({ base: [base('n.md', H1, 1)], local: [['n.md', local('n.md', H2)]] })).toEqual([]);
  });

  it('локальная и серверная правки с разным содержимым → ничего (не conflict): серверная откладывается', () => {
    const actions = follow({ base: [base('n.md', H1, 1)], local: [['n.md', local('n.md', H2)]], remote: [remote('n.md', H3, 5)] });
    expect(actions).toEqual([]);
  });

  it('совпадающее содержимое → обычный adopt', () => {
    const actions = follow({ base: [base('n.md', H1, 1)], local: [['n.md', local('n.md', H3)]], remote: [remote('n.md', H3, 5)] });
    expect(actions[0]?.type).toBe('adopt');
  });

  it('файл не менялся локально, сервер изменился → не download: диск под открытым редактором не трогаем', () => {
    const actions = follow({ base: [base('n.md', H1, 1)], local: [['n.md', local('n.md', H1)]], remote: [remote('n.md', H3, 5)] });
    expect(actions).toEqual([]);
  });

  it('без base: новый и там, и там с разным содержимым → ничего', () => {
    const actions = follow({ local: [['n.md', local('n.md', H2)]], remote: [remote('n.md', H3, 5)] });
    expect(actions).toEqual([]);
  });

  it('удаление на сервере и другие пути — по прежней матрице', () => {
    const del = follow({ base: [base('n.md', H1, 1)], local: [['n.md', local('n.md', H1)]], remote: [tomb('n.md', 5)] });
    expect(del[0]?.type).toBe('deleteLocal');
    const other = follow({ base: [base('m.md', H1, 1)], local: [['m.md', local('m.md', H2)]] });
    expect(other[0]?.type).toBe('upload');
  });
});

describe('своя выгруженная версия — законная база', () => {
  // После восстановления состояния из резервной копии снимок отстаёт на цикл: в нём нет версий, которые
  // устройство само выгрузило в потерянном цикле. Если поверх такой версии что-то дописало другое устройство,
  // сравнение со старой базой видело бы две расходящиеся правки и делало conflict-копию.
  const H4 = '4'.repeat(64);
  const mine = (e: EntryState): EntryState => ({ ...e, deviceId: ME });
  /** как в runner: базы продвигаются до сравнения */
  function runWithEchoes(parts: { base: PathEntry[]; local: [string, LocalStat | undefined][]; remote: EntryState[] }, echoes: EntryState[]) {
    const b = new Map(parts.base.map((x) => [x.path, x]));
    const r = new Map(parts.remote.map((x) => [x.path, x]));
    for (const e of ownEchoBases(b, r, new Map(echoes.map((x) => [x.path, x])), ME)) {
      if (e.deleted) b.delete(e.path);
      else b.set(e.path, { path: e.path, kind: e.kind, hash: e.hash, size: e.size, seq: e.seq, localMtime: 0, localSize: 0, materialized: true });
    }
    return reconcile({ base: b, local: new Map(parts.local), remote: r, deviceId: ME });
  }

  it('какие свои версии становятся базой: новее снимка и не последние на сервере', () => {
    const b = new Map([['a', base('a', H1, 1)], ['b', base('b', H2, 5)]]);
    const r = new Map([['a', remote('a', H3, 3)], ['b', remote('b', H3, 6)], ['c', mine(remote('c', H1, 7))]]);
    const echoes = new Map([['a', mine(remote('a', H2, 2))], ['b', mine(remote('b', H1, 4))], ['c', mine(remote('c', H1, 7))]]);
    expect(ownEchoBases(b, r, echoes, ME).map((e) => e.path)).toEqual(['a']);
  });

  it('локально — своя выгруженная версия, сверху чужая правка → просто скачать', () => {
    const acts = runWithEchoes({ base: [base('c.md', H1, 1)], local: [['c.md', local('c.md', H2)]], remote: [remote('c.md', H3, 3)] }, [mine(remote('c.md', H2, 2))]);
    expect(only(acts, 'c.md')).toMatchObject([{ type: 'download' }]);
  });

  it('локально правили и после своей выгрузки → конфликт, но базой служит своя версия (для слияния)', () => {
    const acts = runWithEchoes({ base: [base('c.md', H1, 1)], local: [['c.md', local('c.md', H4)]], remote: [remote('c.md', H3, 3)] }, [mine(remote('c.md', H2, 2))]);
    const c = only(acts, 'c.md');
    expect(c).toMatchObject([{ type: 'conflict' }]);
    expect((c[0] as Extract<Action, { type: 'conflict' }>).base?.hash).toBe(H2);
  });

  it('без своих версий — прежнее поведение: две расходящиеся правки', () => {
    const acts = runWithEchoes({ base: [base('c.md', H1, 1)], local: [['c.md', local('c.md', H2)]], remote: [remote('c.md', H3, 3)] }, []);
    expect(only(acts, 'c.md')).toMatchObject([{ type: 'conflict' }]);
  });
});
