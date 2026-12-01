/** Slug of a client or a project: lowercase, digits, `.`, `_`, `-`; 1–100 chars. */
export const PROJECT_SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** Full project name: `<client>/<project>`, or the bare project slug when there is no client. */
export function formatProjectRef(customer: string | null, slug: string): string {
  return customer === null ? slug : `${customer}/${slug}`;
}

/** Inverse of formatProjectRef; null when the name is not a valid full name. */
export function parseProjectRef(ref: string): { customer: string | null; slug: string } | null {
  const parts = ref.split('/');
  if (parts.length === 1) return PROJECT_SLUG.test(ref) ? { customer: null, slug: ref } : null;
  if (parts.length !== 2) return null;
  const [customer = '', slug = ''] = parts; // '' never matches PROJECT_SLUG
  return PROJECT_SLUG.test(customer) && PROJECT_SLUG.test(slug) ? { customer, slug } : null;
}
