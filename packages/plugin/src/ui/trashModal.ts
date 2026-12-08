import { downloadBlob, isTextPath } from '@sync-cmd/engine';
import type { EntriesRes, HistoryRes } from '@sync-cmd/protocol';
import { Modal, Notice, Setting, type App } from 'obsidian';
import { pt, type PluginLocale } from '../i18n.js';
import type { HistoryDeps } from './historyModal.js';

interface TrashItem {
  path: string;
  wire: string;
  ts: number;
  kind: 'file' | 'dir';
}

/** Корзина (спека 8.1): поиск по удалённым файлам, предпросмотр перед восстановлением, массовое восстановление без закрытия окна. */
export class TrashModal extends Modal {
  private items: TrashItem[] = [];
  private query = '';
  private previewGen = 0;

  private previewHostEl: HTMLElement | null = null;
  private listHostEl: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly deps: HistoryDeps,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    const loc = this.locale;
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(pt(loc, 'trash.title'));

    const searchRow = this.contentEl.createDiv({ cls: 'synccmd-search-row' });
    const searchInput = searchRow.createEl('input', {
      type: 'search',
      cls: 'synccmd-search-input',
      attr: { placeholder: pt(loc, 'trash.searchPh') },
    });
    searchInput.addEventListener('input', () => {
      this.query = searchInput.value.trim().toLowerCase();
      this.renderList();
    });

    this.previewHostEl = this.contentEl.createDiv({ cls: 'synccmd-card' });
    this.previewHostEl.style.display = 'none';

    this.listHostEl = this.contentEl.createDiv({ cls: 'synccmd-scroll-list' });
    this.listHostEl.setText(pt(loc, 'trash.loading'));
    void this.load();
  }

  private async load(): Promise<void> {
    const loc = this.locale;
    const t = this.deps.transfer;
    const list = this.listHostEl!;
    const collected: TrashItem[] = [];
    try {
      let cursor: string | undefined;
      for (;;) {
        const query: Record<string, string> = { deleted: '1', limit: '500' };
        if (cursor) query.cursor = cursor;
        const res = await t.rest.request({ method: 'GET', path: `/vaults/${t.vaultId}/entries`, query });
        if (res.status !== 200) {
          list.empty();
          list.createDiv({ text: pt(loc, 'trash.errLoad', { err: String(res.status) }), cls: 'synccmd-inline-error' });
          return;
        }
        const body = res.json() as EntriesRes;
        for (const e of body.entries) collected.push({ path: await t.cipher!.fromWire(e.path), wire: e.path, ts: e.ts, kind: e.kind });
        if (!body.cursor) break;
        cursor = body.cursor;
      }
      collected.sort((a, b) => b.ts - a.ts);
      this.items = collected;
      this.renderList();
    } catch (e) {
      list.empty();
      list.createDiv({ text: pt(loc, 'trash.errLoad', { err: (e as Error).message }), cls: 'synccmd-inline-error' });
    }
  }

  private renderList(): void {
    const loc = this.locale;
    const list = this.listHostEl;
    if (!list) return;
    list.empty();

    if (this.items.length === 0) {
      list.createDiv({ text: pt(loc, 'trash.empty'), cls: 'synccmd-muted' });
      return;
    }

    const visible = this.query
      ? this.items.filter((it) => it.path.toLowerCase().includes(this.query))
      : this.items;

    if (visible.length === 0) {
      list.createDiv({ text: pt(loc, 'trash.filterEmpty'), cls: 'synccmd-muted' });
      return;
    }

    for (const it of visible) {
      const card = list.createDiv({ cls: 'synccmd-item-card' });
      const s = new Setting(card)
        .setName(it.path)
        .setDesc(pt(loc, 'trash.deletedAt', { time: new Date(it.ts).toLocaleString() }));

      if (it.kind === 'file' && isTextPath(it.path)) {
        s.addButton((b) => b.setButtonText(pt(loc, 'trash.btnPreview')).onClick(() => void this.previewItem(it)));
      }
      s.addButton((b) =>
        b.setButtonText(pt(loc, 'trash.btnRestore')).setCta().onClick(() => void this.restore(it, b.buttonEl)),
      );
    }
  }

  private async previewItem(it: TrashItem): Promise<void> {
    const loc = this.locale;
    const host = this.previewHostEl;
    if (!host) return;
    const gen = ++this.previewGen;
    host.style.display = '';
    host.empty();
    host.createDiv({ text: pt(loc, 'trash.loading'), cls: 'synccmd-muted' });

    const t = this.deps.transfer;
    try {
      const res = await t.rest.request({ method: 'GET', path: `/vaults/${t.vaultId}/history`, query: { path: it.wire, limit: '50' } });
      if (gen !== this.previewGen) return;
      const last = (res.json() as HistoryRes).versions.find((v) => v.op !== 'delete' && v.hash);
      if (!last) {
        host.empty();
        host.createDiv({ text: pt(loc, 'trash.errLoad', { err: 'no content' }), cls: 'synccmd-muted' });
        return;
      }
      const bytes = await downloadBlob(t, last.hash!);
      if (gen !== this.previewGen) return;
      host.empty();
      host.createDiv({ text: pt(loc, 'trash.previewTitle', { path: it.path }), cls: 'synccmd-info-name' });
      host.createEl('pre', { cls: 'synccmd-preview-box', text: new TextDecoder().decode(bytes) });
    } catch (e) {
      if (gen === this.previewGen) {
        host.empty();
        host.createDiv({ text: pt(loc, 'trash.errLoad', { err: (e as Error).message }), cls: 'synccmd-inline-error' });
      }
    }
  }

  private async restore(it: TrashItem, btnEl: HTMLButtonElement): Promise<void> {
    const loc = this.locale;
    const t = this.deps.transfer;
    btnEl.disabled = true;
    btnEl.setText(pt(loc, 'trash.btnRestoring'));
    try {
      if (it.kind === 'dir') {
        // У папки нет содержимого и истории блобов — просто создаём её заново.
        await this.deps.restoreDir(it.path);
      } else {
        const res = await t.rest.request({ method: 'GET', path: `/vaults/${t.vaultId}/history`, query: { path: it.wire, limit: '50' } });
        const last = (res.json() as HistoryRes).versions.find((v) => v.op !== 'delete' && v.hash);
        if (!last) {
          new Notice(pt(loc, 'trash.contentExpired'));
          btnEl.disabled = false;
          btnEl.setText(pt(loc, 'trash.btnRestore'));
          return;
        }
        await this.deps.restore(it.path, await downloadBlob(t, last.hash!));
      }
      this.items = this.items.filter((x) => x.wire !== it.wire);
      new Notice(pt(loc, 'trash.restored', { path: it.path }));
      this.renderList();
    } catch (e) {
      btnEl.disabled = false;
      btnEl.setText(pt(loc, 'trash.btnRestore'));
      new Notice(pt(loc, 'trash.errLoad', { err: (e as Error).message }));
    }
  }

  override onClose(): void {
    this.previewGen++;
    this.contentEl.empty();
  }
}
