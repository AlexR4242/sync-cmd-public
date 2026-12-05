import { deriveVaultKeys, verifyKeyCheck, webCrypto, type KdfParams, type VaultKeys } from '@sync-cmd/engine';
import type { VaultInfo } from '@sync-cmd/protocol';
import { Modal, Setting, type App } from 'obsidian';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { enhancePasswordInput } from './passwordToggle.js';

/** Парольная фраза E2EE-vault: проверяется по key_check, на сервер не уходит. */
export class PassphraseModal extends Modal {
  private phrase = '';
  private resolved = false;
  private busy = false;
  private errEl: HTMLElement | null = null;
  private submitBtnEl: HTMLButtonElement | null = null;

  constructor(
    app: App,
    private readonly vault: VaultInfo,
    private readonly onDone: (keys: VaultKeys | null) => void,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    const loc = this.locale;
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(`${pt(loc, 'e2ee.title')} — ${this.vault.name}`);
    contentEl.createEl('p', { text: pt(loc, 'e2ee.intro'), cls: 'synccmd-muted' });

    const warn = contentEl.createDiv({ cls: 'synccmd-callout is-warn' });
    warn.createSpan({ cls: 'synccmd-callout-text', text: pt(loc, 'e2ee.warning') });

    new Setting(contentEl)
      .setName(pt(loc, 'e2ee.inputLabel'))
      .addText((t) => {
        enhancePasswordInput(t.inputEl, loc);
        t.onChange((v) => {
          this.phrase = v;
          this.setError('');
        });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.submit(); });
      });

    this.errEl = contentEl.createDiv({ cls: 'synccmd-inline-error' });

    new Setting(contentEl)
      .addButton((b) => b.setButtonText(pt(loc, 'e2ee.btnCancel')).onClick(() => this.close()))
      .addButton((b) => {
        this.submitBtnEl = b.buttonEl;
        b.setButtonText(pt(loc, 'e2ee.btnOk')).setCta().onClick(() => void this.submit());
      });
  }

  private setError(text: string): void {
    if (this.errEl) this.errEl.setText(text);
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    if (this.submitBtnEl) {
      this.submitBtnEl.disabled = busy;
      const busyLabel = resolvePluginLocale(this.locale) === 'en' ? 'Deriving key…' : 'Вычисляю ключ…';
      this.submitBtnEl.setText(busy ? busyLabel : pt(this.locale, 'e2ee.btnOk'));
    }
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const isEn = resolvePluginLocale(this.locale) === 'en';
    if (!this.phrase) {
      this.setError(isEn ? 'Enter the passphrase.' : 'Введите парольную фразу.');
      return;
    }
    if (!this.vault.kdfSalt || !this.vault.kdfParams || !this.vault.keyCheck) {
      this.setError(isEn ? 'Encryption parameters missing on server.' : 'У vault нет параметров шифрования на сервере.');
      return;
    }
    this.setError('');
    this.setBusy(true);
    try {
      const keys = await deriveVaultKeys(webCrypto, this.phrase, this.vault.kdfSalt, this.vault.kdfParams as unknown as KdfParams);
      if (!(await verifyKeyCheck(webCrypto, keys, this.vault.keyCheck))) {
        this.setError(isEn ? 'Incorrect passphrase.' : 'Неверная парольная фраза.');
        return;
      }
      this.resolved = true;
      this.onDone(keys);
      this.close();
    } catch (e) {
      this.setError((e as Error).message);
    } finally {
      this.setBusy(false);
    }
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) this.onDone(null);
  }
}
