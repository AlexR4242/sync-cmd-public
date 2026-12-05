/**
 * Трёхстороннее слияние текста (спека 6.4).
 *  1a. Построчный diff3: непересекающиеся правки сливаются, «\r» остаётся частью строки — CRLF не портится.
 *  1b. Если строки пересеклись — посимвольный патч (diff-match-patch): patch(base→remote) применяем к local
 *      и наоборот; принимаем только если обе стороны применились полностью и дали один и тот же результат.
 *  Иначе — conflict, и решение принимает вызывающий (conflict-копия).
 */
import DiffMatchPatch from 'diff-match-patch';
import { diff3Merge } from 'node-diff3';

export type MergeResult = { ok: true; text: string } | { ok: false; reason: 'conflict' | 'invalid-json' };

const dmp = new DiffMatchPatch();
// Строгие пороги: патч должен лечь ровно туда, где был, а не «примерно похоже».
dmp.Match_Threshold = 0.3;
dmp.Patch_DeleteThreshold = 0.3;
dmp.Match_Distance = 200;

export function merge3(base: string, local: string, remote: string, opts: { json: boolean }): MergeResult {
  const text = mergeLines(base, local, remote) ?? mergeChars(base, local, remote);
  if (text === null) return { ok: false, reason: 'conflict' };
  if (opts.json) {
    try {
      JSON.parse(text);
    } catch {
      return { ok: false, reason: 'invalid-json' };
    }
  }
  return { ok: true, text };
}

function mergeLines(base: string, local: string, remote: string): string | null {
  const regions = diff3Merge(local.split('\n'), base.split('\n'), remote.split('\n'), { excludeFalseConflicts: true });
  const lines: string[] = [];
  for (const region of regions) {
    if (region.conflict) return null;
    if (region.ok) lines.push(...region.ok);
  }
  return lines.join('\n');
}

function mergeChars(base: string, local: string, remote: string): string | null {
  const a = applyPatch(base, remote, local);
  const b = applyPatch(base, local, remote);
  return a !== null && a === b ? a : null;
}

/** Правки from→to переносим на target; null, если хоть один фрагмент не лёг. */
function applyPatch(from: string, to: string, target: string): string | null {
  const patches = dmp.patch_make(from, to);
  if (patches.length === 0) return target;
  const [result, applied] = dmp.patch_apply(patches, target);
  return applied.every(Boolean) ? result : null;
}

const strictDecoder = new TextDecoder('utf-8', { fatal: true });

export function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return strictDecoder.decode(bytes);
  } catch {
    return null;
  }
}
