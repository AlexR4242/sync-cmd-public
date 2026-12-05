import { pt, type PluginLocale } from '../i18n.js';

/** Оборачивает поле пароля в flex-строку с доступной кнопкой показа/скрытия текста. */
export function enhancePasswordInput(inputEl: HTMLInputElement, locale?: PluginLocale): void {
  const parent = inputEl.parentElement;
  if (!parent) return;

  const row = document.createElement('div');
  row.className = 'synccmd-pw-row';
  parent.insertBefore(row, inputEl);
  row.appendChild(inputEl);

  inputEl.type = 'password';
  const toggleBtn = row.createEl('button', {
    text: pt(locale, 'e2ee.show'),
    attr: { type: 'button', 'aria-pressed': 'false' },
  });
  toggleBtn.addEventListener('click', () => {
    const visible = inputEl.type === 'text';
    inputEl.type = visible ? 'password' : 'text';
    toggleBtn.setText(pt(locale, visible ? 'e2ee.show' : 'e2ee.hide'));
    toggleBtn.setAttribute('aria-pressed', visible ? 'false' : 'true');
  });
}
