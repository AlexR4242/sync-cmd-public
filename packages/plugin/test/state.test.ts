import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { PathEntry } from '@sync-cmd/engine';
import { IdbState } from '../src/adapters/state.js';

const entry: PathEntry = { path: 'note.md', kind: 'file', hash: 'h', size: 1, seq: 1, localMtime: 0, localSize: 1, checkedAt: 0 };

describe('IdbState', () => {
  // IndexedDB в Obsidian общая на все vault'ы (один origin). Две локальные копии одного серверного
  // vault на одной машине — два разных устройства, и состояние (base) у них не должно пересекаться,
  // иначе вторая копия примет чужой base за свой и «удалит» всё, чего у неё нет.
  it('состояние разделено по устройству, а не по серверному vault', async () => {
    const a = await IdbState.open({ vaultId: 'v1', deviceId: 'dev-A' });
    const b = await IdbState.open({ vaultId: 'v1', deviceId: 'dev-B' });
    await a.snapshot.set('note.md', entry);
    expect(await a.snapshot.get('note.md')).toEqual(entry);
    expect(await b.snapshot.get('note.md')).toBeUndefined();
    a.close(); b.close();
  });

  it('destroy сбрасывает состояние только своего устройства', async () => {
    const a = await IdbState.open({ vaultId: 'v2', deviceId: 'dev-A' });
    const b = await IdbState.open({ vaultId: 'v2', deviceId: 'dev-B' });
    await a.snapshot.set('x.md', entry);
    await b.snapshot.set('y.md', entry);
    a.close(); b.close();
    await IdbState.destroy({ vaultId: 'v2', deviceId: 'dev-A' });
    const a2 = await IdbState.open({ vaultId: 'v2', deviceId: 'dev-A' });
    const b2 = await IdbState.open({ vaultId: 'v2', deviceId: 'dev-B' });
    expect(await a2.snapshot.get('x.md')).toBeUndefined();
    expect(await b2.snapshot.get('y.md')).toEqual(entry);
    a2.close(); b2.close();
  });
});
