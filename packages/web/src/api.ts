import { VaultCipher, deriveVaultKeys, verifyKeyCheck, webCrypto, type KdfParams, type RestClient, type RestRequest, type RestResponse } from '@sync-cmd/engine';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type AuditEntry, type CreateMcpTokenReq, type CreateMcpTokenRes, type CreateUserReq, type DeviceInfo, type EntriesRes, type HistoryRes, type McpTokenInfo, type MeRes, type OpsConfigPublic, type OpsConfigUpdate, type PairingRes, type PatchMcpTokenReq, type Publication, type PublicationListRes, type StatusRes, type UpsertMemberReq, type UsageRes, type UserInfo, type VaultInfo, type VaultMember } from '@sync-cmd/protocol';
import { getLocale } from './i18n.js';

const H = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
  }
}

/** Сессия администратора живёт во вкладке; ключи E2EE — только в памяти страницы. */
export const session = {
  get token(): string | null { return sessionStorage.getItem('sync-cmd.session'); },
  set token(v: string | null) {
    meCache = null;
    if (v) sessionStorage.setItem('sync-cmd.session', v);
    else sessionStorage.removeItem('sync-cmd.session');
  },
};

let meCache: MeRes | null = null;
const ciphers = new Map<string, VaultCipher>();

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...H };
  if (session.token) headers.authorization = `Bearer ${session.token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401 && session.token) { meCache = null; session.token = null; clearCiphers(); location.hash = '#/login'; }
  if (r.status === 204) return undefined as T;
  const text = await r.text();
  const json = text ? JSON.parse(text) : null;
  if (!r.ok) throw new ApiError(r.status, (json as { error?: string })?.error ?? r.statusText, json);
  return json as T;
}

/** RestClient для движка (downloadBlob и т.п.) поверх той же сессии. */
export const rest: RestClient = {
  async request(req: RestRequest): Promise<RestResponse> {
    const url = new URL(`/v1${req.path}`, location.origin);
    for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { ...H, ...req.headers };
    if (session.token) headers.authorization = `Bearer ${session.token}`;
    let body: BodyInit | undefined;
    if (req.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(req.json); }
    if (req.body !== undefined) { headers['content-type'] = 'application/octet-stream'; body = req.body as BodyInit; }
    const r = await fetch(url, { method: req.method, headers, body });
    const raw = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, json: () => (raw.length ? JSON.parse(new TextDecoder().decode(raw)) : null), bytes: () => raw };
  },
};

export const vaults = {
  list: () => api<VaultInfo[]>('GET', '/v1/vaults'),
  get: (id: string) => api<VaultInfo>('GET', `/v1/vaults/${id}`),
  create: (body: unknown) => api<VaultInfo>('POST', '/v1/vaults', body),
  patch: (id: string, body: unknown) => api<VaultInfo>('PATCH', `/v1/vaults/${id}`, body),
  remove: (id: string, name: string) => api<{ deletedChunks: number; freedBytes: number }>('DELETE', `/v1/vaults/${id}`, { name }),
  devices: (id: string) => api<DeviceInfo[]>('GET', `/v1/vaults/${id}/devices`),
  setDeviceRole: (id: string, d: string, role: 'write' | 'read') =>
    api<void>('PATCH', `/v1/vaults/${id}/devices/${d}`, { role }),
  revoke: (id: string, d: string) => api<void>('DELETE', `/v1/vaults/${id}/devices/${d}`),
  pairing: (id: string, role?: 'write' | 'read') => api<PairingRes>('POST', `/v1/vaults/${id}/pairing`, role ? { role } : {}),
  status: (id: string) => api<StatusRes>('GET', `/v1/vaults/${id}/status`),
  usage: (id: string) => api<UsageRes>('GET', `/v1/vaults/${id}/usage`),
  entries: (id: string, q: { prefix?: string; deleted?: boolean; cursor?: string; limit?: number }) => {
    const p = new URLSearchParams();
    if (q.prefix) p.set('prefix', q.prefix);
    if (q.deleted) p.set('deleted', '1');
    if (q.cursor) p.set('cursor', q.cursor);
    if (q.limit) p.set('limit', String(q.limit));
    return api<EntriesRes>('GET', `/v1/vaults/${id}/entries?${p}`);
  },
  history: (id: string, wirePath: string) => api<HistoryRes>('GET', `/v1/vaults/${id}/history?path=${encodeURIComponent(wirePath)}&limit=200`),
  commit: (id: string, ops: unknown[]) => api<{ headSeq: number; results: unknown[] }>('POST', `/v1/vaults/${id}/commit`, { baseSeq: 0, ops }),
  publications: (id: string) => api<PublicationListRes>('GET', `/v1/vaults/${id}/publications`),
  patchPublication: (id: string, pub: string, body: Record<string, unknown>) => api<Publication>('PATCH', `/v1/vaults/${id}/publications/${pub}`, body),
  rotatePublication: (id: string, pub: string) => api<Publication>('PATCH', `/v1/vaults/${id}/publications/${pub}`, { rotate: true }),
  unpublish: (id: string, pub: string) => api<void>('DELETE', `/v1/vaults/${id}/publications/${pub}`),
  mcpTokens: (id: string) => api<McpTokenInfo[]>('GET', `/v1/vaults/${id}/mcp-tokens`),
  createMcpToken: (id: string, body: CreateMcpTokenReq) => api<CreateMcpTokenRes>('POST', `/v1/vaults/${id}/mcp-tokens`, body),
  patchMcpToken: (id: string, tokenId: string, body: PatchMcpTokenReq) => api<McpTokenInfo>('PATCH', `/v1/vaults/${id}/mcp-tokens/${tokenId}`, body),
  revokeMcpToken: (id: string, tokenId: string) => api<void>('DELETE', `/v1/vaults/${id}/mcp-tokens/${tokenId}`),
};

export const auth = {
  me: () => api<MeRes>('GET', '/v1/auth/me'),
  logoutAll: () => api<void>('POST', '/v1/auth/logout-all'),
};

export async function getMe(): Promise<MeRes> {
  if (!meCache) meCache = await auth.me();
  return meCache;
}

export const users = {
  list: () => api<UserInfo[]>('GET', '/v1/users'),
  create: (body: CreateUserReq) => api<UserInfo>('POST', '/v1/users', body),
  remove: (id: string) => api<void>('DELETE', `/v1/users/${id}`),
};

export const members = {
  list: (vaultId: string) => api<VaultMember[]>('GET', `/v1/vaults/${vaultId}/members`),
  upsert: (vaultId: string, body: UpsertMemberReq) => api<VaultMember>('POST', `/v1/vaults/${vaultId}/members`, body),
  remove: (vaultId: string, userId: string) => api<void>('DELETE', `/v1/vaults/${vaultId}/members/${userId}`),
};

export const ops = {
  get: () => api<OpsConfigPublic>('GET', '/v1/ops/config'),
  update: (body: OpsConfigUpdate) => api<OpsConfigPublic>('PUT', '/v1/ops/config', body),
  runBackup: () => api<{ ok: boolean; file: string | null; uploaded: boolean; bytes: number; error?: string }>('POST', '/v1/ops/backup/run', {}),
  testAlert: () => api<{ ok: boolean; results: { channel: string; ok: boolean; error?: string }[] }>('POST', '/v1/ops/alerts/test', {}),
};

export const audit = {
  list: (limit = 50) => api<{ entries: AuditEntry[] }>('GET', `/v1/audit?limit=${limit}`),
};

export function clearCiphers(): void {
  ciphers.clear();
}

/** Шифр vault: для обычного — plain; для E2EE — после ввода фразы (иначе null). */
export function cipherFor(v: VaultInfo): VaultCipher | null {
  if (!v.e2ee) return VaultCipher.plain(webCrypto);
  return ciphers.get(v.id) ?? null;
}

export async function unlock(v: VaultInfo, passphrase: string): Promise<boolean> {
  if (!v.kdfSalt || !v.kdfParams || !v.keyCheck) return false;
  const keys = await deriveVaultKeys(webCrypto, passphrase, v.kdfSalt, v.kdfParams as unknown as KdfParams);
  if (!(await verifyKeyCheck(webCrypto, keys, v.keyCheck))) return false;
  ciphers.set(v.id, VaultCipher.e2ee(webCrypto, keys));
  return true;
}

export function fmtBytes(n: number): string {
  const ru = getLocale() === 'ru';
  if (n < 1024) return `${n} ${ru ? 'Б' : 'B'}`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} ${ru ? 'КБ' : 'KB'}`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} ${ru ? 'МБ' : 'MB'}`;
  return `${(n / 1024 ** 3).toFixed(2)} ${ru ? 'ГБ' : 'GB'}`;
}

export function fmtDate(ts: number | null | undefined): string {
  if (!ts) return '—';
  const loc = getLocale() === 'ru' ? 'ru-RU' : 'en-US';
  return new Intl.DateTimeFormat(loc, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(ts));
}

export function fmtRelative(ts: number | null | undefined): string {
  if (!ts) return '—';
  const diffSec = Math.round((ts - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  const loc = getLocale() === 'ru' ? 'ru-RU' : 'en-US';
  const rtf = new Intl.RelativeTimeFormat(loc, { numeric: 'auto' });
  if (abs < 60) return rtf.format(diffSec, 'second');
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return rtf.format(diffMin, 'minute');
  const diffHour = Math.round(diffMin / 60);
  if (Math.abs(diffHour) < 24) return rtf.format(diffHour, 'hour');
  const diffDay = Math.round(diffHour / 24);
  if (Math.abs(diffDay) < 30) return rtf.format(diffDay, 'day');
  return fmtDate(ts);
}
