import { Modal, Setting, type App } from 'obsidian';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import type { InitialDiffSummary } from '../initialDiff.js';
import { confirmAction } from './confirmModal.js';

export type InitialLink = 'both' | 'server' | 'local';

/**
 * Первое подключение, когда заметки есть и на сервере, и в этом vault (спека 6.9):
 * решение принимается один раз для всех расхождений, а не по каждому файлу.
 */
export class InitialLinkModal extends Modal {
  private chosen: InitialLink | null = null;

  constructor(
    app: App,
    private readonly counts: { local: number; server: number },
    private readonly onDone: (policy: InitialLink | null) => void,
    private readonly loadDiff?: () => Promise<InitialDiffSummary>,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    const loc = this.locale;
    this.modalEl.addClass('synccmd-modal');
    this.titleEl.setText(pt(loc, 'init.title'));
    contentEl.createEl('p', {
      text: pt(loc, 'init.summary', { server: this.counts.server, local: this.counts.local }),
      cls: 'synccmd-muted',
    });

    if (this.loadDiff) {
      const diffCard = contentEl.createDiv({ cls: 'synccmd-card' });
      diffCard.createDiv({ text: pt(loc, 'init.loadingDiff'), cls: 'synccmd-muted' });
      void this.renderDiffSummary(diffCard);
    }

    const pick = (p: InitialLink) => {
      this.chosen = p;
      this.onDone(p);
      this.close();
    };

    // Option 1: Safe merge (Recommended)
    const cardBoth = contentEl.createDiv({ cls: 'synccmd-item-card is-recommended' });
    const headBoth = cardBoth.createDiv({ cls: 'synccmd-item-head' });
    headBoth.createDiv({ text: pt(loc, 'init.optBoth.name'), cls: 'synccmd-info-name' });
    headBoth.createSpan({ text: pt(loc, 'init.badgeRecommended'), cls: 'synccmd-badge' });
    new Setting(cardBoth)
      .setDesc(pt(loc, 'init.optBoth.desc'))
      .addButton((b) => b.setButtonText(pt(loc, 'init.optBoth.btn')).setCta().onClick(() => pick('both')));

    // Option 2: Server wins (confirm destructive overwrite)
    const cardServer = contentEl.createDiv({ cls: 'synccmd-item-card' });
    new Setting(cardServer)
      .setName(pt(loc, 'init.optServer.name'))
      .setDesc(pt(loc, 'init.optServer.desc'))
      .addButton((b) => b.setButtonText(pt(loc, 'init.optServer.btn')).onClick(() => {
        void confirmAction(
          this.app,
          pt(loc, 'init.confirmServerTitle'),
          pt(loc, 'init.confirmServerBody'),
          pt(loc, 'init.optServer.btn'),
          { locale: loc },
        ).then((ok) => { if (ok) pick('server'); });
      }));

    // Option 3: Local wins (confirm destructive overwrite)
    const cardLocal = contentEl.createDiv({ cls: 'synccmd-item-card' });
    new Setting(cardLocal)
      .setName(pt(loc, 'init.optLocal.name'))
      .setDesc(pt(loc, 'init.optLocal.desc'))
      .addButton((b) => b.setButtonText(pt(loc, 'init.optLocal.btn')).onClick(() => {
        void confirmAction(
          this.app,
          pt(loc, 'init.confirmLocalTitle'),
          pt(loc, 'init.confirmLocalBody'),
          pt(loc, 'init.optLocal.btn'),
          { locale: loc },
        ).then((ok) => { if (ok) pick('local'); });
      }));
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.chosen) this.onDone(null);
  }

  private async renderDiffSummary(box: HTMLElement): Promise<void> {
    const loc = this.locale;
    try {
      const d = await this.loadDiff!();
      box.empty();
      const totalDiff = d.modified.length + d.onlyLocal.length + d.onlyRemote.length;
      if (totalDiff === 0) {
        box.createDiv({ text: pt(loc, 'init.diffIdentical'), cls: 'synccmd-inline-ok' });
        return;
      }

      box.createDiv({
        text: pt(loc, 'init.diffStats', {
          onlyServer: d.onlyRemote.length,
          onlyLocal: d.onlyLocal.length,
          differ: d.modified.length,
        }),
        cls: 'synccmd-info-name',
      });

      const details = box.createEl('details', { cls: 'synccmd-disclosure' });
      details.createEl('summary', { text: `${pt(loc, 'init.diffSampleHeading')} (${totalDiff})` });
      const list = details.createDiv({ cls: 'synccmd-scroll-list' });
      const addGroup = (title: string, items: string[]) => {
        if (items.length === 0) return;
        list.createDiv({ text: `${title} (${items.length}):`, cls: 'synccmd-info-name' });
        for (const p of items.slice(0, 20)) list.createDiv({ text: `• ${p}`, cls: 'synccmd-rule-path' });
        if (items.length > 20) list.createDiv({ text: pt(loc, 'init.diffMore', { n: items.length - 20 }), cls: 'synccmd-muted' });
      };
      const isEn = resolvePluginLocale(loc) === 'en';
      addGroup(isEn ? 'Modified on both' : 'Изменены на обоих', d.modified);
      addGroup(isEn ? 'Local only' : 'Только на этом устройстве', d.onlyLocal);
      addGroup(isEn ? 'Server only' : 'Только на сервере', d.onlyRemote);
    } catch (e) {
      box.empty();
      box.createDiv({ text: pt(loc, 'init.diffUnavailable', { err: (e as Error).message }), cls: 'synccmd-muted' });
    }
  }
}
