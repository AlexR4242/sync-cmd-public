import { describe, expect, it } from 'vitest';
import { ObsidianFs } from '../src/adapters/fs.js';

function fakeApp(folders: string[] = []) {
  const calls: string[] = [];
  const adapter = {
    exists: async () => false,
    stat: async (p: string) => (folders.includes(p) ? { type: 'folder', size: 0, mtime: 1 } : { type: 'file', size: 1, mtime: 1 }),
    list: async () => ({ files: ['x'], folders: [] }),
    trashLocal: async (p: string) => { calls.push(`в корзину ${p}`); },
    remove: async (p: string) => { calls.push(`удалить ${p}`); },
    rmdir: async (p: string, recursive: boolean) => { calls.push(`удалить папку ${p}${recursive ? ' целиком' : ''}`); },
  };
  return { app: { vault: { adapter, configDir: '.obsidian' } }, calls };
}

describe('удаления, пришедшие с других устройств', () => {
  // Каждая новая версия убирает предыдущую: через корзину на каждом устройстве копились бы старые сборки.
  it('обычные файлы — в корзину vault, релизы Sync.CMD — насовсем', async () => {
    const { app, calls } = fakeApp(['.obsidian/sync-cmd/release/0.4.1']);
    const fs = await ObsidianFs.create(app as never);
    await fs.remove('Заметки/a.md');
    await fs.remove('.obsidian/sync-cmd/release/0.4.1/main.js');
    await fs.remove('.obsidian/sync-cmd/release/0.4.1');
    expect(calls).toEqual([
      'в корзину Заметки/a.md',
      'удалить .obsidian/sync-cmd/release/0.4.1/main.js',
      'удалить папку .obsidian/sync-cmd/release/0.4.1 целиком',
    ]);
  });
});
