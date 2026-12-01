/**
 * Team mode client: the session lives in an HttpOnly cookie (the page never sees it);
 * changes carry the CSRF token from /api/v1/auth/me.
 */
import { codeText, initialLang } from '../i18n.js';

let csrf = '';
export const setCsrf = (token: string) => {
  csrf = token;
};

export class ApiFailure extends Error {
  readonly status: number;
  readonly data: Record<string, unknown>;
  constructor(status: number, message: string, data: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

/** A Uint8Array body goes as application/octet-stream (Send ciphertext), anything else as JSON. */
export async function call<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', path: string, body?: unknown): Promise<T> {
  const raw = body instanceof Uint8Array;
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(method !== 'GET' ? { 'X-CSRF-Token': csrf } : {}),
      ...(body !== undefined ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiFailure(res.status, codeText(initialLang(), data, typeof data.error === 'string' ? data.error : res.statusText), data);
  return data as T;
}

/** Title for a page that failed to load: the known state instead of "Something went wrong". */
export const failTitle = (e: unknown) =>
  e instanceof ApiFailure && (e.data.code === 'forbidden_permission' || e.data.code === 'forbidden') ? 'noPermissionTitle' : e instanceof ApiFailure && e.status === 404 ? 'missingTitle' : 'errorTitle';

export const api = {
  call: <T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', path: string, body?: unknown) => call<T>(method, path, body),
  get: <T>(path: string) => call<T>('GET', path),
  post: <T>(path: string, body?: unknown) => call<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body: unknown) => call<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown) => call<T>('PUT', path, body),
  del: <T>(path: string) => call<T>('DELETE', path),
};

export interface Me {
  user: { id: string; email: string; name: string; role: string };
  permissions: string[];
  csrfToken: string;
  setupRequired: string[];
  /**
   * Enterprise: roles for one project (env null = all its environments) or one environment, on top of the global role.
   * A grant for a customer comes per project of that customer (`customer` = its slug).
   */
  grants?: { project: string; customer?: string | null; env: string | null; role: string; permissions: string[] }[];
  /** Enterprise: SSO providers this user's account is linked to (re-authentication through the IdP). */
  sso?: { slug: string; name: string }[];
  signInMethod?: 'password' | 'passkey' | 'sso';
  /** Local 2FA is set up (false for an account the IdP created: no password, no authenticator app). */
  totp?: boolean;
}

/**
 * The permission exactly where the server checks it: in `env` of `project`, or the whole project when env is null
 * (only global roles and project-wide grants count then – as ctx.project without an environment).
 */
export const canAt = (me: Me, permission: string, project: string, env: string | null) =>
  can(me, permission) || (me.grants ?? []).some((g) => g.permissions.includes(permission) && g.project === project && (g.env === null || (env !== null && g.env === env)));

/**
 * The grants as given (/auth/me expands a client grant to one row per project): one per client or project, env and role –
 * what the menu counts and lists.
 */
export function grantTargets(grants: NonNullable<Me['grants']>) {
  const out = new Map<string, { customer: string | null; project: string | null; env: string | null; role: string }>();
  for (const g of grants) {
    const x = g.customer ? { customer: g.customer, project: null, env: g.env, role: g.role } : { customer: null, project: g.project, env: g.env, role: g.role };
    out.set(JSON.stringify(x), x);
  }
  return [...out.values()];
}

/** Where the browser goes to start an SSO flow (to the IdP and back to `ret`). */
export const ssoStart = (slug: string, mode?: 'reauth', ret = location.pathname + location.search) =>
  `/api/v1/auth/sso/${encodeURIComponent(slug)}/start${mode ? `?${mode}=1&return=${encodeURIComponent(ret)}` : ''}`;

/** An SSO re-authentication in a popup comes back here; `n` names the channel its result goes over (one prompt, one tab). */
export const SSO_RETURN = '/sso-return';
export const ssoReturnPath = (n: string) => `${SSO_RETURN}?n=${encodeURIComponent(n)}`;
export const ssoChannel = (n: string) => `envguard-sso-${n}`;
/** What the popup's return page reports: the `sso_error` code the server appended, or null when it went through. */
export const ssoResult = (search: string) => {
  const q = new URLSearchParams(search);
  return { n: q.get('n') ?? '', error: q.get('sso_error') };
};

export const can = (me: Me, permission: string) => me.permissions.includes(permission);
/** The permission in a project / environment: the global role or a grant. undefined = in any project / environment. */
export const canIn = (me: Me, permission: string, project?: string, env?: string) =>
  can(me, permission) || (me.grants ?? []).some((g) => g.permissions.includes(permission) && (project === undefined || g.project === project) && (env === undefined || g.env === null || g.env === env));

/** Relative time in the user's language ("pred 5 min", "in 3 days"). */
export function ago(iso: string | null | undefined, lang: string): string {
  if (!iso) return '—';
  const diff = (new Date(iso).getTime() - Date.now()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
  const abs = Math.abs(diff);
  if (abs < 60) return rtf.format(Math.round(diff), 'second');
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  return rtf.format(Math.round(diff / 86400), 'day');
}
