import type { APIRoute } from 'astro';
import { getEntry } from 'astro:content';
import { SIDEBAR_IDS, pageMarkdown } from '../lib/markdown.ts';

/** The whole documentation as one Markdown file (llmstxt.org), pages in sidebar order, each exactly as its .md. */
export const GET: APIRoute = async () => {
  const pages = await Promise.all(SIDEBAR_IDS.flatMap((g) => g.ids).map((id) => getEntry('docs', id)));
  return new Response(pages.map((entry) => pageMarkdown(entry!)).join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
