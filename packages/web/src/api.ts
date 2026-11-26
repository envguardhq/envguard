/**
 * Talks to the envguard ui server. The URL hash carries a one-time code (#code=…, SEC-20); it is removed from the
 * address bar and exchanged once (POST /api/session) for the token, which is kept in sessionStorage and sent as
 * X-Envguard-Token. A reload keeps working through sessionStorage; a used or expired code needs a new envguard ui.
 */
import { codeText, initialLang } from './i18n.js';

const KEY = 'envguard.token';

// one exchange per page load (React StrictMode calls effects twice – the code works only once)
let pending: Promise<string | null> | undefined;
export function takeToken(): Promise<string | null> {
  pending ??= (async () => {
    const m = /(?:^#|&)code=([A-Za-z0-9_-]+)/.exec(location.hash);
    if (m?.[1]) {
      history.replaceState(null, '', location.pathname + location.search);
      const res = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: m[1] }) }).catch(() => undefined);
      const data = (res?.ok ? await res.json().catch(() => ({})) : {}) as { token?: unknown };
      if (typeof data.token === 'string') sessionStorage.setItem(KEY, data.token);
    }
    return sessionStorage.getItem(KEY);
  })();
  return pending;
}

export class ApiFailure extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const token = sessionStorage.getItem(KEY) ?? '';
  const res = await fetch(path, {
    method,
    headers: { 'X-Envguard-Token': token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiFailure(res.status, codeText(initialLang(), data, typeof data.error === 'string' ? data.error : res.statusText));
  return data as T;
}

export const api = {
  get: <T>(path: string) => call<T>('GET', path),
  post: <T>(path: string, body: unknown) => call<T>('POST', path, body),
};
