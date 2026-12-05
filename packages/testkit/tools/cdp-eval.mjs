// Выполнить выражение в Obsidian на Android-эмуляторе через отладочный сокет WebView (только для проверок).
//   adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>
//   node packages/testkit/tools/cdp-eval.mjs "app.vault.getConfig('cssTheme')"
import WebSocket from 'ws';

const expr = process.argv[2];
if (!expr) { console.error('использование: cdp-eval.mjs "<выражение>"'); process.exit(2); }
const port = process.env.CDP_PORT ?? '9222';
const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = pages.find((p) => p.type === 'page') ?? pages[0];
if (!page) { console.error('нет страницы для отладки'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `(async () => JSON.stringify(await (${expr})))()`, awaitPromise: true, returnByValue: true } }));
ws.on('message', (raw) => {
  const msg = JSON.parse(String(raw));
  if (msg.id !== 1) return;
  const r = msg.result;
  if (r?.exceptionDetails) console.error('ошибка:', r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  else console.log(r?.result?.value ?? '(пусто)');
  ws.close();
});
