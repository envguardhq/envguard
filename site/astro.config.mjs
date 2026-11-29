import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightLinksValidator from 'starlight-links-validator';
import { SITE_URL, BASE, GITHUB_URL } from './src/config.ts';
import { SIDEBAR } from './src/sidebar.ts';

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
  // src/lib/markdown.ts reads `?raw` example files relative to the site root, whatever the build's cwd.
  vite: { define: { __SITE_ROOT__: JSON.stringify(fileURLToPath(new URL('.', import.meta.url))) } },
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
      components: {
        PageTitle: './src/components/overrides/PageTitle.astro',
        SocialIcons: './src/components/overrides/SocialIcons.astro',
      },
      sidebar: SIDEBAR,
      // Custom (non-Starlight) pages and endpoints cannot be validated by the plugin; Task 9's smoke test crawls them.
      plugins: [
        starlightLinksValidator({
          exclude: [`${BASE}/security/`, `${BASE}/pricing/`, `${BASE}/llms.txt`, `${BASE}/llms-full.txt`, `${BASE}/schema/v1.json`],
        }),
      ],
      head: [
        // Starlight emits the other og:/twitter: tags; the share image is the marketing pages' one (src/layouts/Base.astro).
        { tag: 'meta', attrs: { property: 'og:image', content: `${SITE_URL}${BASE}/og.png` } },
        {
          // `/docs/#search` (the "Search docs" link on non-docs pages) opens the search dialog.
          // The button is enabled only once <site-search> upgrades, so wait for it.
          tag: 'script',
          content:
            "if(location.hash==='#search')customElements.whenDefined('site-search').then(()=>document.querySelector('site-search button[data-open-modal]')?.click());",
        },
        {
          // A docs page restored from the back/forward cache re-applies the theme chosen meanwhile (e.g. with the
          // marketing pages' switch). Same logic as Starlight's ThemeProvider and src/scripts/theme.ts.
          tag: 'script',
          content:
            "addEventListener('pageshow',(e)=>{if(!e.persisted)return;let t='';try{t=localStorage.getItem('starlight-theme')||''}catch{}if(t!=='light'&&t!=='dark')t='';document.documentElement.dataset.theme=t||(matchMedia('(prefers-color-scheme: light)').matches?'light':'dark');document.querySelectorAll('starlight-theme-select select').forEach((s)=>{s.value=t||'auto'})});",
        },
      ],
    }),
  ],
});
