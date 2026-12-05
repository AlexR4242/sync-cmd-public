export interface SearchDoc {
  path: string;
  title: string;
  text: string;
}

export interface SearchHit {
  path: string;
  title: string;
  /** HTML: отрывок текста с найденным в <mark> */
  snippet: string;
}

export const SEARCH_LIMIT = 50;
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 100;

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Нижний регистр и «ё» = «е», посимвольно: длина строки не меняется, позиции совпадают с исходником. */
export function normalizeForSearch(s: string): string {
  let out = '';
  for (const ch of s) {
    const low = ch.toLowerCase();
    out += low.length === ch.length ? low : ch;
  }
  return out.replace(/ё/g, 'е');
}

export function queryWords(query: string): string[] {
  return [...new Set(normalizeForSearch(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
}

/** Слово запроса — начало слова в тексте: «договор» находит «договора». */
function wordRe(word: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escRe(word)}`, 'gu');
}

function count(re: RegExp, s: string): number {
  return s.match(re)?.length ?? 0;
}

/** Отрывок вокруг первого совпадения; подсветка — по нормализованному тексту, позиции те же. */
function snippet(text: string, norm: string, res: RegExp[]): string {
  let first = -1;
  for (const re of res) {
    re.lastIndex = 0;
    const m = re.exec(norm);
    if (m && (first < 0 || m.index < first)) first = m.index;
  }
  const start = Math.max(0, first - SNIPPET_BEFORE);
  const end = Math.min(text.length, Math.max(first, 0) + SNIPPET_AFTER);
  const marks: [number, number][] = [];
  for (const re of res) {
    re.lastIndex = 0; // matchAll начинает с lastIndex исходного выражения
    for (const m of norm.slice(start, end).matchAll(re)) marks.push([m.index, m.index + m[0].length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  const raw = text.slice(start, end);
  let html = '';
  let pos = 0;
  for (const [a, b] of marks) {
    if (a < pos) continue;
    html += `${esc(raw.slice(pos, a))}<mark>${esc(raw.slice(a, b))}</mark>`;
    pos = b;
  }
  html += esc(raw.slice(pos));
  return `${start > 0 ? '…' : ''}${html.replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

/** Поиск по заметкам публикации: все слова запроса должны найтись; совпадения в названии выше. */
export function searchDocs(docs: readonly SearchDoc[], query: string, limit = SEARCH_LIMIT): SearchHit[] {
  const words = queryWords(query);
  if (words.length === 0) return [];
  const res = words.map(wordRe);
  const scored: { doc: SearchDoc; score: number; norm: string }[] = [];
  for (const doc of docs) {
    const title = normalizeForSearch(doc.title);
    const norm = normalizeForSearch(doc.text);
    let score = 0;
    let all = true;
    for (const re of res) {
      const inTitle = count(re, title);
      const inText = count(re, norm);
      if (inTitle + inText === 0) {
        all = false;
        break;
      }
      score += inTitle * 1000 + Math.min(inText, 100);
    }
    if (all) scored.push({ doc, score, norm });
  }
  scored.sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title, 'ru'));
  return scored.slice(0, limit).map(({ doc, norm }) => ({ path: doc.path, title: doc.title, snippet: snippet(doc.text, norm, res) }));
}
