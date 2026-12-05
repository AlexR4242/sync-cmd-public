import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let cached: string | null = null;

/** Версия продукта — поле version корневого package.json: одна на сервер, плагин, образ и тег. */
export function serverVersion(): string {
  if (cached === null) {
    try {
      const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8')) as { version?: unknown };
      cached = typeof pkg.version === 'string' ? pkg.version : '0.0.0-dev';
    } catch {
      cached = '0.0.0-dev';
    }
  }
  return cached;
}
