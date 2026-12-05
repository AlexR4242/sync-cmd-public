import type { FsEvent } from '@sync-cmd/engine';
import { describe, expect, it } from 'vitest';
import { MemFs } from './memfs.js';

const enc = (s: string) => new TextEncoder().encode(s);
async function listPaths(fs: MemFs): Promise<string[]> {
  const out: string[] = [];
  for await (const e of fs.list()) out.push(`${e.kind === 'dir' ? 'd:' : ''}${e.path}`);
  return out.sort();
}

describe('MemFs', () => {
  it('Windows: регистр не различается, имя хранится как записано', async () => {
    const fs = new MemFs({ caseSensitive: false, storeNormalization: 'NFC' });
    fs.userWrite('Note.md', 'a');
    expect(await fs.stat('note.md')).toMatchObject({ kind: 'file', size: 1 });
    expect(await listPaths(fs)).toEqual(['Note.md']);
    fs.userWrite('note.md', 'bb'); // перезапись того же файла
    expect(await listPaths(fs)).toEqual(['Note.md']);
    expect(await fs.read('NOTE.MD')).toEqual(enc('bb'));
  });

  it('Android: регистр различается', async () => {
    const fs = new MemFs({ caseSensitive: true, storeNormalization: 'NFC' });
    fs.userWrite('Note.md', 'a');
    fs.userWrite('note.md', 'b');
    expect(await listPaths(fs)).toEqual(['Note.md', 'note.md']);
  });

  it('macOS: имена отдаются в NFD, а ищутся в любой форме', async () => {
    const fs = new MemFs({ caseSensitive: false, storeNormalization: 'NFD' });
    await fs.writeAtomic('й.md', enc('x')); // движок пишет NFC
    const paths = await listPaths(fs);
    expect(paths).toEqual(['й.md']);
    expect(await fs.stat('й.md')).not.toBeNull();
    expect(await fs.stat('й.md')).not.toBeNull();
  });

  it('writeAtomic создаёт родительские папки, они видны в list', async () => {
    const fs = new MemFs({ caseSensitive: true, storeNormalization: 'NFC' });
    await fs.writeAtomic('a/b/c.md', enc('x'), { mtime: 123 });
    expect(await listPaths(fs)).toEqual(['a/b/c.md', 'd:a', 'd:a/b']);
    expect((await fs.stat('a/b/c.md'))!.mtime).toBe(123);
  });

  it('события: пользовательские и движковые записи одинаково видны watch', async () => {
    const fs = new MemFs({ caseSensitive: true, storeNormalization: 'NFC' });
    const events: FsEvent[] = [];
    fs.watch((e) => events.push(e));
    fs.userWrite('a.md', '1');
    await fs.writeAtomic('a.md', enc('2'));
    fs.userRename('a.md', 'b.md');
    fs.userDelete('b.md');
    expect(events).toEqual([
      { type: 'create', path: 'a.md' },
      { type: 'modify', path: 'a.md' },
      { type: 'rename', path: 'b.md', oldPath: 'a.md' },
      { type: 'delete', path: 'b.md' },
    ]);
  });

  it('переименование папки переносит детей и шлёт события на каждого', async () => {
    const fs = new MemFs({ caseSensitive: true, storeNormalization: 'NFC' });
    fs.userWrite('d/1.md', '1');
    fs.userWrite('d/x/2.md', '2');
    const events: FsEvent[] = [];
    fs.watch((e) => events.push(e));
    fs.userRename('d', 'e');
    expect(await listPaths(fs)).toEqual(['d:e', 'd:e/x', 'e/1.md', 'e/x/2.md']);
    expect(events).toContainEqual({ type: 'rename', path: 'e', oldPath: 'd' });
    expect(events).toContainEqual({ type: 'rename', path: 'e/x/2.md', oldPath: 'd/x/2.md' });
  });

  it('rename на занятый путь — ошибка; удаление папки удаляет детей', async () => {
    const fs = new MemFs({ caseSensitive: true, storeNormalization: 'NFC' });
    fs.userWrite('a.md', '1');
    fs.userWrite('b.md', '2');
    await expect(fs.rename('a.md', 'b.md')).rejects.toThrow();
    fs.userWrite('d/1.md', '1');
    await fs.remove('d');
    expect(await listPaths(fs)).toEqual(['a.md', 'b.md']);
  });

  it('snapshotAll отдаёт содержимое файлов по отображаемым путям', () => {
    const fs = new MemFs({ caseSensitive: false, storeNormalization: 'NFC' });
    fs.userWrite('A.md', 'x');
    expect([...fs.snapshotAll().keys()]).toEqual(['A.md']);
  });
});
