import { pathKey } from '@sync-cmd/protocol';

export interface InitialDiffSummary {
  onlyLocal: string[];
  onlyRemote: string[];
  modified: string[];
  sameCount: number;
}

/**
 * Сравнивает локальные файлы (path → hash) и серверный снимок (path → hash)
 * перед выбором стратегии первого слияния.
 */
export function computeInitialDiff(
  local: ReadonlyMap<string, string>,
  remote: ReadonlyMap<string, string>,
  caseSensitive = true,
): InitialDiffSummary {
  const onlyLocal: string[] = [];
  const onlyRemote: string[] = [];
  const modified: string[] = [];
  let sameCount = 0;

  const keyOf = (p: string) => (caseSensitive ? p : pathKey(p));
  const remoteByKey = new Map<string, { path: string; hash: string }>();
  for (const [path, hash] of remote) {
    remoteByKey.set(keyOf(path), { path, hash });
  }

  const seenRemoteKeys = new Set<string>();
  for (const [path, localHash] of local) {
    const k = keyOf(path);
    const rem = remoteByKey.get(k);
    if (!rem) {
      onlyLocal.push(path);
      continue;
    }
    seenRemoteKeys.add(k);
    if (rem.hash !== localHash) modified.push(path);
    else sameCount++;
  }
  for (const [k, rem] of remoteByKey) {
    if (!seenRemoteKeys.has(k)) onlyRemote.push(rem.path);
  }

  onlyLocal.sort();
  onlyRemote.sort();
  modified.sort();
  return { onlyLocal, onlyRemote, modified, sameCount };
}
