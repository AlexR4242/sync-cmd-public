/**
 * Слияние файлов настроек Obsidian (.obsidian/**.json) по ключам — так же, как это делает Obsidian Sync.
 *
 * Для настроек conflict-копия бессмысленна: Obsidian её никогда не прочитает, она остаётся мусором
 * в скрытой папке, а чьё-то значение молча теряется. Типичный случай — плагин впервые включился на двух
 * устройствах и на каждом сразу записал свои настройки по умолчанию: общей базы нет, тексты разные.
 *
 * Правила: ключ, который меняла только одна сторона, берётся у неё; ключ, который поменяли обе по-разному,
 * — у remote (как и для заметок); вложенные объекты — по тем же правилам; массивы, поменянные обеими
 * сторонами, — как множества (добавленное любой стороной сохраняется).
 * Без общей базы (обе стороны создали файл) — объединение ключей, при споре remote, массивы — у remote.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function deepEqual(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Массив с общей базой — как множество: порядок remote, минус то, что удалили локально, плюс то,
 * что локально добавили. Так не теряется закладка, добавленная на другом устройстве (bookmarks.json).
 */
function mergeArrays(base: Json[] | undefined, local: Json[], remote: Json[]): Json[] {
  const has = (list: Json[] | undefined, x: Json) => !!list?.some((y) => deepEqual(x, y));
  const out = remote.filter((x) => !(has(base, x) && !has(local, x)));
  for (const x of local) if (!has(base, x) && !has(out, x)) out.push(x);
  return out;
}

function mergeObjects(base: Obj | undefined, local: Obj, remote: Obj): Obj {
  const out: Obj = {};
  const keys = new Set([...Object.keys(local), ...Object.keys(remote), ...(base ? Object.keys(base) : [])]);
  for (const k of keys) {
    const hasL = Object.hasOwn(local, k);
    const hasR = Object.hasOwn(remote, k);
    const l = local[k];
    const r = remote[k];
    let keep: boolean;
    let value: Json | undefined;
    if (!base) {
      if (hasL && hasR && isObj(l) && isObj(r)) { keep = true; value = mergeObjects(undefined, l, r); }
      else if (hasR) { keep = true; value = r; }
      else { keep = hasL; value = l; }
    } else {
      const hasB = Object.hasOwn(base, k);
      const b = base[k];
      const localChanged = hasL !== hasB || (hasL && !deepEqual(l, b));
      const remoteChanged = hasR !== hasB || (hasR && !deepEqual(r, b));
      if (!localChanged) { keep = hasR; value = r; }
      else if (!remoteChanged) { keep = hasL; value = l; }
      else if (hasL && hasR && isObj(l) && isObj(r)) { keep = true; value = mergeObjects(isObj(b) ? b : undefined, l, r); }
      else if (hasL && hasR && Array.isArray(l) && Array.isArray(r)) { keep = true; value = mergeArrays(Array.isArray(b) ? b : undefined, l, r); }
      else { keep = hasR; value = r; }
    }
    if (keep && value !== undefined) out[k] = value;
  }
  return out;
}

/**
 * Код, стили и манифесты плагинов и тем — только целиком. Построчное слияние двух версий main.js дало бы
 * код, которого нет ни в одной версии, и он разошёлся бы по всем устройствам. Настройки плагинов (data.json)
 * и сниппеты (пишет сам пользователь) сливаются как обычно. Релизы Sync.CMD (обновления через синхронизацию) —
 * тоже код, вместе с оглавлением.
 */
export function isAtomicObsidianFile(path: string): boolean {
  if (path.startsWith('.obsidian/sync-cmd/release/')) return true;
  const m = /^\.obsidian\/(plugins|themes)\/[^/]+\/(.+)$/.exec(path);
  if (!m) return false;
  return !(m[1] === 'plugins' && m[2] === 'data.json');
}

export function isObsidianConfigJson(path: string): boolean {
  return path.startsWith('.obsidian/') && path.endsWith('.json') && !isAtomicObsidianFile(path);
}

/**
 * @returns слитый текст; ровно текст remote, если итог с ним совпал (чтобы не плодить версию на сервере);
 *          null — не объекты или битый JSON: пусть решает обычный порядок (слияние текста или копия)
 */
export function mergeJsonConfig(base: string | null, local: string, remote: string): string | null {
  let l: unknown;
  let r: unknown;
  try { l = JSON.parse(local); r = JSON.parse(remote); } catch { return null; }
  if (!isObj(l) || !isObj(r)) return null;
  let b: unknown;
  try { b = base === null ? undefined : JSON.parse(base); } catch { b = undefined; }
  const merged = mergeObjects(isObj(b) ? b : undefined, l, r);
  if (deepEqual(merged, r)) return remote;
  return JSON.stringify(merged, null, 2);
}
