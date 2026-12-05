import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RestClient } from '@sync-cmd/engine';
import { WsEvents } from '../src/adapters/transport.js';

/** Поддельный WebSocket: тест сам решает, когда «открылся» и что «пришло». */
class FakeWs {
  static instances: FakeWs[] = [];
  readonly OPEN = 1;
  readyState = 0;
  closed = false;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string, public protocols?: string[]) { FakeWs.instances.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.closed = true; this.readyState = 3; setTimeout(() => this.onclose?.(), 0); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(e: unknown) { this.onmessage?.({ data: JSON.stringify(e) }); }
}

const rest: RestClient = { request: vi.fn(async () => ({ status: 500, json: () => null, bytes: () => new Uint8Array() })) };
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('WsEvents: живость соединения при смене сети', () => {
  let networkChange: (() => void) | null = null;
  let events: WsEvents;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWs.instances = [];
    events = new WsEvents('https://s.example', 'v1', () => 'tok', rest, log, {
      makeSocket: (url, protocols) => new FakeWs(url, protocols) as unknown as WebSocket,
      onNetworkChange: (cb) => { networkChange = cb; return () => { networkChange = null; }; },
    });
  });
  afterEach(() => { events.disconnect(); vi.useRealTimers(); });

  async function connected(): Promise<FakeWs> {
    events.connect(() => undefined, () => undefined);
    const ws = FakeWs.instances.at(-1)!;
    ws.open();
    ws.receive({ type: 'changed', headSeq: 1 });
    return ws;
  }

  it('молчание сервера дольше двух ping-интервалов → сокет закрывается и открывается заново', async () => {
    const ws = await connected();
    await vi.advanceTimersByTimeAsync(40_000);
    ws.receive({ type: 'ping' }); // сервер жив — таймер сдвигается
    await vi.advanceTimersByTimeAsync(40_000);
    expect(ws.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(40_000); // 80 с без единого сообщения
    expect(ws.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeWs.instances).toHaveLength(2); // реконнект
  });

  it('событие смены сети → немедленный реконнект, без ожидания таймаутов', async () => {
    const ws = await connected();
    networkChange!();
    await vi.advanceTimersByTimeAsync(10);
    expect(ws.closed).toBe(true);
    expect(FakeWs.instances).toHaveLength(2);
  });

  it('после disconnect смена сети ничего не открывает', async () => {
    await connected();
    events.disconnect();
    expect(networkChange).toBeNull();
    expect(FakeWs.instances).toHaveLength(1);
  });
});

describe('WsEvents: канал живого редактирования поверх того же сокета', () => {
  let events: WsEvents;
  beforeEach(() => { vi.useFakeTimers(); FakeWs.instances = []; events = new WsEvents('https://s.example', 'v1', () => 'tok', rest, log, { makeSocket: (u, p) => new FakeWs(u, p) as unknown as WebSocket, onNetworkChange: () => () => undefined }); });
  afterEach(() => { events.disconnect(); vi.useRealTimers(); });

  it('sendLive пишет в открытый сокет, liveAvailable истинно только при открытом WS', async () => {
    expect(events.liveAvailable()).toBe(false);
    events.connect(() => undefined, () => undefined);
    const ws = FakeWs.instances.at(-1)!;
    ws.open();
    ws.receive({ type: 'changed', headSeq: 1 });
    expect(events.liveAvailable()).toBe(true);
    events.sendLive({ type: 'live:join', path: 'n.md' });
    expect(ws.sent.at(-1)).toBe(JSON.stringify({ type: 'live:join', path: 'n.md' }));
    ws.close(); await vi.advanceTimersByTimeAsync(1);
    expect(events.liveAvailable()).toBe(false);
    expect(() => events.sendLive({ type: 'live:leave', path: 'n.md' })).not.toThrow();
  });

  it('входящие live:* уходят в onLive, а не в onEvent; onLiveState сообщает о (пере)открытии канала', async () => {
    const seen: string[] = [];
    const live: string[] = [];
    const states: string[] = [];
    events.onLive((m) => live.push(m.type));
    events.onLiveState((s) => states.push(s));
    events.connect((e) => seen.push(e.type), () => undefined);
    const ws = FakeWs.instances.at(-1)!;
    ws.open();
    ws.receive({ type: 'changed', headSeq: 1 });
    ws.receive({ type: 'live:peers', path: 'n.md', peers: [], updates: [], init: true });
    ws.receive({ type: 'live:update', path: 'n.md', from: 'x', data: 'AQ==' });
    expect(seen).toEqual(['changed']);
    expect(live).toEqual(['live:peers', 'live:update']);
    expect(states).toEqual(['open']);
    ws.close(); await vi.advanceTimersByTimeAsync(1);
    expect(states).toEqual(['open', 'closed']);
  });
});
