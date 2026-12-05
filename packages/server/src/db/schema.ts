import type { Generated } from 'kysely';

/** Схема SQLite (спека 5.1). Времена — целые миллисекунды; пути — NFC, COLLATE BINARY. */

export interface UsersTable {
  id: string;
  login: string;
  password_hash: string;
  is_admin: number;
  created_at: number;
}

export interface SessionsTable {
  token_hash: string;
  user_id: string;
  expires_at: number;
}

export interface VaultsTable {
  id: string;
  user_id: string;
  name: string;
  e2ee: number;
  kdf_salt: string | null;
  kdf_params: string | null;
  key_check: string | null;
  head_seq: number;
  /** клиенты с since ниже этого значения должны делать полный ресинк: часть истории удалена GC */
  history_floor: number;
  retention_text_days: number;
  retention_binary_versions: number;
  retention_binary_days: number;
  retention_trash_days: number;
  created_at: number;
}

export interface DevicesTable {
  id: string;
  vault_id: string;
  user_id: string | null;
  role: string;
  name: string;
  platform: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  last_seq: number;
  revoked_at: number | null;
}

export interface PairingCodesTable {
  code_hash: string;
  vault_id: string;
  user_id: string | null;
  role: string;
  expires_at: number;
  used_at: number | null;
}

export interface VaultMembersTable {
  vault_id: string;
  user_id: string;
  role: string;
  created_at: number;
}

export interface EntriesTable {
  vault_id: string;
  path: string;
  path_key: string;
  kind: string;
  hash: string | null;
  size: number;
  mtime: number;
  deleted: number;
  seq: number;
  device_id: string;
  ts: number;
  /** 1 — текст (retention по дням), 0 — бинарь (по версиям); при E2EE приходит от клиента */
  text: number;
}

export interface OplogTable {
  vault_id: string;
  seq: number;
  op: string;
  path: string;
  from_path: string | null;
  kind: string;
  hash: string | null;
  size: number;
  mtime: number;
  prev_seq: number | null;
  device_id: string;
  ts: number;
  text: number;
}

export interface BlobsTable {
  vault_id: string;
  hash: string;
  size: number;
  chunk_count: number;
  refcount: number;
  created_at: number;
  last_ref_at: number;
}

export interface BlobChunksTable {
  vault_id: string;
  blob_hash: string;
  idx: number;
  chunk_hash: string;
}

export interface ChunksTable {
  vault_id: string;
  chunk_hash: string;
  size: number;
  refcount: number;
  created_at: number;
}

/** Публикация (спека публикации 6.1): что показывать, секрет ссылки, пароль. */
export interface PublicationsTable {
  id: string;
  vault_id: string;
  /** 'note' | 'folder' */
  kind: string;
  /** NFC, как в entries; у папки — без завершающего «/» */
  path: string;
  /** 12 символов base32 — часть адреса */
  secret: string;
  /** Argon2id; null — без пароля */
  password_hash: string | null;
  /** растёт при смене пароля и «Новой ссылке»: выданные cookie перестают действовать */
  auth_version: number;
  title: string | null;
  description: string | null;
  expires_at: number | null;
  slug: string | null;
  robots_index: number;
  created_at: number;
  updated_at: number;
}

export interface McpTokensTable {
  id: string;
  vault_id: string;
  name: string;
  token_hash: string;
  scope: string;
  permissions: string | null;
  path_prefix: string | null;
  expires_at: number | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** Служебные значения сервера: ключ подписи cookie публикаций. */
export interface ServerKvTable {
  key: string;
  value: string;
}

export interface AuditLogTable {
  id: Generated<number>;
  ts: number;
  event: string;
  actor: string;
  ip: string | null;
  vault_id: string | null;
  detail: string | null;
}

export interface SchemaVersionTable {
  version: Generated<number>;
}

export interface Schema {
  users: UsersTable;
  sessions: SessionsTable;
  vaults: VaultsTable;
  vault_members: VaultMembersTable;
  devices: DevicesTable;
  pairing_codes: PairingCodesTable;
  entries: EntriesTable;
  oplog: OplogTable;
  blobs: BlobsTable;
  blob_chunks: BlobChunksTable;
  chunks: ChunksTable;
  publications: PublicationsTable;
  mcp_tokens: McpTokensTable;
  server_kv: ServerKvTable;
  audit_log: AuditLogTable;
  schema_version: SchemaVersionTable;
}
