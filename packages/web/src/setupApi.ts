import {
  PROTOCOL_HEADER, PROTOCOL_VERSION, SETUP_TOKEN_HEADER,
  type LoginRes, type SetupCertRes, type SetupDomainReq, type SetupDomainRes, type SetupStatus, type SetupStatusPublic,
} from '@sync-cmd/protocol';
import { ApiError } from './api.js';

const KEY = 'sync-cmd.setup';

/** Секрет настройки из ссылки мастера: живёт во вкладке, из адресной строки убирается сразу. */
export const setupToken = {
  get value(): string | null { return sessionStorage.getItem(KEY); },
  set value(v: string | null) { if (v) sessionStorage.setItem(KEY, v); else sessionStorage.removeItem(KEY); },
};

/** ?setup=<секрет> → во вкладку; true — секрет есть (сейчас или с прошлого раза). */
export function captureSetupToken(): boolean {
  const url = new URL(location.href);
  const t = url.searchParams.get('setup');
  if (t) {
    setupToken.value = t;
    url.searchParams.delete('setup');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  return setupToken.value !== null;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
  if (setupToken.value) headers[SETUP_TOKEN_HEADER] = setupToken.value;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let r: Response;
  try {
    r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error('Нет связи с сервером');
  }
  const text = await r.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // Ответ прокси (например, 502/504 от Caddy) бывает не JSON — ниже превратим его в понятную русскую ошибку.
    }
  }
  if (!r.ok) {
    const msg = (json as { error?: string } | null)?.error || r.statusText || `Ошибка сервера (${r.status})`;
    throw new ApiError(r.status, msg);
  }
  if (text && json === null) throw new Error('Сервер вернул неожиданный ответ');
  return json as T;
}

export const setupApi = {
  status: () => call<SetupStatus | SetupStatusPublic>('GET', '/v1/setup/status'),
  domain: (req: SetupDomainReq) => call<SetupDomainRes>('POST', '/v1/setup/domain', req),
  certificate: () => call<SetupCertRes>('POST', '/v1/setup/certificate'),
  password: (password: string) => call<LoginRes>('POST', '/v1/setup/password', { password }),
};

/** Сервер ещё не настроен (мастер не пройден). На новых серверах читаем `/healthz` без лишнего 404. */
export async function isUnconfigured(): Promise<boolean> {
  try {
    const h = await fetch('/healthz');
    if (h.ok) {
      const data = (await h.json()) as { configured?: unknown };
      if (typeof data.configured === 'boolean') return !data.configured;
    }
  } catch {
    return false;
  }
  try {
    const r = await fetch('/v1/setup/status', { headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } });
    return r.ok && ((await r.json()) as { configured?: boolean }).configured === false;
  } catch {
    return false;
  }
}

/** Версия сервера из /healthz; null — не ответил. */
export async function fetchVersion(): Promise<string | null> {
  try {
    const r = await fetch('/healthz');
    return r.ok ? (((await r.json()) as { version?: string }).version ?? null) : null;
  } catch {
    return null;
  }
}
