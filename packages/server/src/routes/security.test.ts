import { WS_SUBPROTOCOL, type ServerEvent } from '@sync-cmd/protocol';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { pruneHousekeeping, recordAudit } from '../audit.js';
import { LoginLimiter, tokenHash } from '../auth.js';
import { freshWorld, H, putFiles, testWorld } from '../testing/helpers.js';

function nextMsg(ws: WebSocket): Promise<ServerEvent> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()) as ServerEvent)));
}

async function openWs(url: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(url, [WS_SUBPROTOCOL]);
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'auth', token }));
  const first = await nextMsg(ws);
  if (first.type !== 'changed') throw new Error(`unexpected first ws msg: ${JSON.stringify(first)}`);
  return ws;
}

describe('LoginLimiter bounds and TTL', () => {
  it('вытесняет просроченные и старейшие записи при превышении лимита', () => {
    let now = 1000;
    const limiter = new LoginLimiter(() => now, 3, 10_000);
    limiter.fail('a');
    now += 100;
    limiter.fail('b');
    now += 100;
    limiter.fail('c');
    expect(limiter.size).toBe(3);

    // При переполнении без просроченных вытесняется самая старая запись ('a').
    for (let i = 0; i < 5; i++) limiter.fail('a'); // обновляет позицию 'a', значит старейшая теперь 'b'
    expect(limiter.check('a')).toBeGreaterThan(0);
    now += 100;
    limiter.fail('d');
    expect(limiter.size).toBe(3);
    expect(limiter.check('a')).toBeGreaterThan(0);
    expect(limiter.check('b')).toBe(0);

    // Через TTL старые записи больше не блокируют.
    now += 15_000;
    expect(limiter.check('a')).toBe(0);
    expect(limiter.size).toBe(2);
  });
});

describe('отзыв устройства и удаление хранилища мгновенно рвут WS и живые комнаты', () => {
  it('DELETE /devices/:d закрывает WS с кодом 4401 и рассылает live:left', async () => {
    const w = await testWorld();
    try {
      const a = await w.pairDevice('PC');
      const b = await w.pairDevice('Phone');
      await w.app.listen({ port: 0, host: '127.0.0.1' });
      const addr = w.app.server.address() as { port: number };
      const wsUrl = `ws://127.0.0.1:${addr.port}/v1/vaults/${w.vaultId}/events`;

      const wsA = await openWs(wsUrl, a.token);
      const wsB = await openWs(wsUrl, b.token);

      wsA.send(JSON.stringify({ type: 'live:join', path: 'note.md' }));
      expect(await nextMsg(wsA)).toMatchObject({ type: 'live:peers', path: 'note.md' });

      const joinedOnA = nextMsg(wsA);
      wsB.send(JSON.stringify({ type: 'live:join', path: 'note.md' }));
      expect(await nextMsg(wsB)).toMatchObject({ type: 'live:peers', path: 'note.md' });
      expect(await joinedOnA).toEqual({ type: 'live:joined', path: 'note.md', peer: { id: b.deviceId, name: 'Phone' } });

      const leftOnA = nextMsg(wsA);
      const closedB = new Promise<number>((r) => wsB.once('close', (code) => r(code)));

      const del = await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${w.vaultId}/devices/${b.deviceId}`, headers: w.session });
      expect(del.statusCode).toBe(204);

      expect(await closedB).toBe(4401);
      expect(await leftOnA).toEqual({ type: 'live:left', path: 'note.md', id: b.deviceId });

      wsA.close();
    } finally {
      await w.close();
    }
  });

  it('DELETE /vaults/:v закрывает открытые WS устройств этого хранилища', async () => {
    const w = await testWorld();
    try {
      const a = await w.pairDevice('PC');
      await w.app.listen({ port: 0, host: '127.0.0.1' });
      const addr = w.app.server.address() as { port: number };
      const wsUrl = `ws://127.0.0.1:${addr.port}/v1/vaults/${w.vaultId}/events`;

      const wsA = await openWs(wsUrl, a.token);
      const closedA = new Promise<number>((r) => wsA.once('close', (code) => r(code)));

      const del = await w.app.inject({
        method: 'DELETE',
        url: `/v1/vaults/${w.vaultId}`,
        headers: w.session,
        payload: { name: 'test' },
      });
      expect(del.statusCode).toBe(200);
      expect(await closedA).toBe(4401);
    } finally {
      await w.close();
    }
  });

  it('битый auth-пакет в WS (без token или не строка) не роняет сервер и закрывает сокет с 4401', async () => {
    const w = await testWorld();
    try {
      await w.app.listen({ port: 0, host: '127.0.0.1' });
      const addr = w.app.server.address() as { port: number };
      const wsUrl = `ws://127.0.0.1:${addr.port}/v1/vaults/${w.vaultId}/events`;

      for (const badPayload of ['{"type":"auth"}', '{"type":"auth","token":123}', '{"type":"auth","token":""}']) {
        const ws = new WebSocket(wsUrl, [WS_SUBPROTOCOL]);
        await new Promise((r) => ws.once('open', r));
        const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)));
        ws.send(badPayload);
        expect(await closed).toBe(4401);
      }
      expect((await w.app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    } finally {
      await w.close();
    }
  });
});

describe('атомарный /v1/pair и rate-limit на /v1/pair и /v1/setup/*', () => {
  it('одновременный POST /v1/pair с одним кодом пропускает только один запрос', async () => {
    const w = await testWorld();
    try {
      const p = await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: w.session });
      const code = p.json().code as string;

      const [r1, r2] = await Promise.all([
        w.app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code, deviceName: 'A', platform: 'windows' } }),
        w.app.inject({ method: 'POST', url: '/v1/pair', headers: H, payload: { code, deviceName: 'B', platform: 'android' } }),
      ]);
      const statuses = [r1.statusCode, r2.statusCode].sort();
      expect(statuses).toEqual([201, 410]);

      const devices = await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/devices`, headers: w.session });
      expect(devices.json()).toHaveLength(1);
    } finally {
      await w.close();
    }
  });

  it('5 неверных попыток /v1/pair возвращают 429 и retry-after', async () => {
    const w = await testWorld();
    try {
      for (let i = 0; i < 5; i++) {
        const res = await w.app.inject({
          method: 'POST',
          url: '/v1/pair',
          headers: H,
          payload: { code: 'BADCODE1', deviceName: 'X', platform: 'linux' },
        });
        expect(res.statusCode).toBe(404);
      }
      const blocked = await w.app.inject({
        method: 'POST',
        url: '/v1/pair',
        headers: H,
        payload: { code: 'BADCODE1', deviceName: 'X', platform: 'linux' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      await w.close();
    }
  });

  it('rate-limit на /v1/setup/* с неверным x-setup-token, но /status без заголовка не блокирует', async () => {
    const fw = await freshWorld();
    try {
      for (let i = 0; i < 10; i++) {
        const publicStatus = await fw.app.inject({ method: 'GET', url: '/v1/setup/status', headers: H });
        expect(publicStatus.statusCode).toBe(200);
        expect(publicStatus.json()).toEqual({ configured: false });
      }
      for (let i = 0; i < 5; i++) {
        const bad = await fw.app.inject({
          method: 'POST',
          url: '/v1/setup/domain',
          headers: { ...H, 'x-setup-token': 'WRONGTOKEN123456' },
          payload: { domain: 'sync.example.ru' },
        });
        expect(bad.statusCode).toBe(401);
      }
      const blocked = await fw.app.inject({
        method: 'POST',
        url: '/v1/setup/domain',
        headers: { ...H, 'x-setup-token': fw.token },
        payload: { domain: 'sync.example.ru' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      await fw.close();
    }
  });
});

describe('HTTP заголовки безопасности, logout-all, аудит и уборка БД', () => {
  it('выставляет CSP и защитные заголовки на панель и /connect, сохраняя строгий CSP на публикациях', async () => {
    const w = await testWorld({ PUBLISH_DOMAIN: 'pub.example.ru' });
    try {
      const panelRes = await w.app.inject({ method: 'GET', url: '/', headers: { 'x-forwarded-proto': 'https' } });
      expect(panelRes.statusCode).toBe(200);
      expect(panelRes.headers['x-content-type-options']).toBe('nosniff');
      expect(panelRes.headers['x-frame-options']).toBe('DENY');
      expect(panelRes.headers['referrer-policy']).toBe('no-referrer');
      expect(String(panelRes.headers['content-security-policy'])).toContain("'wasm-unsafe-eval'");
      expect(panelRes.headers['strict-transport-security']).toBe('max-age=31536000');

      const connectRes = await w.app.inject({ method: 'GET', url: '/connect' });
      expect(connectRes.statusCode).toBe(200);
      expect(connectRes.headers['x-frame-options']).toBe('DENY');
      expect(String(connectRes.headers['content-security-policy'])).toContain("script-src 'self'");

      const d = await w.pairDevice('PC');
      await putFiles(w, d.headers, { 'Заметка.md': '# Привет' });
      const pubCreate = await w.app.inject({
        method: 'POST',
        url: `/v1/vaults/${w.vaultId}/publications`,
        headers: w.session,
        payload: { kind: 'note', path: 'Заметка.md' },
      });
      expect(pubCreate.statusCode).toBe(201);
      const url = new URL(pubCreate.json().url as string);
      const pubRes = await w.app.inject({ method: 'GET', url: url.pathname, headers: { host: 'pub.example.ru' } });
      expect(pubRes.statusCode).toBe(200);
      expect(String(pubRes.headers['content-security-policy'])).toContain("default-src 'none'");
    } finally {
      await w.close();
    }
  });

  it('POST /v1/auth/logout-all закрывает все сессии, GET /v1/audit отдаёт события и pruneHousekeeping чистит таблицы', async () => {
    const w = await testWorld({ PUBLISH_DOMAIN: 'pub.example.ru' });
    try {
      const login2 = await w.app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'secret' } });
      const s2 = { ...H, authorization: `Bearer ${login2.json().sessionToken}` };

      const failLogin = await w.app.inject({ method: 'POST', url: '/v1/auth/login', headers: H, payload: { login: 'admin', password: 'wrong' } });
      expect(failLogin.statusCode).toBe(401);

      const d = await w.pairDevice('Laptop');
      await putFiles(w, d.headers, { 'Публ.md': 'текст' });
      const pub = await w.app.inject({
        method: 'POST',
        url: `/v1/vaults/${w.vaultId}/publications`,
        headers: w.session,
        payload: { kind: 'note', path: 'Публ.md' },
      });
      expect(pub.statusCode).toBe(201);
      const pubId = pub.json().id as string;
      const rot = await w.app.inject({ method: 'PATCH', url: `/v1/vaults/${w.vaultId}/publications/${pubId}`, headers: w.session, payload: { rotate: true } });
      expect(rot.statusCode).toBe(200);
      const unpub = await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${w.vaultId}/publications/${pubId}`, headers: w.session });
      expect(unpub.statusCode).toBe(204);
      await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${w.vaultId}/devices/${d.deviceId}`, headers: w.session });

      const auditBefore = await w.app.inject({ method: 'GET', url: '/v1/audit?limit=50', headers: w.session });
      expect(auditBefore.statusCode).toBe(200);
      const entries = auditBefore.json().entries as { event: string; detail: string | null }[];
      const events = entries.map((e) => e.event);
      expect(events).toEqual(
        expect.arrayContaining([
          'login_ok',
          'vault_created',
          'login_fail',
          'device_paired',
          'publish_created',
          'publish_rotated',
          'publish_deleted',
          'device_revoked',
        ]),
      );
      expect(entries.find((e) => e.event === 'publish_deleted')?.detail).toBe('Публ.md');

      // logout-all завершает обе сессии
      const logout = await w.app.inject({ method: 'POST', url: '/v1/auth/logout-all', headers: w.session });
      expect(logout.statusCode).toBe(204);
      expect((await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: w.session })).statusCode).toBe(401);
      expect((await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: s2 })).statusCode).toBe(401);

      // Уборка просроченных сессий, старых кодов и лишних записей аудита
      const now = w.now();
      const user = await w.db.selectFrom('users').select('id').executeTakeFirstOrThrow();
      await w.db.insertInto('sessions').values({ token_hash: tokenHash('expired'), user_id: user.id, expires_at: now - 10 }).execute();
      await w.db.insertInto('sessions').values({ token_hash: tokenHash('fresh'), user_id: user.id, expires_at: now + 60_000 }).execute();
      await w.db
        .insertInto('pairing_codes')
        .values({ code_hash: tokenHash('oldcode'), vault_id: w.vaultId, expires_at: now - 48 * 3600 * 1000, used_at: null })
        .execute();
      for (let i = 0; i < 510; i++) {
        await recordAudit(w.db, now - i * 1000, { event: 'login_ok', actor: 'admin', ip: '127.0.0.1' });
      }
      await pruneHousekeeping(w.db, now);

      const sess = await w.db.selectFrom('sessions').select('token_hash').execute();
      expect(sess.map((s) => s.token_hash)).toEqual([tokenHash('fresh')]);
      const codes = await w.db.selectFrom('pairing_codes').select('code_hash').where('code_hash', '=', tokenHash('oldcode')).execute();
      expect(codes).toHaveLength(0);
      const audits = await w.db.selectFrom('audit_log').select('id').execute();
      expect(audits).toHaveLength(500);
    } finally {
      await w.close();
    }
  });
});
