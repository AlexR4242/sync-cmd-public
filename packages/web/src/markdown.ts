export interface RenderMarkdownOptions {
  onWikilink?: (target: string) => void;
  resolveEmbed?: (target: string) => Promise<string | null>;
}

const SAFE_URL = /^(?:https?:|mailto:)/i;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  return n;
}

/**
 * Безопасный DOM-рендерер Markdown для веб-читалки (нигде не использует innerHTML).
 * Поддерживает заголовки, списки/задачи, блоки кода, цитаты, `**жирный**`, `*курсив*`,
 * `` `код` ``, `[ссылки](https://...)`, `[[wikilink]]` и `![[вложения]]`.
 */
export function renderMarkdown(source: string, opts: RenderMarkdownOptions = {}): HTMLElement {
  const root = el('div', 'md-reader');
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // YAML frontmatter пропускаем компактным блоком свойств
    if (i === 0 && /^---\s*$/.test(line)) {
      let j = 1;
      while (j < lines.length && !/^---\s*$/.test(lines[j]!)) j++;
      if (j < lines.length) {
        const pre = el('pre', 'md-frontmatter');
        pre.textContent = lines.slice(1, j).join('\n');
        root.append(pre);
        i = j + 1;
        continue;
      }
    }

    // Блок кода ```
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(marker[0]!.repeat(marker.length))) {
        body.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const pre = el('pre');
      const code = el('code');
      code.textContent = body.join('\n');
      pre.append(code);
      root.append(pre);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    // Заголовок #
    const hd = /^(#{1,6})\s+(.+)$/.exec(line);
    if (hd) {
      const tag = (`h${hd[1]!.length}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6');
      const hNode = el(tag);
      appendInline(hNode, hd[2]!, opts);
      root.append(hNode);
      i++;
      continue;
    }

    if (/^(?:---|\*\*\*|___)\s*$/.test(line)) {
      root.append(el('hr'));
      i++;
      continue;
    }

    // Цитата >
    if (/^\s*>\s?/.test(line)) {
      const q = el('blockquote');
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        qLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      const p = el('p');
      appendInline(p, qLines.join('\n'), opts);
      q.append(p);
      root.append(q);
      continue;
    }

    // Списки (- / * / 1.)
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const list = el(ordered ? 'ol' : 'ul');
      while (i < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!)) {
        const rawItem = lines[i]!.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '');
        const li = el('li');
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(rawItem);
        if (task) {
          const cb = el('input');
          cb.type = 'checkbox';
          cb.checked = task[1]!.toLowerCase() === 'x';
          cb.disabled = true;
          li.append(cb, ' ');
          appendInline(li, task[2]!, opts);
        } else {
          appendInline(li, rawItem, opts);
        }
        list.append(li);
        i++;
      }
      root.append(list);
      continue;
    }

    // Абзац
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^(#{1,6}\s| {0,3}(?:`{3,}|~{3,})|\s*>\s?|\s*(?:[-*+]|\d+\.)\s+|(?:---|\*\*\*|___)\s*$)/.test(lines[i]!)
    ) {
      para.push(lines[i]!);
      i++;
    }
    const p = el('p');
    appendInline(p, para.join('\n'), opts);
    root.append(p);
  }

  return root;
}

const INLINE_RE = /(!\[\[[^\]\n]+\]\]|\[\[[^\]\n]+\]\]|`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|~~[^~\n]+~~|==[^=\n]+==|\[[^\]\n]+\]\([^)\s]+\))/g;

function appendInline(parent: HTMLElement, text: string, opts: RenderMarkdownOptions): void {
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) appendTextWithBreaks(parent, text.slice(last, idx));
    const tok = m[0]!;
    last = idx + tok.length;

    if (tok.startsWith('![[')) {
      const inner = tok.slice(3, -2);
      const [target, alt] = inner.split('|');
      const wrap = el('span', 'md-embed');
      wrap.textContent = `[вложение: ${target}]`;
      parent.append(wrap);
      if (opts.resolveEmbed && target) {
        void opts.resolveEmbed(target.trim()).then((url) => {
          if (!url) return;
          const img = el('img');
          img.src = url;
          img.alt = alt?.trim() || target.trim();
          wrap.replaceWith(img);
        });
      }
    } else if (tok.startsWith('[[')) {
      const inner = tok.slice(2, -2);
      const [rawTarget, alias] = inner.split('|');
      const target = (rawTarget ?? '').trim();
      const a = el('a', 'wikilink');
      a.href = '#';
      a.textContent = (alias ?? target).trim();
      a.addEventListener('click', (e) => {
        e.preventDefault();
        if (target) opts.onWikilink?.(target);
      });
      parent.append(a);
    } else if (tok.startsWith('`')) {
      const c = el('code');
      c.textContent = tok.slice(1, -1);
      parent.append(c);
    } else if (tok.startsWith('**')) {
      const s = el('strong');
      appendInline(s, tok.slice(2, -2), opts);
      parent.append(s);
    } else if (tok.startsWith('*')) {
      const em = el('em');
      appendInline(em, tok.slice(1, -1), opts);
      parent.append(em);
    } else if (tok.startsWith('~~')) {
      const del = el('del');
      appendInline(del, tok.slice(2, -2), opts);
      parent.append(del);
    } else if (tok.startsWith('==')) {
      const mk = el('mark');
      appendInline(mk, tok.slice(2, -2), opts);
      parent.append(mk);
    } else {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (lm && SAFE_URL.test(lm[2]!)) {
        const a = el('a');
        a.href = lm[2]!;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = lm[1]!;
        parent.append(a);
      } else {
        parent.append(tok);
      }
    }
  }
  if (last < text.length) appendTextWithBreaks(parent, text.slice(last));
}

function appendTextWithBreaks(parent: HTMLElement, chunk: string): void {
  const parts = chunk.split('\n');
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) parent.append(el('br'));
    if (parts[i]) parent.append(parts[i]!);
  }
}
