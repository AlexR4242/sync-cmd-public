import { CHUNK_SIZE, webCrypto, type TransferDeps, type VaultCipher } from '@sync-cmd/engine';
import type { EntryState, VaultInfo } from '@sync-cmd/protocol';
import { rest, vaults } from '../api.js';

export interface DecodedEntry {
  path: string;
  entry: EntryState;
}

const noFs = {
  capabilities: { caseSensitive: false, streaming: false },
  list: async function* () {},
  stat: async () => null,
  read: async () => new Uint8Array(),
  writeAtomic: async () => {},
  mkdir: async () => {},
  rename: async () => {},
  remove: async () => {},
  watch: () => () => {},
  isValidPath: () => true,
};

const silent = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export function makeTransfer(v: VaultInfo, cipher: VaultCipher): TransferDeps {
  return {
    fs: noFs,
    rest,
    crypto: webCrypto,
    key: cipher.hmacKey,
    vaultId: v.id,
    chunkSize: CHUNK_SIZE,
    parallelism: 3,
    log: silent,
    cipher,
  };
}

export async function listAllEntries(vaultId: string, prefix?: string): Promise<EntryState[]> {
  const all: EntryState[] = [];
  let cursor: string | undefined;
  for (;;) {
    const res = await vaults.entries(vaultId, { prefix, cursor, limit: 2000 });
    all.push(...res.entries);
    if (!res.cursor) break;
    cursor = res.cursor;
  }
  return all;
}

export async function decodeEntries(
  entries: EntryState[],
  cipher: VaultCipher,
): Promise<DecodedEntry[]> {
  return Promise.all(
    entries.map(async (entry) => ({ path: await cipher.fromWire(entry.path), entry })),
  );
}
