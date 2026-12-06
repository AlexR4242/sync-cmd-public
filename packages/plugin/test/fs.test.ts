import { describe, expect, it } from 'vitest';
import { ObsidianFs } from '../src/adapters/fs.js';

function fakeApp(emptyFolders: string[] = []) {
  const calls: string[] = [];
  const adapter = {
    exists: async () => false,
    stat: async (p: string) => (emptyFolders.includes(p) ? { type: 'folder', size: 0, mtime: 1 } : { type: 'file', size: 1, mtime: 1 }),
    list: async () => ({ files: [], folders: [] }),
    trashLocal: async (p: string) => { calls.push(`в корзину ${p}`); },
    remove: async (p: string) => { calls.push(`удалить ${p}`); },
    rmdir: async (p: string, recursive: boolean) => { calls.push(`удалить папку ${p}${recursive ? ' целиком' : ''}`); },
  };
  return { app: { vault: { adapter, configDir: '.obsidian' } }, calls };
}

describe('удаления, пришедшие с других устройств', () => {
  it('обычные файлы — в корзину vault, пустые папки — сразу без .trash', async () => {
    const { app, calls } = fakeApp(['Заметки/Пустая']);
    const fs = await ObsidianFs.create(app as never);
    await fs.remove('Заметки/a.md');
    await fs.remove('Заметки/Пустая');
    expect(calls).toEqual([
      'в корзину Заметки/a.md',
      'удалить папку Заметки/Пустая',
    ]);
  });
});
