import { DEFAULT_KDF, deriveVaultKeys, makeKeyCheck, newSalt, webCrypto, type VaultKeys } from '@sync-cmd/engine';
import {
  LoginResSchema,
  PairResSchema,
  PairingResSchema,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  VaultInfoSchema,
  type PairRes,
  type VaultInfo,
} from '@sync-cmd/protocol';
import { Modal, Notice, Platform, Setting, requestUrl, type App } from 'obsidian';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { isValidPairCode, normalizePairCode, normalizeServerInput, parsePairingInput } from '../pairLink.js';
import { enhancePasswordInput } from './passwordToggle.js';

const MIN_E2EE_PASSPHRASE = 8;

export interface PairingDefaults {
  serverUrl: string;
  deviceName: string;
  /** код из ссылки obsidian://sync-cmd */
  code?: string;
  /** окно открыто ссылкой — показать, куда удут заметки (спека публичного релиза 4.4) */
  fromLink?: boolean;
}

/** Подключение: по одноразовому коду / ссылке ИЛИ прямым входом на сервер с выбором/созданием хранилища. */
export class PairingModal extends Modal {
  private mode: 'code' | 'login' = 'code';
  private loginStep: 'auth' | 'vaults' = 'auth';

  private serverUrl: string;
  private code: string;
  private deviceName: string;
  private readonly fromLink: boolean;
  private busy = false;
  private closed = false;

  // Вкладка входа на сервер (в памяти модалки; пароль и сессия стираются при завершении и закрытии)
  private username = 'admin';
  private password = '';
  private sessionToken: string | null = null;
  private vaults: VaultInfo[] = [];
  private newVaultName: string;
  private newVaultE2ee = false;
  private e2eePass1 = '';
  private e2eePass2 = '';

  private serverInputEl: HTMLInputElement | null = null;
  private codeInputEl: HTMLInputElement | null = null;
  private warningEl: HTMLElement | null = null;
  private statusMsgEl: HTMLElement | null = null;
  private submitBtnEl: HTMLButtonElement | null = null;

  constructor(
    app: App,
    defaults: PairingDefaults,
    private readonly onPaired: (res: PairRes, serverUrl: string, deviceName: string, preDerivedKeys?: VaultKeys) => Promise<void>,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
    this.serverUrl = defaults.serverUrl;
    this.deviceName = defaults.deviceName;
    this.code = defaults.code ? normalizePairCode(defaults.code) : '';
    this.fromLink = defaults.fromLink ?? false;
    this.newVaultName = app.vault.getName() || 'My Vault';
  }

  override onOpen(): void {
    this.closed = false;
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(pt(this.locale, 'pair.title'));
    this.render();
  }

  override onClose(): void {
    this.closed = true;
    this.password = '';
    this.e2eePass1 = '';
    this.e2eePass2 = '';
    void this.logoutTempSession();
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    const loc = this.locale;
    contentEl.empty();
    this.serverInputEl = null;
    this.codeInputEl = null;
    this.warningEl = null;
    this.statusMsgEl = null;
    this.submitBtnEl = null;

    if (!this.fromLink) {
      const tabs = contentEl.createDiv({ cls: 'synccmd-tabs' });
      for (const tab of [
        { id: 'code' as const, label: pt(loc, 'pair.tabCode') },
        { id: 'login' as const, label: pt(loc, 'pair.tabLogin') },
      ]) {
        const btn = tabs.createEl('button', {
          cls: `synccmd-pill-btn${this.mode === tab.id ? ' is-active' : ''}`,
          text: tab.label,
        });
        btn.disabled = this.busy;
        btn.addEventListener('click', () => {
          if (this.mode === tab.id) return;
          this.mode = tab.id;
          this.render();
        });
      }
    }

    if (this.mode === 'code') this.renderCodeMode(contentEl);
    else if (this.loginStep === 'auth') this.renderLoginAuth(contentEl);
    else this.renderVaultPicker(contentEl);
  }

  private renderCodeMode(contentEl: HTMLElement): void {
    const loc = this.locale;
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
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.pairByCode(); });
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
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.pairByCode(); });
      });

    new Setting(contentEl)
      .setName(pt(loc, 'pair.device.name'))
      .setDesc(pt(loc, 'pair.device.desc'))
      .addText((t) => {
        t.setValue(this.deviceName).onChange((v) => {
          this.deviceName = v.trim();
          this.clearInlineMessage();
        });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.pairByCode(); });
      });

    this.statusMsgEl = contentEl.createDiv();

    new Setting(contentEl)
      .addButton((b) => b.setButtonText(pt(loc, 'pair.btnCancel')).onClick(() => this.close()))
      .addButton((b) => {
        this.submitBtnEl = b.buttonEl;
        b.setButtonText(pt(loc, 'pair.btnConnect')).setCta().onClick(() => void this.pairByCode());
      });
  }

  private renderLoginAuth(contentEl: HTMLElement): void {
    const loc = this.locale;
    contentEl.createEl('p', { text: pt(loc, 'pair.loginSubtitle'), cls: 'synccmd-muted' });

    new Setting(contentEl)
      .setName(pt(loc, 'pair.server.name'))
      .setDesc(pt(loc, 'pair.server.desc'))
      .addText((t) => {
        this.serverInputEl = t.inputEl;
        t.setPlaceholder(pt(loc, 'pair.server.ph'))
          .setValue(this.serverUrl)
          .onChange((v) => {
            this.serverUrl = v.trim();
            this.clearInlineMessage();
          });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.doLogin(); });
      });

    new Setting(contentEl)
      .setName(pt(loc, 'pair.username.name'))
      .addText((t) => {
        t.setValue(this.username).onChange((v) => {
          this.username = v.trim();
          this.clearInlineMessage();
        });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.doLogin(); });
      });

    new Setting(contentEl)
      .setName(pt(loc, 'pair.password.name'))
      .addText((t) => {
        enhancePasswordInput(t.inputEl, loc);
        t.setPlaceholder(pt(loc, 'pair.password.ph'))
          .setValue(this.password)
          .onChange((v) => {
            this.password = v;
            this.clearInlineMessage();
          });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.doLogin(); });
      });

    new Setting(contentEl)
      .setName(pt(loc, 'pair.device.name'))
      .setDesc(pt(loc, 'pair.device.desc'))
      .addText((t) => {
        t.setValue(this.deviceName).onChange((v) => {
          this.deviceName = v.trim();
          this.clearInlineMessage();
        });
        t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') void this.doLogin(); });
      });

    this.statusMsgEl = contentEl.createDiv();

    new Setting(contentEl)
      .addButton((b) => b.setButtonText(pt(loc, 'pair.btnCancel')).onClick(() => this.close()))
      .addButton((b) => {
        this.submitBtnEl = b.buttonEl;
        b.setButtonText(pt(loc, 'pair.btnLogin')).setCta().onClick(() => void this.doLogin());
      });
  }

  private renderVaultPicker(contentEl: HTMLElement): void {
    const loc = this.locale;

    const head = contentEl.createDiv({ cls: 'synccmd-section-head' });
    head.createEl('h3', { text: pt(loc, 'pair.vaultsHeading') });
    const backBtn = head.createEl('button', { cls: 'synccmd-btn-sm', text: pt(loc, 'pair.btnBack') });
    backBtn.disabled = this.busy;
    backBtn.addEventListener('click', () => {
      this.loginStep = 'auth';
      void this.logoutTempSession();
      this.render();
    });

    if (this.vaults.length === 0) {
      contentEl.createEl('p', { text: pt(loc, 'pair.vaultsEmpty'), cls: 'synccmd-muted' });
    } else {
      const list = contentEl.createDiv({ cls: 'synccmd-scroll-list' });
      for (const v of this.vaults) {
        const card = list.createDiv({ cls: 'synccmd-item-card' });
        const row = card.createDiv({ cls: 'synccmd-item-head' });
        const info = row.createDiv();
        info.createDiv({ cls: 'synccmd-info-name', text: v.name });
        const metaKey = v.e2ee ? 'pair.vaultMetaE2ee' : 'pair.vaultMeta';
        const rolePart = v.role ? ` · ${v.role}` : '';
        info.createDiv({ cls: 'synccmd-muted', text: `${pt(loc, metaKey, { n: v.fileCount })}${rolePart}` });
        const connectBtn = row.createEl('button', { cls: 'mod-cta', text: pt(loc, 'pair.btnConnectVault') });
        connectBtn.disabled = this.busy;
        connectBtn.addEventListener('click', () => void this.pairWithVault(v.id, connectBtn));
      }
    }

    const createHost = this.vaults.length === 0
      ? contentEl.createDiv({ cls: 'synccmd-block' })
      : contentEl.createEl('details', { cls: 'synccmd-disclosure' });
    if (this.vaults.length > 0) {
      createHost.createEl('summary', { text: pt(loc, 'pair.vaultCreateToggle') });
      if (this.newVaultE2ee) createHost.setAttribute('open', 'true');
    } else {
      createHost.createEl('h4', { text: pt(loc, 'pair.vaultCreateToggle') });
    }

    new Setting(createHost)
      .setName(pt(loc, 'pair.newVault.name'))
      .addText((t) => {
        t.setPlaceholder(pt(loc, 'pair.newVault.ph'))
          .setValue(this.newVaultName)
          .onChange((val) => {
            this.newVaultName = val;
            this.clearInlineMessage();
          });
      });

    new Setting(createHost)
      .setName(pt(loc, 'pair.newVault.e2eeName'))
      .setDesc(pt(loc, 'pair.newVault.e2eeDesc'))
      .addToggle((t) => {
        t.setValue(this.newVaultE2ee).onChange((val) => {
          this.newVaultE2ee = val;
          this.e2eePass1 = '';
          this.e2eePass2 = '';
          this.render();
        });
      });

    if (this.newVaultE2ee) {
      const warn = createHost.createDiv({ cls: 'synccmd-callout is-warn' });
      warn.createSpan({ cls: 'synccmd-callout-text', text: pt(loc, 'e2ee.warning') });

      new Setting(createHost)
        .setName(pt(loc, 'e2ee.inputLabel'))
        .addText((t) => {
          enhancePasswordInput(t.inputEl, loc);
          t.setPlaceholder(pt(loc, 'e2ee.placeholder', { min: MIN_E2EE_PASSPHRASE }))
            .setValue(this.e2eePass1)
            .onChange((val) => {
              this.e2eePass1 = val;
              this.clearInlineMessage();
            });
        });

      new Setting(createHost)
        .setName(pt(loc, 'e2ee.repeatLabel'))
        .addText((t) => {
          enhancePasswordInput(t.inputEl, loc);
          t.setPlaceholder(pt(loc, 'e2ee.repeatPlaceholder'))
            .setValue(this.e2eePass2)
            .onChange((val) => {
              this.e2eePass2 = val;
              this.clearInlineMessage();
            });
        });
    }

    this.statusMsgEl = createHost.createDiv();

    new Setting(createHost).addButton((b) => {
      this.submitBtnEl = b.buttonEl;
      b.setButtonText(pt(loc, 'pair.btnCreateConnect')).setCta().onClick(() => void this.createAndPairVault());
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

  private setBusy(busy: boolean, labelKey?: 'pair.btnConnecting' | 'pair.btnConnect' | 'pair.btnLoggingIn' | 'pair.btnLogin' | 'pair.btnCreating' | 'pair.btnCreateConnect'): void {
    this.busy = busy;
    if (this.submitBtnEl && labelKey) {
      this.submitBtnEl.disabled = busy;
      this.submitBtnEl.setText(pt(this.locale, labelKey));
    }
  }

  private validateNormalizedServer(): string | null {
    const loc = this.locale;
    const normServer = normalizeServerInput(this.serverUrl);
    if ('error' in normServer) {
      const key = normServer.error === 'empty'
        ? 'pair.errServerEmpty'
        : normServer.error === 'insecure-protocol'
          ? 'pair.errServerProto'
          : 'pair.errServerUrl';
      this.setInlineMessage(pt(loc, key), 'error');
      return null;
    }
    this.serverUrl = normServer.server;
    if (this.serverInputEl) this.serverInputEl.value = normServer.server;
    if (!this.deviceName.trim()) this.deviceName = platformName();
    return normServer.server;
  }

  private async pairByCode(): Promise<void> {
    if (this.busy) return;
    const loc = this.locale;
    const server = this.validateNormalizedServer();
    if (!server) return;

    const cleanCode = normalizePairCode(this.code);
    this.code = cleanCode;
    if (this.codeInputEl) this.codeInputEl.value = cleanCode;
    if (!isValidPairCode(cleanCode)) {
      this.setInlineMessage(pt(loc, 'pair.errCode'), 'error');
      return;
    }

    this.clearInlineMessage();
    this.setBusy(true, 'pair.btnConnecting');
    try {
      const parsed = await this.redeemCode(server, cleanCode);
      if (!parsed) return;
      await this.onPaired(parsed, server, this.deviceName);
      new Notice(pt(loc, 'notice.pairedSuccess'));
      this.close();
    } catch (e) {
      const err = (e as Error).message || pt(loc, 'pair.errUnknown');
      this.setInlineMessage(pt(loc, 'pair.errRejected', { err }), 'error');
    } finally {
      this.setBusy(false, 'pair.btnConnect');
    }
  }

  private async redeemCode(server: string, cleanCode: string): Promise<PairRes | null> {
    const loc = this.locale;
    const endpoint = new URL('/v1/pair', server).toString();
    const res = await requestUrl({
      url: endpoint,
      method: 'POST',
      throw: false,
      headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
      body: JSON.stringify({ code: cleanCode, deviceName: this.deviceName, platform: platformName() }),
    });
    if (res.status !== 201) {
      const isEn = resolvePluginLocale(loc) === 'en';
      const msg = res.status === 410
        ? (isEn ? 'code expired or already used' : 'код просрочен или уже использован')
        : res.status === 404
          ? (isEn ? 'unknown code' : 'неизвестный код')
          : `${res.status}${res.text ? ` (${res.text.slice(0, 80)})` : ''}`;
      this.setInlineMessage(pt(loc, 'pair.errRejected', { err: msg }), 'error');
      return null;
    }
    return PairResSchema.parse(res.json);
  }

  private async doLogin(): Promise<void> {
    if (this.busy) return;
    const loc = this.locale;
    const server = this.validateNormalizedServer();
    if (!server) return;
    if (!this.username.trim() || !this.password) {
      this.setInlineMessage(pt(loc, 'pair.errLoginEmpty'), 'error');
      return;
    }

    this.clearInlineMessage();
    this.setBusy(true, 'pair.btnLoggingIn');
    try {
      const loginRes = await requestUrl({
        url: new URL('/v1/auth/login', server).toString(),
        method: 'POST',
        throw: false,
        headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
        body: JSON.stringify({ login: this.username.trim(), password: this.password }),
      });
      if (this.closed) return;
      if (loginRes.status === 401) {
        this.setInlineMessage(pt(loc, 'pair.errBadCreds'), 'error');
        return;
      }
      if (loginRes.status === 429) {
        this.setInlineMessage(pt(loc, 'pair.errRateLimit'), 'error');
        return;
      }
      if (loginRes.status !== 200) {
        this.setInlineMessage(pt(loc, 'addDev.errFailed', { err: String(loginRes.status) }), 'error');
        return;
      }

      const auth = LoginResSchema.parse(loginRes.json);
      this.password = '';
      this.sessionToken = auth.sessionToken;

      const vaultsRes = await requestUrl({
        url: new URL('/v1/vaults', server).toString(),
        method: 'GET',
        throw: false,
        headers: {
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          authorization: `Bearer ${auth.sessionToken}`,
        },
      });
      if (this.closed) return;
      if (vaultsRes.status !== 200 || !Array.isArray(vaultsRes.json)) {
        this.setInlineMessage(pt(loc, 'addDev.errFailed', { err: String(vaultsRes.status) }), 'error');
        return;
      }

      this.vaults = vaultsRes.json.map((v) => VaultInfoSchema.parse(v));
      this.loginStep = 'vaults';
      this.busy = false;
      this.render();
    } catch (e) {
      if (!this.closed) this.setInlineMessage(pt(loc, 'addDev.errFailed', { err: (e as Error).message }), 'error');
    } finally {
      if (!this.closed && this.loginStep === 'auth') this.setBusy(false, 'pair.btnLogin');
    }
  }

  private async createAndPairVault(): Promise<void> {
    if (this.busy || !this.sessionToken) return;
    const loc = this.locale;
    const name = this.newVaultName.trim();
    if (!name) {
      this.setInlineMessage(pt(loc, 'pair.errVaultName'), 'error');
      return;
    }

    let keys: VaultKeys | undefined;
    let payload: Record<string, unknown> = { name, e2ee: false };
    if (this.newVaultE2ee) {
      if (this.e2eePass1.length < MIN_E2EE_PASSPHRASE) {
        this.setInlineMessage(pt(loc, 'e2ee.errTooShort', { min: MIN_E2EE_PASSPHRASE }), 'error');
        return;
      }
      if (this.e2eePass1 !== this.e2eePass2) {
        this.setInlineMessage(pt(loc, 'e2ee.errMismatch'), 'error');
        return;
      }
      this.clearInlineMessage();
      this.setBusy(true, 'pair.btnCreating');
      try {
        const kdfSalt = newSalt(webCrypto);
        keys = await deriveVaultKeys(webCrypto, this.e2eePass1, kdfSalt, DEFAULT_KDF);
        const keyCheck = await makeKeyCheck(webCrypto, keys);
        this.e2eePass1 = '';
        this.e2eePass2 = '';
        payload = { name, e2ee: true, kdfSalt, kdfParams: DEFAULT_KDF, keyCheck };
      } catch (e) {
        this.setBusy(false, 'pair.btnCreateConnect');
        this.setInlineMessage(pt(loc, 'addDev.errFailed', { err: (e as Error).message }), 'error');
        return;
      }
    } else {
      this.clearInlineMessage();
      this.setBusy(true, 'pair.btnCreating');
    }

    try {
      const createRes = await requestUrl({
        url: new URL('/v1/vaults', this.serverUrl).toString(),
        method: 'POST',
        throw: false,
        headers: {
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          authorization: `Bearer ${this.sessionToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (this.closed) return;
      if (createRes.status !== 201) {
        this.setInlineMessage(pt(loc, 'addDev.errFailed', { err: String(createRes.status) }), 'error');
        this.setBusy(false, 'pair.btnCreateConnect');
        return;
      }
      const created = VaultInfoSchema.parse(createRes.json);
      await this.pairWithVaultInternal(created.id, keys);
    } catch (e) {
      if (!this.closed) this.setInlineMessage(pt(loc, 'addDev.errFailed', { err: (e as Error).message }), 'error');
    } finally {
      if (!this.closed) this.setBusy(false, 'pair.btnCreateConnect');
    }
  }

  private async pairWithVault(vaultId: string, btn: HTMLButtonElement): Promise<void> {
    if (this.busy || !this.sessionToken) return;
    this.clearInlineMessage();
    this.busy = true;
    const prevText = btn.getText();
    btn.disabled = true;
    btn.setText(pt(this.locale, 'pair.btnConnecting'));
    try {
      await this.pairWithVaultInternal(vaultId);
    } catch (e) {
      if (!this.closed) this.setInlineMessage(pt(this.locale, 'addDev.errFailed', { err: (e as Error).message }), 'error');
    } finally {
      this.busy = false;
      if (!this.closed && btn.isConnected) {
        btn.disabled = false;
        btn.setText(prevText);
      }
    }
  }

  private async pairWithVaultInternal(vaultId: string, preDerivedKeys?: VaultKeys): Promise<void> {
    if (!this.sessionToken) return;
    const loc = this.locale;
    const pairingRes = await requestUrl({
      url: new URL(`/v1/vaults/${vaultId}/pairing`, this.serverUrl).toString(),
      method: 'POST',
      throw: false,
      headers: {
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        authorization: `Bearer ${this.sessionToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    if (this.closed) return;
    if (pairingRes.status !== 201) {
      this.setInlineMessage(pt(loc, 'addDev.errFailed', { err: String(pairingRes.status) }), 'error');
      return;
    }

    const { code } = PairingResSchema.parse(pairingRes.json);
    const paired = await this.redeemCode(this.serverUrl, code);
    if (!paired || this.closed) return;

    await this.logoutTempSession();
    await this.onPaired(paired, this.serverUrl, this.deviceName, preDerivedKeys);
    new Notice(pt(loc, 'notice.pairedSuccess'));
    this.close();
  }

  private async logoutTempSession(): Promise<void> {
    const token = this.sessionToken;
    this.sessionToken = null;
    if (!token || !this.serverUrl) return;
    try {
      const norm = normalizeServerInput(this.serverUrl);
      if ('error' in norm) return;
      await requestUrl({
        url: new URL('/v1/auth/logout', norm.server).toString(),
        method: 'POST',
        throw: false,
        headers: {
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          authorization: `Bearer ${token}`,
        },
      });
    } catch {
      // Игнорируем сбой закрытия одноразовой сессии или 404 на старом сервере.
    }
  }
}

export function platformName(): 'windows' | 'macos' | 'linux' | 'android' | 'ios' {
  if (Platform.isAndroidApp) return 'android';
  if (Platform.isIosApp) return 'ios';
  if (Platform.isMacOS) return 'macos';
  if (Platform.isWin) return 'windows';
  return 'linux';
}
