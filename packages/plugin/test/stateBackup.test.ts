import type { PathEntry } from '@sync-cmd/engine';
import { describe, expect, it } from 'vitest';
import { decodeBackup, encodeBackup, pickNewest } from '../src/adapters/stateBackup.js';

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
});
