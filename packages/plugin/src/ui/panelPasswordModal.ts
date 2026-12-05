import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '@sync-cmd/protocol';
import { Modal, Notice, Setting, requestUrl, type App } from 'obsidian';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { enhancePasswordInput } from './passwordToggle.js';

const MIN_PANEL_PASSWORD = 8;

/**
 * Смена пароля веб-панели из плагина. Нужен текущий пароль: device-токен устройства права на панель
 * не даёт (иначе украденный телефон открывал бы всё хранилище). Сервер закрывает все сессии панели.
 */
export class PanelPasswordModal extends Modal {
  private current = '';
  private next = '';
  private next2 = '';
  private busy = false;
  private errEl: HTMLElement | null = null;
  private submitBtnEl: HTMLButtonElement | null = null;

  constructor(app: App, private readonly serverUrl: string, private readonly locale?: PluginLocale) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    const loc = this.locale;
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(pt(loc, 'ppw.title'));
    contentEl.createEl('p', { text: `${this.serverUrl} · ${pt(loc, 'ppw.intro')}`, cls: 'synccmd-muted' });

    const field = (name: string, desc: string | undefined, set: (v: string) => void) => {
      const s = new Setting(contentEl).setName(name);
      if (desc) s.setDesc(desc);
      s.addText((t) => {
        enhancePasswordInput(t.inputEl, loc);
        t.onChange((v) => {
          set(v);
          this.setError('');
        });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.submit(); });
      });
    };

    field(pt(loc, 'ppw.current.name'), undefined, (v) => { this.current = v; });
    field(pt(loc, 'ppw.next.name'), pt(loc, 'ppw.next.desc', { min: MIN_PANEL_PASSWORD }), (v) => { this.next = v; });
    field(pt(loc, 'ppw.repeat.name'), undefined, (v) => { this.next2 = v; });

    this.errEl = contentEl.createDiv({ cls: 'synccmd-inline-error' });

    new Setting(contentEl)
      .addButton((b) => b.setButtonText(pt(loc, 'ppw.btnCancel')).onClick(() => this.close()))
      .addButton((b) => {
        this.submitBtnEl = b.buttonEl;
        b.setButtonText(pt(loc, 'ppw.btnSave')).setCta().onClick(() => void this.submit());
      });
  }

  private setError(text: string): void {
    if (this.errEl) this.errEl.setText(text);
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    if (this.submitBtnEl) {
      this.submitBtnEl.disabled = busy;
      this.submitBtnEl.setText(pt(this.locale, busy ? 'ppw.btnSaving' : 'ppw.btnSave'));
    }
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const loc = this.locale;
    if (!this.current) {
      this.setError(pt(loc, 'ppw.errWrongCurrent'));
      return;
    }
    if (this.next.length < MIN_PANEL_PASSWORD) {
      this.setError(pt(loc, 'ppw.errTooShort', { min: MIN_PANEL_PASSWORD }));
      return;
    }
    if (this.next !== this.next2) {
      this.setError(pt(loc, 'ppw.errMismatch'));
      return;
    }

    this.setError('');
    this.setBusy(true);
    try {
      const url = new URL('/v1/auth/password', this.serverUrl).toString();
      const res = await requestUrl({
        url,
        method: 'POST',
        throw: false,
        headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'admin', current: this.current, next: this.next }),
      });
      if (res.status === 204) {
        new Notice(pt(loc, 'ppw.saved'));
        this.close();
        return;
      }
      if (res.status === 401) {
        this.setError(pt(loc, 'ppw.errWrongCurrent'));
        return;
      }
      if (res.status === 429) {
        this.setError(resolvePluginLocale(loc) === 'en' ? 'Too many attempts — wait a minute.' : 'Слишком много попыток — подождите минуту.');
        return;
      }
      this.setError(pt(loc, 'ppw.errSave', { err: String(res.status) }));
    } catch (e) {
      this.setError(pt(loc, 'ppw.errSave', { err: (e as Error).message }));
    } finally {
      this.setBusy(false);
    }
  }
}
