import type { App } from 'obsidian';
import type { SelfUpdateFs } from '../selfUpdate.js';

/** Файлы обновлений — через adapter: папки .obsidian в индексе vault нет. */
export class VaultSelfUpdateFs implements SelfUpdateFs {
  constructor(private readonly app: App) {}

  private get adapter() {
    return this.app.vault.adapter;
  }

  exists(path: string): Promise<boolean> {
    return this.adapter.exists(path);
  }

  list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    return this.adapter.list(dir);
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.adapter.readBinary(path));
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    await this.adapter.writeBinary(path, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  }

  async mkdir(path: string): Promise<void> {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
    }
  }

  rmdir(path: string): Promise<void> {
    return this.adapter.rmdir(path, true);
  }
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data.slice());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
