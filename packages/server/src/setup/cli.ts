import { existsSync } from 'node:fs';
import { certAdvice, dnsAdvice, type SetupDomainRes } from '@sync-cmd/protocol';
import { sql, type Kysely } from 'kysely';
import { AppError } from '../auth.js';
import type { Schema } from '../db/schema.js';
import { serverVersion } from '../version.js';
import type { SetupErrorCode, SetupService } from './service.js';
import { ensureSetupToken } from './settings.js';

/** Инструмент настройки для терминала (спека публичного релиза 6.3): его вызывают install.sh и sync-cmd. */
export interface CliIo {
  out: (line: string) => void;
  /** сообщения об ошибках (stderr), чтобы не портить вывод вроде token или status --json */
  err: (line: string) => void;
  /** всё, что пришло на stdin (пароль) */
  readStdin: () => Promise<string>;
}

export interface CliDeps {
  svc: SetupService;
  db: Kysely<Schema>;
}

/** 0 — готово; 2 — нужно действие человека (DNS ещё не готов); 1 — ошибка. */
export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_WAIT = 2;

const USAGE = [
  'использование: setup.ts <команда>',
  '  status [--json]                               состояние настройки',
  '  token                                         секрет для ссылки мастера в браузере',
  '  domain <адрес> [--publish <адрес>] [--force]  проверить DNS и сохранить адреса',
  '  certificate [--timeout <секунды>]             получить и проверить сертификаты',
  '  password [--reset]                            пароль панели из stdin',
  '  publish <адрес>|off [--force]                 включить или выключить публикацию',
  '  backup-db <файл>                              копия базы без остановки сервера',
];

const MESSAGES: Record<SetupErrorCode, string> = {
  configured: 'Сервер уже настроен.',
  'publish-from-env': 'Адрес публикации задан в .env (PUBLISH_DOMAIN) — меняйте его там.',
  'no-domain': 'Сначала задайте адрес сервера: setup.ts domain <адрес>',
  'not-configured': 'Сервер ещё не настроен — сначала пройдите мастер установки.',
  'bad-password': 'Пароль — от 8 до 200 символов.',
};

/** Та же ошибка по-разному звучит для разных команд. */
const COMMAND_MESSAGES: Partial<Record<string, Partial<Record<SetupErrorCode, string>>>> = {
  domain: { configured: 'Сервер уже настроен: адрес меняется только переустановкой.' },
  password: { configured: 'Пароль уже задан. Сменить его: sync-cmd password' },
};

interface Args {
  positional: string[];
  json: boolean;
  force: boolean;
  reset: boolean;
  publish: string | null;
  timeoutSec: number | null;
}

function parseArgs(args: string[]): Args | { error: string } {
  const a: Args = { positional: [], json: false, force: false, reset: false, publish: null, timeoutSec: null };
  for (let i = 0; i < args.length; i++) {
    const x = args[i]!;
    if (x === '--json') a.json = true;
    else if (x === '--force') a.force = true;
    else if (x === '--reset') a.reset = true;
    else if (x === '--publish') {
      const next = args[++i];
      if (!next || next.startsWith('-')) return { error: 'укажите адрес после --publish' };
      a.publish = next;
    } else if (x === '--timeout') {
      const next = args[++i];
      const n = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (!Number.isFinite(n) || n <= 0) return { error: 'укажите число секунд больше 0 после --timeout' };
      a.timeoutSec = n;
    } else if (x.startsWith('-')) {
      return { error: `неизвестный параметр: ${x}` };
    } else {
      a.positional.push(x);
    }
  }
  return a;
}

function formatError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function printDomains(res: SetupDomainRes, publicIp: string | null, io: CliIo): number {
  for (const c of res.checks) {
    if (c.ok) io.out(`✓ ${c.domain} → ${c.a.join(', ')}`);
    else {
      io.out(`✗ ${c.domain}`);
      for (const line of dnsAdvice(c, publicIp)) io.out(`  ${line}`);
    }
  }
  if (res.saved) {
    io.out('Сохранено.');
    if (res.restart) io.out('Адрес публикации заработает после перезапуска сервера.');
    return EXIT_OK;
  }
  return res.checks.some((c) => c.problem === 'invalid' || c.problem === 'same') ? EXIT_ERROR : EXIT_WAIT;
}

export async function runSetupCli(argv: string[], deps: CliDeps, io: CliIo): Promise<number> {
  const [cmd, ...rest] = argv;
  const parsed = parseArgs(rest);
  if ('error' in parsed) {
    io.err(`Ошибка: ${parsed.error}`);
    for (const line of USAGE) io.err(line);
    return EXIT_ERROR;
  }
  const args = parsed;
  const { svc } = deps;
  const publicIp = svc.publicIp;
  try {
    switch (cmd) {
      case 'status': {
        const configured = await svc.isConfigured();
        const s = await svc.settings();
        const publishDomain = svc.effectivePublishDomain(s);
        if (args.json) {
          io.out(JSON.stringify({ configured, domain: s.domain, publishDomain, publicIp, version: serverVersion() }));
          return EXIT_OK;
        }
        io.out(`Sync.CMD ${serverVersion()}`);
        io.out(`Настройка: ${configured ? 'закончена' : 'не закончена'}`);
        io.out(`Адрес: ${s.domain ?? 'не задан'}`);
        io.out(`Публикация: ${publishDomain ?? 'выключена'}`);
        io.out(`IP сервера: ${publicIp ?? 'неизвестен'}`);
        return EXIT_OK;
      }
      case 'token': {
        const token = await ensureSetupToken(deps.db);
        if (!token) {
          io.err('Сервер уже настроен — секрет не нужен.');
          return EXIT_ERROR;
        }
        io.out(token);
        return EXIT_OK;
      }
      case 'domain': {
        const domain = args.positional[0];
        if (!domain) break;
        return printDomains(await svc.saveDomains({ domain, publishDomain: args.publish, force: args.force }), publicIp, io);
      }
      case 'certificate': {
        const res = await svc.certificates(args.timeoutSec !== null ? args.timeoutSec * 1000 : undefined);
        for (const c of res.checks) {
          if (c.ok) io.out(`✓ ${c.domain} — сертификат от ${c.issuer ?? '?'}, действует до ${c.validTo ?? '?'}`);
          else {
            io.out(`✗ ${c.domain}`);
            for (const line of certAdvice(c)) io.out(`  ${line}`);
          }
        }
        return res.ok ? EXIT_OK : EXIT_ERROR;
      }
      case 'password': {
        const password = (await io.readStdin()).replace(/\r?\n$/, '');
        if (args.reset) {
          await svc.resetPassword(password);
          io.out('Пароль сменён. Открытые сессии панели закрыты.');
        } else {
          await svc.createAdmin(password);
          io.out('Пароль задан. Логин — admin.');
        }
        return EXIT_OK;
      }
      case 'publish': {
        const target = args.positional[0];
        if (!target) break;
        if (target === 'off') {
          await svc.setPublishDomain(null);
          io.out('Публикация выключена. Изменение заработает после перезапуска сервера.');
          return EXIT_OK;
        }
        return printDomains(await svc.setPublishDomain(target, args.force), publicIp, io);
      }
      case 'backup-db': {
        const file = args.positional[0];
        if (!file) break;
        if (existsSync(file)) {
          io.err(`Файл ${file} уже есть — выберите другое имя.`);
          return EXIT_ERROR;
        }
        await sql`vacuum into ${file}`.execute(deps.db);
        io.out(`Копия базы: ${file}`);
        return EXIT_OK;
      }
    }
  } catch (e) {
    if (e instanceof AppError) {
      const code = e.code as SetupErrorCode;
      io.err(COMMAND_MESSAGES[cmd ?? '']?.[code] ?? MESSAGES[code] ?? e.message);
      return EXIT_ERROR;
    }
    // Неожиданный сбой (например, SQLite при backup-db в несуществующую папку): коротко и по-русски, код 1.
    io.err(`Не удалось выполнить команду: ${formatError(e)}`);
    if (process.env.LOG_LEVEL === 'debug' && e instanceof Error && e.stack) io.err(e.stack);
    return EXIT_ERROR;
  }
  for (const line of USAGE) io.err(line);
  return EXIT_ERROR;
}
