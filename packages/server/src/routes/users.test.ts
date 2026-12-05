import { WS_SUBPROTOCOL, type ServerEvent } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { testWorld, zeroHash, type TestWorld } from '../testing/helpers.js';

const OCTET = { 'content-type': 'application/octet-stream' };
const PV = { 'x-protocol-version': '1' };

async function liveClient(wsUrl: string, token: string): Promise<{ ws: WebSocket; next: () => Promise<ServerEvent>; got: ServerEvent[] }> {
  const ws = new WebSocket(wsUrl, [WS_SUBPROTOCOL]);
  await new Promise((r) => ws.once('open', r));
  const got: ServerEvent[] = [];
  const waiters: ((e: ServerEvent) => void)[] = [];
  ws.on('message', (d) => {
    const e = JSON.parse(d.toString()) as ServerEvent;
    if (e.type === 'ping') return;
    got.push(e);
    waiters.shift()?.(e);
  });
  const next = () => (got.length ? Promise.resolve(got.shift()!) : new Promise<ServerEvent>((r) => waiters.push((e) => { got.shift(); r(e); })));
  ws.send(JSON.stringify({ type: 'auth', token }));
  expect((await next()).type).toBe('changed');
  return { ws, next, got };
}

async function loginAs(w: TestWorld, login: string, password: string): Promise<Record<string, string>> {
  const res = await w.app.inject({ method: 'POST', url: '/v1/auth/login', headers: PV, payload: { login, password } });
  expect(res.statusCode).toBe(200);
  return { ...PV, authorization: `Bearer ${res.json().sessionToken as string}` };
}

describe('пользователи и общие хранилища (RBAC)', () => {
  let w: TestWorld;
  let aliceHeaders: Record<string, string>;
  let bobId: string;
  let aliceId: string;
  let wsUrl: string;

  beforeAll(async () => {
    w = await testWorld();
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = w.app.server.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${addr.port}/v1/vaults/${w.vaultId}/events`;
  });

  afterAll(() => w.close());

  it('админ управляет пользователями, не-админ не имеет доступа к /users и /audit', async () => {
    const meAdmin = await w.app.inject({ method: 'GET', url: '/v1/auth/me', headers: w.session });
    expect(meAdmin.statusCode).toBe(200);
    expect(meAdmin.json()).toMatchObject({ login: 'admin', isAdmin: true });

    const createAlice = await w.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: w.session,
      payload: { login: 'alice', password: 'alice-password-1', isAdmin: false },
    });
    expect(createAlice.statusCode).toBe(201);
    aliceId = createAlice.json().id;

    const dup = await w.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: w.session,
      payload: { login: 'alice', password: 'alice-password-1', isAdmin: false },
    });
    expect(dup.statusCode).toBe(409);

    const createBob = await w.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: w.session,
      payload: { login: 'bob', password: 'bob-password-1', isAdmin: false },
    });
    expect(createBob.statusCode).toBe(201);
    bobId = createBob.json().id;

    aliceHeaders = await loginAs(w, 'alice', 'alice-password-1');
    const meAlice = await w.app.inject({ method: 'GET', url: '/v1/auth/me', headers: aliceHeaders });
    expect(meAlice.statusCode).toBe(200);
    expect(meAlice.json()).toMatchObject({ login: 'alice', isAdmin: false });

    expect((await w.app.inject({ method: 'GET', url: '/v1/users', headers: aliceHeaders })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'GET', url: '/v1/audit', headers: aliceHeaders })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: aliceHeaders })).json()).toEqual([]);
  });

  it('роль read: чтение доступно, любые записи (commit, chunks, blobs, publications, WS live) запрещены', async () => {
    const addRead = await w.app.inject({
      method: 'POST',
      url: `/v1/vaults/${w.vaultId}/members`,
      headers: w.session,
      payload: { login: 'alice', role: 'read' },
    });
    expect(addRead.statusCode).toBe(200);

    const aliceVaults = await w.app.inject({ method: 'GET', url: '/v1/vaults', headers: aliceHeaders });
    expect(aliceVaults.statusCode).toBe(200);
    expect(aliceVaults.json()).toHaveLength(1);
    expect(aliceVaults.json()[0]).toMatchObject({ id: w.vaultId, role: 'read' });

    // read-участник не может создавать write-код подключения или менять настройки
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/pairing`, headers: aliceHeaders, payload: { role: 'write' } })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'PATCH', url: `/v1/vaults/${w.vaultId}`, headers: aliceHeaders, payload: { name: 'Hacked' } })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/members`, headers: aliceHeaders })).statusCode).toBe(403);

    const pairCode = await w.app.inject({
      method: 'POST',
      url: `/v1/vaults/${w.vaultId}/pairing`,
      headers: aliceHeaders,
      payload: {},
    });
    expect(pairCode.statusCode).toBe(201);
    const pair = await w.app.inject({
      method: 'POST',
      url: '/v1/pair',
      headers: PV,
      payload: { code: pairCode.json().code, deviceName: 'alice-reader', platform: 'linux' },
    });
    expect(pair.statusCode).toBe(201);
    const readToken = pair.json().deviceToken as string;
    const readHeaders = { ...PV, authorization: `Bearer ${readToken}` };

    expect((await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/changes?since=0`, headers: readHeaders })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/publications`, headers: readHeaders })).statusCode).toBe(200);

    const buf = Buffer.from('# test');
    const h = zeroHash(buf);
    expect((await w.app.inject({ method: 'PUT', url: `/v1/vaults/${w.vaultId}/chunks/${h}`, headers: { ...readHeaders, ...OCTET }, payload: buf })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/blobs`, headers: readHeaders, payload: { hash: h, size: buf.length, chunks: [h] } })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/commit`, headers: readHeaders, payload: { baseSeq: 0, ops: [{ op: 'put', path: 'x.md', kind: 'file', hash: h, size: buf.length, mtime: 1, prevSeq: null }] } })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/publications`, headers: readHeaders, payload: { path: 'x.md', kind: 'note', expiresIn: 'never' } })).statusCode).toBe(403);

    // WS live: read-устройство не должно ретранслировать live:update другим участникам
    const ownerDev = await w.pairDevice('owner-writer');
    const ownerClient = await liveClient(wsUrl, ownerDev.token);
    const readerClient = await liveClient(wsUrl, readToken);

    ownerClient.ws.send(JSON.stringify({ type: 'live:join', path: 'shared.md' }));
    expect((await ownerClient.next()).type).toBe('live:peers');
    readerClient.ws.send(JSON.stringify({ type: 'live:join', path: 'shared.md' }));
    expect((await readerClient.next()).type).toBe('live:peers');
    expect((await ownerClient.next()).type).toBe('live:joined');

    // read-клиент шлёт live:update -> сервер должен проигнорировать; owner шлёт live:update -> reader получает первым
    readerClient.ws.send(JSON.stringify({ type: 'live:update', path: 'shared.md', data: 'AQ==' }));
    await new Promise((r) => setTimeout(r, 40));
    ownerClient.ws.send(JSON.stringify({ type: 'live:update', path: 'shared.md', data: 'Ag==' }));
    const receivedByReader = await readerClient.next();
    expect(receivedByReader).toMatchObject({ type: 'live:update', data: 'Ag==' });
    expect(ownerClient.got.some((e) => e.type === 'live:update' && e.data === 'AQ==')).toBe(false);

    ownerClient.ws.close();
    readerClient.ws.close();
  });

  it('роль write -> downgrade в read -> удаление участника отзывает устройства', async () => {
    const upWrite = await w.app.inject({
      method: 'POST',
      url: `/v1/vaults/${w.vaultId}/members`,
      headers: w.session,
      payload: { login: 'alice', role: 'write' },
    });
    expect(upWrite.statusCode).toBe(200);

    const pairCode = await w.app.inject({
      method: 'POST',
      url: `/v1/vaults/${w.vaultId}/pairing`,
      headers: aliceHeaders,
      payload: { role: 'write' },
    });
    expect(pairCode.statusCode).toBe(201);
    const pair = await w.app.inject({
      method: 'POST',
      url: '/v1/pair',
      headers: PV,
      payload: { code: pairCode.json().code, deviceName: 'alice-writer', platform: 'linux' },
    });
    expect(pair.statusCode).toBe(201);
    const writeHeaders = { ...PV, authorization: `Bearer ${pair.json().deviceToken as string}` };

    const buf = Buffer.from('# alice edit');
    const h = zeroHash(buf);
    expect((await w.app.inject({ method: 'PUT', url: `/v1/vaults/${w.vaultId}/chunks/${h}`, headers: { ...writeHeaders, ...OCTET }, payload: buf })).statusCode).toBe(201);
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/blobs`, headers: writeHeaders, payload: { hash: h, size: buf.length, chunks: [h] } })).statusCode).toBe(201);
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/commit`, headers: writeHeaders, payload: { baseSeq: 0, ops: [{ op: 'put', path: 'alice.md', kind: 'file', hash: h, size: buf.length, mtime: 1, prevSeq: null }] } })).statusCode).toBe(200);

    // Выпускаем ещё один write pairing code до понижения прав, чтобы проверить защиту от TOCTOU
    const staleWriteCode = await w.app.inject({
      method: 'POST',
      url: `/v1/vaults/${w.vaultId}/pairing`,
      headers: aliceHeaders,
      payload: { role: 'write' },
    });
    expect(staleWriteCode.statusCode).toBe(201);
    const staleRemoveCode = await w.app.inject({
      method: 'POST',
      url: `/v1/vaults/${w.vaultId}/pairing`,
      headers: aliceHeaders,
      payload: { role: 'write' },
    });
    expect(staleRemoveCode.statusCode).toBe(201);

    // Понижаем alice до read — её устройство тоже становится read, и код понижается до read
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/members`, headers: w.session, payload: { login: 'alice', role: 'read' } })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/commit`, headers: writeHeaders, payload: { baseSeq: 1, ops: [{ op: 'delete', path: 'alice.md', prevSeq: 1 }] } })).statusCode).toBe(403);
    const downgradedPair = await w.app.inject({
      method: 'POST',
      url: '/v1/pair',
      headers: PV,
      payload: { code: staleWriteCode.json().code, deviceName: 'alice-late', platform: 'linux' },
    });
    expect(downgradedPair.statusCode).toBe(201);
    expect(downgradedPair.json().vault.role).toBe('read');
    const downgradedHeaders = { ...PV, authorization: `Bearer ${downgradedPair.json().deviceToken as string}` };
    expect((await w.app.inject({ method: 'POST', url: `/v1/vaults/${w.vaultId}/commit`, headers: downgradedHeaders, payload: { baseSeq: 1, ops: [{ op: 'delete', path: 'alice.md', prevSeq: 1 }] } })).statusCode).toBe(403);

    // Удаляем alice из участников — устройства и неиспользованные коды отзываются
    expect((await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${w.vaultId}/members/${aliceId}`, headers: w.session })).statusCode).toBe(204);
    expect((await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}`, headers: aliceHeaders })).statusCode).toBe(403);
    expect((await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/changes?since=0`, headers: writeHeaders })).statusCode).toBe(401);
    expect((await w.app.inject({
      method: 'POST',
      url: '/v1/pair',
      headers: PV,
      payload: { code: staleRemoveCode.json().code, deviceName: 'alice-stale', platform: 'linux' },
    })).statusCode).toBe(404);
  });

  it('удаление пользователя без vault и запрет удаления владельца vault', async () => {
    const bobHeaders = await loginAs(w, 'bob', 'bob-password-1');
    const bobVault = await w.app.inject({
      method: 'POST',
      url: '/v1/vaults',
      headers: bobHeaders,
      payload: { name: 'Bob Private Vault', e2ee: false },
    });
    expect(bobVault.statusCode).toBe(201);

    // Пока у bob есть собственный vault — удалить нельзя (409)
    expect((await w.app.inject({ method: 'DELETE', url: `/v1/users/${bobId}`, headers: w.session })).statusCode).toBe(409);

    // Удаляем vault bob -> теперь можно удалить bob
    expect((await w.app.inject({ method: 'DELETE', url: `/v1/vaults/${bobVault.json().id as string}`, headers: bobHeaders, payload: { name: 'Bob Private Vault' } })).statusCode).toBe(200);
    expect((await w.app.inject({ method: 'DELETE', url: `/v1/users/${bobId}`, headers: w.session })).statusCode).toBe(204);
  });
});
