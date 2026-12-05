/**
 * Оформление сайта публикации: как тема Obsidian по умолчанию, светлая или тёмная — по системе
 * читателя. Без внешних шрифтов и без inline-стилей: CSP сайта разрешает только этот файл.
 */
export const SITE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff; --bg-2: #f6f6f6; --text: #222222; --muted: #5c5c5c; --faint: #ababab; --border: #e3e3e3;
  --link: #705dcf; --accent-soft: rgba(127, 109, 242, 0.12); --code-bg: #f5f5f5; --mark: rgba(255, 208, 0, 0.4);
  --hl-keyword: #d73a49; --hl-string: #032f62; --hl-comment: #6a737d; --hl-number: #005cc5; --hl-title: #6f42c1; --hl-attr: #e36209;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, "Liberation Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #1e1e1e; --bg-2: #262626; --text: #dadada; --muted: #999999; --faint: #666666; --border: #363636;
    --link: #a28ff7; --accent-soft: rgba(162, 143, 247, 0.16); --code-bg: #2a2a2a; --mark: rgba(255, 208, 0, 0.35);
    --hl-keyword: #ff7b72; --hl-string: #a5d6ff; --hl-comment: #8b949e; --hl-number: #79c0ff; --hl-title: #d2a8ff; --hl-attr: #ffa657;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #1e1e1e; --bg-2: #262626; --text: #dadada; --muted: #999999; --faint: #666666; --border: #363636;
  --link: #a28ff7; --accent-soft: rgba(162, 143, 247, 0.16); --code-bg: #2a2a2a; --mark: rgba(255, 208, 0, 0.35);
  --hl-keyword: #ff7b72; --hl-string: #a5d6ff; --hl-comment: #8b949e; --hl-number: #79c0ff; --hl-title: #d2a8ff; --hl-attr: #ffa657;
}
:root[data-theme="light"] { color-scheme: light; }
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.6 var(--font); }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }

.pub-header { position: sticky; top: 0; z-index: 2; display: flex; gap: 12px; align-items: center; padding: 10px 20px; background: var(--bg); border-bottom: 1px solid var(--border); }
.pub-name { font-weight: 600; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pub-search { margin-left: auto; }
.pub-search input { width: 220px; max-width: 45vw; font: inherit; font-size: 14px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-2); color: var(--text); }
.pub-theme-btn { margin-left: auto; font: inherit; font-size: 13px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-2); color: var(--muted); cursor: pointer; white-space: nowrap; }
.pub-search + .pub-theme-btn { margin-left: 0; }

.pub-layout { display: grid; grid-template-columns: 250px minmax(0, 1fr) 220px; grid-template-areas: "tree main outline"; gap: 40px; max-width: 1400px; margin: 0 auto; padding: 24px 20px 64px; }
.pub-layout.no-outline { grid-template-columns: 250px minmax(0, 1fr); grid-template-areas: "tree main"; }
.pub-layout.no-tree { grid-template-columns: minmax(0, 1fr) 220px; grid-template-areas: "main outline"; max-width: 1100px; }
.pub-layout.no-tree.no-outline { grid-template-columns: minmax(0, 1fr); grid-template-areas: "main"; max-width: 820px; }
.pub-tree { grid-area: tree; }
.pub-main { grid-area: main; min-width: 0; }
.pub-outline { grid-area: outline; }
.pub-tree, .pub-outline { position: sticky; top: 64px; align-self: start; max-height: calc(100vh - 88px); overflow: auto; font-size: 14px; }
.pub-side-title { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; margin-bottom: 8px; }
.pub-tree ul, .pub-outline ul { list-style: none; margin: 0; padding: 0; }
.pub-tree ul ul { padding-left: 14px; border-left: 1px solid var(--border); margin-left: 5px; }
.pub-tree li { margin: 2px 0; }
.pub-tree summary { cursor: pointer; color: var(--muted); }
.pub-tree a { display: block; color: var(--text); padding: 1px 6px; border-radius: 4px; }
.pub-tree a.current { background: var(--accent-soft); color: var(--link); }
.pub-outline li a { display: block; color: var(--muted); padding: 1px 0; }
.pub-outline .lvl-2 { padding-left: 12px; } .pub-outline .lvl-3 { padding-left: 24px; } .pub-outline .lvl-4, .pub-outline .lvl-5, .pub-outline .lvl-6 { padding-left: 36px; }
.pub-toggle { position: absolute; opacity: 0; pointer-events: none; }
.pub-mobile-bar { display: none; }

@media (max-width: 900px) {
  .pub-layout, .pub-layout.no-tree, .pub-layout.no-outline, .pub-layout.no-tree.no-outline { display: block; padding: 12px 16px 48px; }
  .pub-mobile-bar { display: flex; gap: 8px; margin-bottom: 12px; }
  .pub-mobile-bar label { font-size: 14px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted); cursor: pointer; }
  .pub-tree, .pub-outline { display: none; position: static; max-height: none; margin-bottom: 16px; padding: 12px; background: var(--bg-2); border-radius: 8px; }
  #pub-tree-toggle:checked ~ .pub-tree, #pub-outline-toggle:checked ~ .pub-outline { display: block; }
  #pub-tree-toggle:focus-visible ~ .pub-mobile-bar label[for="pub-tree-toggle"], #pub-outline-toggle:focus-visible ~ .pub-mobile-bar label[for="pub-outline-toggle"] { outline: 2px solid var(--link); }
  .pub-search input { width: 140px; }
}

.pub-center { max-width: 420px; margin: 18vh auto 0; padding: 0 20px; text-align: center; }
.pub-login { display: flex; gap: 8px; margin-top: 16px; }
.pub-login input { flex: 1; font: inherit; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-2); color: var(--text); }
.pub-login button { font: inherit; padding: 8px 14px; border: 0; border-radius: 6px; background: var(--link); color: #fff; cursor: pointer; }
.pub-error { color: #e93147; }
.pub-muted { color: var(--muted); }
.pub-results { padding-left: 20px; }
.pub-results li { margin-bottom: 14px; }
.pub-results p { margin: 2px 0 0; color: var(--muted); font-size: 14px; }
.pub-list ul { list-style: none; padding-left: 0; } .pub-list ul ul { padding-left: 18px; }
.pub-list summary { cursor: pointer; }

.markdown { max-width: 760px; overflow-wrap: break-word; }
.markdown .pub-title { font-size: 2em; line-height: 1.2; margin: 0 0 16px; }
.markdown h1, .markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6 { line-height: 1.3; margin: 1.4em 0 .5em; scroll-margin-top: 70px; }
.markdown h1 { font-size: 1.75em; } .markdown h2 { font-size: 1.45em; } .markdown h3 { font-size: 1.25em; } .markdown h4 { font-size: 1.1em; }
.markdown p:empty { display: none; }
.markdown img, .markdown video { max-width: 100%; height: auto; border-radius: 4px; }
.markdown audio { display: block; width: 100%; max-width: 480px; margin: 8px 0; }
.markdown blockquote { margin: 1em 0; padding: 0 0 0 16px; border-left: 3px solid var(--link); color: var(--muted); }
.markdown code { font-family: var(--mono); font-size: .9em; background: var(--code-bg); padding: .1em .3em; border-radius: 4px; }
.markdown pre { position: relative; background: var(--code-bg); padding: 12px 14px; border-radius: 6px; overflow: auto; }
.markdown pre code { background: none; padding: 0; font-size: 14px; }
.pub-copy-btn { position: absolute; top: 6px; right: 6px; font: inherit; font-size: 12px; padding: 2px 8px; border: 1px solid var(--border); border-radius: 4px; background: var(--bg); color: var(--muted); cursor: pointer; opacity: 0.75; }
.pub-copy-btn:hover { opacity: 1; color: var(--text); }
.pub-breadcrumbs { display: flex; flex-wrap: wrap; gap: 6px; font-size: 13px; color: var(--muted); margin-bottom: 10px; }
.pub-breadcrumbs a { color: var(--muted); }
.pub-note-actions { display: flex; gap: 12px; align-items: center; margin: -8px 0 18px; font-size: 13px; }
.pub-raw-link { color: var(--muted); border: 1px solid var(--border); border-radius: 5px; padding: 2px 8px; }
.pub-backlinks { margin-top: 3em; padding-top: 1.5em; border-top: 1px solid var(--border); }
.pub-backlinks h2 { font-size: 1.05em; margin: 0 0 8px; color: var(--muted); }
.pub-backlinks ul { margin: 0; padding-left: 18px; }
.pub-prevnext { display: flex; justify-content: space-between; gap: 16px; margin-top: 2.5em; padding-top: 1.25em; border-top: 1px solid var(--border); font-size: 14px; }
.pub-prevnext .next { margin-left: auto; text-align: right; }
.markdown table { border-collapse: collapse; margin: 1em 0; display: block; overflow-x: auto; }
.markdown th, .markdown td { border: 1px solid var(--border); padding: 6px 10px; }
.markdown th { background: var(--bg-2); }
.markdown .align-left { text-align: left; } .markdown .align-center { text-align: center; } .markdown .align-right { text-align: right; }
.markdown hr { border: 0; border-top: 1px solid var(--border); margin: 2em 0; }
.markdown mark { background: var(--mark); color: inherit; padding: 0 2px; border-radius: 2px; }
.markdown .tag { background: var(--accent-soft); color: var(--link); padding: 1px 8px; border-radius: 10px; font-size: .9em; }
.markdown .task-list-item { list-style: none; margin-left: -1.3em; }
.markdown .task-list-item-checkbox { margin: 0 .4em 0 0; vertical-align: middle; }
.markdown .task-list-item[data-task="x"], .markdown .task-list-item[data-task="X"] { color: var(--muted); text-decoration: line-through; }
.markdown .embed { border-left: 2px solid var(--link); padding: 4px 0 4px 16px; margin: 1em 0; }
.markdown .embed-title { font-size: 13px; color: var(--muted); margin-bottom: 4px; }
.markdown .footnotes-sep { margin-top: 3em; }
.markdown .footnotes { font-size: 14px; color: var(--muted); }

.callout { --callout: 8, 150, 255; margin: 1em 0; padding: 12px 16px; border-radius: 6px; background: rgba(var(--callout), .08); border-left: 3px solid rgb(var(--callout)); }
.callout > .callout-title { font-weight: 600; color: rgb(var(--callout)); }
.callout > summary.callout-title { cursor: pointer; }
.callout-content > :first-child { margin-top: 6px; } .callout-content > :last-child { margin-bottom: 0; }
.callout[data-callout="abstract"], .callout[data-callout="summary"], .callout[data-callout="tldr"], .callout[data-callout="tip"], .callout[data-callout="hint"], .callout[data-callout="important"] { --callout: 0, 191, 188; }
.callout[data-callout="success"], .callout[data-callout="check"], .callout[data-callout="done"] { --callout: 8, 185, 78; }
.callout[data-callout="question"], .callout[data-callout="help"], .callout[data-callout="faq"], .callout[data-callout="warning"], .callout[data-callout="caution"], .callout[data-callout="attention"] { --callout: 236, 117, 0; }
.callout[data-callout="failure"], .callout[data-callout="fail"], .callout[data-callout="missing"], .callout[data-callout="danger"], .callout[data-callout="error"], .callout[data-callout="bug"] { --callout: 233, 49, 71; }
.callout[data-callout="example"] { --callout: 120, 82, 238; }
.callout[data-callout="quote"], .callout[data-callout="cite"] { --callout: 158, 158, 158; }

.hljs-keyword, .hljs-selector-tag, .hljs-built_in, .hljs-name, .hljs-tag { color: var(--hl-keyword); }
.hljs-string, .hljs-section, .hljs-literal, .hljs-template-tag, .hljs-template-variable, .hljs-type, .hljs-addition { color: var(--hl-string); }
.hljs-comment, .hljs-quote, .hljs-deletion, .hljs-meta { color: var(--hl-comment); font-style: italic; }
.hljs-number, .hljs-symbol, .hljs-bullet, .hljs-link, .hljs-regexp, .hljs-variable { color: var(--hl-number); }
.hljs-title, .hljs-title.function_, .hljs-title.class_ { color: var(--hl-title); }
.hljs-attr, .hljs-attribute, .hljs-property { color: var(--hl-attr); }

@media print {
  .pub-header, .pub-tree, .pub-outline, .pub-mobile-bar, .pub-note-actions, .pub-prevnext, .pub-copy-btn, .pub-theme-btn { display: none !important; }
  .pub-layout, .pub-layout.no-tree, .pub-layout.no-outline { display: block; max-width: 100%; padding: 0; }
  body { background: #ffffff; color: #000000; font-size: 11pt; }
  a { color: #000000; text-decoration: underline; }
}
`;
