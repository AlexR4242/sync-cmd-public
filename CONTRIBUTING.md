# Участие в разработке

Основная разработка Sync.CMD ведётся в отдельном рабочем репозитории; публичный репозиторий на GitHub получает очищенные релизные срезы. Принятые пул-реквесты из публичного репозитория переносятся в рабочий вручную.

Перед началом работы над крупным изменением или новой функцией рекомендуется сначала открыть issue, чтобы обсудить задачу и подход.

Архитектура, границы пакетов и цикл синхронизации описаны в [docs/architecture.md](docs/architecture.md).

## Локальная разработка и проверки

Требуются Node.js 24 и `pnpm`.

```bash
pnpm install
pnpm lint                                      # проверка ESLint (включая границы пакетов)
pnpm typecheck                                 # проверка типов всех пакетов
pnpm exec tsc -p packages/web/tsconfig.json --noEmit
pnpm test                                      # все тесты (Vitest)
```

Дополнительные команды для разработки, сборки и отладки:

```bash
SIM_SEEDS=300 pnpm -F @sync-cmd/testkit test   # симулятор случайных сценариев на 300 seed'ах
SIM_E2EE=1 SIM_SEEDS=100 pnpm -F @sync-cmd/testkit test   # симулятор в режиме E2EE
pnpm -F @sync-cmd/server dev                   # сервер на :8080 (DATA_DIR, ADMIN_PASSWORD из окружения)
pnpm -F @sync-cmd/plugin build                 # сборка плагина Obsidian (packages/plugin/main.js)
pnpm -F @sync-cmd/web build                    # сборка веб-панели в статику сервера
```

Сквозная проверка против живого сервера:

```bash
SYNCCMD_URL=https://sync.example.com SYNCCMD_ADMIN_PASSWORD=… npx tsx packages/testkit/tools/e2e-live.ts
```

Воспроизвести упавший сценарий симулятора с подробным логом и дампом состояния:

```bash
npx tsx packages/testkit/tools/replay.ts packages/testkit/test/regressions/seed-99.json
```

Проверка shell-скриптов установщика и утилиты обслуживания:

```bash
shellcheck -S warning install/install.sh install/sync-cmd
```
