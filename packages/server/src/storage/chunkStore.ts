/** Хранилище кусков за интерфейсом: сейчас каталог на диске, при росте vault — внешнее хранилище без изменений протокола. */
export interface ChunkStore {
  has(vault: string, hash: string): Promise<boolean>;
  put(vault: string, hash: string, data: Uint8Array): Promise<void>;
  get(vault: string, hash: string): Promise<Uint8Array | null>;
  delete(vault: string, hash: string): Promise<void>;
}
