import {
  DeviceInfoSchema,
  PairingResSchema,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  obsidianPairLink,
} from '@sync-cmd/protocol';
import { Modal, Notice, Setting, requestUrl, type App } from 'obsidian';
import { pt } from '../i18n.js';
import type SyncCmdPlugin from '../main.js';
import { formatPairCode, svgToDataUrl } from '../pairLink.js';
import { isPaired } from '../settings.js';

const POLL_INTERVAL_MS = 3000;

/**
 * Выпуск кода, QR и ссылки obsidian://sync-cmd прямо из подключённого плагина —
 * веб-панель открывать больше не обязательно.
 */
export class AddDeviceModal extends Modal {
  private role: 'write' | 'read' = 'write';
  private code: string | null = null;
  private expiresAt = 0;
  private qrDataUrl: string | null = null;
  private errorMsg: string | null = null;
  private errorCanOpenPanel = false;
  private pairedDeviceName: string | null = null;
  private readonly initialDeviceIds = new Set<string>();
  private busy = false;
  private closed = false;

  private countdownEl: HTMLElement | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(app: App, private readonly plugin: SyncCmdPlugin) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(pt(this.plugin.settings.locale, 'addDev.title'));
    void this.init();
  }

  override onClose(): void {
    this.closed = true;
    this.stopTimers();
    this.contentEl.empty();
  }

  private stopTimers(): void {
    if (this.countdownTimer) clearInterval(this.countdownTimer);
    this.countdownTimer = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private async init(): Promise<void> {
    await this.snapshotDevices();
    if (this.closed) return;
    await this.issueCode(this.role);
  }

  private async snapshotDevices(): Promise<void> {
    const s = this.plugin.settings;
    if (!isPaired(s)) return;
    try {
      const res = await requestUrl({
        url: new URL(`/v1/vaults/${s.vaultId}/devices`, s.serverUrl).toString(),
        method: 'GET',
        throw: false,
        headers: {
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          authorization: `Bearer ${s.deviceToken}`,
        },
      });
      if (res.status === 200 && Array.isArray(res.json)) {
        for (const raw of res.json) {
          const d = DeviceInfoSchema.parse(raw);
          this.initialDeviceIds.add(d.id);
        }
      }
    } catch {
      // Офлайн на снимке не критичен: ошибку сети покажет issueCode.
    }
  }

  private async issueCode(role: 'write' | 'read'): Promise<void> {
    if (this.busy || this.closed) return;
    const s = this.plugin.settings;
    const loc = s.locale;
    if (!isPaired(s)) return;

    this.stopTimers();
    this.role = role;
    this.busy = true;
    this.code = null;
    this.qrDataUrl = null;
    this.errorMsg = null;
    this.errorCanOpenPanel = false;
    this.pairedDeviceName = null;
    this.render();

    try {
      const headers = {
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        authorization: `Bearer ${s.deviceToken}`,
        'content-type': 'application/json',
      };
      const res = await requestUrl({
        url: new URL(`/v1/vaults/${s.vaultId}/pairing`, s.serverUrl).toString(),
        method: 'POST',
        throw: false,
        headers,
        body: JSON.stringify({ role }),
      });
      if (this.closed) return;

      if (res.status !== 201) {
        if (res.status === 403) {
          this.errorMsg = pt(loc, 'addDev.errReadOnly');
        } else if (res.status === 429) {
          this.errorMsg = pt(loc, 'addDev.errRateLimit');
        } else if (res.status === 401) {
          this.errorMsg = pt(loc, 'addDev.errAuthOrOld', { status: res.status });
          this.errorCanOpenPanel = true;
        } else {
          this.errorMsg = pt(loc, 'addDev.errFailed', { err: String(res.status) });
        }
        return;
      }

      const parsed = PairingResSchema.parse(res.json);
      this.code = parsed.code;
      this.expiresAt = parsed.expiresAt;

      try {
        const qrRes = await requestUrl({
          url: new URL(`/v1/vaults/${s.vaultId}/pairing/${encodeURIComponent(parsed.code)}/qr.svg`, s.serverUrl).toString(),
          method: 'GET',
          throw: false,
          headers: {
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            authorization: `Bearer ${s.deviceToken}`,
          },
        });
        if (!this.closed && qrRes.status === 200 && qrRes.text) {
          this.qrDataUrl = svgToDataUrl(qrRes.text);
        }
      } catch {
        this.qrDataUrl = null;
      }

      if (!this.closed) this.startTimers();
    } catch (e) {
      if (!this.closed) {
        this.errorMsg = pt(loc, 'addDev.errFailed', { err: (e as Error).message });
      }
    } finally {
      this.busy = false;
      if (!this.closed) this.render();
    }
  }

  private startTimers(): void {
    this.stopTimers();
    this.countdownTimer = setInterval(() => this.updateCountdown(), 1000);
    this.pollTimer = setInterval(() => void this.checkNewDevice(), POLL_INTERVAL_MS);
  }

  private async checkNewDevice(): Promise<void> {
    if (this.closed || this.pairedDeviceName || !this.code) return;
    const s = this.plugin.settings;
    if (!isPaired(s)) return;
    try {
      const res = await requestUrl({
        url: new URL(`/v1/vaults/${s.vaultId}/devices`, s.serverUrl).toString(),
        method: 'GET',
        throw: false,
        headers: {
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          authorization: `Bearer ${s.deviceToken}`,
        },
      });
      if (this.closed || res.status !== 200 || !Array.isArray(res.json)) return;
      for (const raw of res.json) {
        const d = DeviceInfoSchema.parse(raw);
        if (!d.revoked && !this.initialDeviceIds.has(d.id)) {
          this.initialDeviceIds.add(d.id);
          this.pairedDeviceName = d.name;
          this.stopTimers();
          this.render();
          return;
        }
      }
    } catch {
      // Фоновый опрос — сетевые сбои игнорируем.
    }
  }

  private updateCountdown(): void {
    if (!this.countdownEl) return;
    const loc = this.plugin.settings.locale;
    const leftMs = this.expiresAt - Date.now();
    if (leftMs <= 0) {
      this.countdownEl.setText(pt(loc, 'addDev.expired'));
      return;
    }
    const totalSec = Math.ceil(leftMs / 1000);
    const min = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const sec = String(totalSec % 60).padStart(2, '0');
    this.countdownEl.setText(pt(loc, 'addDev.expiresIn', { time: `${min}:${sec}` }));
  }

  private async copyText(text: string, noticeKey: 'addDev.copiedCode' | 'addDev.copiedLink'): Promise<void> {
    const loc = this.plugin.settings.locale;
    try {
      await navigator.clipboard.writeText(text);
      new Notice(pt(loc, noticeKey));
    } catch (e) {
      new Notice(pt(loc, 'status.error', { err: (e as Error).message }));
    }
  }

  private render(): void {
    const { contentEl } = this;
    const s = this.plugin.settings;
    const loc = s.locale;
    contentEl.empty();
    this.countdownEl = null;

    if (this.pairedDeviceName) {
      const box = contentEl.createDiv({ cls: 'synccmd-card' });
      const title = box.createDiv({ cls: 'synccmd-hero-title' });
      title.createSpan({ cls: 'synccmd-dot synccmd-ok' });
      title.createSpan({ text: pt(loc, 'addDev.successTitle', { name: this.pairedDeviceName }) });
      box.createDiv({ cls: 'synccmd-hero-sub', text: pt(loc, 'addDev.successDesc') });

      new Setting(contentEl)
        .addButton((b) => b.setButtonText(pt(loc, 'addDev.btnAnother')).onClick(() => void this.issueCode(this.role)))
        .addButton((b) => b.setButtonText(pt(loc, 'addDev.btnDone')).setCta().onClick(() => this.close()));
      return;
    }

    contentEl.createEl('p', { text: pt(loc, 'addDev.intro'), cls: 'synccmd-muted' });

    const roleRow = contentEl.createDiv({ cls: 'synccmd-filter-pills' });
    roleRow.createSpan({ text: pt(loc, 'addDev.roleLabel'), cls: 'synccmd-muted' });
    for (const opt of [
      { id: 'write' as const, label: pt(loc, 'addDev.roleWrite') },
      { id: 'read' as const, label: pt(loc, 'addDev.roleRead') },
    ]) {
      const btn = roleRow.createEl('button', {
        cls: `synccmd-pill-btn${this.role === opt.id ? ' is-active' : ''}`,
        text: opt.label,
      });
      btn.disabled = this.busy;
      btn.addEventListener('click', () => {
        if (this.role !== opt.id) void this.issueCode(opt.id);
      });
    }

    if (this.busy) {
      contentEl.createEl('p', { text: pt(loc, 'addDev.loading'), cls: 'synccmd-muted' });
      return;
    }

    if (this.errorMsg) {
      const errBox = contentEl.createDiv({ cls: 'synccmd-callout is-error' });
      errBox.createDiv({ cls: 'synccmd-callout-text', text: this.errorMsg });
      if (this.errorCanOpenPanel && s.serverUrl) {
        errBox
          .createEl('button', { cls: 'synccmd-btn-sm', text: pt(loc, 'btn.openPanel') })
          .addEventListener('click', () => window.open(s.serverUrl, '_blank'));
      }
      new Setting(contentEl).addButton((b) => b.setButtonText(pt(loc, 'addDev.btnRefresh')).onClick(() => void this.issueCode(this.role)));
      return;
    }

    if (!this.code) return;

    if (this.qrDataUrl) {
      const qrBox = contentEl.createDiv({ cls: 'synccmd-qr-box' });
      const img = qrBox.createEl('img', { cls: 'synccmd-qr-img' });
      img.src = this.qrDataUrl;
      img.alt = 'QR';
    }

    const codeRow = contentEl.createDiv({ cls: 'synccmd-pair-code-row' });
    codeRow.createSpan({ cls: 'synccmd-pair-code', text: formatPairCode(this.code) });
    const copyCodeBtn = codeRow.createEl('button', { cls: 'synccmd-btn-sm', text: pt(loc, 'addDev.btnCopyCode') });
    copyCodeBtn.addEventListener('click', () => void this.copyText(this.code!, 'addDev.copiedCode'));

    const link = obsidianPairLink(s.serverUrl, this.code);
    const linkRow = contentEl.createDiv({ cls: 'synccmd-publish-link' });
    const linkInput = linkRow.createEl('input', { type: 'text' });
    linkInput.value = link;
    linkInput.readOnly = true;
    linkInput.addEventListener('focus', () => linkInput.select());
    const copyLinkBtn = linkRow.createEl('button', { text: pt(loc, 'addDev.btnCopyLink') });
    copyLinkBtn.addEventListener('click', () => void this.copyText(link, 'addDev.copiedLink'));

    if (s.e2eeKeys) {
      const hint = contentEl.createDiv({ cls: 'synccmd-callout is-warn' });
      hint.createSpan({ cls: 'synccmd-callout-text', text: pt(loc, 'addDev.e2eeHint') });
    }

    this.countdownEl = contentEl.createDiv({ cls: 'synccmd-muted' });
    this.updateCountdown();

    new Setting(contentEl)
      .addButton((b) => b.setButtonText(pt(loc, 'addDev.btnRefresh')).onClick(() => void this.issueCode(this.role)))
      .addButton((b) => b.setButtonText(pt(loc, 'addDev.btnDone')).onClick(() => this.close()));
  }
}
