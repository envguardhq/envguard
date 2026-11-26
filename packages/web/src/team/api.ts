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
  del: <T>(path: string) => call<T>('DELETE', path),
};

export interface Me {
  user: { id: string; email: string; name: string; role: string };
  permissions: string[];
  csrfToken: string;
  setupRequired: string[];
}

export const can = (me: Me, permission: string) => me.permissions.includes(permission);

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
