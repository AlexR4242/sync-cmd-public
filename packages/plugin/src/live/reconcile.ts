import DiffMatchPatch from 'diff-match-patch';
import type * as Y from 'yjs';

const dmp = new DiffMatchPatch();

/**
 * Привести Y.Text к заданному тексту минимальными операциями (diff-match-patch), а не заменой целиком:
 * нетронутые символы остаются теми же элементами CRDT, поэтому курсоры и параллельные правки соседей
 * ложатся на место. Используется при присоединении к комнате — локальные правки редактора,
 * ещё не попавшие в документ, превращаются в обычные операции и уезжают соседям.
 */
export function reconcileText(ytext: Y.Text, target: string, origin: unknown = 'reconcile'): void {
  const current = ytext.toString();
  if (current === target) return;
  const diffs = dmp.diff_main(current, target);
  dmp.diff_cleanupSemantic(diffs);
  const apply = () => {
    let idx = 0;
    for (const [op, text] of diffs) {
      if (op === 0) idx += text.length;
      else if (op === -1) ytext.delete(idx, text.length);
      else { ytext.insert(idx, text); idx += text.length; }
    }
  };
  if (ytext.doc) ytext.doc.transact(apply, origin);
  else apply();
}
