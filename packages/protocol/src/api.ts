import { z } from 'zod';
import { BATCH_MAX_ITEMS } from './batch.js';
import type { CommitOp, EntryState, OplogEntry } from './ops.js';

// --- примитивы ---------------------------------------------------------------

export const HashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const KindSchema = z.enum(['file', 'dir']);
export const PlatformSchema = z.enum(['windows', 'macos', 'linux', 'android', 'ios']);
export type Platform = z.infer<typeof PlatformSchema>;

const nonNegInt = z.number().int().nonnegative();
const seqOrNull = z.number().int().nonnegative().nullable();

// --- операции ----------------------------------------------------------------

const hashInvariant = (v: CommitOp, ctx: z.RefinementCtx) => {
  if (v.op === 'delete') return;
  if (v.kind === 'file' && v.hash === null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'file requires hash' });
  if (v.kind === 'dir' && (v.hash !== null || v.size !== 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'dir has no hash and size 0' });
};

export const PutOpSchema = z.object({ op: z.literal('put'), path: z.string(), kind: KindSchema, hash: HashSchema.nullable(), size: nonNegInt, mtime: nonNegInt, prevSeq: seqOrNull, pathKey: HashSchema.optional(), text: z.boolean().optional() });
export const DeleteOpSchema = z.object({ op: z.literal('delete'), path: z.string(), prevSeq: nonNegInt });
export const RenameOpSchema = z.object({ op: z.literal('rename'), fromPath: z.string(), path: z.string(), kind: KindSchema, hash: HashSchema.nullable(), size: nonNegInt, mtime: nonNegInt, prevSeq: nonNegInt, pathKey: HashSchema.optional(), text: z.boolean().optional() });
export const CommitOpSchema: z.ZodType<CommitOp> = z.discriminatedUnion('op', [PutOpSchema, DeleteOpSchema, RenameOpSchema]).superRefine(hashInvariant);

export const EntryStateSchema: z.ZodType<EntryState> = z.object({
  path: z.string(), kind: KindSchema, hash: HashSchema.nullable(), size: nonNegInt, mtime: nonNegInt,
  deleted: z.boolean(), seq: nonNegInt, deviceId: z.string(), ts: nonNegInt,
});
export const OplogEntrySchema: z.ZodType<OplogEntry> = z.object({
  seq: nonNegInt, op: z.enum(['put', 'delete', 'rename']), path: z.string(), fromPath: z.string().nullable(), kind: KindSchema,
  hash: HashSchema.nullable(), size: nonNegInt, mtime: nonNegInt, prevSeq: seqOrNull, deviceId: z.string(), ts: nonNegInt,
});

// --- auth / vaults / devices ---------------------------------------------------

export const VaultRoleSchema = z.enum(['admin', 'write', 'read']);
export type VaultRole = z.infer<typeof VaultRoleSchema>;

export const LoginReqSchema = z.object({ login: z.string().min(1), password: z.string().min(1) });
export type LoginReq = z.infer<typeof LoginReqSchema>;
export const LoginResSchema = z.object({ sessionToken: z.string(), expiresAt: nonNegInt });
export type LoginRes = z.infer<typeof LoginResSchema>;
/** Смена пароля панели: нужен текущий пароль (device-токен здесь не подходит — телефон не должен уметь захватить панель). */
export const PasswordChangeReqSchema = z.object({ login: z.string().min(1).default('admin'), current: z.string().min(1), next: z.string().min(8).max(200) });
export type PasswordChangeReq = z.infer<typeof PasswordChangeReqSchema>;
export const MeResSchema = z.object({ id: z.string(), login: z.string(), isAdmin: z.boolean() });
export type MeRes = z.infer<typeof MeResSchema>;

export const UserInfoSchema = z.object({ id: z.string(), login: z.string(), isAdmin: z.boolean(), createdAt: nonNegInt });
export type UserInfo = z.infer<typeof UserInfoSchema>;
export const CreateUserReqSchema = z.object({
  login: z.string().trim().min(2).max(40).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  password: z.string().min(8).max(200),
  isAdmin: z.boolean().default(false),
});
export type CreateUserReq = z.infer<typeof CreateUserReqSchema>;

export const VaultMemberSchema = z.object({
  userId: z.string(),
  login: z.string(),
  role: VaultRoleSchema,
  isOwner: z.boolean(),
  createdAt: nonNegInt,
});
export type VaultMember = z.infer<typeof VaultMemberSchema>;
export const UpsertMemberReqSchema = z.object({
  login: z.string().trim().min(1),
  role: VaultRoleSchema,
});
export type UpsertMemberReq = z.infer<typeof UpsertMemberReqSchema>;

export const VaultInfoSchema = z.object({
  id: z.string(), name: z.string(), e2ee: z.boolean(), headSeq: nonNegInt, createdAt: nonNegInt,
  /** живых файлов (без папок и tombstone) — для мастера первого подключения */
  fileCount: nonNegInt,
  /** подключённых (не отозванных) устройств — для «Как начать» в панели; только в списке хранилищ */
  deviceCount: nonNegInt.optional(),
  role: VaultRoleSchema.optional(),
  kdfSalt: z.string().nullable().optional(), kdfParams: z.record(z.unknown()).nullable().optional(), keyCheck: z.string().nullable().optional(),
});
export type VaultInfo = z.infer<typeof VaultInfoSchema>;
export const CreateVaultReqSchema = z.object({
  name: z.string().min(1).max(100), e2ee: z.boolean().default(false),
  kdfSalt: z.string().optional(), kdfParams: z.record(z.unknown()).optional(), keyCheck: z.string().optional(),
});
export type CreateVaultReq = z.infer<typeof CreateVaultReqSchema>;

/** Удаление хранилища: имя подтверждается вручную — операция необратима. */
export const VaultDeleteReqSchema = z.object({ name: z.string().min(1) });
export type VaultDeleteReq = z.infer<typeof VaultDeleteReqSchema>;
export const VaultDeleteResSchema = z.object({ deletedChunks: nonNegInt, freedBytes: nonNegInt });
export type VaultDeleteRes = z.infer<typeof VaultDeleteResSchema>;

export const VaultPatchReqSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  retention: z.object({ textDays: nonNegInt, binaryVersions: nonNegInt, binaryDays: nonNegInt, trashDays: nonNegInt }).optional(),
});
export type VaultPatchReq = z.infer<typeof VaultPatchReqSchema>;

export const CreatePairingReqSchema = z.object({ role: z.enum(['write', 'read']).optional() }).optional();
export type CreatePairingReq = z.infer<typeof CreatePairingReqSchema>;
export const PairingResSchema = z.object({ code: z.string(), expiresAt: nonNegInt });
export type PairingRes = z.infer<typeof PairingResSchema>;
export const PairReqSchema = z.object({ code: z.string().min(4).max(16), deviceName: z.string().min(1).max(60), platform: PlatformSchema });
export type PairReq = z.infer<typeof PairReqSchema>;
export const PairResSchema = z.object({ deviceToken: z.string(), deviceId: z.string(), vaultId: z.string(), vault: VaultInfoSchema });
export type PairRes = z.infer<typeof PairResSchema>;

export const DeviceInfoSchema = z.object({
  id: z.string(), name: z.string(), platform: PlatformSchema, createdAt: nonNegInt,
  lastSeenAt: nonNegInt.nullable(), lastSeq: nonNegInt, revoked: z.boolean(),
  userId: z.string().nullable().optional(),
  role: z.enum(['write', 'read']).optional(),
});
export type DeviceInfo = z.infer<typeof DeviceInfoSchema>;

/** Смена роли уже подключённого устройства: панель может повысить read до write без переподключения. */
export const DevicePatchReqSchema = z.object({ role: z.enum(['write', 'read']) });
export type DevicePatchReq = z.infer<typeof DevicePatchReqSchema>;

// --- state -------------------------------------------------------------------

export const ChangesResSchema = z.object({ ops: z.array(OplogEntrySchema), headSeq: nonNegInt, more: z.boolean() });
export type ChangesRes = z.infer<typeof ChangesResSchema>;
export const SnapshotResSchema = z.object({ entries: z.array(EntryStateSchema), headSeq: nonNegInt, cursor: z.string().nullable() });
export type SnapshotRes = z.infer<typeof SnapshotResSchema>;
export const HistoryResSchema = z.object({ versions: z.array(OplogEntrySchema) });
export type HistoryRes = z.infer<typeof HistoryResSchema>;
export const EntriesResSchema = z.object({ entries: z.array(EntryStateSchema), cursor: z.string().nullable() });
export type EntriesRes = z.infer<typeof EntriesResSchema>;
export const UsageResSchema = z.object({ latestBytes: nonNegInt, textHistoryBytes: nonNegInt, binaryHistoryBytes: nonNegInt, trashBytes: nonNegInt, chunksBytes: nonNegInt });
export type UsageRes = z.infer<typeof UsageResSchema>;

// --- blobs -------------------------------------------------------------------

export const BlobDescSchema = z.object({ hash: HashSchema, size: nonNegInt, chunks: z.array(HashSchema).min(1) });
export type BlobDesc = z.infer<typeof BlobDescSchema>;
export const BlobCheckReqSchema = z.object({ blobs: z.array(BlobDescSchema), includeMissingBlobs: z.boolean().optional() });
export type BlobCheckReq = z.infer<typeof BlobCheckReqSchema>;
export const BlobCheckResSchema = z.object({ missingChunks: z.array(HashSchema), missingBlobs: z.array(HashSchema).optional() });
export type BlobCheckRes = z.infer<typeof BlobCheckResSchema>;
export const BlobBatchGetReqSchema = z.object({ hashes: z.array(HashSchema).min(1).max(BATCH_MAX_ITEMS) });
export type BlobBatchGetReq = z.infer<typeof BlobBatchGetReqSchema>;
export const BlobBatchUploadResSchema = z.object({ stored: nonNegInt, skipped: nonNegInt });
export type BlobBatchUploadRes = z.infer<typeof BlobBatchUploadResSchema>;
export const BlobFinalizeReqSchema = BlobDescSchema;
export type BlobFinalizeReq = BlobDesc;
export const BlobInfoSchema = BlobDescSchema;
export type BlobInfo = BlobDesc;

// --- commit ------------------------------------------------------------------

export const CommitReqSchema = z.object({ baseSeq: nonNegInt, ops: z.array(CommitOpSchema).min(1).max(5000) });
export type CommitReq = z.infer<typeof CommitReqSchema>;
export const CommitErrStatusSchema = z.enum(['conflict', 'collision', 'missing-blob', 'bad-path', 'quota']);
export type CommitErrStatus = z.infer<typeof CommitErrStatusSchema>;
export const CommitResultOkSchema = z.object({ path: z.string(), seq: nonNegInt });
export const CommitResultErrSchema = z.object({ path: z.string(), status: CommitErrStatusSchema, server: EntryStateSchema.nullable() });
export type CommitResultOk = z.infer<typeof CommitResultOkSchema>;
export type CommitResultErr = z.infer<typeof CommitResultErrSchema>;
export const CommitResSchema = z.object({ headSeq: nonNegInt, results: z.array(z.union([CommitResultOkSchema, CommitResultErrSchema])) });
export type CommitRes = z.infer<typeof CommitResSchema>;

// --- публикация (спека публикации 6.3) -------------------------------------------

export const PublicationKindSchema = z.enum(['note', 'folder']);
export type PublicationKind = z.infer<typeof PublicationKindSchema>;
export const PublicationStatusSchema = z.enum(['ok', 'missing', 'hidden']);
export type PublicationStatus = z.infer<typeof PublicationStatusSchema>;
const PublicationPasswordSchema = z.string().min(6).max(200);
export const PublicationSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/);

export const PublicationSchema = z.object({
  id: z.string(), kind: PublicationKindSchema, path: z.string(), url: z.string(), hasPassword: z.boolean(),
  title: z.string().nullable(), description: z.string().nullable(), expiresAt: nonNegInt.nullable(),
  slug: z.string().nullable(), robotsIndex: z.boolean(),
  status: PublicationStatusSchema, notes: nonNegInt, hiddenNotes: nonNegInt, createdAt: nonNegInt, updatedAt: nonNegInt,
});
export type Publication = z.infer<typeof PublicationSchema>;
export const PublicationListResSchema = z.object({
  enabled: z.boolean(), reason: z.enum(['disabled', 'e2ee']).nullable(), baseUrl: z.string().nullable(), publications: z.array(PublicationSchema),
});
export type PublicationListRes = z.infer<typeof PublicationListResSchema>;
export const CreatePublicationReqSchema = z.object({
  kind: PublicationKindSchema,
  path: z.string().min(1),
  password: PublicationPasswordSchema.optional(),
  title: z.string().max(120).nullable().optional(),
  description: z.string().max(300).nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  slug: PublicationSlugSchema.nullable().optional(),
  robotsIndex: z.boolean().optional(),
});
export type CreatePublicationReq = z.infer<typeof CreatePublicationReqSchema>;
/** Ровно одно действие за запрос: пароль (null — снять), новая ссылка, привязка к другому пути или метаданные. */
export const PatchPublicationReqSchema = z.union([
  z.object({ password: PublicationPasswordSchema.nullable() }).strict(),
  z.object({ rotate: z.literal(true) }).strict(),
  z.object({ path: z.string().min(1) }).strict(),
  z
    .object({
      title: z.string().max(120).nullable().optional(),
      description: z.string().max(300).nullable().optional(),
      expiresAt: z.number().int().positive().nullable().optional(),
      slug: PublicationSlugSchema.nullable().optional(),
      robotsIndex: z.boolean().optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length > 0, 'at least one metadata option required'),
]);
export type PatchPublicationReq = z.infer<typeof PatchPublicationReqSchema>;

// --- MCP tokens ----------------------------------------------------------------

export const McpScopeSchema = z.enum(['read', 'write', 'full', 'custom']);
export type McpScope = z.infer<typeof McpScopeSchema>;

export const McpPermissionsSchema = z.object({
  read: z.boolean(),
  create: z.boolean(),
  edit: z.boolean(),
  move: z.boolean(),
  delete: z.boolean(),
});
export type McpPermissions = z.infer<typeof McpPermissionsSchema>;

export function mcpPermissionsForScope(scope: 'read' | 'write' | 'full', legacy = false): McpPermissions {
  if (scope === 'read') return { read: true, create: false, edit: false, move: false, delete: false };
  if (scope === 'write') return { read: true, create: true, edit: true, move: !legacy, delete: false };
  return { read: true, create: true, edit: true, move: true, delete: true };
}

export function mcpScopeFromPermissions(p: McpPermissions): McpScope {
  if (p.read && p.create && p.edit && p.move && p.delete) return 'full';
  if (p.read && !p.create && !p.edit && !p.move && !p.delete) return 'read';
  if (p.read && p.create && p.edit && !p.delete) return 'write';
  return 'custom';
}

export const McpTokenInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  scope: McpScopeSchema,
  permissions: McpPermissionsSchema,
  pathPrefix: z.string().nullable(),
  expiresAt: nonNegInt.nullable(),
  createdAt: nonNegInt,
  lastUsedAt: nonNegInt.nullable(),
  revoked: z.boolean(),
});
export type McpTokenInfo = z.infer<typeof McpTokenInfoSchema>;

export const CreateMcpTokenReqSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    scope: McpScopeSchema.optional(),
    permissions: McpPermissionsSchema.optional(),
    pathPrefix: z.string().trim().max(240).nullable().optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.scope === undefined && v.permissions === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'scope or permissions is required' });
    }
    if (v.scope === 'custom' && v.permissions === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'permissions required when scope is custom' });
    }
    if (v.permissions && !Object.values(v.permissions).some(Boolean)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at least one permission must be enabled' });
    }
  });
export type CreateMcpTokenReq = z.infer<typeof CreateMcpTokenReqSchema>;

export const PatchMcpTokenReqSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    scope: McpScopeSchema.optional(),
    permissions: McpPermissionsSchema.optional(),
    pathPrefix: z.string().trim().max(240).nullable().optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (Object.keys(v).length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at least one field is required' });
    }
    if (v.scope === 'custom' && v.permissions === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'permissions required when scope is custom' });
    }
    if (v.permissions && !Object.values(v.permissions).some(Boolean)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at least one permission must be enabled' });
    }
  });
export type PatchMcpTokenReq = z.infer<typeof PatchMcpTokenReqSchema>;

export const CreateMcpTokenResSchema = McpTokenInfoSchema.extend({
  token: z.string(),
});
export type CreateMcpTokenRes = z.infer<typeof CreateMcpTokenResSchema>;

// --- status / errors -----------------------------------------------------------

export const RetentionSchema = z.object({ textDays: nonNegInt, binaryVersions: nonNegInt, binaryDays: nonNegInt, trashDays: nonNegInt });
export type Retention = z.infer<typeof RetentionSchema>;
export const StatusResSchema = z.object({
  dataBytes: nonNegInt, quotaBytes: nonNegInt, freeDiskBytes: nonNegInt,
  level: z.enum(['ok', 'warn', 'stop']), warnings: z.array(z.string()), retention: RetentionSchema,
});
export type StatusRes = z.infer<typeof StatusResSchema>;

// --- ops: backup / S3 / alerts / telegram capture ------------------------------

export const OpsConfigPublicSchema = z.object({
  backup: z.object({
    enabled: z.boolean(),
    intervalHours: z.number().int().min(1).max(720),
    retentionCount: z.number().int().min(1).max(90),
    hasPassphrase: z.boolean(),
    lastRunAt: nonNegInt.nullable(),
    lastError: z.string().nullable(),
    lastFile: z.string().nullable(),
  }),
  s3: z.object({
    enabled: z.boolean(),
    endpoint: z.string(),
    region: z.string(),
    bucket: z.string(),
    prefix: z.string(),
    accessKey: z.string(),
    hasSecretKey: z.boolean(),
  }),
  alerts: z.object({
    enabled: z.boolean(),
    hasTelegramBotToken: z.boolean(),
    telegramChatId: z.string(),
    webhookUrl: z.string(),
  }),
  telegramBot: z.object({
    enabled: z.boolean(),
    hasBotToken: z.boolean(),
    vaultId: z.string().nullable(),
    inboxDir: z.string(),
    allowedChatIds: z.array(z.string()),
    lastError: z.string().nullable(),
  }),
});
export type OpsConfigPublic = z.infer<typeof OpsConfigPublicSchema>;

export const OpsConfigUpdateSchema = z.object({
  backup: z.object({
    enabled: z.boolean().optional(),
    intervalHours: z.number().int().min(1).max(720).optional(),
    retentionCount: z.number().int().min(1).max(90).optional(),
    passphrase: z.string().max(200).nullable().optional(),
  }).optional(),
  s3: z.object({
    enabled: z.boolean().optional(),
    endpoint: z.string().trim().max(500).optional(),
    region: z.string().trim().max(80).optional(),
    bucket: z.string().trim().max(120).optional(),
    prefix: z.string().trim().max(120).optional(),
    accessKey: z.string().trim().max(200).optional(),
    secretKey: z.string().max(300).nullable().optional(),
  }).optional(),
  alerts: z.object({
    enabled: z.boolean().optional(),
    telegramBotToken: z.string().max(200).nullable().optional(),
    telegramChatId: z.string().trim().max(80).optional(),
    webhookUrl: z.string().trim().max(500).optional(),
  }).optional(),
  telegramBot: z.object({
    enabled: z.boolean().optional(),
    botToken: z.string().max(200).nullable().optional(),
    vaultId: z.string().nullable().optional(),
    inboxDir: z.string().trim().min(1).max(120).optional(),
    allowedChatIds: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
  }).optional(),
});
export type OpsConfigUpdate = z.infer<typeof OpsConfigUpdateSchema>;

// --- audit log ---------------------------------------------------------------

export const AuditEventSchema = z.enum([
  'login_ok',
  'login_fail',
  'password_change',
  'logout_all',
  'vault_created',
  'vault_deleted',
  'device_paired',
  'pairing_created',
  'device_role_changed',
  'device_revoked',
  'publish_created',
  'publish_rotated',
  'publish_deleted',
  'mcp_token_created',
  'mcp_token_updated',
  'mcp_token_revoked',
  'user_created',
  'user_deleted',
  'member_updated',
  'member_removed',
  'backup_run',
  'ops_config_updated',
]);
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const AuditEntrySchema = z.object({
  id: nonNegInt,
  ts: nonNegInt,
  event: AuditEventSchema,
  actor: z.string(),
  ip: z.string().nullable(),
  vaultId: z.string().nullable(),
  detail: z.string().nullable(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const AuditListResSchema = z.object({
  entries: z.array(AuditEntrySchema),
});
export type AuditListRes = z.infer<typeof AuditListResSchema>;
export const ErrorResSchema = z.object({ error: z.string(), code: z.string() });
export type ErrorRes = z.infer<typeof ErrorResSchema>;
