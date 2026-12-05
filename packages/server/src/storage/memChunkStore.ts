import type { ChunkStore } from './chunkStore.js';

export class MemChunkStore implements ChunkStore {
  readonly data = new Map<string, Uint8Array>();
  private key(vault: string, hash: string): string { return `${vault}/${hash}`; }
  async has(vault: string, hash: string): Promise<boolean> { return this.data.has(this.key(vault, hash)); }
  async put(vault: string, hash: string, data: Uint8Array): Promise<void> { this.data.set(this.key(vault, hash), new Uint8Array(data)); }
  async get(vault: string, hash: string): Promise<Uint8Array | null> { return this.data.get(this.key(vault, hash)) ?? null; }
  async delete(vault: string, hash: string): Promise<void> { this.data.delete(this.key(vault, hash)); }
}
