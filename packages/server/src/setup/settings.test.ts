import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { migrate } from '../db/migrations.js';
import { openDb } from '../db/open.js';
import { serverVersion } from '../version.js';
import { ensureSetupToken, isConfigured, newSetupToken, readSetup, writeSetup } from './settings.js';

async function db() {
  const d = openDb(':memory:');
  await migrate(d);
  return d;
}

describe('настройки мастера в server_kv', () => {
  it('пишутся, читаются, удаляются', async () => {
    const d = await db();
    expect(await readSetup(d)).toEqual({ token: null, domain: null, publishDomain: null });
    await writeSetup(d, { domain: 'sync.example.ru', publishDomain: 'pub.example.ru' });
    await writeSetup(d, { domain: 'sync2.example.ru' });
    expect(await readSetup(d)).toEqual({ token: null, domain: 'sync2.example.ru', publishDomain: 'pub.example.ru' });
    await writeSetup(d, { publishDomain: null, domain: undefined });
    expect(await readSetup(d)).toEqual({ token: null, domain: 'sync2.example.ru', publishDomain: null });
    await d.destroy();
  });

  it('секрет настройки: создаётся один раз, у настроенного сервера исчезает', async () => {
    const d = await db();
    expect(await isConfigured(d)).toBe(false);
    const t = await ensureSetupToken(d);
    expect(t).toMatch(/^[a-z2-7]{16}$/);
    expect(await ensureSetupToken(d)).toBe(t);
    await d.insertInto('users').values({ id: randomUUID(), login: 'admin', password_hash: 'x', created_at: 1 }).execute();
    expect(await isConfigured(d)).toBe(true);
    expect(await ensureSetupToken(d)).toBeNull();
    expect((await readSetup(d)).token).toBeNull();
    await d.destroy();
  });

  it('секреты разные и из алфавита base32', () => {
    const all = new Set(Array.from({ length: 50 }, () => newSetupToken()));
    expect(all.size).toBe(50);
    for (const t of all) expect(t).toMatch(/^[a-z2-7]{16}$/);
  });
});

describe('версия', () => {
  it('из корневого package.json', async () => {
    const { readFileSync } = await import('node:fs');
    const root = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(serverVersion()).toBe(root.version);
    expect(serverVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
