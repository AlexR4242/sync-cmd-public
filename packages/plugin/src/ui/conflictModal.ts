import { isTextPath } from '@sync-cmd/engine';
import { Modal, Notice, Setting, type App } from 'obsidian';
import { findConflictPairs, mergeConflictContent, type ConflictPair, type VaultFileInfo } from '../conflicts.js';
import { pt, resolvePluginLocale, type PluginLocale } from '../i18n.js';
import { renderDiffLines } from './diffView.js';

export interface ConflictDeps {
  listFiles(): VaultFileInfo[];
  readText(path: string): Promise<string | null>;
  keepServer(copyPath: string): Promise<void>;
  keepLocal(originalPath: string, copyPath: string): Promise<void>;
  manualMerge(originalPath: string, copyPath: string, mergedText: string): Promise<void>;
  openFile(path: string): Promise<void>;
}

export class ConflictModal extends Modal {
  private busy = false;
  private diffGen = 0;
  private activeDiffCopy: string | null = null;

  constructor(
    app: App,
    private readonly deps: ConflictDeps,
    private readonly onChanged?: () => void,
    private readonly locale?: PluginLocale,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('synccmd-modal');
    this.render();
  }

  override onClose(): void {
    this.diffGen++;
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    const loc = this.locale;
    contentEl.empty();

    const pairs = findConflictPairs(this.deps.listFiles());
    this.titleEl.setText(pt(loc, 'conf.title', { n: pairs.length }));

    if (pairs.length === 0) {
      contentEl.createDiv({ text: pt(loc, 'conf.empty'), cls: 'synccmd-muted' });
      return;
    }

    contentEl.createDiv({ text: pt(loc, 'conf.intro'), cls: 'synccmd-muted synccmd-info' });

    const diffHost = contentEl.createDiv({ cls: 'synccmd-card' });
    diffHost.style.display = 'none';
    const list = contentEl.createDiv({ cls: 'synccmd-scroll-list' });

    if (!this.activeDiffCopy) {
      const firstText = pairs.find((p) => isTextPath(p.copyPath) && p.originalExists && p.originalPath);
      if (firstText) {
        this.activeDiffCopy = firstText.copyPath;
        void this.showDiff(firstText.originalPath!, firstText.copyPath, diffHost);
      }
    } else {
      const activePair = pairs.find((p) => p.copyPath === this.activeDiffCopy);
      if (activePair?.originalExists && activePair.originalPath && isTextPath(activePair.copyPath)) {
        void this.showDiff(activePair.originalPath, activePair.copyPath, diffHost);
      } else {
        this.activeDiffCopy = null;
      }
    }

    for (const pair of pairs) this.renderPair(list, diffHost, pair);
  }

  private renderPair(list: HTMLElement, diffHost: HTMLElement, pair: ConflictPair): void {
    const loc = this.locale;
    const isEn = resolvePluginLocale(loc) === 'en';
    const card = list.createDiv({
      cls: `synccmd-item-card${this.activeDiffCopy === pair.copyPath ? ' is-selected' : ''}`,
    });
    const origDesc = pair.originalPath
      ? `${pair.originalPath}${pair.originalExists ? '' : (isEn ? ' (deleted)' : ' (удалён)')}`
      : (isEn ? 'unknown' : 'неизвестен');

    const s = new Setting(card)
      .setName(pair.copyPath)
      .setDesc(`${new Date(pair.mtime).toLocaleString()} · ${isEn ? 'original' : 'оригинал'}: ${origDesc}`);

    const textable = isTextPath(pair.copyPath);
    if (!textable) {
      card.createDiv({ text: pt(loc, 'conf.noteBinary'), cls: 'synccmd-muted' });
    }

    const runAction = async (fn: () => Promise<void>): Promise<void> => {
      if (this.busy) return;
      this.busy = true;
      for (const btn of list.querySelectorAll('button')) (btn as HTMLButtonElement).disabled = true;
      try {
        await fn();
      } catch (e) {
        new Notice(pt(loc, 'conf.errBusy', { err: (e as Error).message }));
      } finally {
        this.busy = false;
        if (this.contentEl.isConnected) this.render();
      }
    };

    if (textable && pair.originalExists && pair.originalPath) {
      const isShowing = this.activeDiffCopy === pair.copyPath;
      s.addButton((b) =>
        b.setButtonText(pt(loc, isShowing ? 'conf.btnHideDiff' : 'conf.btnCompare')).onClick(() => {
          if (this.activeDiffCopy === pair.copyPath) {
            this.activeDiffCopy = null;
            diffHost.style.display = 'none';
            diffHost.empty();
            this.render();
          } else {
            this.activeDiffCopy = pair.copyPath;
            this.render();
          }
        }),
      );
    }

    if (pair.originalExists && pair.originalPath) {
      s.addButton((b) =>
        b.setButtonText(pt(loc, 'conf.btnOpenOrig')).onClick(() => void this.deps.openFile(pair.originalPath!)),
      );
    }

    s.addButton((b) =>
      b.setButtonText(pt(loc, 'conf.btnKeepOrig')).onClick(() =>
        void runAction(async () => {
          await this.deps.keepServer(pair.copyPath);
          if (this.activeDiffCopy === pair.copyPath) this.activeDiffCopy = null;
          this.onChanged?.();
          new Notice(isEn ? 'Kept original version' : 'Оставлена оригинальная версия');
        }),
      ),
    );

    if (pair.originalPath) {
      const target = pair.originalPath;
      s.addButton((b) =>
        b.setButtonText(pt(loc, 'conf.btnKeepCopy')).setCta().onClick(() =>
          void runAction(async () => {
            await this.deps.keepLocal(target, pair.copyPath);
            if (this.activeDiffCopy === pair.copyPath) this.activeDiffCopy = null;
            this.onChanged?.();
            new Notice(isEn ? 'Applied conflict copy as primary' : 'Копия сделана основной версией');
          }),
        ),
      );

      if (textable && pair.originalExists) {
        s.addButton((b) =>
          b.setButtonText(isEn ? 'Manual merge' : 'Вручную').onClick(() =>
            void runAction(async () => {
              const [serverText, localText] = await Promise.all([
                this.deps.readText(target),
                this.deps.readText(pair.copyPath),
              ]);
              if (serverText === null || localText === null) {
                new Notice(pt(loc, 'conf.errRead', { err: 'null' }));
                return;
              }
              await this.deps.manualMerge(target, pair.copyPath, mergeConflictContent(target, serverText, localText));
              this.onChanged?.();
              this.close();
              await this.deps.openFile(target);
              new Notice(isEn ? 'Conflict markers inserted into note' : 'Маркеры конфликта вставлены в заметку');
            }),
          ),
        );
      }
    }
  }

  private async showDiff(originalPath: string, copyPath: string, diffHost: HTMLElement): Promise<void> {
    const loc = this.locale;
    const isEn = resolvePluginLocale(loc) === 'en';
    const gen = ++this.diffGen;
    diffHost.style.display = '';
    diffHost.empty();
    diffHost.createDiv({ text: pt(loc, 'conf.loadingDiff'), cls: 'synccmd-muted' });
    const [serverText, localText] = await Promise.all([
      this.deps.readText(originalPath),
      this.deps.readText(copyPath),
    ]);
    if (gen !== this.diffGen) return;
    if (serverText === null || localText === null) {
      diffHost.empty();
      diffHost.createDiv({ text: pt(loc, 'conf.errRead', { err: 'unreadable' }), cls: 'synccmd-inline-error' });
      return;
    }
    diffHost.empty();
    const header = isEn
      ? `Original (−) vs Conflict copy (+): ${originalPath}`
      : `Оригинал (−) vs Конфликтная копия (+): ${originalPath}`;
    diffHost.createDiv({ text: header, cls: 'synccmd-info-name' });
    const inner = diffHost.createDiv();
    renderDiffLines(inner, serverText, localText, loc);
  }
}
