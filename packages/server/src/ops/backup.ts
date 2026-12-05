import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { sql, type Kysely } from 'kysely';
import { recordAudit } from '../audit.js';
import type { Schema } from '../db/schema.js';
import { sendOpsAlert } from './alerts.js';
import { readOpsConfig, updateOpsConfig } from './config.js';
import { uploadToS3 } from './s3.js';

const ARCHIVE_MAGIC = Buffer.from('SCAR1\0', 'ascii');
const CRYPTO_MAGIC = Buffer.from('SCBK1\x01', 'ascii');
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;

export interface ArchiveEntry {
  path: string;
  data: Buffer;
}

/**
 * Упаковывает список файлов в детерминированный бинарный архив + gzip.
 */
export function packArchive(entries: ArchiveEntry[]): Buffer {
  const parts: Buffer[] = [];
  const head = Buffer.alloc(ARCHIVE_MAGIC.length + 4);
  ARCHIVE_MAGIC.copy(head, 0);
  head.writeUInt32BE(entries.length, ARCHIVE_MAGIC.length);
  parts.push(head);

  for (const entry of entries) {
    const pBuf = Buffer.from(entry.path.replace(/\\/g, '/'), 'utf8');
    if (pBuf.length > 0xffff) throw new Error(`archive path too long: ${entry.path}`);
    const entryHead = Buffer.alloc(2 + pBuf.length + 4);
    entryHead.writeUInt16BE(pBuf.length, 0);
    pBuf.copy(entryHead, 2);
    entryHead.writeUInt32BE(entry.data.length, 2 + pBuf.length);
    parts.push(entryHead, entry.data);
  }
  return gzipSync(Buffer.concat(parts));
}

/**
 * Распаковывает gzip-архив формата `SCAR1`.
 */
export function unpackArchive(gz: Buffer, maxOutputLength = MAX_ARCHIVE_UNCOMPRESSED_BYTES): ArchiveEntry[] {
  const raw = gunzipSync(gz, { maxOutputLength });
  if (raw.length < ARCHIVE_MAGIC.length + 4 || !raw.subarray(0, ARCHIVE_MAGIC.length).equals(ARCHIVE_MAGIC)) {
    throw new Error('invalid backup archive header');
  }
  let off = ARCHIVE_MAGIC.length;
  const count = raw.readUInt32BE(off);
  off += 4;
  const out: ArchiveEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (off + 2 > raw.length) throw new Error('truncated backup archive');
    const pLen = raw.readUInt16BE(off);
    off += 2;
    if (off + pLen + 4 > raw.length) throw new Error('truncated backup archive');
    const path = raw.subarray(off, off + pLen).toString('utf8');
    off += pLen;
    const dLen = raw.readUInt32BE(off);
    off += 4;
    if (off + dLen > raw.length) throw new Error('truncated backup archive');
    const data = Buffer.from(raw.subarray(off, off + dLen));
    off += dLen;
    out.push({ path, data });
  }
  if (off !== raw.length) throw new Error('trailing data in backup archive');
  return out;
}

function deriveBackupKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
}

/**
 * Шифрует буфер резервной копии парольной фразой (scrypt + AES-256-GCM, заголовок SCBK1).
 */
export function encryptBackupBuffer(plain: Buffer, passphrase: string): Buffer {
  if (!passphrase) throw new Error('passphrase is required for encryption');
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = deriveBackupKey(passphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([CRYPTO_MAGIC, salt, iv, tag, enc]);
}

/**
 * Расшифровывает буфер формата `SCBK1`.
 */
export function decryptBackupBuffer(encrypted: Buffer, passphrase: string): Buffer {
  const minLen = CRYPTO_MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN;
  if (encrypted.length < minLen || !encrypted.subarray(0, CRYPTO_MAGIC.length).equals(CRYPTO_MAGIC)) {
    throw new Error('invalid encrypted backup header');
  }
  let off = CRYPTO_MAGIC.length;
  const salt = encrypted.subarray(off, off + SALT_LEN);
  off += SALT_LEN;
  const iv = encrypted.subarray(off, off + IV_LEN);
  off += IV_LEN;
  const tag = encrypted.subarray(off, off + TAG_LEN);
  off += TAG_LEN;
  const ciphertext = encrypted.subarray(off);
  const key = deriveBackupKey(passphrase, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function collectFiles(rootDir: string, baseDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const e of entries) {
    const full = join(rootDir, e.name);
    if (e.isDirectory()) {
      files.push(...(await collectFiles(full, baseDir)));
    } else if (e.isFile()) {
      files.push(relative(baseDir, full));
    }
  }
  return files.sort();
}

/**
 * Снимает консистентный снимок SQLite (`VACUUM INTO`) + чанки из `dataDir/chunks` в один буфер.
 */
export async function createBackupArchive(
  db: Kysely<Schema>,
  dataDir: string,
  passphrase: string | null,
): Promise<{ buffer: Buffer; encrypted: boolean; entryCount: number }> {
  const tmpDir = join(dataDir, 'backups', `.tmp-${randomBytes(6).toString('hex')}`);
  await mkdir(tmpDir, { recursive: true });
  const snapshotPath = join(tmpDir, 'db.sqlite');
  try {
    await sql`VACUUM INTO ${sql.lit(snapshotPath)}`.execute(db);
    const dbBytes = await readFile(snapshotPath);
    const entries: ArchiveEntry[] = [{ path: 'db.sqlite', data: dbBytes }];

    const chunksRoot = join(dataDir, 'chunks');
    const chunkRelPaths = await collectFiles(chunksRoot, chunksRoot);
    for (const rel of chunkRelPaths) {
      const data = await readFile(join(chunksRoot, rel));
      entries.push({ path: `chunks/${rel.replace(/\\/g, '/')}`, data });
    }

    const packed = packArchive(entries);
    if (passphrase) {
      return { buffer: encryptBackupBuffer(packed, passphrase), encrypted: true, entryCount: entries.length };
    }
    return { buffer: packed, encrypted: false, entryCount: entries.length };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatBackupStamp(ts: number): string {
  return new Date(ts).toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

async function enforceLocalRetention(backupsDir: string, keep: number): Promise<void> {
  const names = (await readdir(backupsDir))
    .filter((f) => f.startsWith('backup-') && (f.endsWith('.scbk') || f.endsWith('.scar.gz')))
    .sort();
  if (names.length <= keep) return;
  for (const old of names.slice(0, names.length - keep)) {
    await unlink(join(backupsDir, old)).catch(() => {});
  }
}

export interface BackupRunDeps {
  db: Kysely<Schema>;
  dataDir: string;
  now: () => number;
  fetchFn?: typeof fetch;
}

export interface BackupRunResult {
  ok: boolean;
  file: string | null;
  uploaded: boolean;
  bytes: number;
  error?: string;
}

let backupLock: Promise<unknown> = Promise.resolve();

/**
 * Выполняет полный цикл бэкапа (архив, локальное сохранение + ротация, опционально S3/R2, аудит и алерт при ошибке).
 */
export async function runBackupOnce(deps: BackupRunDeps): Promise<BackupRunResult> {
  const prev = backupLock;
  let release!: () => void;
  backupLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev.catch(() => {});

  try {
    const cfg = await readOpsConfig(deps.db);
    const started = deps.now();
    const backupsDir = join(deps.dataDir, 'backups');
    try {
      await mkdir(backupsDir, { recursive: true });
      const { buffer, encrypted } = await createBackupArchive(deps.db, deps.dataDir, cfg.backup.passphrase);
      const ext = encrypted ? 'scbk' : 'scar.gz';
      const fileName = `backup-${formatBackupStamp(started)}.${ext}`;
      await writeFile(join(backupsDir, fileName), buffer);
      await enforceLocalRetention(backupsDir, cfg.backup.retentionCount);

      let uploaded = false;
      if (cfg.s3.enabled) {
        if (!cfg.s3.secretKey) throw new Error('S3 upload enabled but secret key is not set');
        await uploadToS3({
          target: {
            endpoint: cfg.s3.endpoint,
            region: cfg.s3.region,
            bucket: cfg.s3.bucket,
            prefix: cfg.s3.prefix,
            accessKey: cfg.s3.accessKey,
            secretKey: cfg.s3.secretKey,
          },
          key: fileName,
          body: buffer,
          now: new Date(started),
          fetchFn: deps.fetchFn,
        });
        uploaded = true;
      }

      await updateOpsConfig(deps.db, (fresh) => ({
        ...fresh,
        backup: { ...fresh.backup, lastRunAt: started, lastError: null, lastFile: fileName },
      }));
      await recordAudit(deps.db, started, {
        event: 'backup_run',
        actor: 'system',
        detail: `${fileName} (${buffer.length} bytes${uploaded ? ', s3' : ''})`,
      });
      return { ok: true, file: fileName, uploaded, bytes: buffer.length };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const savedCfg = await updateOpsConfig(deps.db, (fresh) => ({
        ...fresh,
        backup: { ...fresh.backup, lastRunAt: started, lastError: msg },
      })).catch(() => cfg);
      await recordAudit(deps.db, started, {
        event: 'backup_run',
        actor: 'system',
        detail: `error: ${msg.slice(0, 180)}`,
      }).catch(() => {});
      await sendOpsAlert(
        savedCfg.alerts,
        { title: 'Sync.CMD Backup Failed', body: msg, level: 'error', ts: started },
        deps.fetchFn,
      );
      return { ok: false, file: null, uploaded: false, bytes: 0, error: msg };
    }
  } finally {
    release();
  }
}

export class BackupScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly deps: BackupRunDeps,
    private readonly tickMs = 60_000,
    private readonly onError?: (err: unknown) => void,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const cfg = await readOpsConfig(this.deps.db);
      if (!cfg.backup.enabled) return;
      const intervalMs = cfg.backup.intervalHours * 3600_000;
      const due = cfg.backup.lastRunAt === null || this.deps.now() - cfg.backup.lastRunAt >= intervalMs;
      if (due) await runBackupOnce(this.deps);
    } catch (e) {
      this.onError?.(e);
    } finally {
      this.running = false;
    }
  }
}
