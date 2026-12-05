import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api.js';
import { setupApi } from './setupApi.js';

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
});
