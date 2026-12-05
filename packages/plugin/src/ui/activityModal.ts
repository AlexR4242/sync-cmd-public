import { Modal, Setting, type App } from 'obsidian';
import type { SyncActivityEvent } from '@sync-cmd/engine';
import { formatActivityAction, type ActivityLog } from '../activityLog.js';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';

export class ActivityModal extends Modal {
  private filter: 'all' | 'errors' = 'all';

  constructor(
    app: App,
    private readonly log: ActivityLog,
    private readonly onOpenPath: (path: string) => void,
    private readonly onSyncNow?: () => void,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('synccmd-modal');
    this.render();
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    const loc = this.locale;
    contentEl.empty();
    this.titleEl.setText(pt(loc, 'act.title'));

    const bar = new Setting(contentEl).setName(
      resolvePluginLocale(loc) === 'en' ? `Session events: ${this.log.size}` : `Событий в памяти: ${this.log.size}`,
    );
    if (this.onSyncNow) {
      bar.addButton((b) =>
        b
          .setButtonText(pt(loc, 'btn.syncNow'))
          .setCta()
          .onClick(() => {
            this.onSyncNow?.();
          }),
      );
    }
    bar.addButton((b) =>
      b.setButtonText(pt(loc, 'act.clear')).onClick(() => {
        this.log.clear();
        this.render();
      }),
    );

    const pills = contentEl.createDiv({ cls: 'synccmd-filter-pills' });
    const addPill = (id: 'all' | 'errors', label: string) => {
      const btn = pills.createEl('button', {
        cls: `synccmd-pill-btn${this.filter === id ? ' is-active' : ''}`,
        text: label,
      });
      btn.addEventListener('click', () => {
        this.filter = id;
        this.render();
      });
    };
    addPill('all', pt(loc, 'act.filterAll'));
    addPill('errors', `${pt(loc, 'act.filterConflicts')} & ${pt(loc, 'act.filterErrors')}`);

    const items = this.filter === 'errors' ? this.log.errors() : this.log.entries();
    if (items.length === 0) {
      contentEl.createDiv({
        text: pt(loc, this.log.size === 0 ? 'act.empty' : 'act.filterEmpty'),
        cls: 'synccmd-muted',
      });
      return;
    }

    const list = contentEl.createDiv({ cls: 'synccmd-scroll-list' });
    for (const ev of items) this.renderRow(list, ev);
  }

  private renderRow(list: HTMLElement, ev: SyncActivityEvent): void {
    const loc = this.locale;
    const time = new Date(ev.ts).toLocaleTimeString();
    const label = formatActivityAction(ev.action, loc);
    const meta = [time, label, ev.size !== undefined ? fmtSize(ev.size, loc) : null, ev.detail ?? null].filter(Boolean).join(' · ');
    const card = list.createDiv({ cls: 'synccmd-item-card' });
    const s = new Setting(card).setName(ev.path || (resolvePluginLocale(loc) === 'en' ? '(system)' : '(система)')).setDesc(meta);
    if (ev.path && ev.action !== 'delete-local' && ev.action !== 'delete-remote') {
      s.addButton((b) =>
        b.setButtonText(pt(loc, 'act.openNote')).onClick(() => {
          this.close();
          this.onOpenPath(ev.path);
        }),
      );
    }
  }
}

function fmtSize(n: number, loc?: PluginLocale): string {
  if (resolvePluginLocale(loc) === 'en') {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / 1024 / 1024).toFixed(1)} МБ`;
}
