import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { validatePath, type OpsConfigPublic, type OpsConfigUpdate } from '@sync-cmd/protocol';
import type { Kysely } from 'kysely';
import { AppError } from '../auth.js';
import type { Schema } from '../db/schema.js';

const OPS_KV_KEY = 'ops.config';

export interface OpsConfig {
  backup: {
    enabled: boolean;
    intervalHours: number;
    retentionCount: number;
    passphrase: string | null;
    lastRunAt: number | null;
    lastError: string | null;
    lastFile: string | null;
  };
  s3: {
    enabled: boolean;
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    accessKey: string;
    secretKey: string | null;
  };
  alerts: {
    enabled: boolean;
    telegramBotToken: string | null;
    telegramChatId: string;
    webhookUrl: string;
  };
  telegramBot: {
    enabled: boolean;
    botToken: string | null;
    vaultId: string | null;
    inboxDir: string;
    allowedChatIds: string[];
    lastError: string | null;
  };
}

export function defaultOpsConfig(): OpsConfig {
  return {
    backup: {
      enabled: false,
      intervalHours: 24,
      retentionCount: 7,
      passphrase: null,
      lastRunAt: null,
      lastError: null,
      lastFile: null,
    },
    s3: {
      enabled: false,
      endpoint: '',
      region: 'auto',
      bucket: '',
      prefix: 'sync-cmd-backups',
      accessKey: '',
      secretKey: null,
    },
    alerts: {
      enabled: false,
      telegramBotToken: null,
      telegramChatId: '',
      webhookUrl: '',
    },
    telegramBot: {
      enabled: false,
      botToken: null,
      vaultId: null,
      inboxDir: 'Inbox',
      allowedChatIds: [],
      lastError: null,
    },
  };
}

function extractMappedIpv4(rawHost: string): string | null {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  const dotted = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (dotted) return dotted[1]!;
  const hex = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isMetadataIp(host: string): boolean {
  const mapped = extractMappedIpv4(host) ?? host;
  return mapped === '169.254.169.254' || mapped === 'metadata.google.internal' || mapped === 'metadata.aws.internal';
}

export function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '0.0.0.0' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const mapped = extractMappedIpv4(host);
  if (mapped) return isPrivateOrLoopbackHost(mapped);
  const ipVer = isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a !== undefined && a >= 224) return true; // multicast & reserved
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host === '::1' || host === '::') return true;
    if (/^(fc|fd|fe[89ab]|ff)/i.test(host)) return true;
    return false;
  }
  return false;
}

export async function assertPublicUrlDns(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateOrLoopbackHost(host)) throw new AppError(400, 'bad-request', 'resolved IP is private or loopback');
    return;
  }
  const addrs = await lookup(host, { all: true });
  for (const a of addrs) {
    if (isPrivateOrLoopbackHost(a.address)) {
      throw new AppError(400, 'bad-request', 'resolved IP is private or loopback');
    }
  }
}

export function validateExternalUrl(raw: string, opts: { label: string; blockPrivate: boolean }): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(400, 'bad-request', `${opts.label}: invalid URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError(400, 'bad-request', `${opts.label}: only http/https URLs are allowed`);
  }
  if (parsed.username || parsed.password) {
    throw new AppError(400, 'bad-request', `${opts.label}: credentials in URL are not allowed`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isMetadataIp(host)) {
    throw new AppError(400, 'bad-request', `${opts.label}: metadata host is blocked`);
  }
  if (opts.blockPrivate && isPrivateOrLoopbackHost(host)) {
    throw new AppError(400, 'bad-request', `${opts.label}: private or loopback host is blocked`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeInboxDir(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const segs = cleaned.split('/');
  if (!cleaned || segs.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) {
    throw new AppError(400, 'bad-request', 'invalid inboxDir');
  }
  if (validatePath(cleaned) !== null) {
    throw new AppError(400, 'bad-request', 'invalid inboxDir path');
  }
  return cleaned;
}

function patchSecret(prev: string | null, next: string | null | undefined): string | null {
  if (next === undefined) return prev;
  if (next === null || next === '') return null;
  return next;
}

export async function readOpsConfig(db: Kysely<Schema>): Promise<OpsConfig> {
  const row = await db.selectFrom('server_kv').select('value').where('key', '=', OPS_KV_KEY).executeTakeFirst();
  const base = defaultOpsConfig();
  if (!row) return base;
  try {
    const parsed = JSON.parse(row.value) as Partial<OpsConfig>;
    return {
      backup: { ...base.backup, ...(parsed.backup ?? {}) },
      s3: { ...base.s3, ...(parsed.s3 ?? {}) },
      alerts: { ...base.alerts, ...(parsed.alerts ?? {}) },
      telegramBot: {
        ...base.telegramBot,
        ...(parsed.telegramBot ?? {}),
        allowedChatIds: Array.isArray(parsed.telegramBot?.allowedChatIds)
          ? parsed.telegramBot.allowedChatIds.map(String)
          : base.telegramBot.allowedChatIds,
      },
    };
  } catch {
    return base;
  }
}

export async function writeOpsConfig(db: Kysely<Schema>, cfg: OpsConfig): Promise<void> {
  const value = JSON.stringify(cfg);
  await db
    .insertInto('server_kv')
    .values({ key: OPS_KV_KEY, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

export async function updateOpsConfig(
  db: Kysely<Schema>,
  mutator: (cur: OpsConfig) => OpsConfig | Promise<OpsConfig>,
): Promise<OpsConfig> {
  return db.transaction().execute(async (trx) => {
    const cur = await readOpsConfig(trx);
    const next = await mutator(cur);
    await writeOpsConfig(trx, next);
    return next;
  });
}

export function toPublicOpsConfig(cfg: OpsConfig): OpsConfigPublic {
  return {
    backup: {
      enabled: cfg.backup.enabled,
      intervalHours: cfg.backup.intervalHours,
      retentionCount: cfg.backup.retentionCount,
      hasPassphrase: Boolean(cfg.backup.passphrase),
      lastRunAt: cfg.backup.lastRunAt,
      lastError: cfg.backup.lastError,
      lastFile: cfg.backup.lastFile,
    },
    s3: {
      enabled: cfg.s3.enabled,
      endpoint: cfg.s3.endpoint,
      region: cfg.s3.region,
      bucket: cfg.s3.bucket,
      prefix: cfg.s3.prefix,
      accessKey: cfg.s3.accessKey,
      hasSecretKey: Boolean(cfg.s3.secretKey),
    },
    alerts: {
      enabled: cfg.alerts.enabled,
      hasTelegramBotToken: Boolean(cfg.alerts.telegramBotToken),
      telegramChatId: cfg.alerts.telegramChatId,
      webhookUrl: cfg.alerts.webhookUrl,
    },
    telegramBot: {
      enabled: cfg.telegramBot.enabled,
      hasBotToken: Boolean(cfg.telegramBot.botToken),
      vaultId: cfg.telegramBot.vaultId,
      inboxDir: cfg.telegramBot.inboxDir,
      allowedChatIds: cfg.telegramBot.allowedChatIds,
      lastError: cfg.telegramBot.lastError,
    },
  };
}

export function mergeOpsConfig(cur: OpsConfig, patch: OpsConfigUpdate): OpsConfig {
  const nextS3Endpoint = patch.s3?.endpoint !== undefined
    ? validateExternalUrl(patch.s3.endpoint, { label: 's3.endpoint', blockPrivate: false })
    : cur.s3.endpoint;
  const nextWebhook = patch.alerts?.webhookUrl !== undefined
    ? validateExternalUrl(patch.alerts.webhookUrl, { label: 'alerts.webhookUrl', blockPrivate: true })
    : cur.alerts.webhookUrl;
  const nextInboxDir = patch.telegramBot?.inboxDir !== undefined
    ? normalizeInboxDir(patch.telegramBot.inboxDir)
    : cur.telegramBot.inboxDir;

  return {
    backup: {
      ...cur.backup,
      enabled: patch.backup?.enabled ?? cur.backup.enabled,
      intervalHours: patch.backup?.intervalHours ?? cur.backup.intervalHours,
      retentionCount: patch.backup?.retentionCount ?? cur.backup.retentionCount,
      passphrase: patchSecret(cur.backup.passphrase, patch.backup?.passphrase),
    },
    s3: {
      enabled: patch.s3?.enabled ?? cur.s3.enabled,
      endpoint: nextS3Endpoint,
      region: patch.s3?.region ?? cur.s3.region,
      bucket: patch.s3?.bucket ?? cur.s3.bucket,
      prefix: (patch.s3?.prefix ?? cur.s3.prefix).replace(/^\/+|\/+$/g, ''),
      accessKey: patch.s3?.accessKey ?? cur.s3.accessKey,
      secretKey: patchSecret(cur.s3.secretKey, patch.s3?.secretKey),
    },
    alerts: {
      enabled: patch.alerts?.enabled ?? cur.alerts.enabled,
      telegramBotToken: patchSecret(cur.alerts.telegramBotToken, patch.alerts?.telegramBotToken),
      telegramChatId: patch.alerts?.telegramChatId ?? cur.alerts.telegramChatId,
      webhookUrl: nextWebhook,
    },
    telegramBot: {
      ...cur.telegramBot,
      enabled: patch.telegramBot?.enabled ?? cur.telegramBot.enabled,
      botToken: patchSecret(cur.telegramBot.botToken, patch.telegramBot?.botToken),
      vaultId: patch.telegramBot?.vaultId !== undefined ? patch.telegramBot.vaultId : cur.telegramBot.vaultId,
      inboxDir: nextInboxDir,
      allowedChatIds: patch.telegramBot?.allowedChatIds !== undefined
        ? [...new Set(patch.telegramBot.allowedChatIds.map((s) => s.trim()).filter(Boolean))]
        : cur.telegramBot.allowedChatIds,
    },
  };
}
