/**
 * Трёхстороннее сравнение: base (снимок) / local (диск) / remote (сервер) → действия.
 * Чистая функция, без времени: порядок задаёт только серверный seq.
 *
 * Правила, из которых выведена матрица (спека 6.3):
 *  - правка сильнее удаления;
 *  - при расхождении содержимого побеждает remote, локальное уходит в conflict-копию.
 */
import type { EntryState } from '@sync-cmd/protocol';
import type { Action, LocalStat, LocalStatus, PathEntry, RemoteStatus } from './types.js';

export interface ReconcileInput {
  base: Map<string, PathEntry>;
  /** только просканированные пути; значение undefined = на диске нет */
  local: Map<string, LocalStat | undefined>;
  /** только пути из /changes (tombstone = deleted: true) */
  remote: Map<string, EntryState>;
  deviceId: string;
  /** пути, где это устройство — ведомый живого редактирования (спека 15.2): не выгружаем, серверное — как base */
  liveFollow?: Set<string>;
}

/**
 * Свои выгруженные версии, которые должны стать базой. Устройство их точно видело — это законная база,
 * даже если поверх уже дописало другое устройство. В обычной работе снимок их и так содержит; важно после
 * восстановления состояния из копии, отставшей на цикл (stateBackup.ts): иначе чужая правка поверх своей
 * выглядела бы как две расходящиеся правки и превращалась в conflict-копию.
 * @param ownEchoes последние версии каждого пути, выгруженные этим устройством, среди пришедших операций
 */
export function ownEchoBases(base: Map<string, PathEntry>, remote: Map<string, EntryState>, ownEchoes: Map<string, EntryState>, deviceId: string): EntryState[] {
  const out: EntryState[] = [];
  for (const [path, e] of ownEchoes) {
    if (remote.get(path)?.deviceId === deviceId) continue; // последняя версия — своя: reconcile примет её сам
    const b = base.get(path);
    if (b && b.seq >= e.seq) continue;
    out.push(e);
  }
  return out;
}

export function classifyLocal(base: PathEntry | undefined, local: LocalStat | undefined, scanned: boolean): LocalStatus {
  if (!scanned) return 'same';
  if (!base) return local ? 'new' : 'same';
  if (!local) return base.materialized ? 'missing' : 'same';
  if (base.kind !== local.kind) return 'modified';
  if (base.kind === 'dir') return 'same';
  return base.hash === local.hash ? 'same' : 'modified';
}

export function classifyRemote(base: PathEntry | undefined, remote: EntryState | undefined): RemoteStatus {
  if (!remote) return 'same';
  if (remote.deleted) return base ? 'deleted' : 'same';
  if (!base) return 'new';
  if (base.kind !== remote.kind) return 'modified';
  if (base.kind === 'dir') return 'same';
  return base.hash === remote.hash ? 'same' : 'modified';
}

export interface RenamePair { from: string; to: string }

/** Локальные переименования: пропавший путь из base и новый путь с тем же хешем. */
export function detectLocalRenames(input: ReconcileInput): RenamePair[] {
  const missing: { path: string; hash: string }[] = [];
  const fresh: { path: string; hash: string }[] = [];
  for (const [path, stat] of input.local) {
    const b = input.base.get(path);
    if (b && !stat && b.kind === 'file' && b.hash && b.materialized) missing.push({ path, hash: b.hash });
    if (!b && stat && stat.kind === 'file' && stat.hash) fresh.push({ path, hash: stat.hash });
  }
  return pairByHash(missing, fresh);
}

/** Удалённые переименования: tombstone на путь из base и новая запись с тем же хешем. */
export function detectRemoteRenames(input: ReconcileInput): RenamePair[] {
  const gone: { path: string; hash: string }[] = [];
  const fresh: { path: string; hash: string }[] = [];
  for (const [path, r] of input.remote) {
    const b = input.base.get(path);
    if (r.deleted && b && b.kind === 'file' && b.hash) gone.push({ path, hash: b.hash });
    if (!r.deleted && !b && r.kind === 'file' && r.hash) fresh.push({ path, hash: r.hash });
  }
  return pairByHash(gone, fresh);
}

function pairByHash(from: { path: string; hash: string }[], to: { path: string; hash: string }[]): RenamePair[] {
  const byHash = new Map<string, string[]>();
  for (const t of [...to].sort((a, b) => a.path.localeCompare(b.path))) {
    const list = byHash.get(t.hash) ?? [];
    list.push(t.path);
    byHash.set(t.hash, list);
  }
  const pairs: RenamePair[] = [];
  for (const f of [...from].sort((a, b) => a.path.localeCompare(b.path))) {
    const candidates = byHash.get(f.hash);
    const target = candidates?.shift();
    if (target) pairs.push({ from: f.path, to: target });
  }
  return pairs;
}

export function reconcile(raw: ReconcileInput): Action[] {
  const actions: Action[] = [];
  const handled = new Set<string>();

  // Эхо собственных коммитов — это наше известное состояние: переносим его в base (и в снимок через adopt),
  // а дальше сравниваем с диском как обычно. Иначе файл, переехавший после коммита, никогда не удалился бы.
  const base = new Map(raw.base);
  const remote = new Map(raw.remote);
  for (const [path, r] of raw.remote) {
    if (r.deviceId !== raw.deviceId) continue;
    actions.push({ type: 'adopt', path, entry: r });
    remote.delete(path);
    if (r.deleted) base.delete(path);
    else base.set(path, { path, kind: r.kind, hash: r.hash, size: r.size, seq: r.seq, localMtime: 0, localSize: 0, materialized: true });
  }
  const input: ReconcileInput = { ...raw, base, remote };

  // 1. Локальные переименования — только если сервер оба пути не трогал.
  for (const { from, to } of detectLocalRenames(input)) {
    if (input.remote.has(from) || input.remote.has(to)) continue;
    const b = input.base.get(from)!;
    const l = input.local.get(to)!;
    actions.push({ type: 'uploadRename', fromPath: from, path: to, kind: l.kind, hash: l.hash ?? null, size: l.size, mtime: l.mtime, prevSeq: b.seq });
    handled.add(from);
    handled.add(to);
  }

  // 2. Удалённые переименования — если локально исходник на месте, а цель отсутствует.
  for (const { from, to } of detectRemoteRenames(input)) {
    if (handled.has(from) || handled.has(to)) continue;
    const b = input.base.get(from)!;
    const lFrom = input.local.get(from);
    const lTo = input.local.get(to);
    const rTo = input.remote.get(to)!;
    if (!lFrom || lTo) continue; // исходника нет или цель занята — обычный разбор
    actions.push({ type: 'renameLocal', fromPath: from, path: to, entry: rTo });
    if (lFrom.kind === 'file' && lFrom.hash !== b.hash) {
      // Локальные правки исходника едут на новый путь поверх переименования.
      actions.push({ type: 'upload', path: to, kind: lFrom.kind, hash: lFrom.hash ?? null, size: lFrom.size, mtime: lFrom.mtime, prevSeq: rTo.seq });
    }
    handled.add(from);
    handled.add(to);
  }

  // 3. Всё остальное — по матрице.
  const paths = new Set<string>([...input.local.keys(), ...input.remote.keys()]);
  for (const path of [...paths].sort()) {
    if (handled.has(path)) continue;
    const isEchoOnly = raw.remote.get(path)?.deviceId === raw.deviceId && !input.local.has(path);
    if (isEchoOnly) continue; // adopt уже добавлен, локальное состояние не проверялось
    const b = input.base.get(path);
    const l = input.local.get(path);
    const r = input.remote.get(path);

    const ls = classifyLocal(b, l, input.local.has(path));
    const rs = classifyRemote(b, r);
    const a = input.liveFollow?.has(path) ? followerAdjust(decide(path, ls, rs, b, l, r), r) : decide(path, ls, rs, b, l, r);
    if (a.type !== 'noop') actions.push(a);
  }
  return actions;
}

function decide(path: string, ls: LocalStatus, rs: RemoteStatus, b: PathEntry | undefined, l: LocalStat | undefined, r: EntryState | undefined): Action {
  switch (ls) {
    case 'same':
      switch (rs) {
        case 'same': return r ? { type: 'adopt', path, entry: r } : { type: 'noop', path };
        case 'modified':
        case 'new': return { type: 'download', path, entry: r! };
        case 'deleted': return { type: 'deleteLocal', path, seq: r!.seq };
      }
      break;
    case 'modified':
      switch (rs) {
        case 'same': return upload(path, l!, b?.seq ?? null);
        case 'modified':
        case 'new':
          return sameContent(l!, r!) ? { type: 'adopt', path, entry: r! } : { type: 'conflict', path, local: l!, remote: r!, base: b ?? null };
        case 'deleted': return { type: 'resurrect', path, kind: l!.kind, hash: l!.hash ?? null, size: l!.size, mtime: l!.mtime, prevSeq: r!.seq };
      }
      break;
    case 'missing':
      switch (rs) {
        case 'same': return { type: 'uploadDelete', path, prevSeq: b!.seq };
        case 'modified':
        case 'new': return { type: 'download', path, entry: r! };
        case 'deleted': return { type: 'adopt', path, entry: r! };
      }
      break;
    case 'new':
      switch (rs) {
        case 'same':
        case 'deleted': return upload(path, l!, null);
        case 'modified':
        case 'new':
          return sameContent(l!, r!) ? { type: 'adopt', path, entry: r! } : { type: 'conflict', path, local: l!, remote: r!, base: null };
      }
  }
  return { type: 'noop', path };
}

/**
 * Ведомый в комнате живого редактирования: у пути один писатель (ведущий). Свои правки не выгружаем,
 * серверную версию с другим содержимым не пишем на диск и base не двигаем — редактор сходится к ней
 * через CRDT, а runner держит её как отложенную; после выхода из комнаты расхождение сольётся по трём
 * сторонам с прежним base. Совпавшее содержимое принимается (adopt), удаления и папки — как обычно.
 */
function followerAdjust(a: Action, r: EntryState | undefined): Action {
  const fileRemote = r && !r.deleted && r.kind === 'file';
  switch (a.type) {
    case 'upload': return { type: 'noop', path: a.path };
    case 'download': return fileRemote ? { type: 'noop', path: a.path } : a;
    case 'conflict': return fileRemote ? { type: 'noop', path: a.path } : a;
    default: return a;
  }
}

function upload(path: string, l: LocalStat, prevSeq: number | null): Action {
  return { type: 'upload', path, kind: l.kind, hash: l.hash ?? null, size: l.size, mtime: l.mtime, prevSeq };
}

function sameContent(l: LocalStat, r: EntryState): boolean {
  if (l.kind !== r.kind) return false;
  return l.kind === 'dir' || l.hash === r.hash;
}
