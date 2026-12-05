/** Ссылка obsidian://sync-cmd?server=…&code=… со страницы /connect и из панели (спека публичного релиза 6.4). */
export interface PairLink {
  /** origin сервера: https://sync.example.ru */
  server: string;
  code: string;
}

/** Алфавит кодов подключения сервера: без I, O, 0 и 1. */
const CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;
/** http — только для разработки: этот компьютер и хост ПК из Android-эмулятора. */
const DEV_HOSTS = new Set(['localhost', '127.0.0.1', '10.0.2.2']);

export function parsePairLink(params: Record<string, string | undefined>): PairLink | { error: string } {
  let url: URL;
  try {
    url = new URL(params.server ?? '');
  } catch {
    return { error: 'в ссылке нет адреса сервера' };
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && DEV_HOSTS.has(url.hostname))) {
    return { error: 'адрес сервера в ссылке должен начинаться с https://' };
  }
  const code = normalizePairCode(params.code ?? '');
  if (!CODE_RE.test(code)) return { error: 'в ссылке нет кода подключения — выпустите новый в панели' };
  return { server: url.origin, code };
}

export type ServerInputError = 'empty' | 'invalid-url' | 'insecure-protocol';

/** Нормализует ввод адреса сервера: добавляет https:// (или http:// для dev-хостов) и отбрасывает путь/хвостовой слэш. */
export function normalizeServerInput(raw: string): { server: string } | { error: ServerInputError } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: 'empty' };

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  let candidate = trimmed;
  if (!hasScheme) {
    // Reject obvious non-http schemes like ftp:foo or javascript:alert(1)
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?(\/|$)/i.test(trimmed)) {
      return { error: 'insecure-protocol' };
    }
    const isDev = /^(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?(\/|$)/i.test(trimmed);
    candidate = `${isDev ? 'http' : 'https'}://${trimmed}`;
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { error: 'invalid-url' };
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && DEV_HOSTS.has(url.hostname))) {
    return { error: 'insecure-protocol' };
  }
  if (!url.hostname) return { error: 'invalid-url' };
  return { server: url.origin };
}

/** Приводит код подключения к каноническому виду без пробелов, дефисов и в верхнем регистре. */
export function normalizePairCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isValidPairCode(raw: string): boolean {
  return CODE_RE.test(normalizePairCode(raw));
}

/** Форматирует 8-значный код подключения в удобный вид XXXX-XXXX. */
export function formatPairCode(raw: string): string {
  const clean = normalizePairCode(raw);
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

/** Кодирует SVG-ответ сервера в безопасный data URL для <img> (без innerHTML). */
export function svgToDataUrl(svg: string): string | null {
  const trimmed = svg.trim();
  if (!trimmed.startsWith('<svg') && !trimmed.startsWith('<?xml')) return null;
  const bytes = new TextEncoder().encode(trimmed);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return `data:image/svg+xml;base64,${btoa(bin)}`;
}

/** Распознаёт вставленную целиком obsidian://-ссылку или URL страницы /connect с кодом. */
export function parsePairingInput(raw: string): PairLink | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^obsidian:\/\/sync-cmd/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const parsed = parsePairLink({
        server: url.searchParams.get('server') ?? undefined,
        code: url.searchParams.get('code') ?? undefined,
      });
      return 'error' in parsed ? null : parsed;
    } catch {
      return null;
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const codeParam = url.searchParams.get('code') ?? undefined;
      if (!codeParam) return null;
      const serverParam = url.searchParams.get('server') ?? url.origin;
      const parsed = parsePairLink({ server: serverParam, code: codeParam });
      return 'error' in parsed ? null : parsed;
    } catch {
      return null;
    }
  }

  return null;
}
