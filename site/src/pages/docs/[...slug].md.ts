import type { APIRoute, GetStaticPaths } from 'astro';
import { getCollection, type CollectionEntry } from 'astro:content';
import { mdPath, pageMarkdown } from '../../lib/markdown.ts';

/** Every docs page as plain Markdown, next to its HTML: /docs/guides/ssh/ → /docs/guides/ssh.md. */
export const getStaticPaths = (async () =>
  (await getCollection('docs')).map((entry) => ({
    params: { slug: mdPath(entry.id).slice('docs/'.length, -'.md'.length) },
    props: { entry },
  }))) satisfies GetStaticPaths;

export const GET: APIRoute<{ entry: CollectionEntry<'docs'> }> = ({ props }) =>
  new Response(pageMarkdown(props.entry), { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
