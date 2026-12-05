import type { VaultIndex } from './links.js';
import type { Parsed } from './note.js';
import { isHiddenPath, isInside, isNotePath } from './paths.js';

export type PublicationKind = 'note' | 'folder';
export type PublicationStatus = 'ok' | 'missing' | 'hidden';

/** Живая запись хранилища (без удалённых). */
export interface VaultEntry {
  path: string;
  kind: 'file' | 'dir';
}

export interface ScopeInput {
  kind: PublicationKind;
  path: string;
  entries: readonly VaultEntry[];
  index: VaultIndex;
  /** разобранная заметка `.md`; null — прочитать не удалось */
  parsed(path: string): Parsed | null;
}

/** Что можно показать на сайте публикации (спека публикации 7.1). */
export interface Scope {
  status: PublicationStatus;
  /** видимые заметки, по алфавиту путей */
  notes: string[];
  /** сколько заметок скрыто свойством `publish: false` */
  hiddenNotes: number;
  /** не-`.md` файлы, на которые ссылаются или которые встраивают видимые заметки */
  files: Set<string>;
}

/** Холсты и базы не отдаются даже по ссылке: внутри них тексты и ссылки на другие заметки. */
const NEVER_SERVED = /\.(canvas|base)$/i;

const empty = (status: PublicationStatus, hiddenNotes = 0): Scope => ({ status, notes: [], hiddenNotes, files: new Set() });

/**
 * Единственное место, которое решает, что видно на сайте: каждый запрос к сайту проверяется
 * по результату этой функции. Скрытые пути (сегмент с точкой) не видны никогда.
 */
export function computeScope(input: ScopeInput): Scope {
  const { kind, path, entries } = input;
  if (path === '' || isHiddenPath(path)) return empty('missing');
  const notes: string[] = [];
  let hiddenNotes = 0;

  if (kind === 'note') {
    if (!isNotePath(path) || !entries.some((e) => e.kind === 'file' && e.path === path)) return empty('missing');
    const p = input.parsed(path);
    if (!p) return empty('missing');
    if (!p.publish) return empty('hidden', 1);
    notes.push(path);
  } else {
    if (!entries.some((e) => e.path === path || isInside(path, e.path))) return empty('missing');
    for (const e of entries) {
      if (e.kind !== 'file' || !isInside(path, e.path) || !isNotePath(e.path) || isHiddenPath(e.path)) continue;
      const p = input.parsed(e.path);
      if (!p) continue;
      if (p.publish) notes.push(e.path);
      else hiddenNotes++;
    }
    notes.sort();
  }

  const files = new Set<string>();
  for (const note of notes) {
    for (const ref of input.parsed(note)!.refs) {
      const target = input.index.resolve(ref.path, note);
      if (target === null || isNotePath(target) || isHiddenPath(target) || NEVER_SERVED.test(target)) continue;
      files.add(target);
    }
  }
  return { status: 'ok', notes, hiddenNotes, files };
}
