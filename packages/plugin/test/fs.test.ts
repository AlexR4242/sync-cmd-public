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
    rmdir: async (p: string, recursive: boolean) => {
      // Так ведёт себя Obsidian на десктопе: fs.rm без recursive бросает EISDIR.
      if (!recursive) throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${p}`), { code: 'EISDIR' });
      calls.push(`удалить папку ${p} целиком`);
    },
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
      'удалить папку Заметки/Пустая целиком',
    ]);
  });
});
