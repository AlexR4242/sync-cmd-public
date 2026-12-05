import { useEffect, useRef } from 'react';
import { renderMarkdown, type RenderMarkdownOptions } from '../markdown.js';

export interface MarkdownViewProps {
  source: string;
  onWikilink?: RenderMarkdownOptions['onWikilink'];
  resolveEmbed?: RenderMarkdownOptions['resolveEmbed'];
  className?: string;
}

export function MarkdownView({ source, onWikilink, resolveEmbed, className }: MarkdownViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const onWikilinkRef = useRef(onWikilink);
  const resolveEmbedRef = useRef(resolveEmbed);
  onWikilinkRef.current = onWikilink;
  resolveEmbedRef.current = resolveEmbed;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let alive = true;
    const urls: string[] = [];

    const rendered = renderMarkdown(source, {
      onWikilink: (target) => onWikilinkRef.current?.(target),
      resolveEmbed: async (target) => {
        if (!alive || !resolveEmbedRef.current) return null;
        const url = await resolveEmbedRef.current(target);
        if (!url) return null;
        if (!alive) {
          URL.revokeObjectURL(url);
          return null;
        }
        urls.push(url);
        return url;
      },
    });
    host.replaceChildren(rendered);

    return () => {
      alive = false;
      for (const u of urls) URL.revokeObjectURL(u);
      host.replaceChildren();
    };
  }, [source]);

  return <div ref={hostRef} className={className} />;
}
