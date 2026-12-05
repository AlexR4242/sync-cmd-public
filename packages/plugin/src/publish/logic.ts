import type { Publication, PublicationKind } from '@sync-cmd/protocol';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';

/** Путь с сегментом, начинающимся с точки, не публикуется никогда (спека публикации 7.1). */
export function isHiddenPath(path: string): boolean {
  return path.split('/').some((s) => s.startsWith('.'));
}

/** Значение свойства `publish` из frontmatter: false или строка "false" скрывает заметку. */
export function isPublishFalse(value: unknown): boolean {
  return value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
}

export function ownPublication(pubs: readonly Publication[], kind: PublicationKind, path: string): Publication | null {
  return pubs.find((p) => p.kind === kind && p.path === path) ?? null;
}

/**
 * Публикация, где видна заметка, — для значка в шапке: собственная публикация заметки, иначе ближайшая
 * опубликованная папка. Скрытая свойством `publish: false` заметка не видна нигде.
 */
export function coveringPublication(pubs: readonly Publication[], notePath: string, publishFalse: boolean): Publication | null {
  if (publishFalse || isHiddenPath(notePath)) return null;
  const own = pubs.find((p) => p.kind === 'note' && p.path === notePath && p.status === 'ok');
  if (own) return own;
  let best: Publication | null = null;
  for (const p of pubs) {
    if (p.kind !== 'folder' || p.status !== 'ok' || !notePath.startsWith(`${p.path}/`)) continue;
    if (!best || p.path.length > best.path.length) best = p;
  }
  return best;
}

export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  const word = m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
  return `${n} ${word}`;
}

/** Одна строка о публикации — для окна и списка в настройках. */
export function describePublication(p: Publication, locale: PluginLocale = 'ru'): string {
  const loc = resolvePluginLocale(locale);
  if (p.status === 'missing') {
    return pt(loc, p.kind === 'folder' ? 'pub.desc.missingFolder' : 'pub.desc.missingNote');
  }
  if (p.status === 'hidden') return pt(loc, 'pub.desc.hidden');

  const notesText = loc === 'ru'
    ? plural(p.notes, 'заметка', 'заметки', 'заметок')
    : `${p.notes} ${p.notes === 1 ? 'note' : 'notes'}`;
  const parts = [
    p.kind === 'folder'
      ? pt(loc, 'pub.desc.folderPrefix', { notes: notesText })
      : pt(loc, 'pub.desc.notePrefix'),
  ];
  if (p.kind === 'folder' && p.hiddenNotes > 0) {
    const hiddenText = loc === 'ru'
      ? plural(p.hiddenNotes, 'скрыта', 'скрыты', 'скрыто')
      : `${p.hiddenNotes} hidden`;
    parts.push(pt(loc, 'pub.desc.hiddenNotes', { hidden: hiddenText }));
  }
  parts.push(pt(loc, p.hasPassword ? 'pub.desc.withPassword' : 'pub.desc.noPassword'));
  return parts.join(' · ');
}

/** Ошибка API — по-человечески. */
/** detail — текст ошибки от сервера: для bad-request он единственное, что объясняет причину. */
export function describePublishError(code: string, detail?: string, locale: PluginLocale = 'ru'): string {
  const loc = resolvePluginLocale(locale);
  switch (code) {
    case 'offline': return pt(loc, 'pub.err.offline');
    case 'path-not-found': return pt(loc, 'pub.err.pathNotFound');
    case 'hidden': return pt(loc, 'pub.err.hidden');
    case 'e2ee': return pt(loc, 'pub.err.e2ee');
    case 'publish-disabled': return pt(loc, 'pub.err.publishDisabled');
    case 'exists': return pt(loc, 'pub.err.exists');
    case 'not-found': return pt(loc, 'pub.err.notFound');
    case 'bad-request': return detail ? pt(loc, 'pub.err.badRequestDetail', { detail }) : pt(loc, 'pub.err.badRequest');
    default: return pt(loc, 'pub.err.other', { code });
  }
}
