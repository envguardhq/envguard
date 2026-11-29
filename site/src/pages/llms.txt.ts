import type { APIRoute } from 'astro';
import { getEntry } from 'astro:content';
import { SIDEBAR_IDS, absoluteUrl, mdPath } from '../lib/markdown.ts';

/** llmstxt.org index: what EnvGuard is, then every docs page as a link to its Markdown, grouped like the sidebar. */
export const GET: APIRoute = async () => {
  const sections = await Promise.all(
    SIDEBAR_IDS.map(async ({ label, ids }) => {
      const links = await Promise.all(
        ids.map(async (id) => {
          const { data } = (await getEntry('docs', id))!;
          return `- [${data.title}](${absoluteUrl('/' + mdPath(id))})${data.description ? `: ${data.description}` : ''}`;
        }),
      );
      return `## ${label}\n\n${links.join('\n')}`;
    }),
  );
  const body = `# EnvGuard

> Keep your .env in sync with every release. Schema in code · immutable manifest per version · safe check & sync at deploy time.

EnvGuard is a self-hosted, open-source tool (a CLI, and an optional server with a manifest registry and web UI) that checks and syncs \`.env\` files at deploy time. Variables are declared in \`env.schema.yaml\`; \`envguard export\` compiles it into an immutable manifest per release; \`envguard check\` and \`envguard sync\` compare a \`.env\` with that manifest and update it with a backup. Secret values never appear in output.

- Every page below is plain Markdown. The complete documentation in one file: [llms-full.txt](${absoluteUrl('/llms-full.txt')})
- JSON Schema of \`env.schema.yaml\`: [schema/v1.json](${absoluteUrl('/schema/v1.json')})
- Rules for AI coding agents working in an EnvGuard project: [Using EnvGuard with AI agents](${absoluteUrl('/docs/guides/ai-agents.md')})

${sections.join('\n\n')}
`;
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
