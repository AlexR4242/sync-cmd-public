import { basename, dirname, isHiddenPath } from './paths.js';

/** Разбирает ссылку на путь до первого «#» и подпуть с него (вместе с «#»); повторяет поведение Obsidian 1.13.7, сверено тестами. */
export function parseLinktext(linktext: string): { path: string; subpath: string } {
  const hashIndex = linktext.indexOf('#');
  return hashIndex < 0 ? { path: linktext, subpath: '' } : { path: linktext.slice(0, hashIndex), subpath: linktext.slice(hashIndex) };
}

/** Разрешает `.` и `..` относительно `sourceDir`, не выходя выше корня хранилища `""`. */
function resolveRelative(sourceDir: string, relPath: string): string {
  const stack = sourceDir === '' ? [] : sourceDir.split('/');
  for (const segment of relPath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return stack.join('/');
}

function findExactMatch(bucket: readonly string[], targetLower: string): string | null {
  for (const candidate of bucket) {
    if (candidate.toLowerCase() === targetLower) return candidate;
  }
  return null;
}

/**
 * Индекс всех файлов хранилища для разрешения ссылок (повторяет поведение Obsidian 1.13.7, сверено тестами):
 * поиск по имени файла без учёта регистра, относительные `./` и `../`, полный путь,
 * затем окончание пути — сначала кандидаты из папки заметки-источника, внутри групп короче путь — раньше.
 * Скрытые пути (сегмент с точкой) Obsidian не индексирует — и мы тоже.
 */
export class VaultIndex {
  private readonly byName = new Map<string, string[]>();
  private readonly all = new Set<string>();

  constructor(paths: Iterable<string>) {
    for (const filePath of paths) {
      if (isHiddenPath(filePath) || this.all.has(filePath)) continue;
      this.all.add(filePath);
      const key = basename(filePath).toLowerCase();
      const list = this.byName.get(key);
      if (list) list.push(filePath);
      else this.byName.set(key, [filePath]);
    }
  }

  has(path: string): boolean {
    return this.all.has(path);
  }

  /** Лучший кандидат или null, если ссылка никуда не ведёт (повторяет поведение Obsidian 1.13.7, сверено тестами). */
  resolve(linkpath: string, sourcePath: string): string | null {
    return this.candidates(linkpath, sourcePath)[0] ?? null;
  }

  candidates(linkpath: string, sourcePath: string): string[] {
    if (linkpath === '') return this.all.has(sourcePath) ? [sourcePath] : [];

    const resolvedTarget = this.lookupBucket(linkpath);
    if (!resolvedTarget) return [];
    const { target, bucket } = resolvedTarget;

    if (!target.includes('/') && bucket.length === 1) {
      return [bucket[0]!];
    }

    const sourceDir = dirname(sourcePath);
    const sourceDirLower = sourceDir.toLowerCase();
    let targetLower = target.toLowerCase();

    if (linkpath.startsWith('./') || linkpath.startsWith('../')) {
      targetLower = resolveRelative(sourceDir, target).toLowerCase();
      const relativeMatch = findExactMatch(bucket, targetLower);
      if (relativeMatch !== null) return [relativeMatch];
    }

    if (linkpath.startsWith('/')) {
      const rootedMatch = findExactMatch(bucket, targetLower.slice(1));
      return rootedMatch !== null ? [rootedMatch] : [];
    }

    const exactMatch = findExactMatch(bucket, targetLower);
    if (exactMatch !== null) return [exactMatch];

    const near: string[] = [];
    const far: string[] = [];
    for (const candidate of bucket) {
      const candidateLower = candidate.toLowerCase();
      if (!candidateLower.endsWith(targetLower)) continue;
      if (candidateLower.startsWith(sourceDirLower)) near.push(candidate);
      else far.push(candidate);
    }
    const byLength = (left: string, right: string): number => left.length - right.length;
    return [...near.sort(byLength), ...far.sort(byLength)];
  }

  private lookupBucket(linkpath: string): { target: string; bucket: string[] } | null {
    const initialBasename = basename(linkpath).toLowerCase();
    if (initialBasename.includes('.')) {
      const bucket = this.byName.get(initialBasename);
      if (bucket) return { target: linkpath, bucket };
    }
    const withExtension = `${linkpath}.md`;
    const mdBasename = basename(withExtension).toLowerCase();
    const bucket = this.byName.get(mdBasename);
    return bucket ? { target: withExtension, bucket } : null;
  }
}
