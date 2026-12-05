import { normalizePath, pathKey, validatePath } from '@sync-cmd/protocol';
import { frontmatterTags, splitFrontmatter } from '@sync-cmd/publish';

/**
 * Жёсткая проверка безопасности для MCP: скрытые папки/файлы (включая .obsidian, .sync-cmd, .trash, .git),
 * пути с `..` или невалидные имена запрещены на уровне сервиса и никогда не читаются/не пишутся ИИ.
 */
export function isMcpForbiddenPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return true;
  if (rawPath.split(/[\\/]/).some((seg) => seg === '..')) return true;
  const norm = normalizePath(rawPath);
  if (!norm || validatePath(norm) !== null) return true;
  return norm.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg.startsWith('.'));
}

export function normalizeMcpPath(rawPath: string): string | null {
  if (isMcpForbiddenPath(rawPath)) return null;
  return normalizePath(rawPath);
}

/** Префикс папки (null — весь vault). Запрещает скрытые префиксы и traversal. */
export function normalizeMcpPrefix(rawPrefix: string | null | undefined): string | null {
  if (!rawPrefix) return null;
  const trimmed = rawPrefix.trim();
  if (!trimmed || trimmed === '/' || trimmed === '.') return null;
  const norm = normalizePath(trimmed).replace(/\/+$/, '');
  if (!norm) return null;
  if (isMcpForbiddenPath(norm)) throw new Error('forbidden prefix');
  return norm;
}

export function isWithinPrefix(path: string, prefix: string | null): boolean {
  if (!prefix) return true;
  const p = pathKey(path);
  const pre = pathKey(prefix);
  return p === pre || p.startsWith(`${pre}/`);
}

/** Извлекает теги из YAML frontmatter (`tags: [...]` / строке) и inline `#tag` в тексте заметки. */
export function extractTags(markdown: string): string[] {
  const found = new Set<string>();
  const { yaml, body } = splitFrontmatter(markdown);
  for (const t of frontmatterTags(yaml)) found.add(t);

  let inFence = false;
  for (const line of body.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const stripped = line.replace(/`[^`]*`/g, ' ');
    for (const m of stripped.matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]+)/gu)) {
      const tag = m[1]!;
      if (/^\d+$/.test(tag) || /^[0-9a-f]{3,8}$/i.test(tag)) continue;
      found.add(tag);
    }
  }
  return [...found];
}
