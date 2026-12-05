import { describe, expect, it } from 'vitest';
import { computeInitialDiff } from '../src/initialDiff.js';

describe('computeInitialDiff', () => {
  it('делит файлы на только локальные, только серверные, изменённые и совпадающие', () => {
    const local = new Map([
      ['b.md', 'h1'],
      ['same.md', 'h2'],
      ['both.md', 'h3-local'],
    ]);
    const remote = new Map([
      ['same.md', 'h2'],
      ['both.md', 'h3-remote'],
      ['a.md', 'h4'],
    ]);

    expect(computeInitialDiff(local, remote)).toEqual({
      onlyLocal: ['b.md'],
      onlyRemote: ['a.md'],
      modified: ['both.md'],
      sameCount: 1,
    });
  });

  it('на регистронезависимой ФС сворачивает пути через pathKey', () => {
    const local = new Map([
      ['Note.md', 'same'],
      ['Diff.md', 'h-local'],
      ['OnlyLocal.md', 'h1'],
    ]);
    const remote = new Map([
      ['note.md', 'same'],
      ['diff.md', 'h-remote'],
      ['onlyRemote.md', 'h2'],
    ]);

    expect(computeInitialDiff(local, remote, false)).toEqual({
      onlyLocal: ['OnlyLocal.md'],
      onlyRemote: ['onlyRemote.md'],
      modified: ['Diff.md'],
      sameCount: 1,
    });
  });
});
