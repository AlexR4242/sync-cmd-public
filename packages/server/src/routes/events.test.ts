import { WS_SUBPROTOCOL, type ServerEvent } from '@sync-cmd/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { EventHub } from '../hub.js';
import { testWorld, type TestWorld } from '../testing/helpers.js';

function nextMessage(ws: WebSocket): Promise<ServerEvent> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()) as ServerEvent)));
}

describe('EventHub', () => {
  it('waitFor возвращается сразу, если уже есть новое', async () => {
    const hub = new EventHub();
    hub.setHead('v', 5);
    expect(await hub.waitFor('v', 3, 1000)).toBe(5);
  });
  it('waitFor просыпается по notify', async () => {
    const hub = new EventHub();
    const p = hub.waitFor('v', 0, 5000);
    hub.notify('v', 2);
    expect(await p).toBe(2);
  });
  it('waitFor по таймауту отдаёт текущий head', async () => {
    const hub = new EventHub();
    hub.setHead('v', 1);
    expect(await hub.waitFor('v', 1, 20)).toBe(1);
  });
});

describe('WS /events и long-poll', () => {
  let w: TestWorld;
  let url: string;
  let tokenA: string;
  let headersA: Record<string, string>;

  beforeAll(async () => {
    w = await testWorld();
    const d = await w.pairDevice('pc');
    tokenA = d.token;
    headersA = d.headers;
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = w.app.server.address() as { port: number };
    url = `ws://127.0.0.1:${addr.port}/v1/vaults/${w.vaultId}/events`;
  });
  afterAll(() => w.close());

  it('после auth приходит текущий headSeq, после notify — новый', async () => {
    const ws = new WebSocket(url, { headers: { 'x-protocol-version': '1' } });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', token: tokenA }));
    expect(await nextMessage(ws)).toEqual({ type: 'changed', headSeq: 0 });
    const p = nextMessage(ws);
    w.hub.notify(w.vaultId, 7);
    expect(await p).toEqual({ type: 'changed', headSeq: 7 });
    ws.close();
  });

  // Браузерный WebSocket не умеет свои заголовки: версия протокола едет субпротоколом.
  it('версия протокола принимается субпротоколом (браузерный WebSocket без заголовков)', async () => {
    const ws = new WebSocket(url, [WS_SUBPROTOCOL]);
    await new Promise((r) => ws.once('open', r));
    expect(ws.protocol).toBe(WS_SUBPROTOCOL);
    ws.send(JSON.stringify({ type: 'auth', token: tokenA }));
    expect(await nextMessage(ws)).toMatchObject({ type: 'changed' });
    ws.close();
  });

  it('без версии протокола upgrade отклоняется', async () => {
    const ws = new WebSocket(url);
    const err = await new Promise<Error>((r) => ws.once('error', r));
    expect(err.message).toMatch(/426/);
  });

  it('неверный токен → закрытие 4401', async () => {
    const ws = new WebSocket(url, { headers: { 'x-protocol-version': '1' } });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', token: 'bad' }));
    const code = await new Promise<number>((r) => ws.once('close', (c) => r(c)));
    expect(code).toBe(4401);
  });

  it('чужой vault не получает уведомлений', async () => {
    const ws = new WebSocket(url, { headers: { 'x-protocol-version': '1' } });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', token: tokenA }));
    await nextMessage(ws);
    let got = false;
    ws.on('message', () => { got = true; });
    w.hub.notify('other-vault', 99);
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toBe(false);
    ws.close();
  });

  // --- живое редактирование ------------------------------------------------------------

  async function liveClient(token: string, vaultId = w.vaultId): Promise<{ ws: WebSocket; next: () => Promise<ServerEvent>; got: ServerEvent[] }> {
    const ws = new WebSocket(url.replace(w.vaultId, vaultId), [WS_SUBPROTOCOL]);
    await new Promise((r) => ws.once('open', r));
    const got: ServerEvent[] = [];
    const waiters: ((e: ServerEvent) => void)[] = [];
    ws.on('message', (d) => { const e = JSON.parse(d.toString()) as ServerEvent; if (e.type === 'ping') return; got.push(e); waiters.shift()?.(e); });
    const next = () => (got.length ? Promise.resolve(got.shift()!) : new Promise<ServerEvent>((r) => waiters.push((e) => { got.shift(); r(e); })));
    ws.send(JSON.stringify({ type: 'auth', token }));
    expect((await next()).type).toBe('changed');
    return { ws, next, got };
  }

  it('live: join → peers, update ретранслируется, обрыв → left; чужой vault не видит комнату', async () => {
    const b = await w.pairDevice('phone', 'android');
    const A = await liveClient(tokenA);
    const B = await liveClient(b.token);
    A.ws.send(JSON.stringify({ type: 'live:join', path: 'n.md' }));
    expect(await A.next()).toEqual({ type: 'live:peers', path: 'n.md', peers: [], updates: [], init: true });
    A.ws.send(JSON.stringify({ type: 'live:update', path: 'n.md', data: 'AQ==' }));
    B.ws.send(JSON.stringify({ type: 'live:join', path: 'n.md' }));
    expect(await B.next()).toMatchObject({ type: 'live:peers', path: 'n.md', peers: [{ name: 'pc' }], updates: ['AQ=='] });
    expect(await A.next()).toMatchObject({ type: 'live:joined', path: 'n.md', peer: { name: 'phone' } });
    B.ws.send(JSON.stringify({ type: 'live:update', path: 'n.md', data: 'Ag==' }));
    expect(await A.next()).toMatchObject({ type: 'live:update', path: 'n.md', from: b.deviceId, data: 'Ag==' });
    B.ws.send(JSON.stringify({ type: 'live:awareness', path: 'n.md', data: 'not base64!!' })); // не по схеме — игнор
    B.ws.send(JSON.stringify({ type: 'live:awareness', path: 'n.md', data: 'Aw==' }));
    expect(await A.next()).toMatchObject({ type: 'live:awareness', from: b.deviceId, data: 'Aw==' });
    // Другой vault с тем же путём — отдельная комната.
    const other = await w.createVault('Другой');
    const C = await liveClient(other.token, other.vaultId);
    C.ws.send(JSON.stringify({ type: 'live:join', path: 'n.md' }));
    expect(await C.next()).toEqual({ type: 'live:peers', path: 'n.md', peers: [], updates: [], init: true });
    C.ws.close();
    B.ws.close();
    expect(await A.next()).toEqual({ type: 'live:left', path: 'n.md', id: b.deviceId });
    A.ws.close();
  });

  it('long-poll: сразу при head > since, иначе ждёт notify', async () => {
    w.hub.setHead(w.vaultId, 7);
    const immediate = await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/events/poll?since=3&wait=5`, headers: headersA });
    expect(immediate.json()).toEqual({ headSeq: 7 });
    const waiting = w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/events/poll?since=7&wait=5`, headers: headersA });
    setTimeout(() => w.hub.notify(w.vaultId, 8), 30);
    expect((await waiting).json()).toEqual({ headSeq: 8 });
  });

  it('long-poll: таймаут отдаёт текущий head', async () => {
    const r = await w.app.inject({ method: 'GET', url: `/v1/vaults/${w.vaultId}/events/poll?since=8&wait=0.05`, headers: headersA });
    expect(r.json()).toEqual({ headSeq: 8 });
  });
});
