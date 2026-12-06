import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api.js';
import { isUnconfigured, setupApi } from './setupApi.js';

function stubStorage(): void {
  const map = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('setupApi: обработка ошибок связи и прокси', () => {
  it('сбой сети переводится на русский вместо Failed to fetch', async () => {
    stubStorage();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(setupApi.status()).rejects.toThrow('Нет связи с сервером');
  });

  it('голый HTTP/2 502 без statusText и с HTML-телом даёт понятную ошибку, а не SyntaxError', async () => {
    stubStorage();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('<html>Bad Gateway</html>', { status: 502, statusText: '' })));
    await expect(setupApi.certificate()).rejects.toMatchObject({ status: 502, message: 'Ошибка сервера (502)' });
    await expect(setupApi.certificate()).rejects.toBeInstanceOf(ApiError);
  });

  it('JSON-ошибка сервера передаётся как есть', async () => {
    stubStorage();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'setup token required' }), { status: 401 })));
    await expect(setupApi.certificate()).rejects.toMatchObject({ status: 401, message: 'setup token required' });
  });

  it('isUnconfigured использует /healthz без вызова /v1/setup/status, если поле configured есть', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, version: '0.9.1', configured: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(isUnconfigured()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/healthz');

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, version: '0.9.1', configured: false }), { status: 200 }));
    await expect(isUnconfigured()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('isUnconfigured откатывается на /v1/setup/status, если старый сервер не отдаёт configured в /healthz', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, version: '0.9.0' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ configured: false }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(isUnconfigured()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/v1/setup/status');
  });
});
