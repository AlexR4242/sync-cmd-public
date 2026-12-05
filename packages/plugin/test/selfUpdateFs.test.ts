import { describe, expect, it } from 'vitest';
import { VaultSelfUpdateFs, sha256Hex } from '../src/adapters/selfUpdateFs.js';

function fakeApp(existing: string[]) {
  const dirs = new Set(existing);
  const written = new Map<string, Uint8Array>();
  const adapter = {
    exists: async (p: string) => dirs.has(p) || written.has(p),
    mkdir: async (p: string) => { dirs.add(p); },
    writeBinary: async (p: string, data: ArrayBuffer) => { written.set(p, new Uint8Array(data)); },
  };
  return { app: { vault: { adapter } }, dirs, written };
}

describe('файлы обновлений в vault', () => {
  it('папка релиза создаётся со всеми недостающими уровнями', async () => {
    const { app, dirs } = fakeApp(['.obsidian']);
    await new VaultSelfUpdateFs(app as never).mkdir('.obsidian/sync-cmd/release/0.4.2');
    expect([...dirs].sort()).toEqual(['.obsidian', '.obsidian/sync-cmd', '.obsidian/sync-cmd/release', '.obsidian/sync-cmd/release/0.4.2']);
  });

  // Байты файла часто — окно в большем буфере: записать весь буфер значило бы записать чужие байты.
  it('записываются ровно байты файла, даже если это окно в большем буфере', async () => {
    const { app, written } = fakeApp([]);
    const big = new TextEncoder().encode('junk|code|junk');
    await new VaultSelfUpdateFs(app as never).write('main.js', big.subarray(5, 9));
    expect(new TextDecoder().decode(written.get('main.js'))).toBe('code');
  });

  it('SHA-256 — hex, как в release.json', async () => {
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
