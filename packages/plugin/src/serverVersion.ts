import { requestUrl, type RequestUrlParam, type RequestUrlResponsePromise } from 'obsidian';

const TIMEOUT_MS = 5_000;

/** Версия сервера из /healthz (без заголовка протокола и токена); null — сервер старый или не ответил. */
export async function fetchServerVersion(serverUrl: string, request: (p: RequestUrlParam) => RequestUrlResponsePromise = requestUrl): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const req = Promise.resolve(request({ url: new URL('/healthz', serverUrl).toString(), method: 'GET', throw: false }));
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TIMEOUT_MS); });
    const res = await Promise.race([req, timeout]);
    if (!res || res.status !== 200) return null;
    const version = (res.json as { version?: unknown } | null)?.version;
    return typeof version === 'string' && version.length > 0 ? version : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
