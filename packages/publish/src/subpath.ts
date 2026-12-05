/** Заголовок заметки: уровень, текст строки заголовка как в исходнике, якорь на странице, строки [начало, конец). */
export interface HeadingInfo {
  level: number;
  text: string;
  id: string;
  line: number;
}

/** Блок с `^id`: якорь на странице и строки [начало, конец) в тексте заметки. */
export interface BlockInfo {
  id: string;
  lines: [number, number];
}

export type SubpathTarget =
  | { type: 'heading'; heading: HeadingInfo; next: HeadingInfo | null }
  | { type: 'block'; block: BlockInfo };

function isAsciiPunctuationToStrip(char: string): boolean {
  if (char === '\r' || char === '\n') return true;
  if (char === "'" || char === '-' || char === '_') return false;
  const code = char.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

/** Нормализация заголовка и подпути при сравнении (повторяет поведение Obsidian 1.13.7, сверено тестами). */
export function stripHeading(s: string): string {
  let normalized = '';
  for (const char of s) {
    normalized += isAsciiPunctuationToStrip(char) ? ' ' : char;
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

/**
 * Поиск цели подпути (повторяет поведение Obsidian 1.13.7, сверено тестами): `#^id` — блок;
 * `#A#B` — заголовок B внутри раздела A (каждая следующая часть ищется среди более глубоких
 * заголовков). Раздел заканчивается на следующем заголовке того же или более высокого уровня.
 */
export function resolveSubpath(headings: readonly HeadingInfo[], blocks: ReadonlyMap<string, BlockInfo>, subpath: string): SubpathTarget | null {
  const parts = subpath.split('#').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1 && parts[0]!.startsWith('^')) {
    const block = blocks.get(parts[0]!.slice(1).toLowerCase());
    return block ? { type: 'block', block } : null;
  }
  let matched = 0;
  let level = 0;
  let found: HeadingInfo | null = null;
  let next: HeadingInfo | null = null;
  for (const h of headings) {
    if (found && h.level <= level) {
      next = h;
      break;
    }
    if (!found && h.level > level && stripHeading(h.text).toLowerCase() === stripHeading(parts[matched]!).toLowerCase()) {
      matched++;
      level = h.level;
      if (matched === parts.length) found = h;
    }
  }
  return found ? { type: 'heading', heading: found, next } : null;
}
