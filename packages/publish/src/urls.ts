import { basename, isHiddenPath, relativeTo } from './paths.js';
import type { PublicationKind } from './scope.js';

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export const SLUG_MAX = 40;
/** Секрет ссылки: 12 символов base32 в нижнем регистре — 60 бит. */
export const SECRET_RE = /^[a-z2-7]{12}$/;

/** «Рабочие заметки» → «rabochie-zametki»: только для читаемости адреса, ищется публикация по секрету. */
export function slugify(name: string): string {
  const latin = [...name.toLowerCase()].map((c) => TRANSLIT[c] ?? c).join('').normalize('NFKD').replace(/\p{M}/gu, '');
  return latin.replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, SLUG_MAX).replace(/-+$/, '');
}

/** Имя публикации — имя папки или заметки без `.md`. */
export function publicationName(path: string): string {
  return basename(path).replace(/\.md$/i, '');
}

export function makeRef(path: string, secret: string): string {
  const slug = slugify(publicationName(path));
  return slug ? `${slug}-${secret}` : secret;
}

/** Секрет из `ref` адреса: последние 12 символов после «-» (или весь ref без slug); null — не похоже на ссылку. */
export function secretOf(ref: string): string | null {
  const m = /^(?:[a-z0-9-]*-)?([a-z2-7]{12})$/.exec(ref);
  return m ? m[1]! : null;
}

const encodePath = (rel: string): string => rel.split('/').map(encodeURIComponent).join('/');

/** Адрес страницы заметки: у публикации-заметки — корень, у папки — путь внутри неё без `.md`. */
export function noteUrl(ref: string, kind: PublicationKind, root: string, note: string): string {
  if (kind === 'note') return `/${ref}/`;
  const rel = relativeTo(root, note);
  return `/${ref}/${encodePath((rel ?? basename(note)).replace(/\.md$/i, ''))}`;
}

export function fileUrl(ref: string, hash: string, path: string): string {
  return `/${ref}/.f/${hash}/${encodeURIComponent(basename(path))}`;
}

/**
 * Путь заметки из адреса страницы папки: сегменты декодируются и проверяются
 * (пустые, `.`, `..`, с «/» или с точкой в начале не бывают путём опубликованного) → путь в хранилище.
 */
export function notePathFromUrl(root: string, rest: string): string | null {
  const segments = rest.split('/');
  const decoded: string[] = [];
  for (const s of segments) {
    let d: string;
    try {
      d = decodeURIComponent(s);
    } catch {
      return null;
    }
    if (d === '' || d.includes('/') || d.includes('\\') || d.startsWith('.') || d.includes('\0')) return null;
    decoded.push(d.normalize('NFC'));
  }
  const path = `${root}/${decoded.join('/')}.md`;
  return isHiddenPath(path) ? null : path;
}
