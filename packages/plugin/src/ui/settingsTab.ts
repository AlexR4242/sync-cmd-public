import { DEFAULT_EXCLUDES, type FileTypeCategory, type SyncStatus } from '@sync-cmd/engine';
import { ButtonComponent, ExtraButtonComponent, Notice, PluginSettingTab, Setting, TextAreaComponent, debounce, type App } from 'obsidian';
import { findConflictPairs } from '../conflicts.js';
import { IS_COMMUNITY_BUILD } from '../community.js';
import { platformLabel } from '../deviceIdentity.js';
import { pt, type PluginLocale } from '../i18n.js';
import { describePublication, describePublishError } from '../publish/logic.js';
import { fetchServerVersion } from '../serverVersion.js';
import { isPaired } from '../settings.js';
import type SyncCmdPlugin from '../main.js';
import { confirmAction } from './confirmModal.js';
import { PanelPasswordModal } from './panelPasswordModal.js';
import { statusLine } from './statusLine.js';

/** Сколько держать «Синхронизация…» после нажатия кнопки, чтобы нажатие было видно. */
const BUSY_MIN_MS = 700;

/**
 * Исключения и порог размера перезапускают движок (а смена исключений — ещё и сверку с сервером целиком):
 * применяем, когда перестали печатать, а не на каждую букву.
 */
const APPLY_AFTER_TYPING_MS = 1500;

export class SyncCmdSettingTab extends PluginSettingTab {
  /** живое состояние: в отдельном окне настроек не видно ни строки состояния, ни уведомлений */
  private unsubscribe: (() => void) | null = null;
  private unsubscribePublish: (() => void) | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private readonly applyExcludes = debounce((v: string) => {
    const lines = v.split('\n').map((l) => l.trim()).filter(Boolean);
    void this.plugin.updateSettings({ excludes: lines }, true);
  }, APPLY_AFTER_TYPING_MS, true);
  private readonly applyMaxFile = debounce((v: string) => {
    const n = Number(v.trim());
    void this.plugin.updateSettings({ maxFileMb: v.trim() === '' || !Number.isFinite(n) || n <= 0 ? null : n }, true);
  }, APPLY_AFTER_TYPING_MS, true);
  private busyUntil = 0;

  constructor(app: App, private readonly plugin: SyncCmdPlugin) {
    super(app, plugin);
  }

  override hide(): void {
    this.stopWatching();
    this.applyExcludes.run();
    this.applyMaxFile.run();
    super.hide();
  }

  private stopWatching(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribePublish?.();
    this.unsubscribePublish = null;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  override display(): void {
    const { containerEl } = this;
    this.stopWatching();
    containerEl.empty();
    containerEl.addClass('synccmd-modal');
    const s = this.plugin.settings;
    const loc = s.locale;

    this.renderHero(containerEl, loc);

    if (isPaired(s)) {
      this.renderManagement(containerEl, loc);
      this.renderPublications(containerEl);
    }

    // --- Основное -------------------------------------------------------------------------
    new Setting(containerEl).setName(pt(loc, 'set.section.core')).setHeading();

    new Setting(containerEl)
      .setName(pt(loc, 'set.locale.name'))
      .setDesc(pt(loc, 'set.locale.desc'))
      .addDropdown((d) =>
        d
          .addOption('auto', pt(loc, 'set.locale.auto'))
          .addOption('ru', pt(loc, 'set.locale.ru'))
          .addOption('en', pt(loc, 'set.locale.en'))
          .setValue(s.locale ?? 'auto')
          .onChange((v) => {
            void this.plugin.updateSettings({ locale: v as PluginLocale }).then(() => this.display());
          }),
      );

    new Setting(containerEl)
      .setName(pt(loc, 'set.paused.name'))
      .setDesc(pt(loc, 'set.paused.desc'))
      .addToggle((t) => t.setValue(s.paused).onChange((v) => void this.plugin.setPaused(v)));

    new Setting(containerEl)
      .setName(pt(loc, 'set.deviceName.name'))
      .setDesc(pt(loc, 'set.deviceName.desc'))
      .addText((t) => t.setValue(s.deviceName).onChange((v) => void this.plugin.updateSettings({ deviceName: v.trim() || s.deviceName })));

    new Setting(containerEl)
      .setName(pt(loc, 'set.live.name'))
      .setDesc(pt(loc, 'set.live.desc'))
      .addToggle((t) => t.setValue(s.liveEditing).onChange((v) => { void this.plugin.updateSettings({ liveEditing: v }); this.plugin.setLiveEditing(v); }));

    new Setting(containerEl)
      .setName(pt(loc, 'set.syncObsidian.name'))
      .setDesc(pt(loc, 'set.syncObsidian.desc'))
      .addToggle((t) => t.setValue(s.syncObsidianDir).onChange((v) => void this.plugin.updateSettings({ syncObsidianDir: v }, true).then(() => this.display())));

    if (s.syncObsidianDir) {
      const nested = containerEl.createDiv({ cls: 'synccmd-nested-settings' });
      new Setting(nested)
        .setName(pt(loc, 'set.syncPlugins.name'))
        .setDesc(pt(loc, 'set.syncPlugins.desc'))
        .addToggle((t) => t.setValue(s.syncPluginStates).onChange((v) => void this.plugin.updateSettings({ syncPluginStates: v }, true)));

      new Setting(nested)
        .setName(pt(loc, 'set.syncAppearance.name'))
        .setDesc(pt(loc, 'set.syncAppearance.desc'))
        .addToggle((t) => t.setValue(!s.localAppearance).onChange((v) => void this.plugin.updateSettings({ localAppearance: !v }, true)));

      new Setting(nested)
        .setName(pt(loc, 'set.syncHotkeys.name'))
        .setDesc(pt(loc, 'set.syncHotkeys.desc'))
        .addToggle((t) => t.setValue(!s.localHotkeys).onChange((v) => void this.plugin.updateSettings({ localHotkeys: !v }, true)));
    }

    // --- Вложения и исключения (сворачиваемый блок) ---------------------------------------
    const rulesBox = containerEl.createEl('details', { cls: 'synccmd-disclosure' });
    rulesBox.createEl('summary', { text: pt(loc, 'set.section.rules') });

    new Setting(rulesBox)
      .setName(pt(loc, 'set.wifiOnly.name'))
      .setDesc(pt(loc, 'set.wifiOnly.desc'))
      .addToggle((t) => t.setValue(s.attachmentsWifiOnly).onChange((v) => void this.plugin.updateSettings({ attachmentsWifiOnly: v })));

    new Setting(rulesBox).setName(pt(loc, 'heading.fileTypes')).setHeading();
    const typeItems: [FileTypeCategory, string, string][] = [
      ['images', pt(loc, 'ft.images.name'), pt(loc, 'ft.images.desc')],
      ['audio', pt(loc, 'ft.audio.name'), pt(loc, 'ft.audio.desc')],
      ['video', pt(loc, 'ft.video.name'), pt(loc, 'ft.video.desc')],
      ['pdf', pt(loc, 'ft.pdf.name'), pt(loc, 'ft.pdf.desc')],
      ['other', pt(loc, 'ft.other.name'), pt(loc, 'ft.other.desc')],
    ];
    for (const [key, name, desc] of typeItems) {
      new Setting(rulesBox)
        .setName(name)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(s.fileTypes[key]).onChange((v) => {
            void this.plugin.updateSettings({ fileTypes: { ...this.plugin.settings.fileTypes, [key]: v } }, true);
          }),
        );
    }

    new Setting(rulesBox)
      .setName(pt(loc, 'set.maxFile.name'))
      .setDesc(pt(loc, 'set.maxFile.desc'))
      .addText((t) =>
        t.setPlaceholder(pt(loc, 'set.maxFile.ph')).setValue(s.maxFileMb === null ? '' : String(s.maxFileMb)).onChange((v) => this.applyMaxFile(v)),
      );

    const ex = rulesBox.createDiv({ cls: 'synccmd-block' });
    const exHead = ex.createDiv({ cls: 'synccmd-block-head' });
    const exTitle = exHead.createDiv();
    exTitle.createDiv({ cls: 'synccmd-info-name', text: pt(loc, 'set.excludes.name') });
    exTitle.createDiv({ cls: 'setting-item-description', text: pt(loc, 'set.excludes.desc') });
    new ExtraButtonComponent(exHead)
      .setIcon('reset')
      .setTooltip(pt(loc, 'btn.reset'))
      .onClick(() => {
        this.applyExcludes.cancel();
        void this.plugin.updateSettings({ excludes: [...DEFAULT_EXCLUDES] }, true);
        this.display();
      });
    new ButtonComponent(exHead).setButtonText(pt(loc, 'btn.previewRules')).onClick(() => this.plugin.openRulesPreview());
    const exArea = new TextAreaComponent(ex);
    exArea.inputEl.rows = 8;
    exArea.inputEl.addClass('synccmd-textarea');
    exArea.setValue(s.excludes.join('\n')).onChange((v) => this.applyExcludes(v));

    // --- Дополнительно и диагностика (сворачиваемый блок) ---------------------------------
    const advBox = containerEl.createEl('details', { cls: 'synccmd-disclosure' });
    advBox.createEl('summary', { text: pt(loc, 'set.section.advanced') });

    if (!IS_COMMUNITY_BUILD) {
      const pending = this.plugin.selfUpdate.pending;
      new Setting(advBox)
        .setName(pt(loc, 'set.autoUpdate.name'))
        .setDesc(pt(loc, 'set.autoUpdate.desc', {
          version: this.plugin.manifest.version,
          pending: pending ? pt(loc, 'set.autoUpdate.pending', { version: pending }) : '',
        }))
        .addToggle((t) => t.setValue(s.autoUpdate).onChange((v) => void this.plugin.updateSettings({ autoUpdate: v }, true)));
    }

    if (s.serverUrl) {
      new Setting(advBox)
        .setName(pt(loc, 'set.panelPwd.name'))
        .setDesc(pt(loc, 'set.panelPwd.desc'))
        .addButton((b) => b.setButtonText(pt(loc, 'btn.change')).onClick(() => new PanelPasswordModal(this.app, s.serverUrl, loc).open()));
    }

    new Setting(advBox)
      .setName(pt(loc, 'set.diag.name'))
      .setDesc(pt(loc, 'set.diag.desc'))
      .addButton((b) => b.setButtonText(pt(loc, 'btn.copyDiag')).onClick(() => void this.plugin.copyDiagnostics()));

    // --- Опасная зона ---------------------------------------------------------------------
    if (isPaired(s)) {
      const danger = containerEl.createDiv({ cls: 'synccmd-danger-zone' });
      new Setting(danger)
        .setName(pt(loc, 'set.section.danger'))
        .setDesc(pt(loc, 'set.danger.unpairDesc'))
        .addButton((b) =>
          b
            .setButtonText(pt(loc, 'btn.unpair'))
            .setWarning()
            .onClick(() => {
              void confirmAction(
                this.app,
                pt(loc, 'set.hero.unpairConfirmTitle'),
                pt(loc, 'set.hero.unpairConfirmBody'),
                pt(loc, 'set.hero.unpairConfirmBtn'),
                { locale: loc },
              ).then((ok) => {
                if (!ok) return;
                void this.plugin.unpair().then(() => this.display());
              });
            }),
        );
    }
  }

  private renderHero(containerEl: HTMLElement, loc: PluginLocale): void {
    const s = this.plugin.settings;
    new Setting(containerEl).setName(pt(loc, 'heading.connection')).setHeading();

    const card = containerEl.createDiv({ cls: 'synccmd-card' });
    if (!isPaired(s)) {
      const top = card.createDiv({ cls: 'synccmd-hero-top' });
      const title = top.createDiv({ cls: 'synccmd-hero-title' });
      title.createSpan({ cls: 'synccmd-dot' });
      title.createSpan({ text: pt(loc, 'conn.notPaired') });
      card.createDiv({ cls: 'synccmd-hero-sub', text: pt(loc, 'conn.needPairing') });

      if (this.plugin.foreignCopy) {
        const warn = card.createDiv({ cls: 'synccmd-callout is-warn' });
        warn.style.marginTop = '10px';
        warn.createDiv({
          cls: 'synccmd-callout-text',
          text: pt(loc, 'conn.foreignCopy', {
            device: this.plugin.foreignCopy.deviceName,
            platform: this.plugin.foreignCopy.platform ? platformLabel(this.plugin.foreignCopy.platform) : '?',
          }),
        });
      }

      const actions = card.createDiv({ cls: 'synccmd-actions' });
      actions.style.marginTop = '12px';
      actions.style.marginBottom = '0';
      new ButtonComponent(actions)
        .setButtonText(pt(loc, 'btn.pair'))
        .setCta()
        .onClick(() => this.plugin.openPairing(() => this.display()));
      if (s.serverUrl) {
        new ButtonComponent(actions)
          .setButtonText(pt(loc, 'btn.openPanel'))
          .onClick(() => { window.open(s.serverUrl, '_blank'); });
      }
      return;
    }

    const top = card.createDiv({ cls: 'synccmd-hero-top' });
    const title = top.createDiv({ cls: 'synccmd-hero-title' });
    const dot = title.createSpan({ cls: 'synccmd-dot' });
    const stateText = title.createSpan();

    card.createDiv({
      cls: 'synccmd-hero-sub',
      text: `${s.vaultName ?? s.vaultId ?? ''} · ${pt(loc, 'conn.vaultLine', { url: s.serverUrl, device: s.deviceName, e2ee: s.e2eeKeys ? pt(loc, 'conn.e2eeTag') : '' })}`,
    });

    const versions = card.createDiv({
      cls: 'synccmd-hero-sub',
      text: pt(loc, 'conn.versionsLoading', { plugin: this.plugin.manifest.version }),
    });
    void fetchServerVersion(s.serverUrl).then((v) => {
      this.plugin.serverVersion = v;
      if (versions.isConnected) {
        versions.setText(pt(loc, 'conn.versions', { server: v ?? pt(loc, 'conn.versionUnknown'), plugin: this.plugin.manifest.version }));
      }
    });

    const progressHost = card.createDiv();

    const conflictCount = () =>
      findConflictPairs(this.app.vault.getFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size }))).length;

    const actions = card.createDiv({ cls: 'synccmd-actions' });
    actions.style.marginTop = '12px';
    actions.style.marginBottom = '0';

    new ButtonComponent(actions)
      .setButtonText(pt(loc, 'set.hero.openHub'))
      .setCta()
      .onClick(() => this.plugin.openHub());

    const syncBtn = new ButtonComponent(actions).setButtonText(pt(loc, 'btn.syncNow'));
    const conflictsBtn = new ButtonComponent(actions).setButtonText(
      conflictCount() > 0 ? pt(loc, 'btn.conflictsCount', { n: conflictCount() }) : pt(loc, 'btn.conflicts'),
    );
    conflictsBtn.onClick(() =>
      this.plugin.openConflicts(() => {
        const n = conflictCount();
        conflictsBtn.setButtonText(n > 0 ? pt(loc, 'btn.conflictsCount', { n }) : pt(loc, 'btn.conflicts'));
      }),
    );
    new ButtonComponent(actions).setButtonText(pt(loc, 'btn.trash')).onClick(() => this.plugin.openTrash());
    new ButtonComponent(actions).setButtonText(pt(loc, 'btn.activity')).onClick(() => this.plugin.openActivity());

    const render = (st: SyncStatus | null): void => {
      const line = statusLine(st, {
        paused: this.plugin.settings.paused,
        paired: isPaired(this.plugin.settings),
        busyUntil: this.busyUntil,
        locale: loc,
      });
      stateText.setText(line.text);
      dot.className = `synccmd-dot synccmd-${line.tone}`;
      const busy = line.tone === 'busy';
      syncBtn.setDisabled(busy).setButtonText(busy ? pt(loc, 'btn.syncing') : pt(loc, 'btn.syncNow'));

      progressHost.empty();
      if (busy && !this.plugin.settings.paused) {
        const bar = progressHost.createDiv({ cls: 'synccmd-progress' });
        const fill = bar.createDiv({ cls: 'synccmd-progress-fill' });
        const p = st?.progress;
        if (p && p.bytesTotal > 0) {
          fill.style.width = `${Math.min(100, Math.max(4, Math.round((p.bytesDone / p.bytesTotal) * 100)))}%`;
        } else if (p && p.total > 0) {
          fill.style.width = `${Math.min(100, Math.max(4, Math.round((p.done / p.total) * 100)))}%`;
        } else {
          fill.addClass('is-indeterminate');
        }
      }
    };

    syncBtn.onClick(() => {
      this.busyUntil = Date.now() + BUSY_MIN_MS;
      this.plugin.runner?.trigger('manual');
      render(this.plugin.status());
    });
    render(this.plugin.status());
    this.unsubscribe = this.plugin.onStatusChange(render);
    this.ticker = setInterval(() => render(this.plugin.status()), 250);
  }

  /** Управление подключённым устройством: добавление ещё одного устройства и веб-панель. */
  private renderManagement(containerEl: HTMLElement, loc: PluginLocale): void {
    const s = this.plugin.settings;
    new Setting(containerEl).setName(pt(loc, 'heading.manage')).setHeading();

    new Setting(containerEl)
      .setName(pt(loc, 'set.manage.addDevice.name'))
      .setDesc(pt(loc, 'set.manage.addDevice.desc'))
      .addButton((b) => b.setButtonText(pt(loc, 'btn.addDevice')).onClick(() => this.plugin.openAddDevice()));

    if (s.serverUrl) {
      new Setting(containerEl)
        .setName(pt(loc, 'set.manage.panel.name'))
        .setDesc(pt(loc, 'set.manage.panel.desc'))
        .addButton((b) => b.setButtonText(pt(loc, 'btn.openPanel')).onClick(() => { window.open(s.serverUrl, '_blank'); }));
    }
  }

  /** Все публикации хранилища (спека публикации 4.1): ссылка и переход в окно публикации. */
  private renderPublications(containerEl: HTMLElement): void {
    const ctl = this.plugin.publish;
    const loc = this.plugin.settings.locale;
    new Setting(containerEl).setName(pt(loc, 'heading.publications')).setHeading();
    const box = containerEl.createDiv();
    const render = (): void => {
      box.empty();
      const list = ctl.list;
      const note = (text: string): void => {
        box.createDiv({ cls: 'setting-item-description synccmd-info', text });
      };
      if (!list) return note(pt(loc, 'pub.loading'));
      if (list.reason) return note(describePublishError(list.reason === 'e2ee' ? 'e2ee' : 'publish-disabled', undefined, loc));
      if (list.publications.length === 0) return note(pt(loc, 'pub.empty'));
      for (const p of list.publications) {
        const card = box.createDiv({ cls: 'synccmd-item-card' });
        new Setting(card)
          .setName(p.path)
          .setDesc(describePublication(p, loc))
          .addButton((b) =>
            b
              .setButtonText(pt(loc, 'btn.copyLink'))
              .onClick(() => void navigator.clipboard.writeText(p.url).then(() => new Notice(pt(loc, 'notice.linkCopied')))),
          )
          .addButton((b) => b.setButtonText(pt(loc, 'btn.configure')).onClick(() => ctl.open(p.kind, p.path)));
      }
    };
    render();
    this.unsubscribePublish = ctl.onChange(render);
    void ctl.refresh(true);
  }
}

export function describeState(state: string, locale?: PluginLocale): string {
  switch (state) {
    case 'idle': return pt(locale, 'state.idle');
    case 'syncing': return pt(locale, 'state.syncing');
    case 'offline': return pt(locale, 'state.offline');
    case 'error': return pt(locale, 'state.error');
    case 'paused': return pt(locale, 'state.paused');
    case 'unpaired': return pt(locale, 'state.unpaired');
    default: return state;
  }
}
