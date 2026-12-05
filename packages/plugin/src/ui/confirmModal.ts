import { Modal, Setting, type App } from 'obsidian';
import { pt, type PluginLocale } from '../i18n.js';

export interface ConfirmOptions {
  cancel?: string;
  danger?: boolean;
  locale?: PluginLocale;
}

/** Подтверждение необратимого действия; закрытое окно — «нет». window.confirm на телефоне ненадёжен. */
export function confirmAction(app: App, title: string, text: string, ok: string, opts?: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => new ConfirmModal(app, title, text, ok, opts ?? {}, resolve).open());
}

class ConfirmModal extends Modal {
  private answered = false;

  constructor(
    app: App,
    private readonly title: string,
    private readonly text: string,
    private readonly ok: string,
    private readonly opts: ConfirmOptions,
    private readonly done: (yes: boolean) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(this.title);
    this.contentEl.createEl('p', { text: this.text, cls: 'synccmd-muted' });
    const cancelText = this.opts.cancel ?? pt(this.opts.locale ?? 'ru', 'confirm.cancel');
    let cancelBtnEl: HTMLButtonElement | undefined;
    new Setting(this.contentEl)
      .addButton((b) => {
        b.setButtonText(cancelText).onClick(() => this.answer(false));
        cancelBtnEl = b.buttonEl;
      })
      .addButton((b) => {
        b.setButtonText(this.ok);
        if (this.opts.danger !== false) b.setWarning();
        b.onClick(() => this.answer(true));
      });
    // Safe default: focus Cancel so accidental Enter does not confirm a destructive action.
    cancelBtnEl?.focus();
  }

  private answer(yes: boolean): void {
    this.answered = true;
    this.done(yes);
    this.close();
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.answered) this.done(false);
  }
}
