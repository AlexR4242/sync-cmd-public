import { describe, expect, it } from 'vitest';
import type { AppendLog } from './ports.js';
import { Journal, type PendingOp } from './journal.js';

function memLog<T>(): AppendLog<T> {
  const items = new Map<number, T>();
  let id = 0;
  return {
    async append(item) { items.set(++id, item); return id; },
    async all() { return [...items.entries()]; },
    async remove(k) { items.delete(k); },
  };
}

describe('Journal', () => {
  it('begin → pending → complete', async () => {
    const j = new Journal(memLog<PendingOp>());
    const id = await j.begin({ kind: 'write', path: 'a.md', hash: 'x'.repeat(64), seq: 3 });
    expect(await j.pending()).toEqual([[id, { kind: 'write', path: 'a.md', hash: 'x'.repeat(64), seq: 3 }]]);
    await j.complete(id);
    expect(await j.pending()).toEqual([]);
  });
});
