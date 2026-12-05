// Прокси «напрямую» для Android-эмулятора (запуск: emulator … -http-proxy http://127.0.0.1:18080):
// без него эмулятор берёт системный прокси хоста, и WebSocket из WebView не проходит.
// Умеет и туннели (CONNECT: https, WebSocket), и обычные HTTP-запросы с полным адресом.
// 10.0.2.2 — адрес хоста изнутри эмулятора; прокси живёт на хосте, поэтому переписываем его в 127.0.0.1.
import http from 'node:http';
import net from 'node:net';

const mapHost = (h) => (h === '10.0.2.2' ? '127.0.0.1' : h);

const srv = http.createServer((req, res) => {
  let target;
  try { target = new URL(req.url); } catch { res.writeHead(400); res.end(); return; }
  const up = http.request(
    { host: mapHost(target.hostname), port: Number(target.port) || 80, method: req.method, path: target.pathname + target.search, headers: req.headers },
    (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); },
  );
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(up);
});

srv.on('connect', (req, sock, head) => {
  const i = req.url.lastIndexOf(':');
  const host = mapHost(req.url.slice(0, i));
  const port = Number(req.url.slice(i + 1)) || 443;
  const up = net.connect(port, host, () => {
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head?.length) up.write(head);
    up.pipe(sock); sock.pipe(up);
  });
  up.on('error', () => sock.destroy());
  sock.on('error', () => up.destroy());
});

srv.listen(18080, '127.0.0.1', () => console.log('direct proxy on 127.0.0.1:18080'));
