import { Modal, Notice, TFile, setIcon, type App } from 'obsidian';
import type { SyncActivityEvent, SyncStatus } from '@sync-cmd/engine';
import { findConflictPairs } from '../conflicts.js';
import { platformLabel } from '../deviceIdentity.js';
import { pt, type PluginLocale } from '../i18n.js';
import { isHiddenPath } from '../publish/logic.js';
import { isPaired } from '../settings.js';
import type SyncCmdPlugin from '../main.js';
import { statusLine, hhmm } from './statusLine.js';
import { formatActivityAction } from '../activityLog.js';

type ActivityFilter = 'all' | 'conflict' | 'error';

const BUSY_MIN_MS = 700;

/**
 * Единый центр управления Sync.CMD: статус, прогресс, ошибки/конфликты,
 * быстрые действия (в том числе для текущей заметки и на мобильных) и лента активности.
 */
export class SyncCenterModal extends Modal {
  private unsubscribe: (() => void) | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private busyUntil = 0;
  private filter: ActivityFilter = 'all';
  private lastActivitySig = '';

  private heroStatusEl: HTMLElement | null = null;
  private progressHostEl: HTMLElement | null = null;
  private calloutsEl: HTMLElement | null = null;
  private syncBtnEl: HTMLButtonElement | null = null;
  private conflictsBtnEl: HTMLButtonElement | null = null;
  private activityHostEl: HTMLElement | null = null;

  constructor(app: App, private readonly plugin: SyncCmdPlugin) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('synccmd-modal');
    this.render();
    this.unsubscribe = this.plugin.onStatusChange(() => this.refreshDynamic());
    this.ticker = setInterval(() => this.refreshDynamic(), 1000);
  }

  override onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.lastActivitySig = '';
    const s = this.plugin.settings;
    const loc = s.locale;

    this.titleEl.setText(pt(loc, 'hub.title'));

    if (!isPaired(s)) {
      const card = contentEl.createDiv({ cls: 'synccmd-card' });
      const top = card.createDiv({ cls: 'synccmd-hero-top' });
      const title = top.createDiv({ cls: 'synccmd-hero-title' });
      title.createSpan({ cls: 'synccmd-dot' });
      title.createSpan({ text: pt(loc, 'hub.notPairedTitle') });
      card.createDiv({ cls: 'synccmd-hero-sub', text: pt(loc, 'hub.notPairedDesc') });

      if (this.plugin.foreignCopy) {
        const warn = contentEl.createDiv({ cls: 'synccmd-callout is-warn' });
        warn.createDiv({
          cls: 'synccmd-callout-text',
          text: pt(loc, 'conn.foreignCopy', {
            device: this.plugin.foreignCopy.deviceName,
            platform: this.plugin.foreignCopy.platform ? platformLabel(this.plugin.foreignCopy.platform) : '?',
          }),
        });
      }

      const actions = contentEl.createDiv({ cls: 'synccmd-actions' });
      const pairBtn = actions.createEl('button', { cls: 'mod-cta', text: pt(loc, 'hub.pairPrimary') });
      pairBtn.addEventListener('click', () => {
        this.close();
        this.plugin.openPairing();
      });
      const settingsBtn = actions.createEl('button', { text: pt(loc, 'hub.openSettings') });
      settingsBtn.addEventListener('click', () => {
        this.close();
        this.plugin.openSettingsTab();
      });
      return;
    }

    // 1. Hero status card
    const hero = contentEl.createDiv({ cls: 'synccmd-card' });
    this.heroStatusEl = hero.createDiv();
    hero.createDiv({
      cls: 'synccmd-hero-sub',
      text: `${s.vaultName ?? s.vaultId ?? ''} · ${pt(loc, 'conn.vaultLine', {
        url: s.serverUrl,
        device: s.deviceName,
        e2ee: '',
      }).replace(/\s*·\s*$/, '')}`,
    });
    this.progressHostEl = hero.createDiv();
    this.renderChips(hero, loc);

    // 2. Callout banners (conflicts, offline, server space, wifi)
    this.calloutsEl = contentEl.createDiv();

    // 3. Quick Actions grid
    const actionsHead = contentEl.createDiv({ cls: 'synccmd-section-head' });
    actionsHead.createEl('h3', { text: pt(loc, 'hub.actionsHeading') });

    const grid = contentEl.createDiv({ cls: 'synccmd-hub-grid' });
    this.syncBtnEl = this.makeActionButton(grid, 'refresh-cw', pt(loc, 'btn.syncNow'), true, () => {
      if (!this.plugin.runner) return;
      this.busyUntil = Date.now() + BUSY_MIN_MS;
      this.plugin.runner.trigger('manual');
      this.refreshDynamic();
    });

    this.makeActionButton(grid, s.paused ? 'play' : 'pause', pt(loc, s.paused ? 'hub.btnResume' : 'hub.btnPause'), false, () => {
      void this.plugin.setPaused(!this.plugin.settings.paused).then(() => this.render());
    });

    this.conflictsBtnEl = this.makeActionButton(grid, 'alert-triangle', pt(loc, 'btn.conflicts'), false, () => {
      this.close();
      this.plugin.openConflicts(() => {
        if (this.contentEl.isConnected) this.refreshDynamic();
      });
    });

    const activeFile = this.app.workspace.getActiveFile();
    const histBtn = this.makeActionButton(grid, 'history', pt(loc, 'hub.btnActiveHistory'), false, () => {
      if (!activeFile) {
        new Notice(pt(loc, 'notice.noActiveFile'));
        return;
      }
      this.close();
      this.plugin.openHistory(activeFile.path);
    });
    if (!activeFile) histBtn.disabled = true;

    const canPublishActive = Boolean(
      activeFile &&
      activeFile.extension === 'md' &&
      !isHiddenPath(activeFile.path) &&
      this.plugin.publish.available,
    );
    if (!s.e2eeKeys) {
      const pubBtn = this.makeActionButton(grid, 'globe', pt(loc, 'hub.btnActivePublish'), false, () => {
        if (!activeFile) {
          new Notice(pt(loc, 'notice.noActiveFile'));
          return;
        }
        this.close();
        this.plugin.publish.open('note', activeFile.path);
      });
      if (!canPublishActive) pubBtn.disabled = true;
    }

    this.makeActionButton(grid, 'trash-2', pt(loc, 'btn.trash'), false, () => {
      this.close();
      this.plugin.openTrash();
    });

    // 4. Management section (add device, web panel, plugin settings)
    const manageHead = contentEl.createDiv({ cls: 'synccmd-section-head' });
    manageHead.createEl('h3', { text: pt(loc, 'hub.manageHeading') });

    const manageGrid = contentEl.createDiv({ cls: 'synccmd-hub-grid synccmd-manage-grid' });
    this.makeActionButton(manageGrid, 'qr-code', pt(loc, 'hub.btnAddDevice'), false, () => {
      this.close();
      this.plugin.openAddDevice();
    });

    this.makeActionButton(manageGrid, 'external-link', pt(loc, 'btn.openPanel'), false, () => {
      window.open(s.serverUrl, '_blank');
    });

    this.makeActionButton(manageGrid, 'settings', pt(loc, 'hub.openSettings'), false, () => {
      this.close();
      this.plugin.openSettingsTab();
    });

    // 5. Activity feed preview + filter pills
    const actHead = contentEl.createDiv({ cls: 'synccmd-section-head' });
    actHead.createEl('h3', { text: pt(loc, 'hub.activityHeading') });
    const fullLogBtn = actHead.createEl('button', { cls: 'synccmd-btn-sm', text: pt(loc, 'hub.openFullActivity') });
    fullLogBtn.addEventListener('click', () => {
      this.close();
      this.plugin.openActivity();
    });

    const pills = contentEl.createDiv({ cls: 'synccmd-filter-pills' });
    this.renderFilterPills(pills, loc);
    this.activityHostEl = contentEl.createDiv();

    this.refreshDynamic();
  }

  private renderChips(hero: HTMLElement, loc: PluginLocale): void {
    const s = this.plugin.settings;
    const chips = hero.createDiv({ cls: 'synccmd-chips' });
    const mode = this.plugin.transportMode();
    if (mode === 'ws') chips.createSpan({ cls: 'synccmd-chip is-accent', text: pt(loc, 'hub.chipTransportWs') });
    else if (mode === 'poll') chips.createSpan({ cls: 'synccmd-chip', text: pt(loc, 'hub.chipTransportPoll') });

    const peers = this.plugin.livePeerCount();
    if (peers > 0) chips.createSpan({ cls: 'synccmd-chip is-accent', text: pt(loc, 'hub.chipPeers', { n: peers }) });

    if (s.e2eeKeys) chips.createSpan({ cls: 'synccmd-chip', text: pt(loc, 'hub.chipE2ee') });
    if (s.liveEditing) chips.createSpan({ cls: 'synccmd-chip', text: pt(loc, 'hub.chipLive') });
    if (s.syncObsidianDir) chips.createSpan({ cls: 'synccmd-chip', text: pt(loc, 'hub.chipObsidian') });
    if (s.attachmentsWifiOnly) chips.createSpan({ cls: 'synccmd-chip', text: pt(loc, 'hub.chipWifiOnly') });
  }

  private makeActionButton(
    parent: HTMLElement,
    iconName: string,
    label: string,
    cta: boolean,
    onClick: () => void,
  ): HTMLButtonElement {
    const btn = parent.createEl('button', { cls: `synccmd-hub-btn${cta ? ' mod-cta' : ''}` });
    const iconSpan = btn.createSpan({ cls: 'synccmd-hub-btn-icon' });
    setIcon(iconSpan, iconName);
    btn.createSpan({ cls: 'synccmd-hub-btn-label', text: label });
    btn.addEventListener('click', onClick);
    return btn;
  }

  private renderFilterPills(container: HTMLElement, loc: PluginLocale): void {
    container.empty();
    const defs: Array<{ id: ActivityFilter; label: string }> = [
      { id: 'all', label: pt(loc, 'act.filterAll') },
      { id: 'conflict', label: pt(loc, 'act.filterConflicts') },
      { id: 'error', label: pt(loc, 'act.filterErrors') },
    ];
    for (const def of defs) {
      const btn = container.createEl('button', {
        cls: `synccmd-pill-btn${this.filter === def.id ? ' is-active' : ''}`,
        text: def.label,
      });
      btn.addEventListener('click', () => {
        this.filter = def.id;
        this.lastActivitySig = '';
        this.renderFilterPills(container, loc);
        this.renderActivity(loc);
      });
    }
  }

  private refreshDynamic(): void {
    const s = this.plugin.settings;
    if (!isPaired(s) || !this.heroStatusEl || !this.progressHostEl || !this.calloutsEl) return;
    const loc = s.locale;
    const st: SyncStatus | null = this.plugin.status();
    const conflictCount = findConflictPairs(
      this.app.vault.getFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size })),
    ).length;

    const { text, tone } = statusLine(st, {
      paused: s.paused,
      paired: true,
      busyUntil: this.busyUntil,
      locale: loc,
    });
    const dotTone = tone === 'off' ? '' : `synccmd-${tone}`;

    // Hero status line
    this.heroStatusEl.empty();
    const top = this.heroStatusEl.createDiv({ cls: 'synccmd-hero-top' });
    const title = top.createDiv({ cls: 'synccmd-hero-title' });
    title.createSpan({ cls: `synccmd-dot ${dotTone}`.trim() });
    title.createSpan({ text });

    // Progress bar when syncing
    this.progressHostEl.empty();
    const isSyncing = tone === 'busy' && !s.paused;
    if (isSyncing) {
      const bar = this.progressHostEl.createDiv({ cls: 'synccmd-progress' });
      const fill = bar.createDiv({ cls: 'synccmd-progress-fill' });
      const p = st?.progress;
      if (p && p.bytesTotal > 0) {
        const pct = Math.min(100, Math.max(4, Math.round((p.bytesDone / p.bytesTotal) * 100)));
        fill.style.width = `${pct}%`;
      } else if (p && p.total > 0) {
        const pct = Math.min(100, Math.max(4, Math.round((p.done / p.total) * 100)));
        fill.style.width = `${pct}%`;
      } else {
        fill.addClass('is-indeterminate');
      }
    }

    // Callouts
    this.calloutsEl.empty();
    if (conflictCount > 0) {
      this.addCallout(
        this.calloutsEl,
        'warn',
        pt(loc, 'hub.calloutConflicts', { n: conflictCount }),
        pt(loc, 'notice.conflictAction'),
        () => {
          this.close();
          this.plugin.openConflicts();
        },
      );
    }
    const level = this.plugin.getServerLevel();
    if (level === 'stop') {
      this.addCallout(this.calloutsEl, 'error', pt(loc, 'hub.calloutServerFull'));
    } else if (level === 'warn') {
      this.addCallout(this.calloutsEl, 'warn', pt(loc, 'hub.calloutLowSpace'));
    }
    if (st?.state === 'offline') {
      this.addCallout(this.calloutsEl, 'warn', pt(loc, 'hub.calloutOffline'));
    } else if (st?.state === 'error' && st.lastError) {
      this.addCallout(this.calloutsEl, 'error', st.lastError);
    }
    if ((st?.waitingWifi ?? 0) > 0) {
      this.addCallout(this.calloutsEl, 'info', pt(loc, 'hub.calloutWaitingWifi', { n: st!.waitingWifi }));
    }

    // Sync & conflict button dynamic labels
    if (this.syncBtnEl) {
      const labelEl = this.syncBtnEl.querySelector('.synccmd-hub-btn-label');
      if (labelEl) labelEl.textContent = pt(loc, tone === 'busy' ? 'btn.syncing' : 'btn.syncNow');
      this.syncBtnEl.disabled = s.paused || tone === 'busy';
    }
    if (this.conflictsBtnEl) {
      const labelEl = this.conflictsBtnEl.querySelector('.synccmd-hub-btn-label');
      if (labelEl) {
        labelEl.textContent = conflictCount > 0 ? pt(loc, 'btn.conflictsCount', { n: conflictCount }) : pt(loc, 'btn.conflicts');
      }
    }

    this.renderActivity(loc);
  }

  private addCallout(
    parent: HTMLElement,
    kind: 'warn' | 'error' | 'info',
    text: string,
    actionLabel?: string,
    onAction?: () => void,
  ): void {
    const box = parent.createDiv({ cls: `synccmd-callout is-${kind}` });
    box.createSpan({ cls: 'synccmd-callout-text', text });
    if (actionLabel && onAction) {
      const btn = box.createEl('button', { cls: 'mod-cta', text: actionLabel });
      btn.addEventListener('click', onAction);
    }
  }

  private renderActivity(loc: PluginLocale): void {
    if (!this.activityHostEl) return;

    const all = this.plugin.activity.entries();
    const sig = `${this.filter}:${all.length}:${all[0]?.ts ?? 0}:${all[0]?.path ?? ''}`;
    if (sig === this.lastActivitySig) return;
    this.lastActivitySig = sig;

    this.activityHostEl.empty();
    if (all.length === 0) {
      this.activityHostEl.createEl('p', { text: pt(loc, 'hub.activityEmpty'), cls: 'synccmd-muted' });
      return;
    }
    const filtered: SyncActivityEvent[] = all.filter((ev) => {
      if (this.filter === 'conflict') return ev.action === 'conflict';
      if (this.filter === 'error') return ev.action === 'error';
      return true;
    }).slice(0, 12);

    if (filtered.length === 0) {
      this.activityHostEl.createEl('p', { text: pt(loc, 'act.filterEmpty'), cls: 'synccmd-muted' });
      return;
    }

    const list = this.activityHostEl.createDiv({ cls: 'synccmd-scroll-list' });
    for (const ev of filtered) {
      const row = list.createDiv({ cls: 'synccmd-rule-row' });
      const left = row.createDiv();
      left.createSpan({ text: `${hhmm(ev.ts)} · ${formatActivityAction(ev.action, loc)}: ` });
      left.createSpan({ cls: 'synccmd-rule-path', text: ev.path });
      if (ev.detail) left.createDiv({ cls: 'synccmd-muted', text: ev.detail });

      const af = this.app.vault.getAbstractFileByPath(ev.path);
      if (af instanceof TFile) {
        const openBtn = row.createEl('button', { text: pt(loc, 'act.openNote') });
        openBtn.addEventListener('click', () => {
          this.close();
          void this.app.workspace.getLeaf(false).openFile(af);
        });
      }
    }
  }
}
