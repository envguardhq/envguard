/** A signed-in browser for API tests: session cookie + CSRF, and users with TOTP. */
import { Secret, TOTP } from 'otpauth';
import { hashPassword, sealPlainTotpSecrets } from '../src/auth.js';
import { users } from '../src/db/schema.js';
import type { setup } from './helpers.js';

export const code = (secret: string, at: Date) => new TOTP({ secret: Secret.fromBase32(secret) }).generate({ timestamp: at.getTime() });

/** A browser: keeps the session cookie and the CSRF token. */
export function browser(t: { app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> } }, origin = 'https://envguard.test') {
  let cookie = '';
  let csrf = '';
  const seen: string[] = [];
  async function req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const res = await t.app.request(`${origin}${path}`, {
      method,
      headers: {
        host: new URL(origin).host,
        ...(cookie ? { cookie } : {}),
        ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0] as string;
    const text = await res.text();
    seen.push(text);
    return { status: res.status, json: text ? (JSON.parse(text) as any) : undefined, setCookie: set };
  }
  return {
    req,
    seen,
    get cookie() {
      return cookie;
    },
    async login(email: string, password: string, totp?: string) {
      const r = await req('POST', '/api/v1/auth/login', { email, password, ...(totp ? { code: totp } : {}) });
      if (r.status === 200) csrf = (await req('GET', '/api/v1/auth/me')).json.csrfToken;
      return r;
    },
  };
}

export async function admin(t: Pick<Awaited<ReturnType<typeof setup>>, 'db' | 'serverKey'>, org: string, opts: { totp?: boolean; role?: string; email?: string } = {}) {
  const secret = new Secret({ size: 20 }).base32;
  const email = opts.email ?? 'admin@example.com';
  await t.db.insert(users).values({
    organizationId: org,
    email,
    name: 'Admin',
    role: opts.role ?? 'admin',
    passwordHash: await hashPassword('correct horse battery'),
    ...(opts.totp === false ? {} : { totpSecret: secret, totpEnabledAt: new Date('2026-11-01T00:00:00Z') }),
  });
  await sealPlainTotpSecrets(t.db, t.serverKey); // as at server start: legacy plaintext → sealed (QA-19)
  return { email, password: 'correct horse battery', secret };
}

