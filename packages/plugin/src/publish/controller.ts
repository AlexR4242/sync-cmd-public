import type { Publication, PublicationKind, PublicationListRes } from '@sync-cmd/protocol';
import { MarkdownView, TFile, TFolder, type App, type Plugin, type TAbstractFile } from 'obsidian';
import { RequestUrlRest } from '../adapters/transport.js';
import { pt, resolvePluginLocale } from '../i18n.js';
import { isPaired, type PluginSettings } from '../settings.js';
import { PublishModal } from '../ui/publishModal.js';
import { PublishApi, PublishError } from './api.js';
import { coveringPublication, isHiddenPath, isPublishFalse, ownPublication } from './logic.js';

/** Как часто сверять список с сервером в фоне: публиковать могут и с других устройств. */
const REFRESH_MS = 10 * 60 * 1000;

/**
 * Публикация в плагине (спека публикации 4.1): список с сервера, пункты меню файла, команда,
 * значок в шапке заметки. Ходит на сервер тем же токеном, что и синхронизация, — даже на паузе.
 */
export class PublishController {
  list: PublicationListRes | null = null;
  private refreshedAt = 0;
  private inflight: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly actions = new Map<MarkdownView, HTMLElement>();

  constructor(private readonly plugin: Plugin, private readonly settings: () => PluginSettings) {}

  get app(): App {
    return this.plugin.app;
  }

  get publications(): Publication[] {
    return this.list?.publications ?? [];
  }

  /** Пункты публикации видны, пока не известно, что на сервере она выключена. */
  get available(): boolean {
    return isPaired(this.settings()) && this.list?.reason !== 'disabled';
  }

  api(): PublishApi | null {
    const s = this.settings();
    return isPaired(s) ? new PublishApi(new RequestUrlRest(s.serverUrl, () => this.settings().deviceToken), s.vaultId) : null;
  }

  register(): void {
    this.plugin.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      const target = publishTarget(file);
      if (!target || !this.available) return;
      const loc = this.settings().locale;
      const own = ownPublication(this.publications, target.kind, target.path);
      menu.addItem((i) =>
        i
          .setTitle(own ? `${pt(loc, 'pub.title')}…` : pt(loc, 'menu.publish'))
          .setIcon('globe')
          .onClick(() => this.open(target.kind, target.path)),
      );
    }));
    this.plugin.addCommand({
      id: 'publish-note',
      name: pt(this.settings().locale, 'cmd.publish'),
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== 'md' || isHiddenPath(f.path) || !this.available) return false;
        if (!checking) this.open('note', f.path);
        return true;
      },
    });
    const update = (): void => this.updateHeaders();
    this.plugin.registerEvent(this.app.workspace.on('layout-change', update));
    this.plugin.registerEvent(this.app.workspace.on('file-open', update));
    this.plugin.registerEvent(this.app.metadataCache.on('changed', update));
    this.plugin.registerEvent(this.app.vault.on('rename', update));
    this.plugin.registerInterval(window.setInterval(() => void this.refresh(), REFRESH_MS));
  }

  /** Список с сервера. Сетевая ошибка — не повод терять прежний список. */
  async refresh(force = false): Promise<void> {
    if (this.inflight) return this.inflight;
    if (!force && Date.now() - this.refreshedAt < REFRESH_MS) return;
    const api = this.api();
    if (!api) {
      this.list = null;
      this.changed();
      return;
    }
    this.inflight = (async () => {
      try {
        this.list = await api.list();
        this.refreshedAt = Date.now();
        this.changed();
      } catch (e) {
        if (!(e instanceof PublishError)) console.warn('[Sync.CMD] publications refresh failed', e);
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** Ответ действия — сразу в список, не дожидаясь нового запроса. */
  put(pub: Publication): void {
    if (!this.list) return;
    this.list = { ...this.list, publications: [...this.list.publications.filter((p) => p.id !== pub.id), pub] };
    this.changed();
  }

  drop(id: string): void {
    if (!this.list) return;
    this.list = { ...this.list, publications: this.list.publications.filter((p) => p.id !== id) };
    this.changed();
  }

  /** @returns отписка */
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  open(kind: PublicationKind, path: string): void {
    new PublishModal(this.app, this, kind, path, this.settings().locale).open();
  }

  /** Публикация, где видна заметка (собственная или ближайшей папки); null — не видна нигде. */
  covering(file: TFile): Publication | null {
    if (file.extension !== 'md') return null;
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    return coveringPublication(this.publications, file.path, isPublishFalse(fm?.publish));
  }

  /** Глобус в шапке заметки, которая видна хотя бы в одной публикации; есть и на телефоне. */
  updateHeaders(): void {
    const seen = new Set<MarkdownView>();
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      const view = leaf.view;
      seen.add(view);
      const pub = view.file ? this.covering(view.file) : null;
      const el = this.actions.get(view);
      if (pub && !el) {
        const title = resolvePluginLocale(this.settings().locale) === 'en' ? 'Published — open publication' : 'Опубликовано — открыть публикацию';
        this.actions.set(view, view.addAction('globe', title, () => {
          const current = view.file ? this.covering(view.file) : null;
          if (current) this.open(current.kind, current.path);
        }));
      } else if (!pub && el) {
        el.remove();
        this.actions.delete(view);
      }
    }
    for (const [view, el] of this.actions) {
      if (seen.has(view)) continue;
      el.remove();
      this.actions.delete(view);
    }
  }

  /** Отключили устройство или подключили другое хранилище — прежний список не годится. */
  reset(): void {
    this.list = null;
    this.refreshedAt = 0;
    this.changed();
  }

  dispose(): void {
    for (const el of this.actions.values()) el.remove();
    this.actions.clear();
    this.listeners.clear();
  }

  private changed(): void {
    this.updateHeaders();
    for (const cb of this.listeners) cb();
  }
}

/** Что можно опубликовать из меню файла: папка (кроме корня) или заметка `.md`; скрытое — нет. */
export function publishTarget(file: TAbstractFile): { kind: PublicationKind; path: string } | null {
  if (isHiddenPath(file.path)) return null;
  if (file instanceof TFolder) return file.isRoot() ? null : { kind: 'folder', path: file.path };
  if (file instanceof TFile && file.extension === 'md') return { kind: 'note', path: file.path };
  return null;
}
