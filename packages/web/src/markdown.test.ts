import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown.js';

class StubNode {
  children: (StubNode | string)[] = [];
  attrs: Record<string, string> = {};
  listeners = new Map<string, ((e: { preventDefault(): void }) => void)[]>();
  className = '';
  href = '';
  type = '';
  checked = false;
  disabled = false;
  target = '';
  rel = '';
  src = '';
  alt = '';

  constructor(readonly tagName: string) {}

  append(...nodes: (StubNode | string)[]): void {
    for (const n of nodes) this.children.push(n);
  }

  replaceWith(other: StubNode): void {
    void other;
  }

  addEventListener(ev: string, cb: (e: { preventDefault(): void }) => void): void {
    const list = this.listeners.get(ev) ?? [];
    list.push(cb);
    this.listeners.set(ev, list);
  }

  click(): void {
    for (const cb of this.listeners.get('click') ?? []) cb({ preventDefault() {} });
  }

  set textContent(v: string) {
    this.children = [v];
  }

  get textContent(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }

  findAll(pred: (n: StubNode) => boolean): StubNode[] {
    const out: StubNode[] = [];
    if (pred(this)) out.push(this);
    for (const c of this.children) {
      if (c instanceof StubNode) out.push(...c.findAll(pred));
    }
    return out;
  }
}

describe('renderMarkdown (DOM)', () => {
  const prevDoc = (globalThis as { document?: unknown }).document;

  beforeEach(() => {
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => new StubNode(tag),
    };
  });

  afterEach(() => {
    (globalThis as { document?: unknown }).document = prevDoc;
  });

  it('безопасно рендерит заголовки, списки, wikilinks и блокирует javascript:-ссылки', () => {
    let clicked = '';
    const node = renderMarkdown(
      '# Заголовок\n\nТекст с **жирным**, [[Заметка|алиас]] и [плохой](javascript:alert(1)) и [хорошей](https://example.com).\n\n- [x] Сделано\n- [ ] В работе',
      { onWikilink: (t) => { clicked = t; } },
    ) as unknown as StubNode;

    expect(node.findAll((n) => n.tagName === 'h1')[0]?.textContent).toBe('Заголовок');
    expect(node.findAll((n) => n.tagName === 'strong')[0]?.textContent).toBe('жирным');
    expect(node.findAll((n) => n.tagName === 'a' && n.href.startsWith('javascript:'))).toHaveLength(0);
    expect(node.findAll((n) => n.tagName === 'a' && n.href === 'https://example.com')[0]?.textContent).toBe('хорошей');

    const wiki = node.findAll((n) => n.tagName === 'a' && n.className === 'wikilink')[0]!;
    expect(wiki.textContent).toBe('алиас');
    wiki.click();
    expect(clicked).toBe('Заметка');

    const checks = node.findAll((n) => n.tagName === 'input' && n.type === 'checkbox');
    expect(checks).toHaveLength(2);
    expect(checks[0]!.checked).toBe(true);
    expect(checks[1]!.checked).toBe(false);
  });

  it('не исполняет raw HTML внутри текста или заголовка', () => {
    const node = renderMarkdown('<img src=x onerror=alert(1)>\n\n<script>evil()</script>') as unknown as StubNode;
    expect(node.findAll((n) => n.tagName === 'script')).toHaveLength(0);
    expect(node.findAll((n) => n.tagName === 'img')).toHaveLength(0);
    expect(node.textContent).toContain('<script>evil()</script>');
  });
});
