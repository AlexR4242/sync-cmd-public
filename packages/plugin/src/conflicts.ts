import { buildConflictTemplate, isConflictCopyPath, originalPathFromConflict } from '@sync-cmd/engine';
import { pathKey } from '@sync-cmd/protocol';

export interface VaultFileInfo {
  path: string;
  mtime: number;
  size: number;
}

export interface ConflictPair {
  copyPath: string;
  originalPath: string | null;
  originalExists: boolean;
  mtime: number;
  size: number;
}

/**
 * Находит все conflict-копии в списке файлов и сопоставляет им оригиналы
 * (с учётом регистронезависимости, например на Windows/macOS).
 */
export function findConflictPairs(files: Iterable<VaultFileInfo>): ConflictPair[] {
  const all = [...files];
  const byKey = new Map<string, string>();
  for (const f of all) {
    if (!isConflictCopyPath(f.path)) byKey.set(pathKey(f.path), f.path);
  }

  const out: ConflictPair[] = [];
  for (const f of all) {
    if (!isConflictCopyPath(f.path)) continue;
    const candidate = originalPathFromConflict(f.path);
    const matched = candidate ? byKey.get(pathKey(candidate)) : undefined;
    out.push({
      copyPath: f.path,
      originalPath: matched ?? candidate,
      originalExists: matched !== undefined,
      mtime: f.mtime,
      size: f.size,
    });
  }
  out.sort((a, b) => b.mtime - a.mtime || a.copyPath.localeCompare(b.copyPath));
  return out;
}

export function mergeConflictContent(path: string, serverText: string, localText: string): string {
  return buildConflictTemplate(path, serverText, localText);
}
