import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { SITE_URL, BASE, GITHUB_URL } from './src/config.ts';

export default defineConfig({
  site: SITE_URL,
  base: BASE,
  integrations: [
    starlight({
      title: 'EnvGuard',
      logo: { light: './src/assets/logo-light.svg', dark: './src/assets/logo-dark.svg', replacesTitle: true },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB_URL }],
      customCss: ['./src/styles/tokens.css', './src/styles/starlight.css'],
      // The site has its own 404 page (src/pages/404.astro).
      disable404Route: true,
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
