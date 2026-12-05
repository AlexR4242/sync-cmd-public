/**
 * Минимальный прогрессивный скрипт для сайта публикации (CSP разрешает его как external self-скрипт):
 * переключатель темы (auto/light/dark в localStorage) и кнопка копирования в блоках кода.
 */
export const SITE_JS = `(() => {
  const root = document.documentElement;
  const key = 'pub-theme';
  const apply = (mode) => {
    if (mode === 'light' || mode === 'dark') root.setAttribute('data-theme', mode);
    else root.removeAttribute('data-theme');
    const btn = document.querySelector('.pub-theme-btn');
    if (btn) btn.textContent = mode === 'dark' ? 'Тема: тёмная' : mode === 'light' ? 'Тема: светлая' : 'Тема: авто';
  };
  let saved = null;
  try { saved = localStorage.getItem(key); } catch {}
  apply(saved);
  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.querySelector('.pub-theme-btn');
    if (btn) {
      apply(saved);
      btn.addEventListener('click', () => {
        const order = [null, 'dark', 'light'];
        const next = order[(order.indexOf(saved) + 1) % order.length];
        saved = next;
        try {
          if (next) localStorage.setItem(key, next);
          else localStorage.removeItem(key);
        } catch {}
        apply(next);
      });
    }
    for (const pre of document.querySelectorAll('.markdown pre')) {
      const code = pre.querySelector('code');
      if (!code || !navigator.clipboard) continue;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'pub-copy-btn';
      copy.textContent = 'Копировать';
      copy.addEventListener('click', () => {
        navigator.clipboard.writeText(code.textContent || '').then(() => {
          copy.textContent = 'Скопировано';
          setTimeout(() => { copy.textContent = 'Копировать'; }, 1500);
        }).catch(() => {});
      });
      pre.appendChild(copy);
    }
  });
})();
`;
