// Страница подключения по QR (спека публичного релиза 4.4): код — после «#», адрес — этот сервер.
// Страница отдаётся как есть, без сборки, поэтому ссылка собрана здесь; формат — как obsidianPairLink в @sync-cmd/protocol.
const $ = (id) => document.getElementById(id);

let currentCode = '';
const server = location.origin;

function parseCode() {
  try {
    return decodeURIComponent(location.hash.slice(1)).toUpperCase().replace(/[^A-Z0-9]/g, '');
  } catch {
    return '';
  }
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* попробуем запасной способ */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

function bindCopy(button, label, getText) {
  let reset = null;
  button.addEventListener('click', async () => {
    const note = $('copy-note');
    if (await copyText(getText())) {
      note.classList.add('hidden');
      button.textContent = 'Скопировано';
      if (reset) clearTimeout(reset);
      reset = setTimeout(() => { button.textContent = label; }, 2000);
    } else {
      note.textContent = 'Не удалось скопировать — выделите и скопируйте значение выше.';
      note.classList.remove('hidden');
    }
  });
}

function render() {
  currentCode = parseCode();
  const hasCode = currentCode.length > 0;
  $('with-code').classList.toggle('hidden', !hasCode);
  $('no-code').classList.toggle('hidden', hasCode);
  $('copy-note').classList.add('hidden');
  if (!hasCode) return;
  $('server').textContent = server;
  $('code').textContent = currentCode;
  $('open').href = `obsidian://sync-cmd?server=${encodeURIComponent(server)}&code=${encodeURIComponent(currentCode)}`;
}

bindCopy($('copy-server'), 'Скопировать адрес', () => server);
bindCopy($('copy-code'), 'Скопировать код', () => currentCode);
window.addEventListener('hashchange', render);
render();
