import { Compartment, Transaction, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { editorInfoField } from 'obsidian';
import { YSyncConfig, ySyncAnnotation, ySyncFacet, yRemoteSelections, yRemoteSelectionsTheme } from 'y-codemirror.next';
import type { LiveManager } from './manager.js';
import type { LiveSession } from './session.js';

export interface LiveEditorHost {
  manager: () => LiveManager | null;
  enabled: () => boolean;
}

/**
 * Свой аналог ySync из y-codemirror.next: правки редактора → Y.Text, правки документа → редактор.
 * Отличие — удалённые правки не попадают в историю Obsidian (Ctrl+Z отменяет только своё).
 */
const ySyncNoHistory = ViewPlugin.fromClass(class implements PluginValue {
  private readonly conf: YSyncConfig;
  private readonly observer: (event: { delta: { insert?: unknown; delete?: number; retain?: number }[] }, tr: { origin: unknown }) => void;

  constructor(private readonly view: EditorView) {
    this.conf = view.state.facet(ySyncFacet);
    this.observer = (event, tr) => {
      if (tr.origin === this.conf) return;
      const changes: { from: number; to: number; insert: string }[] = [];
      let pos = 0;
      for (const d of event.delta) {
        if (d.insert != null) changes.push({ from: pos, to: pos, insert: String(d.insert) });
        else if (d.delete != null) { changes.push({ from: pos, to: pos + d.delete, insert: '' }); pos += d.delete; }
        else pos += d.retain ?? 0;
      }
      view.dispatch({ changes, annotations: [ySyncAnnotation.of(this.conf), Transaction.addToHistory.of(false)] });
    };
    this.conf.ytext.observe(this.observer);
  }

  update(update: ViewUpdate): void {
    if (!update.docChanged || update.transactions.some((tr) => tr.annotation(ySyncAnnotation) === this.conf)) return;
    const ytext = this.conf.ytext;
    ytext.doc!.transact(() => {
      let adj = 0;
      update.changes.iterChanges((fromA, toA, _fromB, _toB, insert) => {
        const text = insert.sliceString(0, insert.length, '\n');
        if (fromA !== toA) ytext.delete(fromA + adj, toA - fromA);
        if (text.length > 0) ytext.insert(fromA + adj, text);
        adj += text.length - (toA - fromA);
      });
    }, this.conf);
  }

  destroy(): void {
    this.conf.ytext.unobserve(this.observer);
  }
});

function fileOf(view: EditorView): string | null {
  const info = view.state.field(editorInfoField, false);
  return info?.file?.path ?? null;
}

/**
 * Расширение редактора: пока заметка открыта, держит для неё сессию живого редактирования и, когда
 * документ готов, привязывает CodeMirror к Y.Text (правки в обе стороны, курсоры соседей).
 * Один Compartment на редактор: привязка включается/снимается без пересоздания редактора.
 */
export interface LiveEditor {
  extension: Extension;
  /** снять привязки во всех редакторах (движок остановлен) / вернуть (движок запущен) */
  detachAll: () => void;
  attachAll: () => void;
}

export function liveEditorExtension(host: LiveEditorHost): LiveEditor {
  const compartment = new Compartment();
  const instances = new Set<Binding>();

  class Binding implements PluginValue {
    path: string | null = null;
    session: LiveSession | null = null;
    bound = false;

    constructor(readonly view: EditorView) {
      instances.add(this);
      queueMicrotask(() => this.attach());
    }

    update(u: ViewUpdate): void {
      const path = fileOf(u.view);
      if (this.session ? path !== this.path : path !== null) queueMicrotask(() => { if (this.session) this.detach(); this.attach(); });
    }

    attach(): void {
      if (this.session) return;
      const path = fileOf(this.view);
      const manager = host.manager();
      if (!path || !path.toLowerCase().endsWith('.md') || !manager || !host.enabled()) return;
      const session = manager.open(path, () => this.view.state.doc.toString());
      if (!session) return;
      this.path = path;
      this.session = session;
      session.whenReady(() => { if (this.session === session) this.bind(); });
    }

    private bind(): void {
      const session = this.session!;
      if (this.bound || session.state !== 'ready') return;
      this.bound = true;
      const conf = new YSyncConfig(session.text, session.awareness);
      const current = this.view.state.doc.toString();
      const target = session.text.toString();
      console.info('[Sync.CMD] live: bind', { path: this.path, editor: current.length, doc: target.length, same: current === target });
      this.view.dispatch({
        changes: current === target ? undefined : { from: 0, to: current.length, insert: target },
        annotations: [ySyncAnnotation.of(conf), Transaction.addToHistory.of(false)],
        effects: compartment.reconfigure([ySyncFacet.of(conf), ySyncNoHistory, yRemoteSelectionsTheme, yRemoteSelections]),
      });
    }

    detach(): void {
      if (this.bound) {
        this.bound = false;
        try { this.view.dispatch({ effects: compartment.reconfigure([]) }); } catch { /* редактор уже уничтожен */ }
      }
      if (this.path) host.manager()?.release(this.path);
      this.path = null;
      this.session = null;
    }

    destroy(): void {
      instances.delete(this);
      this.detach();
    }
  }

  const plugin = ViewPlugin.fromClass(Binding);
  return {
    extension: [compartment.of([]), plugin],
    detachAll: () => { for (const b of instances) b.detach(); },
    attachAll: () => { for (const b of instances) b.attach(); },
  };
}
