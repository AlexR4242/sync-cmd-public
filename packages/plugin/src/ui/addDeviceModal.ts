import {
  DeviceInfoSchema,
  PairingResSchema,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  obsidianPairLink,
} from '@sync-cmd/protocol';
import { Modal, Notice, requestUrl, setIcon, type App } from 'obsidian';
import { pt, type PluginLocale } from '../i18n.js';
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
  private statusRowEl: HTMLElement | null = null;
  private statusDotEl: HTMLElement | null = null;
  private waitingLabelEl: HTMLElement | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(app: App, private readonly plugin: SyncCmdPlugin) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('synccmd-modal');
    this.modalEl.addClass('synccmd-adddev-modal');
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
      this.countdownEl.classList.add('is-expired');
      this.statusRowEl?.classList.add('is-expired');
      if (this.statusDotEl) this.statusDotEl.className = 'synccmd-dot synccmd-warn';
      if (this.waitingLabelEl) this.waitingLabelEl.style.display = 'none';
      return;
    }
    const totalSec = Math.ceil(leftMs / 1000);
    const min = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const sec = String(totalSec % 60).padStart(2, '0');
    this.countdownEl.classList.remove('is-expired');
    this.statusRowEl?.classList.remove('is-expired');
    if (this.statusDotEl) this.statusDotEl.className = 'synccmd-dot synccmd-busy';
    if (this.waitingLabelEl) this.waitingLabelEl.style.display = '';
    this.countdownEl.setText(pt(loc, 'addDev.expiresIn', { time: `${min}:${sec}` }));
  }

  private async copyText(text: string, noticeKey: 'addDev.copiedCode' | 'addDev.copiedLink'): Promise<boolean> {
    const loc = this.plugin.settings.locale;
    try {
      await navigator.clipboard.writeText(text);
      new Notice(pt(loc, noticeKey));
      return true;
    } catch (e) {
      new Notice(pt(loc, 'status.error', { err: (e as Error).message }));
      return false;
    }
  }

  private makeIconButton(
    parent: HTMLElement,
    iconName: string,
    label: string,
    extraCls: string,
    onClick: () => void,
  ): { btn: HTMLButtonElement; iconEl: HTMLElement; labelEl: HTMLElement } {
    const btn = parent.createEl('button', { cls: extraCls });
    const iconEl = btn.createSpan({ cls: 'synccmd-inline-btn-icon' });
    setIcon(iconEl, iconName);
    const labelEl = btn.createSpan({ text: label });
    btn.addEventListener('click', onClick);
    return { btn, iconEl, labelEl };
  }

  private makeCopyButton(
    parent: HTMLElement,
    iconName: string,
    text: string,
    noticeKey: 'addDev.copiedCode' | 'addDev.copiedLink',
    loc: PluginLocale,
  ): void {
    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    const { btn, iconEl, labelEl } = this.makeIconButton(
      parent,
      iconName,
      pt(loc, 'addDev.btnCopy'),
      'synccmd-inline-btn synccmd-btn-sm',
      () => {
        void this.copyText(text, noticeKey).then((ok) => {
          if (!ok || this.closed || !btn.isConnected) return;
          setIcon(iconEl, 'check');
          labelEl.setText(pt(loc, 'addDev.btnCopied'));
          btn.classList.add('is-copied');
          if (resetTimer) clearTimeout(resetTimer);
          resetTimer = setTimeout(() => {
            if (this.closed || !btn.isConnected) return;
            setIcon(iconEl, iconName);
            labelEl.setText(pt(loc, 'addDev.btnCopy'));
            btn.classList.remove('is-copied');
          }, 1500);
        });
      },
    );
  }

  private render(): void {
    const { contentEl } = this;
    const s = this.plugin.settings;
    const loc = s.locale;
    contentEl.empty();
    this.countdownEl = null;
    this.statusRowEl = null;
    this.statusDotEl = null;
    this.waitingLabelEl = null;

    if (this.pairedDeviceName) {
      const box = contentEl.createDiv({ cls: 'synccmd-card synccmd-adddev-success' });
      const iconBox = box.createDiv({ cls: 'synccmd-adddev-success-icon' });
      setIcon(iconBox, 'check');
      const body = box.createDiv({ cls: 'synccmd-adddev-success-body' });
      body.createDiv({ cls: 'synccmd-adddev-success-title', text: pt(loc, 'addDev.successTitle', { name: this.pairedDeviceName }) });
      body.createDiv({ cls: 'synccmd-hero-sub', text: pt(loc, 'addDev.successDesc') });

      const footer = contentEl.createDiv({ cls: 'synccmd-adddev-footer' });
      this.makeIconButton(footer, 'plus', pt(loc, 'addDev.btnAnother'), 'synccmd-inline-btn', () => {
        void this.issueCode(this.role);
      });
      footer
        .createEl('button', { cls: 'mod-cta', text: pt(loc, 'addDev.btnDone') })
        .addEventListener('click', () => this.close());
      return;
    }

    const top = contentEl.createDiv({ cls: 'synccmd-adddev-top' });
    top.createEl('p', { text: pt(loc, 'addDev.intro'), cls: 'synccmd-adddev-intro' });
    const chips = top.createDiv({ cls: 'synccmd-chips' });
    const vaultLabel = [s.vaultName ?? s.vaultId ?? '', s.serverUrl].filter(Boolean).join(' · ');
    if (vaultLabel) chips.createSpan({ cls: 'synccmd-chip', text: vaultLabel });
    if (s.e2eeKeys) chips.createSpan({ cls: 'synccmd-chip is-accent', text: pt(loc, 'hub.chipE2ee') });

    const roleBar = contentEl.createDiv({ cls: 'synccmd-adddev-role-bar' });
    roleBar.createSpan({ text: pt(loc, 'addDev.roleLabel'), cls: 'synccmd-muted' });
    const seg = roleBar.createDiv({ cls: 'synccmd-segmented' });
    for (const opt of [
      { id: 'write' as const, label: pt(loc, 'addDev.roleWrite') },
      { id: 'read' as const, label: pt(loc, 'addDev.roleRead') },
    ]) {
      const btn = seg.createEl('button', {
        cls: `synccmd-seg-btn${this.role === opt.id ? ' is-active' : ''}`,
        text: opt.label,
      });
      btn.disabled = this.busy;
      btn.addEventListener('click', () => {
        if (this.role !== opt.id) void this.issueCode(opt.id);
      });
    }

    if (this.busy) {
      const loadCard = contentEl.createDiv({ cls: 'synccmd-card synccmd-adddev-loading' });
      loadCard.createSpan({ cls: 'synccmd-dot synccmd-busy' });
      loadCard.createSpan({ cls: 'synccmd-muted', text: pt(loc, 'addDev.loading') });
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
      const footer = contentEl.createDiv({ cls: 'synccmd-adddev-footer' });
      this.makeIconButton(footer, 'refresh-cw', pt(loc, 'addDev.btnRefresh'), 'synccmd-inline-btn', () => {
        void this.issueCode(this.role);
      });
      footer
        .createEl('button', { cls: 'mod-cta', text: pt(loc, 'addDev.btnDone') })
        .addEventListener('click', () => this.close());
      return;
    }

    if (!this.code) return;

    const card = contentEl.createDiv({ cls: 'synccmd-card synccmd-adddev-card' });
    const grid = card.createDiv({
      cls: `synccmd-adddev-grid${this.qrDataUrl ? '' : ' is-no-qr'}`,
    });

    if (this.qrDataUrl) {
      const qrCol = grid.createDiv({ cls: 'synccmd-adddev-qr-col' });
      const qrBox = qrCol.createDiv({ cls: 'synccmd-qr-box' });
      const img = qrBox.createEl('img', { cls: 'synccmd-qr-img' });
      img.src = this.qrDataUrl;
      img.alt = 'QR';
      qrCol.createDiv({ cls: 'synccmd-adddev-qr-caption', text: pt(loc, 'addDev.qrCaption') });
    }

    const infoCol = grid.createDiv({ cls: 'synccmd-adddev-info-col' });

    const codeField = infoCol.createDiv({ cls: 'synccmd-adddev-field' });
    codeField.createDiv({ cls: 'synccmd-adddev-field-label', text: pt(loc, 'addDev.codeLabel') });
    const codeBox = codeField.createDiv({ cls: 'synccmd-adddev-code-box' });
    codeBox.createSpan({ cls: 'synccmd-pair-code', text: formatPairCode(this.code) });
    this.makeCopyButton(codeBox, 'copy', this.code, 'addDev.copiedCode', loc);

    const link = obsidianPairLink(s.serverUrl, this.code);
    const linkField = infoCol.createDiv({ cls: 'synccmd-adddev-field' });
    linkField.createDiv({ cls: 'synccmd-adddev-field-label', text: pt(loc, 'addDev.linkLabel') });
    const linkBox = linkField.createDiv({ cls: 'synccmd-adddev-link-box' });
    const linkInput = linkBox.createEl('input', { type: 'text' });
    linkInput.value = link;
    linkInput.readOnly = true;
    linkInput.addEventListener('focus', () => linkInput.select());
    this.makeCopyButton(linkBox, 'link', link, 'addDev.copiedLink', loc);

    const statusRow = infoCol.createDiv({ cls: 'synccmd-adddev-status' });
    this.statusRowEl = statusRow;
    this.statusDotEl = statusRow.createSpan({ cls: 'synccmd-dot synccmd-busy' });
    this.waitingLabelEl = statusRow.createSpan({ cls: 'synccmd-adddev-waiting', text: pt(loc, 'addDev.waiting') });
    statusRow.createSpan({ cls: 'synccmd-adddev-sep', text: '·' });
    this.countdownEl = statusRow.createSpan({ cls: 'synccmd-adddev-timer' });
    this.updateCountdown();

    if (s.e2eeKeys) {
      const hint = contentEl.createDiv({ cls: 'synccmd-callout is-warn' });
      const hintIcon = hint.createSpan({ cls: 'synccmd-callout-icon' });
      setIcon(hintIcon, 'lock');
      hint.createSpan({ cls: 'synccmd-callout-text', text: pt(loc, 'addDev.e2eeHint') });
    }

    const footer = contentEl.createDiv({ cls: 'synccmd-adddev-footer' });
    this.makeIconButton(footer, 'refresh-cw', pt(loc, 'addDev.btnRefresh'), 'synccmd-inline-btn', () => {
      void this.issueCode(this.role);
    });
    footer
      .createEl('button', { cls: 'mod-cta', text: pt(loc, 'addDev.btnDone') })
      .addEventListener('click', () => this.close());
  }
}
