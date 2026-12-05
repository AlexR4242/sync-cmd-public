import { App } from 'obsidian';
import type { PathEntry } from '@sync-cmd/engine';
import { describe, expect, it } from 'vitest';
import { VaultStateBackup, decodeBackup, encodeBackup, pickNewest } from '../src/adapters/stateBackup.js';

const KEY = { vaultId: 'v1', deviceId: 'd1' };
const entry = (path: string, seq: number): PathEntry => ({ path, kind: 'file', hash: 'a'.repeat(64), size: 3, seq, localMtime: 0, localSize: 0, materialized: true });
const data = (lastSeq: number) => ({ lastSeq, entries: [[`n${lastSeq}.md`, entry(`n${lastSeq}.md`, lastSeq)]] as [string, PathEntry][] });

describe('резервная копия состояния', () => {
  it('туда и обратно без потерь', () => {
    const back = decodeBackup(encodeBackup(KEY, data(42), 1000), KEY);
    expect(back).toMatchObject({ lastSeq: 42, savedAt: 1000, entries: data(42).entries });
  });

  // Копия от другого подключения (переподключили устройство — другой deviceId, другой vault) не годится:
  // её снимок описывает не то состояние.
  it('чужая копия не принимается', () => {
    const text = encodeBackup(KEY, data(1), 1);
    expect(decodeBackup(text, { vaultId: 'v1', deviceId: 'другое' })).toBeNull();
    expect(decodeBackup(text, { vaultId: 'другой', deviceId: 'd1' })).toBeNull();
  });

  // Android мог убить приложение посреди записи копии — поэтому ячеек две и оборванная не выбирается.
  it('оборванная запись не принимается, выбирается самая свежая целая', () => {
    const good1 = decodeBackup(encodeBackup(KEY, data(10), 1), KEY);
    const good2 = decodeBackup(encodeBackup(KEY, data(20), 2), KEY);
    const torn = decodeBackup(encodeBackup(KEY, data(30), 3).slice(0, 40), KEY);
    expect(torn).toBeNull();
    expect(pickNewest([good1, torn, good2])?.lastSeq).toBe(20);
    expect(pickNewest([torn, null])).toBeNull();
  });

  it('записи с неверной формой отбрасываются целиком', () => {
    const bad = JSON.stringify({ version: 1, vaultId: 'v1', deviceId: 'd1', lastSeq: 5, savedAt: 1, entries: [['a.md', { path: 'a.md' }]] });
    expect(decodeBackup(bad, KEY)).toBeNull();
  });

  it('разделяет резервные копии по deviceId и не теряет старую копию при переходе', async () => {
    const files = new Map<string, string>();
    const fakeApp = {
      vault: {
        adapter: {
          exists: async (p: string) => files.has(p),
          read: async (p: string) => {
            const v = files.get(p);
            if (v === undefined) throw new Error('ENOENT');
            return v;
          },
          write: async (p: string, body: string) => { files.set(p, body); },
          remove: async (p: string) => { files.delete(p); },
        },
      },
    } as unknown as App;

    const pcBackup = new VaultStateBackup(fakeApp, { vaultId: 'v1', deviceId: 'dev-pc' }, '.obsidian/plugins/sync-cmd');
    const phoneBackup = new VaultStateBackup(fakeApp, { vaultId: 'v1', deviceId: 'dev-phone' }, '.obsidian/plugins/sync-cmd');

    await pcBackup.save(data(10));
    await phoneBackup.save(data(25));

    expect(files.has('.obsidian/plugins/sync-cmd/state-backup-dev-pc-1.json')).toBe(true);
    expect(files.has('.obsidian/plugins/sync-cmd/state-backup-dev-phone-1.json')).toBe(true);
    expect((await pcBackup.load())?.lastSeq).toBe(10);
    expect((await phoneBackup.load())?.lastSeq).toBe(25);

    // Старый файл state-backup-1.json от dev-pc тоже подхватывается своим устройством и игнорируется другим.
    files.set('.obsidian/plugins/sync-cmd/state-backup-1.json', encodeBackup({ vaultId: 'v1', deviceId: 'dev-pc' }, data(42), 5000));
    expect((await pcBackup.load())?.lastSeq).toBe(42);
    expect((await phoneBackup.load())?.lastSeq).toBe(25);

    // Удаление копий на телефоне не трогает ни новые, ни legacy-копии ПК.
    await phoneBackup.remove();
    expect(files.has('.obsidian/plugins/sync-cmd/state-backup-dev-phone-1.json')).toBe(false);
    expect(files.has('.obsidian/plugins/sync-cmd/state-backup-dev-pc-1.json')).toBe(true);
    expect(files.has('.obsidian/plugins/sync-cmd/state-backup-1.json')).toBe(true);
  });
});
