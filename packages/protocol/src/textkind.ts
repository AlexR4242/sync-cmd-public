/** Что считаем текстом — нужно и клиенту (слияние), и серверу (retention текст/бинарь). */
export const TEXT_EXTS = ['.md', '.txt', '.json', '.canvas', '.css', '.js', '.yaml', '.yml', '.csv', '.html'];
const JSON_EXTS = ['.json', '.canvas'];

function ext(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

export function isTextPath(path: string): boolean {
  return TEXT_EXTS.includes(ext(path));
}

export function isJsonPath(path: string): boolean {
  return JSON_EXTS.includes(ext(path));
}
