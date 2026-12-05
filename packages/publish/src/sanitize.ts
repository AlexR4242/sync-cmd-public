import sanitizeHtml from 'sanitize-html';

/**
 * Итоговый HTML заметки проходит белый список (спека публикации 7.3): остаются разметка, картинки,
 * аудио и видео, таблицы, сворачиваемые блоки. Классы и id — только из набора самого сайта:
 * атрибуты style, обработчики on*, script, style, iframe, object, embed, form вырезаются.
 */
const TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'blockquote', 'pre', 'code', 'span', 'div', 'section',
  'a', 'em', 'strong', 'b', 'i', 'u', 's', 'del', 'ins', 'mark', 'sub', 'sup', 'small', 'kbd', 'abbr', 'q', 'cite',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'img', 'audio', 'video', 'details', 'summary', 'figure', 'figcaption', 'input',
];

const OWN_CLASSES = [
  'internal-link', 'external-link', 'file-link', 'tag', 'callout', 'callout-title', 'callout-content', 'embed', 'embed-title',
  'task-list-item', 'task-list-item-checkbox', 'footnote-ref', 'footnotes', 'footnotes-list', 'footnote-item', 'footnote-backref',
  'footnotes-sep', 'align-left', 'align-center', 'align-right', 'language-*', 'hljs', 'hljs-*', 'function_', 'class_',
];

/** Якоря, которые ставит сам сайт: заголовки, блоки, сноски. */
const OWN_ID = /^(h-|b-|fn)/;

export function sanitizeNoteHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: TAGS,
    allowedAttributes: {
      '*': ['id', 'class', 'title'],
      a: ['href', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'loading'],
      audio: ['src', 'controls', 'preload'],
      video: ['src', 'controls', 'preload'],
      input: ['type', 'checked', 'disabled'],
      ol: ['start'],
      li: ['data-task'],
      th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'],
      div: ['data-callout'],
      details: ['open', 'data-callout'],
    },
    allowedClasses: { '*': OWN_CLASSES },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: { img: ['http', 'https', 'data'] },
    allowProtocolRelative: false,
    transformTags: {
      '*': (tagName, attribs) => {
        if (attribs.id !== undefined && !OWN_ID.test(attribs.id)) delete attribs.id;
        return { tagName, attribs };
      },
      // Галочки только для чтения.
      input: (tagName, attribs) => ({ tagName, attribs: { ...attribs, disabled: '' } }),
    },
    // Других полей ввода в заметке быть не должно.
    exclusiveFilter: (frame) => frame.tag === 'input' && frame.attribs.type !== 'checkbox',
  });
}
