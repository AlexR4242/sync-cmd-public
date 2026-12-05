import { existsSync } from 'node:fs';

// release/ остаётся только в закрытом репозитории: в открытом CI тесты release пропускаются автоматически.
export default [
  'packages/*/vitest.config.ts',
  ...(existsSync('release/vitest.config.ts') ? ['release/vitest.config.ts'] : []),
];
