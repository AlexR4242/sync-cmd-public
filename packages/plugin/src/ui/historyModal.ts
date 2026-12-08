import { downloadBlob, isTextPath, type TransferDeps } from '@sync-cmd/engine';
import type { HistoryRes, OplogEntry } from '@sync-cmd/protocol';
import { Modal, Notice, Setting, type App } from 'obsidian';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { confirmAction } from './confirmModal.js';
import { renderDiffLines } from './diffView.js';

export interface HistoryDeps {
  transfer: TransferDeps;
  /** имя устройства по id — для списка версий */
  deviceName: (id: string) => string;
  /** записать восстановленную версию в vault (движок подхватит как правку) */
  restore: (path: string, data: Uint8Array) => Promise<void>;
  /** создать папку, удалённую на сервере (у папок нет содержимого для restore) */
  restoreDir: (path: string) => Promise<void>;
}

const fmtSize = (n: number, loc?: PluginLocale): string => {
  if (resolvePluginLocale(loc) === 'en') {
    return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
  }
  return n < 1024 ? `${n} Б` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} КБ` : `${(n / 1024 / 1024).toFixed(1)} МБ`;
};

/** История файла (спека 8.1): версии из oplog, предпросмотр сверху, восстановление с подтверждением. */
export class HistoryModal extends Modal {
  private readonly textCache = new Map<string, string>();
  private viewGen = 0;
  private selectedCard: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly deps: HistoryDeps,
    private readonly path: string,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    const loc = this.locale;
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(pt(loc, 'hist.title', { path: this.path }));

    const preview = this.contentEl.createDiv({ cls: 'synccmd-card' });
    preview.createDiv({ text: pt(loc, 'hist.previewHint'), cls: 'synccmd-muted' });

    const list = this.contentEl.createDiv({ cls: 'synccmd-scroll-list' });
    list.setText(pt(loc, 'hist.loading'));
    void this.load(list, preview);
  }

  private async load(list: HTMLElement, preview: HTMLElement): Promise<void> {
    const loc = this.locale;
    try {
      const wire = await this.deps.transfer.cipher!.toWire(this.path);
      const res = await this.deps.transfer.rest.request({
        method: 'GET',
        path: `/vaults/${this.deps.transfer.vaultId}/history`,
        query: { path: wire, limit: '200' },
      });
      if (res.status !== 200) {
        list.empty();
        list.createDiv({ text: pt(loc, 'hist.errLoad', { err: String(res.status) }), cls: 'synccmd-inline-error' });
        return;
      }
      const versions = (res.json() as HistoryRes).versions;
      list.empty();
      if (versions.length === 0) {
        list.createDiv({ text: pt(loc, 'hist.empty'), cls: 'synccmd-muted' });
        return;
      }

      if (!isTextPath(this.path) && versions[0]) {
        preview.empty();
        preview.createDiv({ text: pt(loc, 'hist.notMarkdown', { size: fmtSize(versions[0].size, loc) }), cls: 'synccmd-muted' });
      }

      versions.forEach((v, i) => {
        const compareVer = i === 0
          ? versions.slice(1).find((x) => x.op !== 'delete' && x.hash)
          : versions.slice(0, i).find((x) => x.op !== 'delete' && x.hash);

        const isEn = resolvePluginLocale(loc) === 'en';
        const card = list.createDiv({ cls: 'synccmd-item-card' });
        const timeStr = new Date(v.ts).toLocaleString();
        const opLabel = v.op === 'delete'
          ? (isEn ? 'deleted' : 'удаление')
          : `${v.op === 'rename' ? (isEn ? 'renamed · ' : 'переименование · ') : ''}${fmtSize(v.size, loc)}`;

        const s = new Setting(card)
          .setName(`${timeStr} · ${this.deps.deviceName(v.deviceId)}${i === 0 ? (isEn ? ' · current' : ' · текущая') : ''}`)
          .setDesc(opLabel);

        const markSelected = () => {
          this.selectedCard?.removeClass('is-selected');
          card.addClass('is-selected');
          this.selectedCard = card;
        };

        if (v.op !== 'delete' && v.hash) {
          if (isTextPath(this.path)) {
            s.addButton((b) => b.setButtonText(pt(loc, 'hist.btnShow')).onClick(() => {
              markSelected();
              void this.preview(v, preview);
            }));
            if (compareVer?.hash) {
              s.addButton((b) => b.setButtonText(pt(loc, 'hist.btnDiff')).onClick(() => {
                markSelected();
                void this.showDiff(v, compareVer, i === 0, preview);
              }));
            }
          }
          if (i > 0) {
            s.addButton((b) => b.setButtonText(pt(loc, 'hist.btnRestore')).setCta().onClick(() => void this.restore(v, b.buttonEl)));
          }
        }
      });
    } catch {
      list.empty();
      list.createDiv({ text: pt(loc, 'hist.errOffline'), cls: 'synccmd-inline-error' });
    }
  }

  private async fetch(v: OplogEntry): Promise<Uint8Array> {
    return downloadBlob(this.deps.transfer, v.hash!);
  }

  private async fetchText(hash: string): Promise<string> {
    const cached = this.textCache.get(hash);
    if (cached !== undefined) return cached;
    const text = new TextDecoder().decode(await downloadBlob(this.deps.transfer, hash));
    this.textCache.set(hash, text);
    return text;
  }

  private async preview(v: OplogEntry, container: HTMLElement): Promise<void> {
    const loc = this.locale;
    const gen = ++this.viewGen;
    try {
      container.empty();
      container.createDiv({ text: pt(loc, 'hist.loading'), cls: 'synccmd-muted' });
      const text = await this.fetchText(v.hash!);
      if (gen !== this.viewGen) return;
      container.empty();
      container.createDiv({ text: pt(loc, 'hist.selectedLabel', { time: new Date(v.ts).toLocaleString() }), cls: 'synccmd-info-name' });
      container.createEl('pre', { cls: 'synccmd-preview-box', text });
    } catch (e) {
      if (gen === this.viewGen) new Notice(pt(loc, 'hist.errLoad', { err: (e as Error).message }));
    }
  }

  private async showDiff(v: OplogEntry, other: OplogEntry, isCurrent: boolean, container: HTMLElement): Promise<void> {
    const loc = this.locale;
    const gen = ++this.viewGen;
    try {
      container.empty();
      container.createDiv({ text: pt(loc, 'conf.loadingDiff'), cls: 'synccmd-muted' });
      const [a, b] = await Promise.all([
        this.fetchText(isCurrent ? other.hash! : v.hash!),
        this.fetchText(isCurrent ? v.hash! : other.hash!),
      ]);
      if (gen !== this.viewGen) return;
      container.empty();
      container.createDiv({ text: pt(loc, 'hist.selectedLabel', { time: new Date(v.ts).toLocaleString() }), cls: 'synccmd-info-name' });
      const inner = container.createDiv();
      renderDiffLines(inner, a, b, loc);
    } catch (e) {
      if (gen === this.viewGen) new Notice(pt(loc, 'hist.errLoad', { err: (e as Error).message }));
    }
  }

  private async restore(v: OplogEntry, btnEl: HTMLButtonElement): Promise<void> {
    const loc = this.locale;
    const timeStr = new Date(v.ts).toLocaleString();
    const ok = await confirmAction(
      this.app,
      pt(loc, 'hist.confirmTitle'),
      pt(loc, 'hist.confirmBody', { path: this.path, time: timeStr }),
      pt(loc, 'hist.btnRestore'),
      { locale: loc, danger: false },
    );
    if (!ok) return;

    btnEl.disabled = true;
    btnEl.setText(pt(loc, 'hist.btnRestoring'));
    try {
      await this.deps.restore(this.path, await this.fetch(v));
      new Notice(pt(loc, 'hist.restored'));
      this.close();
    } catch (e) {
      btnEl.disabled = false;
      btnEl.setText(pt(loc, 'hist.btnRestore'));
      new Notice(pt(loc, 'hist.errLoad', { err: (e as Error).message }));
    }
  }

  override onClose(): void {
    this.viewGen++;
    this.contentEl.empty();
  }
}
