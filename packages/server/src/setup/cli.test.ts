import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyPassword } from '../auth.js';
import { loadConfig } from '../config.js';
import { migrate } from '../db/migrations.js';
import { openDb } from '../db/open.js';
import { fakeLookup, okProbe } from '../testing/helpers.js';
import type { TlsProbe } from './cert.js';
import { EXIT_ERROR, EXIT_OK, EXIT_WAIT, runSetupCli } from './cli.js';
import { SetupService } from './service.js';
import { readSetup } from './settings.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function cli(opts: { records?: Record<string, { a?: string[] }>; probe?: TlsProbe; env?: Record<string, string> } = {}) {
  const db = openDb(':memory:');
  await migrate(db);
  const config = loadConfig({ PUBLIC_IP: '203.0.113.5', ...opts.env });
  const svc = new SetupService({
    db, config, lookup: fakeLookup(opts.records ?? { 'sync.example.ru': { a: ['203.0.113.5'] }, 'pub.example.ru': { a: ['203.0.113.5'] } }),
    probe: opts.probe ?? okProbe, runningPublishHost: null, now: () => 1,
  });
  let lines: string[] = [];
  let errs: string[] = [];
  const run = async (argv: string[], stdin = ''): Promise<number> => {
    lines = [];
    errs = [];
    return runSetupCli(argv, { svc, db }, { out: (l) => lines.push(l), err: (l) => errs.push(l), readStdin: async () => stdin });
  };
  return { db, run, out: () => lines, err: () => errs };
}

describe('setup.ts: адрес и сертификат', () => {
  it('status до настройки', async () => {
    const c = await cli();
    expect(await c.run(['status'])).toBe(EXIT_OK);
    expect(c.out()).toEqual([expect.stringMatching(/^Sync\.CMD \d+\.\d+\.\d+/), 'Настройка: не закончена', 'Адрес: не задан', 'Публикация: выключена', 'IP сервера: 203.0.113.5']);
    expect(await c.run(['status', '--json'])).toBe(EXIT_OK);
    expect(JSON.parse(c.out()[0]!)).toMatchObject({ configured: false, domain: null, publishDomain: null, publicIp: '203.0.113.5' });
  });

  it('domain: запись готова — 0, нет — 2, не адрес — 1', async () => {
    const c = await cli({ records: { 'sync.example.ru': { a: ['203.0.113.5'] } } });
    expect(await c.run(['domain', 'nope.example.ru'])).toBe(EXIT_WAIT);
    expect(c.out()).toEqual([
      '✗ nope.example.ru',
      '  DNS-запись для nope.example.ru не найдена.',
      '  Добавьте у регистратора домена запись: тип A, имя «nope» (полностью — nope.example.ru), значение 203.0.113.5.',
      '  Новая запись начинает работать через несколько минут, иногда — через час.',
    ]);
    expect(await c.run(['domain', 'не адрес'])).toBe(EXIT_ERROR);
    expect(await c.run(['domain', 'sync.example.ru'])).toBe(EXIT_OK);
    expect(c.out()).toEqual(['✓ sync.example.ru → 203.0.113.5', 'Сохранено.']);
    expect((await readSetup(c.db)).domain).toBe('sync.example.ru');
  });

  it('domain с публикацией и --force', async () => {
    const c = await cli({ records: { 'sync.example.ru': { a: ['203.0.113.5'] }, 'pub.example.ru': { a: ['198.51.100.7'] } } });
    expect(await c.run(['domain', 'sync.example.ru', '--publish', 'pub.example.ru'])).toBe(EXIT_WAIT);
    expect(await c.run(['domain', 'sync.example.ru', '--publish', 'pub.example.ru', '--force'])).toBe(EXIT_OK);
    expect(c.out()).toContain('Адрес публикации заработает после перезапуска сервера.');
    expect(await readSetup(c.db)).toMatchObject({ domain: 'sync.example.ru', publishDomain: 'pub.example.ru' });
  });

  it('certificate: получен — 0; нет — 1 и подсказки', async () => {
    const ok = await cli();
    await ok.run(['domain', 'sync.example.ru']);
    expect(await ok.run(['certificate'])).toBe(EXIT_OK);
    expect(ok.out()).toEqual(['✓ sync.example.ru — сертификат от R11, действует до Dec 25 00:00:00 2026 GMT']);

    const bad = await cli({ probe: async () => { throw Object.assign(new Error('t'), { code: 'ETIMEDOUT' }); } });
    await bad.run(['domain', 'sync.example.ru']);
    expect(await bad.run(['certificate', '--timeout', '5'])).toBe(EXIT_ERROR);
    expect(bad.out()[0]).toBe('✗ sync.example.ru');
    expect(bad.out()).toContain('  Подробности на сервере: sync-cmd logs caddy');
  });

  it('certificate без адреса — понятная ошибка', async () => {
    const c = await cli();
    expect(await c.run(['certificate'])).toBe(EXIT_ERROR);
    expect(c.out()).toEqual([]);
    expect(c.err()).toEqual(['Сначала задайте адрес сервера: setup.ts domain <адрес>']);
  });

  it('неверные флаги — код 1 и ошибка в stderr', async () => {
    const c = await cli();
    expect(await c.run(['domain', 'sync.example.ru', '--publish'])).toBe(EXIT_ERROR);
    expect(c.out()).toEqual([]);
    expect(c.err()[0]).toContain('--publish');
    expect(await c.run(['domain', 'sync.example.ru', '--publish', '--force'])).toBe(EXIT_ERROR);
    expect(c.err()[0]).toContain('--publish');
    expect(await c.run(['certificate', '--timeout', 'abc'])).toBe(EXIT_ERROR);
    expect(c.err()[0]).toContain('--timeout');
    expect(await c.run(['certificate', '--timeout', '0'])).toBe(EXIT_ERROR);
    expect(await c.run(['domain', 'sync.example.ru', '--forse'])).toBe(EXIT_ERROR);
    expect(c.err()[0]).toContain('--forse');
  });
});

describe('setup.ts: пароль, секрет, публикация, копия базы', () => {
  it('token до настройки; password из stdin; после — секрета нет', async () => {
    const c = await cli();
    expect(await c.run(['token'])).toBe(EXIT_OK);
    expect(c.out()[0]).toMatch(/^[a-z2-7]{16}$/);
    expect(await c.run(['password'], 'short\n')).toBe(EXIT_ERROR);
    expect(c.out()).toEqual([]);
    expect(c.err()).toEqual(['Пароль — от 8 до 200 символов.']);
    expect(await c.run(['password'], 'длинный пароль\n')).toBe(EXIT_OK);
    expect(c.out()).toEqual(['Пароль задан. Логин — admin.']);
    const user = await c.db.selectFrom('users').select('password_hash').executeTakeFirstOrThrow();
    expect(await verifyPassword(user.password_hash, 'длинный пароль')).toBe(true);
    expect(await c.run(['token'])).toBe(EXIT_ERROR);
    expect(c.out()).toEqual([]);
    expect(c.err()).toEqual(['Сервер уже настроен — секрет не нужен.']);
    expect(await c.run(['password'], 'второй пароль\n')).toBe(EXIT_ERROR);
    expect(c.err()).toEqual(['Пароль уже задан. Сменить его: sync-cmd password']);
    expect(await c.run(['domain', 'sync.example.ru'])).toBe(EXIT_ERROR);
    expect(c.err()).toEqual(['Сервер уже настроен: адрес меняется только переустановкой.']);
  });

  it('password --reset: новый пароль, сессии закрыты', async () => {
    const c = await cli();
    expect(await c.run(['password', '--reset'], 'новый пароль\n')).toBe(EXIT_ERROR);
    await c.run(['password'], 'длинный пароль\n');
    const user = await c.db.selectFrom('users').select(['id']).executeTakeFirstOrThrow();
    await c.db.insertInto('sessions').values({ token_hash: 'h', user_id: user.id, expires_at: 9e15 }).execute();
    expect(await c.run(['password', '--reset'], 'новый пароль\r\n')).toBe(EXIT_OK);
    const u = await c.db.selectFrom('users').select('password_hash').executeTakeFirstOrThrow();
    expect(await verifyPassword(u.password_hash, 'новый пароль')).toBe(true);
    expect(await c.db.selectFrom('sessions').selectAll().execute()).toEqual([]);
  });

  it('publish: включить и выключить; адрес из .env не трогаем и показываем в status', async () => {
    const c = await cli();
    await c.run(['domain', 'sync.example.ru']);
    expect(await c.run(['publish', 'pub.example.ru'])).toBe(EXIT_OK);
    expect((await readSetup(c.db)).publishDomain).toBe('pub.example.ru');
    expect(await c.run(['publish', 'off'])).toBe(EXIT_OK);
    expect((await readSetup(c.db)).publishDomain).toBeNull();
    expect(await c.run(['publish', 'sync.example.ru'])).toBe(EXIT_ERROR);

    const env = await cli({ env: { PUBLISH_DOMAIN: 'pub.example.com' } });
    expect(await env.run(['status', '--json'])).toBe(EXIT_OK);
    expect(JSON.parse(env.out()[0]!)).toMatchObject({ publishDomain: 'pub.example.com' });
    expect(await env.run(['publish', 'off'])).toBe(EXIT_ERROR);
    expect(env.out()).toEqual([]);
    expect(env.err()).toEqual(['Адрес публикации задан в .env (PUBLISH_DOMAIN) — меняйте его там.']);
  });

  it('backup-db: согласованная копия в новый файл', async () => {
    const c = await cli();
    await c.run(['domain', 'sync.example.ru']);
    const dir = mkdtempSync(join(tmpdir(), 'sync-cmd-backup-'));
    dirs.push(dir);
    const file = join(dir, 'db.sqlite');
    expect(await c.run(['backup-db', file])).toBe(EXIT_OK);
    const copy = new Database(file, { readonly: true });
    expect(copy.prepare("select value from server_kv where key = 'setup.domain'").get()).toEqual({ value: 'sync.example.ru' });
    copy.close();
    expect(await c.run(['backup-db', file])).toBe(EXIT_ERROR);
    expect(c.out()).toEqual([]);
    expect(c.err()[0]).toContain('уже есть');
  });

  it('неожиданная ошибка — коротко по-русски в stderr и код 1', async () => {
    const c = await cli();
    const dir = mkdtempSync(join(tmpdir(), 'sync-cmd-backup-'));
    dirs.push(dir);
    expect(await c.run(['backup-db', join(dir, 'нет-такой-папки', 'db.sqlite')])).toBe(EXIT_ERROR);
    expect(c.out()).toEqual([]);
    expect(c.err()).toEqual([expect.stringMatching(/^Не удалось выполнить команду: /)]);
  });

  it('неизвестная команда — подсказка в stderr', async () => {
    const c = await cli();
    expect(await c.run(['что-то'])).toBe(EXIT_ERROR);
    expect(c.out()).toEqual([]);
    expect(c.err()[0]).toBe('использование: setup.ts <команда>');
  });
});
