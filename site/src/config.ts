export const SITE_URL = 'https://envguardhq.github.io';
export const BASE = '/envguard';
export const CONTACT_URL = 'https://github.com/envguardhq/envguard/issues/new?title=Enterprise%20inquiry';
export const GITHUB_URL = 'https://github.com/envguardhq/envguard';
export const NPM_URL = 'https://www.npmjs.com/package/@envguardhq/cli';

/** Prefix a site path with BASE; accepts paths with or without a leading slash, never yields `//`. */
export function withBase(path: string): string {
  return `${BASE}/${path.replace(/^\/+/, '')}`;
}
