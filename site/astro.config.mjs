import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { SITE_URL, BASE, GITHUB_URL } from './src/config.ts';

export default defineConfig({
  site: SITE_URL,
  base: BASE,
  integrations: [
    starlight({
      title: 'EnvGuard',
      logo: { src: './src/assets/logo.svg', replacesTitle: true },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB_URL }],
      customCss: ['./src/styles/tokens.css', './src/styles/starlight.css'],
    }),
  ],
});
