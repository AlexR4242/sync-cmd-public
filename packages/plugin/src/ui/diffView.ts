import { lineDiff } from '@sync-cmd/engine';
import { pt, type PluginLocale } from '../i18n.js';

/** Рисует компактный построчный diff в заданном контейнере (общий для истории и конфликтов). */
export function renderDiffLines(container: HTMLElement, before: string, after: string, locale?: PluginLocale): void {
  container.empty();
  const lines = lineDiff(before, after, 3);
  if (lines.length === 0) {
    container.createDiv({ text: pt(locale, 'diff.same'), cls: 'synccmd-muted' });
    return;
  }
  const hasChanges = lines.some((l) => l.kind === 'add' || l.kind === 'del');
  if (hasChanges) {
    container.createDiv({ text: pt(locale, 'diff.legend'), cls: 'synccmd-diff-legend' });
  }
  const wrap = container.createDiv({ cls: 'synccmd-diff' });
  for (const l of lines) {
    if (l.kind === 'skip') {
      wrap.createDiv({ cls: 'synccmd-diff-line is-skip', text: l.text });
      continue;
    }
    const row = wrap.createDiv({ cls: `synccmd-diff-line is-${l.kind}` });
    const gutter = l.kind === 'add' ? `+${l.newLine ?? ''}` : l.kind === 'del' ? `-${l.oldLine ?? ''}` : `${l.newLine ?? ''}`;
    row.createSpan({ cls: 'synccmd-diff-gutter', text: gutter });
    row.createSpan({ cls: 'synccmd-diff-text', text: l.text || ' ' });
  }
}
