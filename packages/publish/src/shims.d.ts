// У плагинов markdown-it нет своих типов (а @types/markdown-it-footnote тянет CJS-типы markdown-it,
// несовместимые с ESM-сборкой) — объявляем как простые плагины.
declare module 'markdown-it-footnote' {
  import type { PluginSimple } from 'markdown-it';
  const footnote: PluginSimple;
  export default footnote;
}

declare module 'markdown-it-mark' {
  import type { PluginSimple } from 'markdown-it';
  const mark: PluginSimple;
  export default mark;
}
