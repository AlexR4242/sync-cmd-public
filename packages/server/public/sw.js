const CACHE = 'sync-cmd-shell-v4';
const SHELL = ['/', '/panel/app.css', '/panel/app.js', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Никогда не перехватываем и не кешируем API, MCP, pairing (/connect) или URL с параметрами (например ?setup=).
  if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/mcp') || url.pathname.startsWith('/connect')) return;
  if (!SHELL.includes(url.pathname) || url.search) return;

  event.respondWith(
    fetch(req.url, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          void caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached ?? Response.error())),
  );
});
