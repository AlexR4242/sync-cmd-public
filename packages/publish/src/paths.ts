/** Пути хранилища: NFC, разделитель «/», без ведущего «/» — как в протоколе Sync.CMD. */

export function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

/** Папка пути без завершающего «/»; у пути в корне — ''. */
export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/**
 * Сегмент, начинающийся с точки: `.obsidian`, `.trash`, скрытые файлы. Obsidian такие пути не индексирует,
 * а публикация не показывает их ни при каких ссылках (спека публикации 7.1).
 */
export function isHiddenPath(path: string): boolean {
  return path.split('/').some((s) => s.startsWith('.'));
}

export function isNotePath(path: string): boolean {
  return path.toLowerCase().endsWith('.md');
}

/** Заголовок страницы — имя файла без `.md`. */
export function noteTitle(path: string): string {
  const name = basename(path);
  return isNotePath(name) ? name.slice(0, -3) : name;
}

/** Лежит ли путь внутри папки (на любой глубине); сама папка — не внутри. */
export function isInside(folder: string, path: string): boolean {
  return path.startsWith(`${folder}/`);
}

/** Путь внутри папки: ('Работа', 'Работа/Проекты/План.md') → 'Проекты/План.md'. */
export function relativeTo(folder: string, path: string): string | null {
  return isInside(folder, path) ? path.slice(folder.length + 1) : null;
}
