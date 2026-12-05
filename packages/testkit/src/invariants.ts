import assert from 'node:assert/strict';
import type { Device, World } from './world.js';

/** Все устройства онлайн — в одинаковом состоянии (пути сравниваются в NFC). */
export function assertConverged(devices: Device[]): void {
  const views = devices.map((d) => {
    const m = new Map<string, string>();
    for (const [p, b] of d.fs.snapshotAll()) m.set(p.normalize('NFC'), Buffer.from(b).toString('hex'));
    return { name: d.name, files: [...m.entries()].sort(([a], [b]) => a.localeCompare(b)) };
  });
  for (let i = 1; i < views.length; i++) {
    assert.deepStrictEqual(views[i]!.files, views[0]!.files, `устройства ${views[0]!.name} и ${views[i]!.name} разошлись`);
  }
}

/**
 * Всё, что лежало на диске устройства в момент начала синхронизации, живо: совпадает целиком с
 * файлом любого устройства или куском на сервере, либо (текст после автослияния) каждая его
 * строка есть в живых файлах или в истории на сервере.
 */
export async function assertNothingLost(world: World): Promise<void> {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const serverChunks = await serverChunksPlain(world);
  const deviceFiles = world.devices.flatMap((d) => [...d.fs.snapshotAll().values()]);
  const all = [...deviceFiles, ...serverChunks];
  const hexes = new Set(all.map((b) => Buffer.from(b).toString('hex')));
  let lines: Set<string> | null = null;
  for (const text of world.written) {
    if (hexes.has(Buffer.from(enc.encode(text)).toString('hex'))) continue;
    if (!lines) {
      lines = new Set<string>();
      for (const b of all) {
        const t = safeDecode(dec, b);
        if (t !== null) for (const l of t.split('\n')) lines.add(l);
      }
    }
    for (const l of text.split('\n')) {
      if (l.trim() === '') continue;
      assert.ok(lines.has(l), `потеряна строка ${JSON.stringify(l.slice(0, 60))} из текста ${JSON.stringify(text.slice(0, 40))}`);
    }
  }
}

/** Куски сервера в открытом виде: при E2EE расшифровываем ключами мира (AAD — хеш куска из ключа хранилища). */
export async function serverChunksPlain(world: World): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (const [key, bytes] of world.store.data) {
    const hash = key.slice(key.lastIndexOf('/') + 1);
    out.push(await world.cipher.unwrap(bytes, hash));
  }
  return out;
}

/** При E2EE на сервере не должно быть ни одного открытого пути или текста. */
export function assertServerBlind(world: World, secrets: string[], serverPaths: string[]): void {
  if (!world.keys) return;
  const enc = new TextEncoder();
  const blobs = [...world.store.data.values()].map((b) => Buffer.from(b));
  for (const s of secrets) {
    const needle = Buffer.from(enc.encode(s));
    assert.ok(!blobs.some((b) => b.includes(needle)), `сервер хранит открытый текст: ${JSON.stringify(s.slice(0, 40))}`);
    assert.ok(!serverPaths.some((p) => p.includes(s)), `сервер хранит открытый путь: ${s}`);
  }
}

function safeDecode(dec: TextDecoder, b: Uint8Array): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { void dec; return null; }
}

/** Сервер согласован: refcount = число ссылающихся строк oplog; head_seq = max(seq). */
export async function assertServerConsistent(world: World): Promise<void> {
  const blobs = await world.db.selectFrom('blobs').select(['hash', 'refcount']).where('vault_id', '=', world.vaultId).execute();
  for (const b of blobs) {
    const refs = await world.db.selectFrom('oplog').select((eb) => eb.fn.countAll<number>().as('n')).where('vault_id', '=', world.vaultId).where('hash', '=', b.hash).where('op', '!=', 'delete').executeTakeFirstOrThrow();
    assert.equal(b.refcount, Number(refs.n), `refcount блоба ${b.hash.slice(0, 8)}`);
  }
  const head = await world.db.selectFrom('vaults').select('head_seq').where('id', '=', world.vaultId).executeTakeFirstOrThrow();
  const max = await world.db.selectFrom('oplog').select((eb) => eb.fn.max<number>('seq').as('m')).where('vault_id', '=', world.vaultId).executeTakeFirstOrThrow();
  assert.equal(head.head_seq, Number(max.m ?? 0), 'head_seq != max(oplog.seq)');
  const live = await world.db.selectFrom('entries').select(['path', 'seq']).where('vault_id', '=', world.vaultId).where('deleted', '=', 0).execute();
  for (const e of live) assert.ok(e.seq <= head.head_seq, `seq записи ${e.path} больше head_seq`);
}
