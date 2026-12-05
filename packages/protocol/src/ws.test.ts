import { describe, expect, it } from 'vitest';
import { LIVE_MAX_MESSAGE, LiveClientEventSchema, LiveServerEventSchema } from './ws.js';

describe('live:* — сообщения живого редактирования', () => {
  it('клиентские: join/leave без данных, update/awareness/state с base64', () => {
    expect(LiveClientEventSchema.parse({ type: 'live:join', path: 'a.md' })).toEqual({ type: 'live:join', path: 'a.md' });
    expect(LiveClientEventSchema.parse({ type: 'live:leave', path: 'a.md' }).type).toBe('live:leave');
    for (const type of ['live:update', 'live:awareness', 'live:state'] as const) {
      expect(LiveClientEventSchema.parse({ type, path: 'a.md', data: 'AQID' })).toEqual({ type, path: 'a.md', data: 'AQID' });
      expect(() => LiveClientEventSchema.parse({ type, path: 'a.md' })).toThrow();
      expect(() => LiveClientEventSchema.parse({ type, path: 'a.md', data: 'не base64!' })).toThrow();
    }
    expect(() => LiveClientEventSchema.parse({ type: 'live:join', path: '' })).toThrow();
    expect(() => LiveClientEventSchema.parse({ type: 'live:update', path: 'a.md', data: 'A'.repeat(LIVE_MAX_MESSAGE + 4) })).toThrow();
    expect(() => LiveClientEventSchema.parse({ type: 'auth', token: 'x' })).toThrow();
  });

  it('серверные: peers с журналом, joined/left, update/awareness с отправителем, compact', () => {
    expect(LiveServerEventSchema.parse({ type: 'live:peers', path: 'a.md', peers: [{ id: 'd1', name: 'PC' }], updates: ['AQ=='], init: false })).toMatchObject({ peers: [{ id: 'd1' }], init: false });
    expect(() => LiveServerEventSchema.parse({ type: 'live:peers', path: 'a.md', peers: [], updates: [] })).toThrow(); // init обязателен
    expect(LiveServerEventSchema.parse({ type: 'live:init', path: 'a.md' }).type).toBe('live:init');
    expect(LiveServerEventSchema.parse({ type: 'live:joined', path: 'a.md', peer: { id: 'd2', name: 'Phone' } }).type).toBe('live:joined');
    expect(LiveServerEventSchema.parse({ type: 'live:left', path: 'a.md', id: 'd2' }).type).toBe('live:left');
    expect(LiveServerEventSchema.parse({ type: 'live:update', path: 'a.md', from: 'd1', data: 'AQ==' }).type).toBe('live:update');
    expect(LiveServerEventSchema.parse({ type: 'live:awareness', path: 'a.md', from: 'd1', data: 'AQ==' }).type).toBe('live:awareness');
    expect(LiveServerEventSchema.parse({ type: 'live:compact', path: 'a.md' }).type).toBe('live:compact');
    expect(() => LiveServerEventSchema.parse({ type: 'live:update', path: 'a.md', data: 'AQ==' })).toThrow();
  });
});
