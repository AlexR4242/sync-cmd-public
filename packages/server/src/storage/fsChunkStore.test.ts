import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FsChunkStore } from './fsChunkStore.js';

describe('FsChunkStore', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cmd-chunks-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const store = new FsChunkStore(dir);
  const h = 'abcd' + 'e'.repeat(60);

  it('put/has/get/delete по шардированному пути', async () => {
    expect(await store.has('v', h)).toBe(false);
    await store.put('v', h, new Uint8Array([1, 2, 3]));
    expect(await store.has('v', h)).toBe(true);
    expect(await store.get('v', h)).toEqual(new Uint8Array([1, 2, 3]));
    expect(store.pathFor('v', h)).toBe(join(dir, 'vaults', 'v', 'chunks', 'ab', 'cd', h));
    await store.delete('v', h);
    expect(await store.get('v', h)).toBeNull();
    await store.delete('v', h); // повторное удаление не падает
  });
});
