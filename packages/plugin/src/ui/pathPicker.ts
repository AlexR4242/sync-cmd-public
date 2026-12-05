import { FuzzySuggestModal, TFolder, type App } from 'obsidian';
import type { PublicationKind } from '@sync-cmd/protocol';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { isHiddenPath } from '../publish/logic.js';

/** Выбор папки или заметки, к которой привязать публикацию (ссылка сохраняется). */
export class PathPickerModal extends FuzzySuggestModal<string> {
  private readonly resolvedLocale: 'ru' | 'en';

  constructor(app: App, private readonly kind: PublicationKind, private readonly onPick: (path: string) => void, locale?: PluginLocale) {
    super(app);
    this.resolvedLocale = resolvePluginLocale(locale);
    this.setPlaceholder(pt(this.resolvedLocale, kind === 'folder' ? 'picker.folderPh' : 'picker.notePh'));
  }

  getItems(): string[] {
    const paths = this.kind === 'folder'
      ? this.app.vault.getAllLoadedFiles().filter((f): f is TFolder => f instanceof TFolder && !f.isRoot()).map((f) => f.path)
      : this.app.vault.getMarkdownFiles().map((f) => f.path);
    return paths.filter((p) => !isHiddenPath(p)).sort((a, b) => a.localeCompare(b, this.resolvedLocale));
  }

  getItemText(item: string): string {
    return item;
  }

  onChooseItem(item: string): void {
    this.onPick(item);
  }
}
