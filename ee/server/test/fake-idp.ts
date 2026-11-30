/** A minimal OpenID provider for tests, reached through openid-client's customFetch – no network. */
import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

export interface Who {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  groups?: string[];
}
/** Deliberately wrong values for one token. */
export interface Tweak {
  iss?: string;
  aud?: string;
  nonce?: string;
  exp?: number;
  auth_time?: number;
  /** Sign with a key the IdP does not publish (a forged token). */
  foreignKey?: boolean;
}

/** `issuer` may have a path and a trailing slash (authentik, Auth0): the endpoints live under it. */
export async function fakeIdp(issuer = 'https://idp.test') {
  const at = issuer.replace(/\/+$/, ''); // base for the endpoints; `issuer` itself is sent exactly as given
  const { origin } = new URL(at);
  const prefix = new URL(at).pathname.replace(/\/$/, '');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const forger = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const clientId = 'envguard';
  const clientSecret = 'idp-client-secret-sentinel-4711';
  const codes = new Map<string, { who: Who; tweak: Tweak; challenge: string; nonce: string }>();
  const issued: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin || !url.pathname.startsWith(prefix)) return new Response('unknown host', { status: 404 });
    const path = url.pathname.slice(prefix.length);
    if (path === '/.well-known/openid-configuration') {
      return json({
        issuer, authorization_endpoint: `${at}/authorize`, token_endpoint: `${at}/token`, jwks_uri: `${at}/jwks`, end_session_endpoint: `${at}/logout`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
    }
    if (path === '/jwks') return json({ keys: [jwk] });
    if (path === '/token') {
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '');
      const auth = new Headers(init?.headers).get('authorization');
      const basic = auth?.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString().split(':').map(decodeURIComponent) : null;
      const [id, secret] = basic ?? [form.get('client_id'), form.get('client_secret')];
      if (id !== clientId || secret !== clientSecret) return json({ error: 'invalid_client', error_description: 'leaky detail from the IdP' }, 401);
      const entry = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      if (!entry) return json({ error: 'invalid_grant' }, 400);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (challenge !== entry.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE' }, 400);
      const now = Math.floor(Date.now() / 1000);
      const { tweak, who } = entry;
      const idToken = await new SignJWT({ ...who, nonce: tweak.nonce ?? entry.nonce, auth_time: tweak.auth_time ?? now })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(tweak.iss ?? issuer)
        .setAudience(tweak.aud ?? clientId)
        .setSubject(who.sub)
        .setIssuedAt(now)
        .setExpirationTime(tweak.exp ?? now + 300)
        .sign(tweak.foreignKey ? forger.privateKey : privateKey);
      issued.push(idToken);
      return json({ access_token: randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: idToken });
    }
    return new Response('not found', { status: 404 });
  };

  return {
    issuer, clientId, clientSecret, issued, fetch: fetchFn as typeof fetch,
    /** The user signs in at the IdP: returns the callback path (with code and state) the IdP redirects to. */
    authorize(location: string, who: Who, tweak: Tweak = {}): string {
      const u = new URL(location);
      if (`${u.origin}${u.pathname}` !== `${at}/authorize`) throw new Error(`not an IdP URL: ${location}`);
      if (u.searchParams.get('client_id') !== clientId || u.searchParams.get('code_challenge_method') !== 'S256') throw new Error('bad authorization request');
      const code = randomBytes(16).toString('hex');
      codes.set(code, { who, tweak, challenge: u.searchParams.get('code_challenge') ?? '', nonce: u.searchParams.get('nonce') ?? '' });
      const back = new URL(u.searchParams.get('redirect_uri') ?? '');
      return `${back.pathname}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state') ?? '')}`;
    },
  };
}

export const ORIGIN = 'https://envguard.test';

/** A browser with a real cookie jar (the SSO flow cookie and the session cookie live side by side). */
export function agent(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }) {
  const jar = new Map<string, string>();
  let csrf = '';
  const seen: string[] = [];
  async function req(method: string, path: string, body?: unknown) {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'envguard.test',
        ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [kv = '', ...attrs] = sc.split(';');
      const i = kv.indexOf('=');
      const [k, v] = [kv.slice(0, i), kv.slice(i + 1)];
      if (!v || attrs.some((a) => /max-age=0/i.test(a.trim()))) jar.delete(k);
      else jar.set(k, v);
    }
    const text = await res.text();
    seen.push(text, res.headers.get('location') ?? '');
    return { status: res.status, location: res.headers.get('location') ?? '', json: text && text.startsWith('{') ? (JSON.parse(text) as any) : undefined };
  }
  return {
    req, jar, seen,
    async refreshCsrf() {
      csrf = (await req('GET', '/api/v1/auth/me')).json?.csrfToken ?? '';
    },
    async login(email: string, password: string, totp: string) {
      const r = await req('POST', '/api/v1/auth/login', { email, password, code: totp });
      if (r.status === 200) await this.refreshCsrf();
      return r;
    },
  };
}
