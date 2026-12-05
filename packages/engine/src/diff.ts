import { splitExt } from '@sync-cmd/protocol';
import DiffMatchPatch from 'diff-match-patch';

export type DiffKind = 'equal' | 'add' | 'del' | 'skip';

export interface DiffLine {
  kind: DiffKind;
  text: string;
  oldLine?: number;
  newLine?: number;
  skipped?: number;
}

const dmp = new DiffMatchPatch();

/**
 * Построчный diff двух текстов на базе diff-match-patch.
 * Возвращает пустой массив, если строки полностью совпадают (с точностью до CRLF).
 * Длинные неизменённые участки сворачиваются с контекстом в `contextLines` строк.
 */
export function lineDiff(before: string, after: string, contextLines = 3): DiffLine[] {
  const a = normalizeLines(before);
  const b = normalizeLines(after);
  if (a === b) return [];

  const encoded = dmp.diff_linesToChars_(a, b);
  const raw = dmp.diff_main(encoded.chars1, encoded.chars2, false);
  dmp.diff_charsToLines_(raw, encoded.lineArray);

  const flat: DiffLine[] = [];
  let oldNo = 1;
  let newNo = 1;
  for (const [op, chunk] of raw) {
    const lines = splitChunkLines(chunk);
    for (const text of lines) {
      if (op === 0) {
        flat.push({ kind: 'equal', text, oldLine: oldNo++, newLine: newNo++ });
      } else if (op === -1) {
        flat.push({ kind: 'del', text, oldLine: oldNo++ });
      } else {
        flat.push({ kind: 'add', text, newLine: newNo++ });
      }
    }
  }

  return collapseEqual(flat, contextLines);
}

/**
 * Шаблон ручного разрешения конфликта в стиле Git conflict markers.
 */
export function buildConflictTemplate(path: string, serverText: string, localText: string): string {
  const s = ensureTrailingNewline(serverText.replace(/\r\n/g, '\n'));
  const l = ensureTrailingNewline(localText.replace(/\r\n/g, '\n'));
  return `<<<<<<< Серверная версия (${path})\n${s}=======\n${l}>>>>>>> Локальная версия (${path})\n`;
}

const CONFLICT_STEM_RE = /^(.*) \((?:конфликт .+ \d{4}-\d{2}-\d{2} \d{2}-\d{2}|коллизия регистра)\)(?: \d+)?$/;

export function isConflictCopyPath(path: string): boolean {
  const slash = path.lastIndexOf('/');
  const { stem } = splitExt(slash >= 0 ? path.slice(slash + 1) : path);
  return CONFLICT_STEM_RE.test(stem);
}

/** Восстанавливает путь оригинала по пути conflict-копии или null, если путь — не копия конфликта. */
export function originalPathFromConflict(path: string): string | null {
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const { stem, ext } = splitExt(slash >= 0 ? path.slice(slash + 1) : path);
  const m = CONFLICT_STEM_RE.exec(stem);
  if (!m) return null;
  return `${dir}${m[1]}${ext}`;
}

function normalizeLines(text: string): string {
  const unix = text.replace(/\r\n/g, '\n');
  if (unix.length === 0) return '';
  return unix.endsWith('\n') ? unix : `${unix}\n`;
}

function splitChunkLines(chunk: string): string[] {
  if (!chunk) return [];
  const parts = chunk.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

function ensureTrailingNewline(text: string): string {
  if (!text) return '';
  return text.endsWith('\n') ? text : `${text}\n`;
}

function collapseEqual(lines: DiffLine[], context: number): DiffLine[] {
  if (!Number.isFinite(context) || context < 0) return lines;
  const keep = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.kind === 'equal') continue;
    const from = Math.max(0, i - context);
    const to = Math.min(lines.length - 1, i + context);
    for (let j = from; j <= to; j++) keep[j] = true;
  }

  const out: DiffLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i]) {
      out.push(lines[i]!);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !keep[j]) j++;
    const count = j - i;
    // Одна пропущенная строка занимает ровно столько же места, сколько skip-строка — показываем её целиком.
    if (count === 1) {
      out.push(lines[i]!);
    } else {
      out.push({ kind: 'skip', text: `… ${count} строк без изменений …`, skipped: count });
    }
    i = j;
  }
  return out;
}
