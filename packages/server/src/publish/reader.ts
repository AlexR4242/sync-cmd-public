import { Readable } from 'node:stream';
import { VaultIndex, isNotePath, oversizedNote, parseNote, type MarkdownIt, type Parsed, type VaultEntry } from '@sync-cmd/publish';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema.js';
import type { ChunkStore } from '../storage/chunkStore.js';
import { Lru } from './lru.js';

export interface VaultFile {
  hash: string;
  size: number;
}

/** Живые пути хранилища на версии `head`. */
export interface VaultState {
  vaultId: string;
  head: number;
  entries: VaultEntry[];
  files: Map<string, VaultFile>;
  index: VaultIndex;
}

/** Заметка больше этого не разбирается (спека публикации 7.3). */
export const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const PARSED_BUDGET = 40 * 1024 * 1024;

/**
 * Чтение хранилища для сайта публикаций: живые пути из `entries`, содержимое — из кусков.
 * Только для хранилищ без E2EE: у зашифрованных куски на сервере не прочитать.
 */
export class VaultReader {
  private readonly states = new Map<string, VaultState>();
  private readonly parsedCache = new Lru<string, Parsed>(PARSED_BUDGET, (p) => p.body.length * 6 + 1024);

  constructor(private readonly db: Kysely<Schema>, private readonly store: ChunkStore, private readonly md: MarkdownIt) {}

  /** null — хранилища нет или оно зашифровано. */
  async state(vaultId: string): Promise<VaultState | null> {
    const v = await this.db.selectFrom('vaults').select(['head_seq', 'e2ee']).where('id', '=', vaultId).executeTakeFirst();
    if (!v || v.e2ee === 1) return null;
    const cached = this.states.get(vaultId);
    if (cached && cached.head === v.head_seq) return cached;
    const rows = await this.db.selectFrom('entries').select(['path', 'kind', 'hash', 'size']).where('vault_id', '=', vaultId).where('deleted', '=', 0).orderBy('path').execute();
    const entries: VaultEntry[] = [];
    const files = new Map<string, VaultFile>();
    for (const r of rows) {
      entries.push({ path: r.path, kind: r.kind === 'dir' ? 'dir' : 'file' });
      if (r.kind === 'file' && r.hash) files.set(r.path, { hash: r.hash, size: r.size });
    }
    const state: VaultState = { vaultId, head: v.head_seq, entries, files, index: new VaultIndex(files.keys()) };
    this.states.set(vaultId, state);
    return state;
  }

  /** Разобранная заметка; кеш — по хешу содержимого, поэтому правка одной заметки не заставляет разбирать остальные. */
  async parsed(state: VaultState, path: string): Promise<Parsed | null> {
    const f = state.files.get(path);
    if (!f || !isNotePath(path)) return null;
    const key = `${state.vaultId}:${f.hash}`;
    const hit = this.parsedCache.get(key);
    if (hit) return hit;
    const chunks = await this.chunkList(state.vaultId, f.hash);
    let parsed: Parsed;
    if (f.size > MAX_NOTE_BYTES) {
      const first = chunks[0] ? await this.chunk(state.vaultId, chunks[0].hash) : new Uint8Array();
      parsed = oversizedNote(new TextDecoder().decode(first));
    } else {
      const parts: Uint8Array[] = [];
      for (const c of chunks) parts.push(await this.chunk(state.vaultId, c.hash));
      parsed = parseNote(this.md, new TextDecoder().decode(Buffer.concat(parts)));
    }
    this.parsedCache.set(key, parsed);
    return parsed;
  }

  /** Байты [start, end] файла — по кускам, без сборки всего файла в памяти. */
  stream(vaultId: string, hash: string, start: number, end: number): Readable {
    const list = (): Promise<{ hash: string; size: number }[]> => this.chunkList(vaultId, hash);
    const read = (h: string): Promise<Uint8Array> => this.chunk(vaultId, h);
    return Readable.from((async function* () {
      let offset = 0;
      for (const c of await list()) {
        const from = offset;
        offset += c.size;
        if (offset - 1 < start) continue;
        if (from > end) break;
        const data = await read(c.hash);
        yield Buffer.from(data.buffer, data.byteOffset, data.byteLength).subarray(Math.max(0, start - from), Math.min(c.size, end - from + 1));
      }
    })());
  }

  private async chunkList(vaultId: string, blobHash: string): Promise<{ hash: string; size: number }[]> {
    return this.db
      .selectFrom('blob_chunks')
      .innerJoin('chunks', (j) => j.onRef('chunks.vault_id', '=', 'blob_chunks.vault_id').onRef('chunks.chunk_hash', '=', 'blob_chunks.chunk_hash'))
      .select(['blob_chunks.chunk_hash as hash', 'chunks.size as size'])
      .where('blob_chunks.vault_id', '=', vaultId)
      .where('blob_chunks.blob_hash', '=', blobHash)
      .orderBy('blob_chunks.idx')
      .execute();
  }

  private async chunk(vaultId: string, hash: string): Promise<Uint8Array> {
    const data = await this.store.get(vaultId, hash);
    if (!data) throw new Error(`chunk ${hash} is missing`);
    return data;
  }
}
