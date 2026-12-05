import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate } from '../db/migrations.js';
import { openDb } from '../db/open.js';
import { mergeOpsConfig, defaultOpsConfig, writeOpsConfig } from './config.js';
import {
  createBackupArchive,
  decryptBackupBuffer,
  encryptBackupBuffer,
  packArchive,
  runBackupOnce,
  unpackArchive,
} from './backup.js';

describe('encrypted backup archive', () => {
  it('шифрует и расшифровывает SCBK1 архив по парольной фразе, отклоняя неверный пароль', () => {
    const gz = packArchive([
      { path: 'db.sqlite', data: Buffer.from('SQLITE-BYTES') },
      { path: 'chunks/v1/abcd', data: Buffer.from([1, 2, 3, 4]) },
    ]);
    const enc = encryptBackupBuffer(gz, 'strong-passphrase');
    expect(enc.subarray(0, 5).toString('ascii')).toBe('SCBK1');

    const dec = decryptBackupBuffer(enc, 'strong-passphrase');
    const entries = unpackArchive(dec);
    expect(entries).toEqual([
      { path: 'db.sqlite', data: Buffer.from('SQLITE-BYTES') },
      { path: 'chunks/v1/abcd', data: Buffer.from([1, 2, 3, 4]) },
    ]);

    expect(() => decryptBackupBuffer(enc, 'wrong-passphrase')).toThrow();
    expect(() => unpackArchive(gz.subarray(0, gz.length - 5))).toThrow();
  });

  it('снимает VACUUM INTO снимок SQLite + чанки на диске, ротирует локальные файлы и загружает в S3', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synccmd-bk-'));
    const db = openDb(join(dir, 'db.sqlite'));
    try {
      await migrate(db);
      await mkdir(join(dir, 'chunks', 'vault-1'), { recursive: true });
      await writeFile(join(dir, 'chunks', 'vault-1', 'chunk-a'), Buffer.from('chunk-payload-a'));

      const cfg = mergeOpsConfig(defaultOpsConfig(), {
        backup: { enabled: true, retentionCount: 1, passphrase: 'my-secret-passphrase' },
        s3: {
          enabled: true,
          endpoint: 'https://s3.example.com',
          region: 'auto',
          bucket: 'vault-bk',
          prefix: 'daily',
          accessKey: 'ak',
          secretKey: 'sk',
        },
      });
      await writeOpsConfig(db, cfg);

      const direct = await createBackupArchive(db, dir, 'my-secret-passphrase');
      expect(direct.encrypted).toBe(true);
      expect(direct.entryCount).toBe(2);
      const unpacked = unpackArchive(decryptBackupBuffer(direct.buffer, 'my-secret-passphrase'));
      expect(unpacked.map((e) => e.path)).toEqual(['db.sqlite', 'chunks/vault-1/chunk-a']);

      const uploadedKeys: string[] = [];
      const fakeFetch: typeof fetch = async (url) => {
        uploadedKeys.push(String(url));
        return new Response('', { status: 200 });
      };

      const r1 = await runBackupOnce({ db, dataDir: dir, now: () => 1_700_000_000_000, fetchFn: fakeFetch });
      const r2 = await runBackupOnce({ db, dataDir: dir, now: () => 1_700_000_060_000, fetchFn: fakeFetch });
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r2.uploaded).toBe(true);
      expect(uploadedKeys).toHaveLength(2);

      const files = (await readdir(join(dir, 'backups'))).filter((f) => f.endsWith('.scbk'));
      expect(files).toHaveLength(1);
      expect(files[0]).toBe(r2.file);
    } finally {
      await db.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
