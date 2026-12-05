export { TEXT_EXTS, isJsonPath, isTextPath } from '@sync-cmd/protocol';

/** Нет NUL-байтов в первых 8 КиБ — этого достаточно, чтобы не пытаться сливать картинку. */
export function looksText(head: Uint8Array): boolean {
  const n = Math.min(head.length, 8192);
  for (let i = 0; i < n; i++) if (head[i] === 0) return false;
  return true;
}
