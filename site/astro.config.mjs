import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightLinksValidator from 'starlight-links-validator';
import { SITE_URL, BASE, GITHUB_URL } from './src/config.ts';

/**
 * Docs Markdown links are written base-less (`/docs/…`, `/security/`); this prefixes BASE so content never
 * hard-codes it. An mdast plugin on Astro's Sätteri processor, so it runs before the links validator (hast).
 * Known limits: only Markdown `link` nodes are rewritten (not JSX/HTML `href`s); links already starting with BASE pass through.
 */
const baseLinks = {
  name: 'base-links',
  hooks: {
    'astro:config:setup': ({ config }) => {
      config.markdown.processor.options.mdastPlugins.push({
        name: 'base-links',
        link(node, ctx) {
          if (/^\/(?!\/)/.test(node.url) && !node.url.startsWith(`${BASE}/`)) ctx.setField(node, 'url', BASE + node.url);
        },
      });
    },
  },
};

export default defineConfig({
  site: SITE_URL,
  base: BASE,
  integrations: [
    baseLinks,
    starlight({
      title: 'EnvGuard',
      logo: { light: './src/assets/logo-light.svg', dark: './src/assets/logo-dark.svg', replacesTitle: true },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB_URL }],
      customCss: ['./src/styles/tokens.css', './src/styles/starlight.css'],
      // The site has its own 404 page (src/pages/404.astro).
      disable404Route: true,
      // Order follows the spec's docs tree.
      sidebar: [
        {
          label: 'Getting started',
          items: [
            { label: 'Introduction', slug: 'docs' },
            'docs/getting-started/installation',
            'docs/getting-started/quick-start',
            'docs/getting-started/existing-project',
          ],
        },
        {
          label: 'Guides',
          items: [
            'docs/guides/deploy',
            'docs/guides/ssh',
            'docs/guides/local-ui',
            'docs/guides/self-hosting',
            'docs/guides/vault',
            'docs/guides/send',
            'docs/guides/typescript',
            'docs/guides/ai-agents',
          ],
        },
        {
          label: 'Reference',
          items: [
            'docs/reference/schema',
            'docs/reference/manifest',
            'docs/reference/envguardrc',
            'docs/reference/cli',
            'docs/reference/exit-codes',
          ],
        },
        {
          // Runnable ones are checked against the real CLI by scripts/check-examples.mjs (pnpm examples).
          label: 'Examples',
          items: [
            'docs/examples/shop-backend',
            'docs/examples/rename',
            'docs/examples/remove',
            'docs/examples/generate-secrets',
            'docs/examples/per-environment',
            'docs/examples/vault-source',
            'docs/examples/ssh-deploy',
            'docs/examples/github-actions',
            'docs/examples/gitlab-ci',
            'docs/examples/docker-compose',
            'docs/examples/answers-ci',
            'docs/examples/json-check',
          ],
        },
        {
          label: 'Enterprise',
          items: [
            { label: 'Overview & licensing', slug: 'docs/enterprise' },
            'docs/enterprise/sso',
            'docs/enterprise/scim',
            'docs/enterprise/approvals',
            'docs/enterprise/audit-export',
            'docs/enterprise/device-login',
          ],
        },
      ],
      // Custom (non-Starlight) pages cannot be validated by the plugin; Task 9's smoke test crawls them.
      plugins: [starlightLinksValidator({ exclude: [`${BASE}/security/`, `${BASE}/pricing/`] })],
      head: [
        {
          // `/docs/#search` (the "Search docs" link on non-docs pages) opens the search dialog.
          // The button is enabled only once <site-search> upgrades, so wait for it.
          tag: 'script',
          content:
            "if(location.hash==='#search')customElements.whenDefined('site-search').then(()=>document.querySelector('site-search button[data-open-modal]')?.click());",
        },
      ],
    }),
  ],
});
