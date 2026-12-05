import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testWorld, type TestWorld } from '@sync-cmd/server/src/testing/helpers.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeFs } from '../src/adapters/nodeFs.js';
import { SqliteState } from '../src/adapters/sqliteState.js';
import { runCli } from '../src/index.js';

describe('NodeFs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-cmd-fs-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const fs = new NodeFs(dir);

  it('list/stat/read/writeAtomic с mtime, mkdir, rename, remove в .trash', async () => {
    await fs.writeAtomic('a/b.md', new TextEncoder().encode('привет'), { mtime: 1_600_000_000_000 });
    expect((await fs.stat('a/b.md'))!.mtime).toBe(1_600_000_000_000);
    expect(new TextDecoder().decode(await fs.read('a/b.md'))).toBe('привет');
    const listed: string[] = [];
    for await (const e of fs.list()) listed.push(`${e.kind}:${e.path}`);
    expect(listed.sort()).toEqual(['dir:a', 'file:a/b.md']);
    await fs.rename('a/b.md', 'a/c.md');
    expect(await fs.stat('a/b.md')).toBeNull();
    await fs.remove('a/c.md');
    expect(await fs.stat('a/c.md')).toBeNull();
    expect(existsSync(join(dir, '.trash', 'a', 'c.md'))).toBe(true);
  });

  it('readStream отдаёт содержимое кусками', async () => {
    await fs.writeAtomic('big.bin', new Uint8Array(100_000).fill(7));
    let total = 0;
    for await (const chunk of fs.readStream!('big.bin')) total += chunk.length;
    expect(total).toBe(100_000);
  });
});

describe('SqliteState', () => {
  it('snapshot/baseCache/journal/settings переживают переоткрытие', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-cmd-state-'));
    const file = join(dir, 'state.sqlite');
    const s1 = SqliteState.open(file);
    await s1.snapshot.set('a.md', { path: 'a.md', kind: 'file', hash: 'x'.repeat(64), size: 1, seq: 2, localMtime: 3, localSize: 1, materialized: true });
    await s1.baseCache.set('a.md', new Uint8Array([1, 2, 3]));
    const id = await s1.journal.append({ kind: 'delete', path: 'a.md', seq: 2 });
    await s1.settings.set('lastSeq', 2);
    s1.close();
    const s2 = SqliteState.open(file);
    expect((await s2.snapshot.get('a.md'))?.seq).toBe(2);
    expect(await s2.baseCache.get('a.md')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await s2.journal.all()).toEqual([[id, { kind: 'delete', path: 'a.md', seq: 2 }]]);
    expect(await s2.settings.get('lastSeq')).toBe(2);
    const entries: string[] = [];
    for await (const [k] of s2.snapshot.entries()) entries.push(k);
    expect(entries).toEqual(['a.md']);
    s2.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('команды', () => {
  let w: TestWorld;
  let url: string;
  let dirA: string;
  let dirB: string;
  const out: string[] = [];
  const io = { log: (s: string) => out.push(s), error: (s: string) => out.push(`ERR ${s}`) };

  async function code(): Promise<string> {
    const p = await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: w.session });
    return p.json().code as string;
  }

  beforeAll(async () => {
    w = await testWorld();
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(w.app.server.address() as { port: number }).port}`;
    dirA = mkdtempSync(join(tmpdir(), 'sync-cmd-A-'));
    dirB = mkdtempSync(join(tmpdir(), 'sync-cmd-B-'));
  });
  afterAll(async () => {
    await w.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  it('pair + sync: файлы уезжают и приезжают', async () => {
    expect(await runCli(['pair', '--server', url, '--code', await code(), '--name', 'cli-A', '--dir', dirA], io)).toBe(0);
    expect(existsSync(join(dirA, '.sync-cmd', 'config.json'))).toBe(true);
    mkdirSync(join(dirA, 'Заметки'));
    writeFileSync(join(dirA, 'Заметки', 'первая.md'), '# Привет');
    expect(await runCli(['sync', '--dir', dirA], io)).toBe(0);

    expect(await runCli(['pair', '--server', url, '--code', await code(), '--name', 'cli-B', '--dir', dirB], io)).toBe(0);
    expect(await runCli(['sync', '--dir', dirB], io)).toBe(0);
    expect(readFileSync(join(dirB, 'Заметки', 'первая.md'), 'utf8')).toBe('# Привет');
    expect(readdirSync(dirB).filter((f) => !f.startsWith('.'))).toEqual(['Заметки']);
  });

  it('status показывает снимок и сервер', async () => {
    out.length = 0;
    expect(await runCli(['status', '--dir', dirA], io)).toBe(0);
    expect(out.join('\n')).toMatch(/путей в снимке: 2/);
    expect(out.join('\n')).toMatch(/lastSeq/);
  });

  it('restore возвращает старую версию из истории', async () => {
    writeFileSync(join(dirA, 'Заметки', 'первая.md'), '# Привет v2');
    expect(await runCli(['sync', '--dir', dirA], io)).toBe(0);
    out.length = 0;
    expect(await runCli(['restore', 'Заметки/первая.md', '--dir', dirA], io)).toBe(0); // предыдущая версия
    expect(readFileSync(join(dirA, 'Заметки', 'первая.md'), 'utf8'), out.join(' | ')).toBe('# Привет');
    expect(await runCli(['sync', '--dir', dirA], io)).toBe(0); // восстановленная версия уезжает как новая правка
    expect(await runCli(['sync', '--dir', dirB], io)).toBe(0);
    expect(readFileSync(join(dirB, 'Заметки', 'первая.md'), 'utf8')).toBe('# Привет');
  });

  it('sync без pair → ошибка с подсказкой', async () => {
    const dirC = mkdtempSync(join(tmpdir(), 'sync-cmd-C-'));
    out.length = 0;
    expect(await runCli(['sync', '--dir', dirC], io)).toBe(2);
    expect(out.join('\n')).toMatch(/sync-cmd pair/);
    rmSync(dirC, { recursive: true, force: true });
  });
});
