import { PairResSchema, PROTOCOL_HEADER, PROTOCOL_VERSION, type PairRes } from '@sync-cmd/protocol';
import { Modal, Notice, Platform, Setting, requestUrl, type App } from 'obsidian';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { isValidPairCode, normalizePairCode, normalizeServerInput, parsePairingInput } from '../pairLink.js';

export interface PairingDefaults {
  serverUrl: string;
  deviceName: string;
  /** код из ссылки obsidian://sync-cmd */
  code?: string;
  /** окно открыто ссылкой — показать, куда удут заметки (спека публичного релиза 4.4) */
  fromLink?: boolean;
}

/** Подключение: адрес сервера + одноразовый код из веб-панели → device-токен. */
export class PairingModal extends Modal {
  private serverUrl: string;
  private code: string;
  private deviceName: string;
  private readonly fromLink: boolean;
  private busy = false;

  private serverInputEl: HTMLInputElement | null = null;
  private codeInputEl: HTMLInputElement | null = null;
  private warningEl: HTMLElement | null = null;
  private statusMsgEl: HTMLElement | null = null;
  private submitBtnEl: HTMLButtonElement | null = null;

  constructor(
    app: App,
    defaults: PairingDefaults,
    private readonly onPaired: (res: PairRes, serverUrl: string, deviceName: string) => Promise<void>,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
    this.serverUrl = defaults.serverUrl;
    this.deviceName = defaults.deviceName;
    this.code = defaults.code ? normalizePairCode(defaults.code) : '';
    this.fromLink = defaults.fromLink ?? false;
  }

  override onOpen(): void {
    const { contentEl } = this;
    const loc = this.locale;
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(pt(loc, 'pair.title'));

    if (this.fromLink) {
      const box = contentEl.createDiv({ cls: 'synccmd-callout is-warn' });
      this.warningEl = box.createSpan({ cls: 'synccmd-callout-text', text: this.warningText(this.serverUrl) });
    } else {
      contentEl.createEl('p', { text: pt(loc, 'pair.subtitle'), cls: 'synccmd-muted' });
    }

    const applySmartPaste = (raw: string): boolean => {
      const link = parsePairingInput(raw);
      if (!link) return false;
      this.serverUrl = link.server;
      this.code = link.code;
      if (this.serverInputEl) this.serverInputEl.value = link.server;
      if (this.codeInputEl) this.codeInputEl.value = link.code;
      if (this.warningEl) this.warningEl.setText(this.warningText(this.serverUrl));
      this.setInlineMessage(pt(loc, 'pair.pastedHint'), 'ok');
      return true;
    };

    new Setting(contentEl)
      .setName(pt(loc, 'pair.server.name'))
      .setDesc(pt(loc, 'pair.server.desc'))
      .addText((t) => {
        this.serverInputEl = t.inputEl;
        t.setPlaceholder(pt(loc, 'pair.server.ph'))
          .setValue(this.serverUrl)
          .onChange((v) => {
            if (applySmartPaste(v)) return;
            this.serverUrl = v.trim();
            if (this.warningEl) this.warningEl.setText(this.warningText(this.serverUrl));
            this.clearInlineMessage();
          });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.pair(); });
      });

    new Setting(contentEl)
      .setName(pt(loc, 'pair.code.name'))
      .setDesc(pt(loc, 'pair.code.desc'))
      .addText((t) => {
        this.codeInputEl = t.inputEl;
        t.setPlaceholder(pt(loc, 'pair.code.ph'))
          .setValue(this.code)
          .onChange((v) => {
            if (applySmartPaste(v)) return;
            this.code = normalizePairCode(v);
            if (t.inputEl.value !== this.code) t.inputEl.value = this.code;
            this.clearInlineMessage();
          });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.pair(); });
      });

    new Setting(contentEl)
      .setName(pt(loc, 'pair.device.name'))
      .setDesc(pt(loc, 'pair.device.desc'))
      .addText((t) => {
        t.setValue(this.deviceName).onChange((v) => {
          this.deviceName = v.trim();
          this.clearInlineMessage();
        });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.pair(); });
      });

    this.statusMsgEl = contentEl.createDiv();

    new Setting(contentEl)
      .addButton((b) => b.setButtonText(pt(loc, 'pair.btnCancel')).onClick(() => this.close()))
      .addButton((b) => {
        this.submitBtnEl = b.buttonEl;
        b.setButtonText(pt(loc, 'pair.btnConnect')).setCta().onClick(() => void this.pair());
      });
  }

  private warningText(url: string): string {
    if (resolvePluginLocale(this.locale) === 'en') {
      return `Notes in this vault will be uploaded to ${url || 'the server below'}. Continue only if this is your server.`;
    }
    return `Заметки этого хранилища будут отправлены на сервер ${url || 'указанный ниже'}. Подключайтесь, только если это ваш сервер.`;
  }

  private clearInlineMessage(): void {
    if (!this.statusMsgEl) return;
    this.statusMsgEl.className = '';
    this.statusMsgEl.setText('');
  }

  private setInlineMessage(text: string, kind: 'error' | 'ok'): void {
    if (!this.statusMsgEl) return;
    this.statusMsgEl.className = kind === 'ok' ? 'synccmd-inline-ok' : 'synccmd-inline-error';
    this.statusMsgEl.setText(text);
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    if (this.submitBtnEl) {
      this.submitBtnEl.disabled = busy;
      this.submitBtnEl.setText(pt(this.locale, busy ? 'pair.btnConnecting' : 'pair.btnConnect'));
    }
  }

  private async pair(): Promise<void> {
    if (this.busy) return;
    const loc = this.locale;
    const normServer = normalizeServerInput(this.serverUrl);
    if ('error' in normServer) {
      const key = normServer.error === 'empty'
        ? 'pair.errServerEmpty'
        : normServer.error === 'insecure-protocol'
          ? 'pair.errServerProto'
          : 'pair.errServerUrl';
      this.setInlineMessage(pt(loc, key), 'error');
      return;
    }
    this.serverUrl = normServer.server;
    if (this.serverInputEl) this.serverInputEl.value = normServer.server;

    const cleanCode = normalizePairCode(this.code);
    this.code = cleanCode;
    if (this.codeInputEl) this.codeInputEl.value = cleanCode;
    if (!isValidPairCode(cleanCode)) {
      this.setInlineMessage(pt(loc, 'pair.errCode'), 'error');
      return;
    }
    if (!this.deviceName.trim()) {
      this.deviceName = platformName();
    }

    const endpoint = new URL('/v1/pair', normServer.server).toString();
    const platform = platformName();
    this.clearInlineMessage();
    this.setBusy(true);
    try {
      const res = await requestUrl({
        url: endpoint,
        method: 'POST',
        throw: false,
        headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
        body: JSON.stringify({ code: cleanCode, deviceName: this.deviceName, platform }),
      });
      if (res.status !== 201) {
        const isEn = resolvePluginLocale(loc) === 'en';
        const msg = res.status === 410
          ? (isEn ? 'code expired or already used' : 'код просрочен или уже использован')
          : res.status === 404
            ? (isEn ? 'unknown code' : 'неизвестный код')
            : `${res.status}${res.text ? ` (${res.text.slice(0, 80)})` : ''}`;
        this.setInlineMessage(pt(loc, 'pair.errRejected', { err: msg }), 'error');
        return;
      }
      const parsed = PairResSchema.parse(res.json);
      await this.onPaired(parsed, normServer.server, this.deviceName);
      new Notice(pt(loc, 'notice.pairedSuccess'));
      this.close();
    } catch (e) {
      const err = (e as Error).message || pt(loc, 'pair.errUnknown');
      this.setInlineMessage(pt(loc, 'pair.errRejected', { err }), 'error');
    } finally {
      this.setBusy(false);
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export function platformName(): 'windows' | 'macos' | 'linux' | 'android' | 'ios' {
  if (Platform.isAndroidApp) return 'android';
  if (Platform.isIosApp) return 'ios';
  if (Platform.isMacOS) return 'macos';
  if (Platform.isWin) return 'windows';
  return 'linux';
}
