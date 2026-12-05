import type { Publication, PublicationKind } from '@sync-cmd/protocol';
import { ButtonComponent, Modal, Notice, Setting, type App } from 'obsidian';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { PublishError, type PublishApi } from '../publish/api.js';
import type { PublishController } from '../publish/controller.js';
import { describePublication, describePublishError, ownPublication } from '../publish/logic.js';
import { confirmAction } from './confirmModal.js';
import { enhancePasswordInput } from './passwordToggle.js';
import { PathPickerModal } from './pathPicker.js';

const MIN_PASSWORD = 6;
const displayName = (path: string): string => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '');

/** Окно публикации папки или заметки: ссылка, пароль, скрытые в disclosure доп. параметры, привязка, снятие. */
export class PublishModal extends Modal {
  private password = '';
  private busy = false;

  constructor(
    app: App,
    private readonly ctl: PublishController,
    private readonly kind: PublicationKind,
    private readonly path: string,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('synccmd-modal');
    this.render();
    void this.ctl.refresh(true).then(() => {
      if (this.contentEl.isConnected) this.render();
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private render(): void {
    const el = this.contentEl;
    const loc = this.locale;
    el.empty();
    const list = this.ctl.list;
    const pub = ownPublication(this.ctl.publications, this.kind, this.path);
    this.titleEl.setText(pt(loc, 'pub.titleTarget', { target: displayName(this.path) }));

    if (list?.reason === 'e2ee') {
      el.createDiv({ cls: 'synccmd-callout is-error' }).createSpan({ text: describePublishError('e2ee', undefined, loc) });
      return;
    }
    if (list?.reason === 'disabled') {
      el.createDiv({ cls: 'synccmd-callout is-warn' }).createSpan({ text: describePublishError('publish-disabled', undefined, loc) });
      return;
    }
    if (pub) this.renderPublished(pub);
    else this.renderNew(list === null);
  }

  private renderNew(loading: boolean): void {
    const el = this.contentEl;
    const loc = this.locale;
    el.createEl('p', {
      cls: 'synccmd-muted',
      text: pt(loc, this.kind === 'folder' ? 'pub.publicFolder' : 'pub.publicNote'),
    });

    new Setting(el)
      .setName(pt(loc, 'pub.pwd.name'))
      .setDesc(pt(loc, 'pub.pwd.desc'))
      .addText((t) => {
        enhancePasswordInput(t.inputEl, loc);
        t.setPlaceholder(pt(loc, 'pub.pwd.ph')).setValue(this.password).onChange((v) => { this.password = v; });
        onEnter(t.inputEl, () => { if (!loading) void this.publish(); });
      });

    new Setting(el).addButton((b) =>
      b
        .setButtonText(pt(loc, this.busy ? 'pub.btnPublishing' : 'pub.btnPublish'))
        .setCta()
        .setDisabled(this.busy || loading)
        .onClick(() => void this.publish()),
    );
    if (loading) el.createEl('p', { cls: 'synccmd-muted', text: pt(loc, 'pub.loading') });
  }

  private renderPublished(pub: Publication): void {
    const el = this.contentEl;
    const loc = this.locale;

    const card = el.createDiv({ cls: 'synccmd-card' });
    card.createDiv({ cls: 'synccmd-muted', text: describePublication(pub, loc) });
    const row = card.createDiv({ cls: 'synccmd-publish-link' });
    const input = row.createEl('input', { type: 'text', value: pub.url });
    input.readOnly = true;
    new ButtonComponent(row).setButtonText(pt(loc, 'btn.copyLink')).setCta().onClick(() => void copy(pub.url, pt(loc, 'notice.linkCopied')));
    new ButtonComponent(row).setButtonText(pt(loc, 'pub.openInBrowser')).onClick(() => window.open(pub.url, '_blank'));

    if (pub.status === 'missing') {
      const callout = el.createDiv({ cls: 'synccmd-callout is-warn' });
      callout.createSpan({ cls: 'synccmd-callout-text', text: pt(loc, 'pub.missingNotice') });
      const relinkBtn = callout.createEl('button', { cls: 'mod-cta', text: pt(loc, 'pub.btnRelink') });
      relinkBtn.addEventListener('click', () => this.rebind(pub));
    }

    new Setting(el)
      .setName(pt(loc, 'pub.pwd.name'))
      .setDesc(pt(loc, pub.hasPassword ? 'pub.pwd.descKeep' : 'pub.pwd.desc'))
      .addText((t) => {
        enhancePasswordInput(t.inputEl, loc);
        t.setPlaceholder(pt(loc, pub.hasPassword ? 'pub.pwd.phKeep' : 'pub.pwd.ph')).onChange((v) => { this.password = v; });
        onEnter(t.inputEl, () => void this.setPassword(pub, this.password));
      })
      .addButton((b) =>
        b
          .setButtonText(resolvePluginLocale(loc) === 'en' ? (pub.hasPassword ? 'Update' : 'Set') : (pub.hasPassword ? 'Сменить' : 'Задать'))
          .onClick(() => void this.setPassword(pub, this.password)),
      );
    if (pub.hasPassword) {
      new Setting(el)
        .setName(pt(loc, 'pub.pwdClear.name'))
        .setDesc(pt(loc, 'pub.pwdClear.desc'))
        .addButton((b) => b.setButtonText(pt(loc, 'pub.pwdClear.name')).onClick(() => void this.setPassword(pub, null)));
    }

    let nextTitle = pub.title ?? '';
    let nextDesc = pub.description ?? '';
    let nextSlug = pub.slug ?? '';
    let nextRobots = pub.robotsIndex;
    let nextTtl = pub.expiresAt ? 'keep' : 'never';

    const adv = el.createEl('details', { cls: 'synccmd-disclosure' });
    adv.createEl('summary', { text: pt(loc, 'pub.advancedToggle') });

    new Setting(adv)
      .setName(pt(loc, 'pub.metaTitle.name'))
      .setDesc(pt(loc, 'pub.metaTitle.desc'))
      .addText((t) => t.setPlaceholder(displayName(pub.path)).setValue(nextTitle).onChange((v) => { nextTitle = v; }));
    new Setting(adv)
      .setName(pt(loc, 'pub.metaDesc.name'))
      .setDesc(pt(loc, 'pub.metaDesc.desc'))
      .addText((t) => t.setPlaceholder('…').setValue(nextDesc).onChange((v) => { nextDesc = v; }));
    new Setting(adv)
      .setName(pt(loc, 'pub.slug.name'))
      .setDesc(pt(loc, 'pub.slug.desc'))
      .addText((t) => t.setPlaceholder(pt(loc, 'pub.slug.ph')).setValue(nextSlug).onChange((v) => { nextSlug = v.trim(); }));
    const isEn = resolvePluginLocale(loc) === 'en';
    new Setting(adv)
      .setName(pt(loc, 'pub.ttl.name'))
      .setDesc(pub.expiresAt ? `${pt(loc, 'pub.ttl.desc')} (${new Date(pub.expiresAt).toLocaleString()})` : pt(loc, 'pub.ttl.desc'))
      .addDropdown((d) => {
        if (pub.expiresAt) d.addOption('keep', isEn ? 'Keep current' : 'Не менять срок');
        d.addOption('never', pt(loc, 'pub.ttl.never'));
        d.addOption('1d', pt(loc, 'pub.ttl.1d'));
        d.addOption('7d', pt(loc, 'pub.ttl.7d'));
        d.addOption('30d', pt(loc, 'pub.ttl.30d'));
        d.setValue(nextTtl).onChange((v) => { nextTtl = v; });
      });
    new Setting(adv)
      .setName(isEn ? 'Allow search engine indexing' : 'Разрешить индексацию поисковиками')
      .setDesc(isEn ? 'Off by default (noindex). Applies only when no password is set.' : 'По умолчанию выключено (noindex). Действует только без пароля.')
      .addToggle((t) => t.setValue(nextRobots).onChange((v) => { nextRobots = v; }));
    new Setting(adv).addButton((b) =>
      b.setButtonText(pt(loc, 'pub.btnSave')).onClick(() =>
        void this.run(async () => {
          const ttlMap: Record<string, number> = { '1d': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };
          const patch: { title: string | null; description: string | null; slug: string | null; robotsIndex: boolean; expiresAt?: number | null } = {
            title: nextTitle.trim() || null,
            description: nextDesc.trim() || null,
            slug: nextSlug.trim() || null,
            robotsIndex: nextRobots,
          };
          if (nextTtl === 'never') patch.expiresAt = null;
          else if (ttlMap[nextTtl]) patch.expiresAt = Date.now() + ttlMap[nextTtl]!;
          const updated = await this.api().updateMeta(pub.id, patch);
          this.ctl.put(updated);
          new Notice(pt(loc, 'pub.saved'));
        }),
      ),
    );

    const actions = el.createDiv({ cls: 'synccmd-actions' });
    new ButtonComponent(actions)
      .setButtonText(isEn ? 'New random link' : 'Перевыпустить ссылку')
      .onClick(() => void this.rotate(pub));
    new ButtonComponent(actions)
      .setButtonText(pt(loc, 'pub.btnUnpublish'))
      .setWarning()
      .onClick(() => void this.unpublish(pub));
  }

  private api(): PublishApi {
    const api = this.ctl.api();
    if (!api) throw new PublishError('offline', 'device is not paired');
    return api;
  }

  private async run(action: () => Promise<void>): Promise<void> {
    const loc = this.locale;
    if (this.busy) return;
    this.busy = true;
    try {
      await action();
    } catch (e) {
      new Notice(`Sync.CMD: ${e instanceof PublishError ? describePublishError(e.code, e.message, loc) : (e as Error).message}`, 10000);
    } finally {
      this.busy = false;
      if (this.contentEl.isConnected) this.render();
    }
  }

  private async publish(): Promise<void> {
    const loc = this.locale;
    if (this.password !== '' && this.password.length < MIN_PASSWORD) {
      new Notice(resolvePluginLocale(loc) === 'en' ? `Password must be at least ${MIN_PASSWORD} characters` : `Пароль — от ${MIN_PASSWORD} символов`);
      return;
    }
    await this.run(async () => {
      const pub = await this.api().create(this.kind, this.path, this.password || undefined);
      this.password = '';
      this.ctl.put(pub);
      await copy(pub.url, `${pt(loc, 'pub.published')} · ${pt(loc, 'notice.linkCopied')}`);
    });
  }

  private async setPassword(pub: Publication, password: string | null): Promise<void> {
    const loc = this.locale;
    if (password !== null && password.length < MIN_PASSWORD) {
      new Notice(resolvePluginLocale(loc) === 'en' ? `Password must be at least ${MIN_PASSWORD} characters` : `Пароль — от ${MIN_PASSWORD} символов`);
      return;
    }
    await this.run(async () => {
      this.ctl.put(await this.api().setPassword(pub.id, password));
      this.password = '';
      new Notice(pt(loc, 'pub.saved'));
    });
  }

  private async rotate(pub: Publication): Promise<void> {
    const loc = this.locale;
    const isEn = resolvePluginLocale(loc) === 'en';
    const ok = await confirmAction(
      this.app,
      isEn ? 'Issue new link?' : 'Перевыпустить ссылку?',
      isEn ? 'The old link will stop working immediately.' : 'Старая ссылка перестанет открываться сразу.',
      isEn ? 'Issue new' : 'Выпустить новую',
      { locale: loc },
    );
    if (!ok) return;
    await this.run(async () => {
      const updated = await this.api().rotate(pub.id);
      this.ctl.put(updated);
      await copy(updated.url, pt(loc, 'notice.linkCopied'));
    });
  }

  private async unpublish(pub: Publication): Promise<void> {
    const loc = this.locale;
    const ok = await confirmAction(
      this.app,
      pt(loc, 'pub.unpubConfirmTitle'),
      pt(loc, 'pub.unpubConfirmBody', { url: pub.url }),
      pt(loc, 'pub.btnUnpublish'),
      { locale: loc },
    );
    if (!ok) return;
    await this.run(async () => {
      await this.api().remove(pub.id);
      this.ctl.drop(pub.id);
      new Notice(pt(loc, 'pub.unpublished'));
    });
  }

  private rebind(pub: Publication): void {
    const loc = this.locale;
    new PathPickerModal(this.app, pub.kind, (path) => void this.run(async () => {
      const updated = await this.api().rebind(pub.id, path);
      this.ctl.put(updated);
      this.close();
      this.ctl.open(updated.kind, updated.path);
    }), loc).open();
  }
}

function onEnter(input: HTMLInputElement, action: () => void): void {
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    action();
  });
}

async function copy(url: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(url);
    new Notice(done);
  } catch {
    new Notice(url, 15000);
  }
}
