import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChunkStore } from './chunkStore.js';

/** <dataDir>/vaults/<vault>/chunks/ab/cd/<hash>; запись во временный файл + rename, чтобы обрыв не оставил битый кусок. */
export class FsChunkStore implements ChunkStore {
  constructor(private readonly dataDir: string) {}

  pathFor(vault: string, hash: string): string {
    return join(this.dataDir, 'vaults', vault, 'chunks', hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  async has(vault: string, hash: string): Promise<boolean> {
    try {
      await access(this.pathFor(vault, hash));
      return true;
    } catch {
      return false;
    }
  }

  async put(vault: string, hash: string, data: Uint8Array): Promise<void> {
    const target = this.pathFor(vault, hash);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, target);
  }

  async get(vault: string, hash: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.pathFor(vault, hash)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async delete(vault: string, hash: string): Promise<void> {
    await rm(this.pathFor(vault, hash), { force: true });
  }
}
