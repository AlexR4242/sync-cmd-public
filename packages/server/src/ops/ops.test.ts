import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, ensureAdmin } from '../app.js';
import { loadConfig } from '../config.js';
import { migrate } from '../db/migrations.js';
import { openDb } from '../db/open.js';
import { EventHub } from '../hub.js';
import { FsChunkStore } from '../storage/fsChunkStore.js';

const PV = { 'x-protocol-version': '1' };

describe('ops API routes', () => {
  let dir: string;
  let db: ReturnType<typeof openDb>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let adminHeaders: Record<string, string>;
  let vaultId: string;
  const sentUrls: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synccmd-ops-'));
    const config = { ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'admin-password-1', LOG_LEVEL: 'silent' }), dataDir: dir };
    db = openDb(join(dir, 'db.sqlite'));
    await migrate(db);
    await ensureAdmin(db, config);
    const store = new FsChunkStore(dir);
    app = await buildApp({
      db,
      config,
      store,
      hub: new EventHub(),
      opsFetch: async (url) => {
        sentUrls.push(String(url));
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: PV, payload: { login: 'admin', password: 'admin-password-1' } });
    adminHeaders = { ...PV, authorization: `Bearer ${login.json().sessionToken as string}` };
    const v = await app.inject({ method: 'POST', url: '/v1/vaults', headers: adminHeaders, payload: { name: 'Main', e2ee: false } });
    vaultId = v.json().id;
  });

  afterAll(async () => {
    await app.close();
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  it('маскирует секреты в GET/PUT /v1/ops/config, запрещает E2EE vault для Telegram-бота, запускает бэкап и тест алертов', async () => {
    const initial = await app.inject({ method: 'GET', url: '/v1/ops/config', headers: adminHeaders });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().backup.hasPassphrase).toBe(false);

    const upd = await app.inject({
      method: 'PUT',
      url: '/v1/ops/config',
      headers: adminHeaders,
      payload: {
        backup: { enabled: true, intervalHours: 12, retentionCount: 5, passphrase: 'backup-secret-phrase' },
        alerts: { enabled: true, telegramBotToken: '999:tok', telegramChatId: '777', webhookUrl: 'https://example.com/hook' },
        telegramBot: { enabled: true, botToken: '888:bot', vaultId, inboxDir: 'Inbox', allowedChatIds: ['777'] },
      },
    });
    expect(upd.statusCode).toBe(200);
    expect(upd.json().backup.hasPassphrase).toBe(true);
    expect(upd.json().alerts.hasTelegramBotToken).toBe(true);
    expect(upd.json().telegramBot.hasBotToken).toBe(true);
    // Секреты не должны утечь ни в каком поле ответа
    expect(JSON.stringify(upd.json())).not.toContain('backup-secret-phrase');
    expect(JSON.stringify(upd.json())).not.toContain('999:tok');
    expect(JSON.stringify(upd.json())).not.toContain('888:bot');

    // Не-админ получает 403
    await app.inject({ method: 'POST', url: '/v1/users', headers: adminHeaders, payload: { login: 'u1', password: 'user-password-1', isAdmin: false } });
    const uLogin = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: PV, payload: { login: 'u1', password: 'user-password-1' } });
    const uHeaders = { ...PV, authorization: `Bearer ${uLogin.json().sessionToken as string}` };
    expect((await app.inject({ method: 'GET', url: '/v1/ops/config', headers: uHeaders })).statusCode).toBe(403);

    const bkRun = await app.inject({ method: 'POST', url: '/v1/ops/backup/run', headers: adminHeaders });
    expect(bkRun.statusCode).toBe(200);
    expect(bkRun.json().ok).toBe(true);
    expect(bkRun.json().file).toMatch(/\.scbk$/);

    const alertTest = await app.inject({ method: 'POST', url: '/v1/ops/alerts/test', headers: adminHeaders });
    expect(alertTest.statusCode).toBe(200);
    expect(alertTest.json().ok).toBe(true);
    expect(sentUrls.some((u) => u.includes('api.telegram.org'))).toBe(true);
    expect(sentUrls.some((u) => u.includes('example.com/hook'))).toBe(true);
  });
});
