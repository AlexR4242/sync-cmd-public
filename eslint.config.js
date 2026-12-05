import tseslint from 'typescript-eslint';

export default tseslint.config(
  ...tseslint.configs.recommended,
  {
    rules: {
      // Подчёркивание — принятая здесь пометка «параметр нужен для сигнатуры, но не используется».
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
    },
  },
  {
    files: ['packages/engine/src/**/*.ts'],
    ignores: ['packages/engine/src/**/*.test.ts'],
    rules: {
      // Движок работает и в Obsidian на мобильных, и в Node, и в тестах:
      // никаких платформенных импортов — только порты.
      'no-restricted-imports': ['error', {
        paths: ['obsidian', 'fs', 'path', 'crypto', 'child_process', 'os', 'net', 'http', 'https'],
        patterns: ['node:*'],
      }],
    },
  },
  {
    files: ['packages/publish/src/**/*.ts'],
    ignores: ['packages/publish/src/**/*.test.ts'],
    rules: {
      // Типография не знает ни про Obsidian, ни про диск и сеть: на вход — пути и тексты, на выход — HTML.
      'no-restricted-imports': ['error', {
        paths: ['obsidian', 'fs', 'path', 'crypto', 'child_process', 'os', 'net', 'http', 'https'],
        patterns: ['node:*'],
      }],
    },
  },
  // Сборки: бандл плагина и бандл панели собираются esbuild'ом и лежат рядом с исходниками.
  { ignores: ['**/dist/**', '**/main.js', '**/node_modules/**', 'packages/server/public/panel/app.js', 'packages/server/public/panel/app.css'] },
);
