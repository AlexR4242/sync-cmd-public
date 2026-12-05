import { Modal, type App } from 'obsidian';
import { previewRules, Rules, type RulesPreviewEntry } from '@sync-cmd/engine';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';

export class RulesPreviewModal extends Modal {
  constructor(
    app: App,
    private readonly entries: RulesPreviewEntry[],
    private readonly rules: Rules,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    const loc = this.locale;
    this.modalEl.addClass('synccmd-modal');
    contentEl.empty();
    this.titleEl.setText(pt(loc, 'rules.title'));
    const res = previewRules(this.entries, this.rules, 40);

    const card = contentEl.createDiv({ cls: 'synccmd-card' });
    card.createDiv({
      text: resolvePluginLocale(loc) === 'en'
        ? `Synced: ${res.includedCount} · Excluded: ${res.excludedCount}`
        : `Синхронизируется: ${res.includedCount} · исключено: ${res.excludedCount}`,
      cls: 'synccmd-info-name',
    });

    if (res.excluded.length === 0) {
      contentEl.createDiv({ text: pt(loc, 'rules.empty'), cls: 'synccmd-muted' });
      return;
    }

    const list = contentEl.createDiv({ cls: 'synccmd-scroll-list' });
    for (const item of res.excluded) {
      const row = list.createDiv({ cls: 'synccmd-rule-row' });
      row.createSpan({ text: item.path, cls: 'synccmd-rule-path' });
      row.createSpan({ text: item.reason, cls: 'synccmd-muted' });
    }
    if (res.excludedCount > res.excluded.length) {
      contentEl.createDiv({
        text: pt(loc, 'rules.truncated', { shown: res.excluded.length, total: res.excludedCount }),
        cls: 'synccmd-muted',
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
