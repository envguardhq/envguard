/**
 * SSO over OpenID Connect (docs/ANALYSIS.md → Enterprise funkcie, SSO). Authorization code flow with PKCE; state, nonce
 * and the PKCE verifier travel in a sealed, single-use __Host- cookie. ID token checks (signature, issuer, audience,
 * nonce, expiry, auth_time) are done by openid-client – JWT verification is the one place outside libsodium, as with
 * passkeys (@simplewebauthn). An account is found by (provider, sub) only; linking by e-mail is an explicit setting.
 */
import { PROJECT_SLUG } from '@envguardhq/core';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import * as oidc from 'openid-client';
import sodium from 'libsodium-wrappers';
import {
  GRANT_ROLES, MAX_MS, SESSION_COOKIE, UUID, createSession, customers, fail, hashPassword, identities, lockClientsSso, open, organizations, roleGrants, seal,
  sessionPrincipal, sessions, ssoProviders, users, uuidv7, type AppCtx, type Ctx, type Env, type GrantRole, type Role,
} from '@envguardhq/server';
import { revokeBeyond, revokeBeyondCustomer } from './grants.js';
import { requireEnterprise, requireWritable } from './guard.js';

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
export const SSO_PUBLIC = /^\/api\/v1\/auth\/sso\/(providers|[a-z0-9][a-z0-9-]{0,39}\/(start|callback))$/;
/** Start and callback are sign-in attempts (rate-limited per IP); the provider list is a page load. */
export const SSO_SIGN_IN = /^\/api\/v1\/auth\/sso\/[a-z0-9][a-z0-9-]{0,39}\/(start|callback)$/;
const FLOW_COOKIE = '__Host-eg_sso';
const FLOW_MS = 10 * 60_000;
/** An SSO re-authentication counts only if the IdP really asked for the credentials just now. */
const REAUTH_FRESH_S = 5 * 60;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const GROUP_CLAIM = /^[A-Za-z0-9_.:/-]{1,100}$/;
const RANK: Record<GrantRole, number> = { viewer: 1, operator: 2, maintainer: 3 };

type Provider = typeof ssoProviders.$inferSelect;
/** `customer` (a slug): the group gives this role on that customer's projects (an SSO grant), not a global role. */
export interface RoleRule { group: string; role: GrantRole; customer?: string }
/** reauth / link: the session id that started it (re-authenticate it, or link the IdP account to its user). */
interface Flow { p: string; s: string; n: string; v: string; reauth: string | null; link?: string | null; ret: string; exp: number }

export interface SsoOptions {
  /** Tests: a fake IdP. Production: the global fetch. */
  fetch?: typeof fetch;
}

/** Only a path on this site, never `//host` or a scheme – the return address comes from the browser. */
export const safeReturn = (v: unknown): string =>
  // no dot segments or escapes in the path: "/./api/…" or "/%2e/…" would turn into an API path in the browser.
  // The query may hold escapes (a client project is "acme%2Fshop"); no fragment – back() appends to the query.
  typeof v === 'string' && v.length <= 501 && /^\/(?![/\\])[^\s\\%?#]*(\?[^\s\\#]*)?$/.test(v) && !/(^|\/)\.\.?(\/|$|\?)/.test(v) && !v.startsWith('/api/') ? v : '/';

/**
 * What the user's IdP groups give: the highest global role (null when no global rule matches) and per customer the
 * highest role. A rule for a customer that no longer exists (`customers`: slug → id) counts for nothing.
 */
export function mapGroups(rules: readonly RoleRule[], groups: unknown, customers: ReadonlyMap<string, string>) {
  const have = new Set(Array.isArray(groups) ? groups.filter((g): g is string => typeof g === 'string') : typeof groups === 'string' ? [groups] : []);
  const higher = (a: GrantRole, b: GrantRole | null | undefined) => !b || RANK[a] > RANK[b];
  let role: GrantRole | null = null;
  const per = new Map<string, GrantRole>();
  for (const r of rules) {
    if (!have.has(r.group)) continue;
    if (!r.customer) {
      if (higher(r.role, role)) role = r.role;
      continue;
    }
    const id = customers.get(r.customer);
    if (id && higher(r.role, per.get(id))) per.set(id, r.role);
  }
  const customerGrants = [...per].map(([customerId, r]) => ({ customerId, role: r }));
  return { role, customerGrants, anyMatch: role !== null || customerGrants.length > 0 };
}

export function ssoRoutes(app: Hono<Env>, ctx: AppCtx, opts: SsoOptions = {}) {
  const { db } = ctx;
  const aad = (p: { organizationId: string; id: string }) => `sso-client-secret:${p.organizationId}:${p.id}`;
  const configs = new Map<string, { at: number; config: oidc.Configuration }>();

  /** Discovery, cached for an hour per provider version (a changed issuer, client or secret is a new key). */
  async function configOf(p: Provider): Promise<oidc.Configuration> {
    const key = `${p.id}:${p.issuer}:${p.clientId}:${p.clientSecretSealed}`;
    const hit = configs.get(key);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.config;
    const secret = sodium.to_string(open(ctx.serverKey, JSON.parse(p.clientSecretSealed), aad(p)));
    const config = await oidc.discovery(new URL(p.issuer), p.clientId, secret, undefined, opts.fetch ? { [oidc.customFetch]: opts.fetch as oidc.CustomFetch } : undefined);
    // the ID token's signature is checked against the IdP's keys too (not only TLS to the token endpoint)
    oidc.enableNonRepudiationChecks(config);
    configs.set(key, { at: Date.now(), config });
    return config;
  }

  const redirectUri = (slug: string) => `${(ctx.publicUrl ?? '').replace(/\/+$/, '')}/api/v1/auth/sso/${slug}/callback`;
  /** Where the IdP sends the browser after signing out there (register it at the IdP as a post-logout redirect URI). */
  const postLogoutUri = () => `${(ctx.publicUrl ?? '').replace(/\/+$/, '')}/`;
  const idTokenAad = (organizationId: string, identityId: string) => `sso-id-token:${organizationId}:${identityId}`;

  /** By slug across organizations – one organization per installation today; two with the same slug are refused. */
  async function providerBySlug(slug: string): Promise<Provider | null> {
    if (!SLUG.test(slug)) return null;
    const rows = await db.select().from(ssoProviders).where(and(eq(ssoProviders.slug, slug), eq(ssoProviders.enabled, true))).limit(2);
    return rows.length === 1 ? (rows[0] as Provider) : null; // ponytail: slug unique per installation for now; add the organization to the URL with multi-org
  }

  const sealFlow = (f: Flow) => {
    const s = seal(ctx.serverKey, JSON.stringify(f), 'sso-flow'); // base64url – cookie-safe as it is
    return `${s.nonce}.${s.ciphertext}`;
  };
  const openFlow = (v: string | undefined): Flow | null => {
    try {
      const [nonce, ciphertext] = (v ?? '').split('.');
      if (!nonce || !ciphertext) return null;
      return JSON.parse(sodium.to_string(open(ctx.serverKey, { nonce, ciphertext }, 'sso-flow'))) as Flow;
    } catch {
      return null;
    }
  };
  const back = (c: Ctx, ret: string, code: string) => c.redirect(`${ret}${ret.includes('?') ? '&' : '?'}sso_error=${code}`, 302);

  /**
   * At every SSO sign-in of a non-admin, in one transaction: the global role follows the groups when one matches (only
   * customer groups: none), and this provider's SSO grants become those the groups give now – grants of other providers
   * and manual ones stay. With an expired licence nothing is added or raised, only removed or lowered. Afterwards
   * deploy tokens beyond what is left are revoked. The signing-in user is the actor. 'disabled': the provider was
   * switched off since the callback looked it up – nothing changed, the sign-in is refused.
   */
  async function syncFromGroups(c: Ctx, p: Provider, user: { id: string; organizationId: string; role: string }, mapped: ReturnType<typeof mapGroups>) {
    const org = user.organizationId;
    const expired = ctx.edition().license?.state === 'expired';
    const want = new Map(mapped.customerGrants.map((g) => [g.customerId, g.role]));
    const at = ctx.now();
    const as = { organizationId: org, occurredAt: at, actorType: 'user', actorId: user.id, targetId: user.id } as const;
    await ctx.prepareAudit(at);
    const done = await db.transaction(async (tx) => {
      // a provider disabled since the callback looked it up gives nothing (its disabling removed what it gave); the
      // share lock makes a concurrent disable wait for this sync and then remove what it wrote
      const [live] = await tx.select({ enabled: ssoProviders.enabled }).from(ssoProviders).where(and(eq(ssoProviders.organizationId, org), eq(ssoProviders.id, p.id))).for('share');
      if (!live?.enabled) return 'disabled' as const;
      const me = and(eq(users.organizationId, org), eq(users.id, user.id));
      // parallel sign-ins of one user sync one after the other; the role is read under the lock (an admin made meanwhile is left alone)
      const [locked] = await tx.select({ role: users.role }).from(users).where(me).for('update');
      if (!locked || locked.role === 'admin') return null;
      const role = mapped.anyMatch ? (mapped.role ?? 'none') : locked.role;
      if (role !== locked.role) {
        await tx.update(users).set({ role }).where(me);
        await ctx.audit({ ...as, action: 'user.update', key: 'role', fromVersion: locked.role, toVersion: role }, tx);
      }
      const mine = and(eq(roleGrants.organizationId, org), eq(roleGrants.userId, user.id), eq(roleGrants.source, 'sso'), eq(roleGrants.providerId, p.id));
      const have = await tx.select({ id: roleGrants.id, projectId: roleGrants.projectId, customerId: roleGrants.customerId, env: roleGrants.env, role: roleGrants.role }).from(roleGrants).where(mine);
      const lost: { projectId: string | null; customerId: string | null }[] = [];
      for (const g of have) {
        const was = g.role as GrantRole;
        // SSO writes only whole-customer grants; anything else of this provider is not wanted any more
        const now = g.customerId && g.env === null ? want.get(g.customerId) : undefined;
        if (now) want.delete(g.customerId as string);
        const grant = { ...as, key: `sso:${p.slug}`, projectId: g.projectId, customerId: g.customerId, env: g.env, fromVersion: was };
        if (!now) {
          await tx.delete(roleGrants).where(and(mine, eq(roleGrants.id, g.id)));
          await ctx.audit({ ...grant, action: 'grant.remove' }, tx);
          lost.push(g);
        } else if (now !== was && !(expired && RANK[now] > RANK[was])) {
          await tx.update(roleGrants).set({ role: now }).where(and(mine, eq(roleGrants.id, g.id)));
          await ctx.audit({ ...grant, action: 'grant.set', toVersion: now }, tx);
          if (RANK[now] < RANK[was]) lost.push(g);
        }
      }
      if (!expired) {
        for (const [customerId, r] of want) {
          await tx.insert(roleGrants).values({ organizationId: org, userId: user.id, customerId, role: r, source: 'sso', providerId: p.id });
          await ctx.audit({ ...as, action: 'grant.set', key: `sso:${p.slug}`, customerId, fromVersion: null, toVersion: r }, tx);
        }
      }
      return { lost, role };
    });
    if (done === 'disabled') return 'disabled';
    if (!done) return 'ok';
    const { lost, role } = done;
    const asUser: AppCtx = { ...ctx, actor: () => ({ actorType: 'user', actorId: user.id }) }; // no session yet on the callback
    for (const g of lost) {
      if (g.projectId) await revokeBeyond(asUser, c, org, { id: user.id, role }, g.projectId);
      else await revokeBeyondCustomer(asUser, c, org, { id: user.id, role }, g.customerId as string);
    }
    return 'ok';
  }

  // --- sign-in -----------------------------------------------------------------------------------------------------
  app.get('/api/v1/auth/sso/providers', async (c) => {
    if (ctx.edition().edition !== 'enterprise' || !ctx.publicUrl) return c.json({ providers: [] });
    const rows = await db.select({ slug: ssoProviders.slug, name: ssoProviders.name }).from(ssoProviders).where(eq(ssoProviders.enabled, true)).orderBy(ssoProviders.name);
    return c.json({ providers: rows });
  });

  /** Sets the sealed flow cookie and returns the IdP's authorization URL (reauth / link: max_age=0 + prompt=login). */
  async function beginFlow(c: Ctx, p: Provider, mode: { reauth?: string; link?: string }, ret: string): Promise<string> {
    const config = await configOf(p);
    const flow: Flow = { p: p.id, s: oidc.randomState(), n: oidc.randomNonce(), v: oidc.randomPKCECodeVerifier(), reauth: mode.reauth ?? null, link: mode.link ?? null, ret, exp: ctx.now().getTime() + FLOW_MS };
    setCookie(c, FLOW_COOKIE, sealFlow(flow), { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: FLOW_MS / 1000 });
    return oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri(p.slug),
      scope: 'openid email profile',
      state: flow.s,
      nonce: flow.n,
      code_challenge: await oidc.calculatePKCECodeChallenge(flow.v),
      code_challenge_method: 'S256',
      ...(mode.reauth || mode.link ? { max_age: '0', prompt: 'login' } : {}),
    }).href;
  }
  const discoveryFailed = (p: Provider, e: unknown) => ctx.log(`envguard-server: SSO discovery failed for ${p.slug}: ${(e as { code?: string }).code ?? (e as Error).name}`);

  /** Sign-in (anyone) or re-authentication of the signed-in session (`?reauth=1`). Linking is a POST – see /sso/link. */
  app.get('/api/v1/auth/sso/:slug/start', async (c) => {
    const ret = safeReturn(c.req.query('return'));
    if (ctx.edition().edition !== 'enterprise') return back(c, '/', 'enterprise_required');
    if (!ctx.publicUrl) return back(c, '/', 'sso_not_configured');
    const p = await providerBySlug(c.req.param('slug') ?? '');
    if (!p) return back(c, '/', 'sso_provider_unknown');
    let reauth: string | undefined;
    if (c.req.query('reauth') === '1') {
      const me = await sessionPrincipal(db, getCookie(c, SESSION_COOKIE), ctx.now());
      if (!me?.session || me.organizationId !== p.organizationId) return back(c, ret, 'not_signed_in');
      reauth = me.session.id;
    }
    try {
      return c.redirect(await beginFlow(c, p, reauth ? { reauth } : {}, ret), 302);
    } catch (e) {
      discoveryFailed(p, e);
      return back(c, reauth ? ret : '/', 'sso_failed');
    }
  });

  /**
   * Links the signed-in user's own IdP account: a new way into the account, so like adding a passkey it needs a fresh
   * 2FA confirmation and an authenticated, CSRF-checked request. Answers the URL the browser then opens.
   */
  app.post('/api/v1/sso/link', async (c) => {
    const u = ctx.user(c);
    requireEnterprise(ctx);
    ctx.requireReauth(c);
    if (!ctx.publicUrl) throw fail(409, 'Set ENVGUARD_PUBLIC_URL first', { code: 'sso_public_url_missing' });
    const b = await json(c);
    const p = await providerBySlug(typeof b.slug === 'string' ? b.slug : '');
    if (!p || p.organizationId !== u.organizationId) throw fail(404, 'Provider not found', { code: 'sso_provider_not_found' });
    try {
      return c.json({ location: await beginFlow(c, p, { link: u.session.id }, safeReturn(b.return)) });
    } catch (e) {
      discoveryFailed(p, e);
      throw fail(502, 'The identity provider cannot be reached', { code: 'sso_failed' });
    }
  });

  app.get('/api/v1/auth/sso/:slug/callback', async (c) => {
    const flow = openFlow(getCookie(c, FLOW_COOKIE));
    deleteCookie(c, FLOW_COOKIE, { path: '/', secure: true }); // single use, whatever happens next
    const now = ctx.now();
    if (!flow || flow.exp < now.getTime()) return back(c, '/', 'sso_state_invalid');
    const failTo = flow.reauth || flow.link ? flow.ret : '/';
    if (ctx.edition().edition !== 'enterprise') return back(c, failTo, 'enterprise_required');
    const p = await providerBySlug(c.req.param('slug') ?? '');
    if (!p || p.id !== flow.p || !ctx.publicUrl) return back(c, failTo, 'sso_state_invalid');

    let claims: oidc.IDToken;
    let idToken = '';
    try {
      const config = await configOf(p);
      const current = new URL(redirectUri(p.slug));
      current.search = new URL(c.req.url).search; // behind a proxy the request's own host is not the registered one
      const tokens = await oidc.authorizationCodeGrant(config, current, { pkceCodeVerifier: flow.v, expectedState: flow.s, expectedNonce: flow.n, idTokenExpected: true, ...(flow.reauth || flow.link ? { maxAge: REAUTH_FRESH_S } : {}) });
      const ct = tokens.claims();
      if (!ct) throw new Error('no ID token');
      claims = ct;
      idToken = tokens.id_token ?? '';
    } catch (e) {
      // the IdP's error text is not relayed (it may echo request details); the admin gets the error class in the log
      ctx.log(`envguard-server: SSO sign-in failed for ${p.slug}: ${(e as { code?: string }).code ?? (e as Error).name}`);
      return back(c, failTo, 'sso_failed');
    }
    const subject = claims.sub;
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
    const verified = claims.email_verified === true;
    const groups = (claims as Record<string, unknown>)[p.groupClaim];

    const [found] = await db
      .select({ identityId: identities.id, user: users })
      .from(identities)
      .innerJoin(users, and(eq(users.organizationId, identities.organizationId), eq(users.id, identities.userId)))
      .where(and(eq(identities.organizationId, p.organizationId), eq(identities.providerId, p.id), eq(identities.subject, subject)));

    // --- re-authentication: the same identity must come back, freshly authenticated ---------------------------------
    if (flow.reauth) {
      const authTime = typeof claims.auth_time === 'number' ? claims.auth_time : null;
      if (authTime === null || now.getTime() / 1000 - authTime > REAUTH_FRESH_S) return back(c, flow.ret, 'sso_reauth_stale');
      const [s] = await db.select({ userId: sessions.userId, identityId: sessions.identityId }).from(sessions).where(and(eq(sessions.organizationId, p.organizationId), eq(sessions.id, flow.reauth), sql`${sessions.revokedAt} is null`));
      // the same account – and for an SSO session the very identity it signed in with (not another linked one)
      if (!s || !found || found.user.id !== s.userId || (s.identityId && s.identityId !== found.identityId)) return back(c, flow.ret, 'sso_reauth_mismatch');
      await db.update(sessions).set({ reauthAt: now }).where(and(eq(sessions.organizationId, p.organizationId), eq(sessions.id, flow.reauth)));
      await ctx.audit({ organizationId: p.organizationId, actorType: 'user', actorId: s.userId, action: 'reauth', key: `sso:${p.slug}` });
      return c.redirect(flow.ret, 302);
    }

    // --- link: a signed-in user (admins too) connects their own IdP account – both sides proven in one go -----------
    if (flow.link) {
      const [s] = await db.select({ userId: sessions.userId }).from(sessions).where(and(eq(sessions.organizationId, p.organizationId), eq(sessions.id, flow.link), sql`${sessions.revokedAt} is null`));
      if (!s) return back(c, flow.ret, 'not_signed_in');
      if (found && found.user.id !== s.userId) return back(c, flow.ret, 'sso_identity_taken');
      const [own] = await db.select({ id: identities.id }).from(identities).where(and(eq(identities.organizationId, p.organizationId), eq(identities.providerId, p.id), eq(identities.userId, s.userId)));
      if (own && !found) return back(c, flow.ret, 'sso_already_linked'); // one account per provider and user
      if (!found) {
        try {
          await db.insert(identities).values({ organizationId: p.organizationId, userId: s.userId, providerId: p.id, subject, email });
        } catch {
          return back(c, flow.ret, 'sso_already_linked'); // a parallel link won (unique per user and provider)
        }
        await ctx.audit({ organizationId: p.organizationId, actorType: 'user', actorId: s.userId, action: 'sso.link', targetId: s.userId, key: p.slug });
      }
      return c.redirect(flow.ret, 302);
    }

    // --- sign-in: the identity, an automatic link by trusted e-mail (if allowed), or a new account ------------------
    // SEC-31/32: an e-mail claim decides an account only when the IdP vouches for it (email_verified, or "trust e-mail"
    // set by the admin – Entra ID sends no email_verified), only into a non-admin, non-disabled account and only at its
    // first SSO sign-in at this provider (an account already linked here is never linked to a second IdP account).
    const trusted = verified || p.trustEmail;
    const slugs = await db.select({ slug: customers.slug, id: customers.id }).from(customers).where(eq(customers.organizationId, p.organizationId));
    const mapped = mapGroups(p.roleMap as RoleRule[], groups, new Map(slugs.map((x) => [x.slug, x.id])));
    let user = found?.user ?? null;
    let identityId = found?.identityId ?? null;
    if (!user) {
      if (email && !EMAIL.test(email)) return back(c, '/', 'sso_email_missing');
      const [byEmail] = email ? await db.select().from(users).where(eq(users.email, email)) : [];
      if (byEmail) {
        const sameOrg = byEmail.organizationId === p.organizationId;
        // linking is off by default; an account the IdP itself created over SCIM may be linked without the switch
        if (!sameOrg || !trusted) return back(c, '/', 'sso_email_taken');
        // never into an admin; said even with linking off – the admin (the one with this verified e-mail) learns the way
        if (byEmail.role === 'admin') return back(c, '/', 'sso_link_admin');
        if (!(p.linkByEmail || byEmail.scimExternalId)) return back(c, '/', 'sso_email_taken');
        if (byEmail.disabledAt) return back(c, '/', 'sso_user_disabled');
        const [linked] = await db.select({ id: identities.id }).from(identities).where(and(eq(identities.organizationId, p.organizationId), eq(identities.providerId, p.id), eq(identities.userId, byEmail.id))).limit(1);
        if (linked) return back(c, '/', 'sso_email_taken');
        user = byEmail;
        try {
          const [row] = await db.insert(identities).values({ organizationId: p.organizationId, userId: user.id, providerId: p.id, subject, email }).returning({ id: identities.id });
          identityId = row?.id ?? null;
        } catch {
          return back(c, '/', 'sso_failed'); // a parallel callback linked it first
        }
        await ctx.audit({ organizationId: p.organizationId, actorType: 'user', actorId: user.id, action: 'sso.link', targetId: user.id, key: p.slug });
      } else {
        if (!email) return back(c, '/', 'sso_email_missing');
        // a new account carries this e-mail from now on – only when the IdP vouches for it (no squatting a colleague's address)
        if (!trusted) return back(c, '/', 'sso_email_unverified');
        // only customer groups: an account that sees just those customers
        const role: Role | null = mapped.role ?? (mapped.customerGrants.length ? 'none' : (p.defaultRole as GrantRole | null));
        if (!role) return back(c, '/', 'sso_no_access');
        const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 200) : email;
        try {
          // no usable password: the hash of a random value nobody knows (a reset by an admin can give one later)
          const [created] = await db
            .insert(users)
            .values({ organizationId: p.organizationId, email, name, role, passwordHash: await hashPassword(sodium.to_base64(sodium.randombytes_buf(32))), mustChangePassword: false })
            .returning();
          user = created ?? null;
          if (!user) return back(c, '/', 'sso_failed');
          const [row] = await db.insert(identities).values({ organizationId: p.organizationId, userId: user.id, providerId: p.id, subject, email }).returning({ id: identities.id });
          identityId = row?.id ?? null;
        } catch {
          return back(c, '/', 'sso_failed'); // a parallel callback created it first – the next sign-in finds it
        }
        await ctx.audit({ organizationId: p.organizationId, actorType: 'user', actorId: user.id, action: 'user.create', targetId: user.id, key: `sso:${p.slug}` });
      }
    }
    if (!user || !identityId) return back(c, '/', 'sso_failed');
    if (user.disabledAt) return back(c, '/', 'sso_user_disabled');
    // admins are never changed here (and never made by SSO, nor given SSO grants)
    if (user.role !== 'admin') {
      try {
        // disabled meanwhile: refused as a callback of a disabled provider is
        if ((await syncFromGroups(c, p, user, mapped)) === 'disabled') return back(c, '/', 'sso_state_invalid');
      } catch (e) {
        ctx.log(`envguard-server: SSO group sync failed for ${p.slug}: ${(e as { code?: string }).code ?? (e as Error).name}`);
        return back(c, '/', 'sso_failed'); // e.g. a customer deleted meanwhile – the next sign-in syncs again
      }
    }
    await db.update(users).set({ lastLoginAt: now, failedLogins: 0, lockedUntil: null }).where(and(eq(users.organizationId, user.organizationId), eq(users.id, user.id)));
    await db.update(identities).set({ lastLoginAt: now, email }).where(and(eq(identities.organizationId, user.organizationId), eq(identities.id, identityId)));
    // kept for signing out at the IdP too (id_token_hint); sealed – it carries the user's claims
    const idTokenSealed = idToken ? JSON.stringify(seal(ctx.serverKey, idToken, idTokenAad(user.organizationId, identityId))) : undefined;
    const value = await createSession(db, user, now, { ip: ctx.ip(c), userAgent: c.req.header('user-agent') ?? '', method: 'sso', identityId, idTokenSealed });
    setCookie(c, SESSION_COOKIE, value, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: MAX_MS / 1000 });
    await ctx.audit({ organizationId: user.organizationId, actorType: 'user', actorId: user.id, action: 'login', key: `sso:${p.slug}` });
    return c.redirect(flow.ret, 302);
  });

  /**
   * Signs out here and – for an SSO session – returns the IdP's end-session URL (RP-initiated logout), so the IdP's own
   * session ends too and the next "Sign in with …" asks for the password again. The local session ends whatever the IdP
   * part does; without an end_session_endpoint (Google) or a reachable IdP, location is null.
   */
  app.post('/api/v1/sso/logout', async (c) => {
    const u = ctx.user(c);
    const where = and(eq(sessions.organizationId, u.organizationId), eq(sessions.id, u.session.id));
    const [s] = await db.select({ identityId: sessions.identityId, idToken: sessions.idTokenSealed }).from(sessions).where(where);
    await db.update(sessions).set({ revokedAt: ctx.now(), idTokenSealed: null }).where(where);
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'logout' });
    if (!s?.identityId || ctx.edition().edition !== 'enterprise' || !ctx.publicUrl) return c.json({ ok: true, location: null });
    const [p] = await db
      .select({ p: ssoProviders })
      .from(identities)
      .innerJoin(ssoProviders, and(eq(ssoProviders.organizationId, identities.organizationId), eq(ssoProviders.id, identities.providerId)))
      .where(and(eq(identities.organizationId, u.organizationId), eq(identities.id, s.identityId), eq(ssoProviders.enabled, true)));
    if (!p) return c.json({ ok: true, location: null });
    try {
      const config = await configOf(p.p as Provider);
      if (!config.serverMetadata().end_session_endpoint) return c.json({ ok: true, location: null });
      let hint: string | null = null;
      try {
        hint = s.idToken ? sodium.to_string(open(ctx.serverKey, JSON.parse(s.idToken), idTokenAad(u.organizationId, s.identityId))) : null;
      } catch {
        hint = null; // another server key – the IdP then asks the user to confirm the sign-out
      }
      const url = oidc.buildEndSessionUrl(config, { post_logout_redirect_uri: postLogoutUri(), ...(hint ? { id_token_hint: hint } : {}) });
      return c.json({ ok: true, location: url.href });
    } catch (e) {
      discoveryFailed(p.p as Provider, e);
      return c.json({ ok: true, location: null });
    }
  });

  // --- configuration (system:manage) ---------------------------------------------------------------------------------
  const view = (p: Provider) => ({
    id: p.id, slug: p.slug, name: p.name, issuer: p.issuer, clientId: p.clientId, hasSecret: true, groupClaim: p.groupClaim,
    roleMap: p.roleMap, defaultRole: p.defaultRole, linkByEmail: p.linkByEmail, trustEmail: p.trustEmail, enabled: p.enabled, redirectUri: ctx.publicUrl ? redirectUri(p.slug) : null,
    postLogoutRedirectUri: ctx.publicUrl ? postLogoutUri() : null,
  });

  app.get('/api/v1/sso', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireEnterprise(ctx);
    const [o] = await db.select({ at: organizations.ssoEnforcedAt }).from(organizations).where(eq(organizations.id, u.organizationId));
    const rows = await db.select().from(ssoProviders).where(eq(ssoProviders.organizationId, u.organizationId)).orderBy(ssoProviders.name);
    return c.json({ publicUrl: ctx.publicUrl, enforcedAt: o?.at ?? null, signedInWithSso: u.session.method === 'sso', providers: rows.map((r) => view(r as Provider)) });
  });

  /** 400 when a rule names a client that does not exist (in `q`: the database, or a transaction that holds the provider's lock). */
  async function customersExist(q: Pick<typeof db, 'select'>, organizationId: string, rules: readonly RoleRule[]) {
    const named = [...new Set(rules.map((r) => r.customer).filter((x): x is string => !!x))];
    const known = named.length ? await q.select({ slug: customers.slug }).from(customers).where(and(eq(customers.organizationId, organizationId), inArray(customers.slug, named))) : [];
    if (known.length < named.length) throw fail(400, 'roleMap: a customer does not exist', { code: 'customer_not_found', field: 'roleMap' });
  }

  /** Validated provider fields from a body; `partial` for PATCH (the client secret may stay as it is). */
  async function fields(organizationId: string, b: Record<string, unknown>, partial: boolean) {
    const out: Partial<typeof ssoProviders.$inferInsert> = {};
    const bad = (field: string, why: string) => fail(400, `${field}: ${why}`, { code: 'sso_field_invalid', field });
    const has = (k: string) => b[k] !== undefined;
    if (!partial || has('slug')) {
      if (typeof b.slug !== 'string' || !SLUG.test(b.slug)) throw bad('slug', 'lower-case letters, digits and -, up to 40');
      out.slug = b.slug;
    }
    if (!partial || has('name')) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80) throw bad('name', '1–80 characters');
      out.name = b.name.trim();
    }
    if (!partial || has('issuer')) {
      let url: URL | null = null;
      try {
        url = typeof b.issuer === 'string' ? new URL(b.issuer) : null;
      } catch {
        url = null;
      }
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw bad('issuer', 'an https:// URL without credentials, query or fragment');
      // exactly as the IdP states it: discovery's issuer must match byte for byte (authentik and Auth0 end with "/")
      out.issuer = (b.issuer as string).trim();
    }
    if (!partial || has('clientId')) {
      if (typeof b.clientId !== 'string' || !b.clientId || b.clientId.length > 200) throw bad('clientId', '1–200 characters');
      out.clientId = b.clientId;
    }
    if (!partial || has('clientSecret')) {
      if (typeof b.clientSecret !== 'string' || !b.clientSecret || b.clientSecret.length > 500) throw bad('clientSecret', '1–500 characters');
    }
    if (has('groupClaim')) {
      if (typeof b.groupClaim !== 'string' || !GROUP_CLAIM.test(b.groupClaim)) throw bad('groupClaim', 'a claim name');
      out.groupClaim = b.groupClaim;
    }
    if (has('roleMap')) {
      const m = b.roleMap;
      const isCustomer = (v: unknown) => v === undefined || v === null || v === '' || (typeof v === 'string' && PROJECT_SLUG.test(v)); // a slug only: a NUL never reaches SQL
      if (!Array.isArray(m) || m.length > 100 || m.some((r) => !r || typeof r.group !== 'string' || !r.group || r.group.length > 200 || !(GRANT_ROLES as readonly string[]).includes(r.role) || !isCustomer(r.customer))) {
        throw bad('roleMap', `up to 100 rules { group, role: ${GRANT_ROLES.join(' | ')}, customer?: slug }`);
      }
      // the customer by slug, as stored: a rule for a customer deleted later is ignored at sign-in
      await customersExist(db, organizationId, m);
      out.roleMap = m.map((r: RoleRule) => ({ group: r.group, role: r.role, ...(r.customer ? { customer: r.customer } : {}) }));
    }
    if (has('defaultRole')) {
      if (b.defaultRole !== null && !(GRANT_ROLES as readonly string[]).includes(b.defaultRole as string)) throw bad('defaultRole', `null or ${GRANT_ROLES.join(', ')}`);
      out.defaultRole = b.defaultRole as GrantRole | null;
    }
    for (const k of ['linkByEmail', 'trustEmail', 'enabled'] as const) {
      if (has(k)) {
        if (typeof b[k] !== 'boolean') throw bad(k, 'true or false');
        out[k] = b[k] as boolean;
      }
    }
    return { out, secret: typeof b.clientSecret === 'string' ? b.clientSecret : undefined };
  }

  const json = async (c: Ctx) => {
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
    return b;
  };
  const conflict = (e: unknown) => {
    for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) if (x.code === '23505') return fail(409, 'A provider with this slug exists', { code: 'sso_slug_taken' });
    return e;
  };

  /** Ends the SSO sessions that signed in through this provider (it was deleted, disabled or repointed). */
  const endSessions = async (organizationId: string, providerId: string) => {
    await db
      .update(sessions)
      .set({ revokedAt: ctx.now() })
      .where(and(eq(sessions.organizationId, organizationId), sql`${sessions.revokedAt} is null`, sql`${sessions.identityId} in (select id from identities where organization_id = ${organizationId} and provider_id = ${providerId})`));
  };

  /** Deletes a provider's SSO grants in `tx`, one `grant.remove` audit each (the admin is the actor). Call prepareAudit before the transaction. */
  const dropSsoGrants = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], c: Ctx, organizationId: string, row: { id: string; slug: string }, at: Date) => {
    const gone = await tx
      .delete(roleGrants)
      .where(and(eq(roleGrants.organizationId, organizationId), eq(roleGrants.source, 'sso'), eq(roleGrants.providerId, row.id)))
      .returning({ userId: roleGrants.userId, projectId: roleGrants.projectId, customerId: roleGrants.customerId, env: roleGrants.env, role: roleGrants.role });
    for (const g of gone) {
      await ctx.audit({ organizationId, occurredAt: at, ...ctx.actor(c), action: 'grant.remove', targetId: g.userId, projectId: g.projectId, customerId: g.customerId, env: g.env, fromVersion: g.role, key: `sso:${row.slug}` }, tx);
    }
    return gone;
  };
  /** After the commit: deploy tokens beyond what the affected users have left are revoked. */
  const revokeGone = async (c: Ctx, organizationId: string, gone: Awaited<ReturnType<typeof dropSsoGrants>>) => {
    const people = gone.length ? await db.select({ id: users.id, role: users.role }).from(users).where(and(eq(users.organizationId, organizationId), inArray(users.id, [...new Set(gone.map((g) => g.userId))]))) : [];
    for (const g of gone) {
      const who = people.find((x) => x.id === g.userId);
      if (!who) continue;
      if (g.projectId) await revokeBeyond(ctx, c, organizationId, who, g.projectId);
      else await revokeBeyondCustomer(ctx, c, organizationId, who, g.customerId as string);
    }
  };

  app.post('/api/v1/sso/providers', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireWritable(ctx);
    ctx.requireReauth(c);
    if (!ctx.publicUrl) throw fail(409, 'Set ENVGUARD_PUBLIC_URL first – the IdP redirects back to it', { code: 'sso_public_url_missing' });
    const { out, secret } = await fields(u.organizationId, await json(c), false);
    const id = uuidv7(); // known before the insert: the sealed secret is bound to it
    const at = ctx.now();
    await ctx.prepareAudit(at);
    let row: Provider;
    try {
      const sealed = JSON.stringify(seal(ctx.serverKey, secret as string, aad({ organizationId: u.organizationId, id })));
      row = await db.transaction(async (tx) => {
        // the organization lock first (as a client delete takes it): a client deleted since the validation above is seen here
        await lockClientsSso(tx, u.organizationId);
        if (out.roleMap) await customersExist(tx, u.organizationId, out.roleMap as RoleRule[]);
        const [inserted] = await tx.insert(ssoProviders).values({ ...(out as typeof ssoProviders.$inferInsert), id, organizationId: u.organizationId, clientSecretSealed: sealed }).returning();
        await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'sso.provider.set', targetId: id, key: (inserted as Provider).slug }, tx);
        return inserted as Provider;
      });
    } catch (e) {
      throw conflict(e);
    }
    return c.json({ provider: view(row) }, 201);
  });

  app.patch('/api/v1/sso/providers/:id', async (c) => {
    const u = ctx.user(c, 'system:manage');
    ctx.requireReauth(c);
    const id = c.req.param('id') ?? '';
    const where = and(eq(ssoProviders.organizationId, u.organizationId), eq(ssoProviders.id, UUID.test(id) ? id : '00000000-0000-0000-0000-000000000000'));
    const [old] = await db.select().from(ssoProviders).where(where);
    if (!old) throw fail(404, 'Provider not found', { code: 'sso_provider_not_found' });
    const raw = await json(c);
    // SEC-33: switching things off stays possible with an expired licence
    const reducing = Object.entries(raw).every(([k, v]) => ['enabled', 'linkByEmail', 'trustEmail'].includes(k) && v === false);
    requireWritable(ctx, reducing);
    const { out, secret } = await fields(u.organizationId, raw, true);
    // SEC-34: another IdP (or app) with the same provider id would sign in as the old accounts (colliding sub)
    if ((out.issuer !== undefined && out.issuer !== old.issuer) || (out.clientId !== undefined && out.clientId !== old.clientId)) {
      const [linked] = await db.select({ id: identities.id }).from(identities).where(and(eq(identities.organizationId, u.organizationId), eq(identities.providerId, old.id))).limit(1);
      if (linked) throw fail(409, 'Accounts are linked to this provider – add a new provider for another IdP or app', { code: 'sso_provider_in_use' });
    }
    const set = { ...out, ...(secret ? { clientSecretSealed: JSON.stringify(seal(ctx.serverKey, secret, aad(old))) } : {}) };
    // switching a provider off takes the grants it handed out with it (as deleting it does); re-enabling restores nothing – the next sign-in syncs
    const disabling = out.enabled === false && old.enabled;
    const at = ctx.now();
    await ctx.prepareAudit(at);
    let row: Provider;
    let gone: Awaited<ReturnType<typeof dropSsoGrants>> = [];
    try {
      row = await db.transaction(async (tx) => {
        await lockClientsSso(tx, u.organizationId);
        // the provider row first (as a client delete does): a client deleted since the validation above is seen here, and
        // a delete that comes later waits for this commit and then strips the rule it finds
        await tx.select({ id: ssoProviders.id }).from(ssoProviders).where(where).for('update');
        if (out.roleMap) await customersExist(tx, u.organizationId, out.roleMap as RoleRule[]);
        const [updated] = Object.keys(set).length ? await tx.update(ssoProviders).set(set).where(where).returning() : [old];
        if (disabling) gone = await dropSsoGrants(tx, c, u.organizationId, old, at);
        // with the change itself – a failure in the revocations below cannot leave it unaudited
        await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'sso.provider.set', targetId: old.id, key: (updated as Provider).slug }, tx);
        return updated as Provider;
      });
    } catch (e) {
      throw conflict(e);
    }
    if (disabling) {
      await endSessions(u.organizationId, old.id);
      await revokeGone(c, u.organizationId, gone);
    }
    return c.json({ provider: view(row) });
  });

  app.delete('/api/v1/sso/providers/:id', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireWritable(ctx, true);
    ctx.requireReauth(c);
    const id = c.req.param('id') ?? '';
    if (UUID.test(id)) await endSessions(u.organizationId, id);
    const at = ctx.now();
    await ctx.prepareAudit(at);
    // its SSO grants go with it (no later sign-in would sync them away)
    const gone = await db.transaction(async (tx) => {
      const [row] = UUID.test(id) ? await tx.delete(ssoProviders).where(and(eq(ssoProviders.organizationId, u.organizationId), eq(ssoProviders.id, id))).returning({ id: ssoProviders.id, slug: ssoProviders.slug }) : [];
      if (!row) throw fail(404, 'Provider not found', { code: 'sso_provider_not_found' });
      const gone = await dropSsoGrants(tx, c, u.organizationId, row, at);
      await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'sso.provider.remove', targetId: row.id, key: row.slug }, tx);
      return gone;
    });
    await revokeGone(c, u.organizationId, gone);
    return c.json({ removed: true });
  });

  /** "SSO only": switched on only from a session that itself signed in through SSO (no lock-out); admins stay local. */
  app.put('/api/v1/sso/enforce', async (c) => {
    const u = ctx.user(c, 'system:manage');
    ctx.requireReauth(c);
    const b = await json(c);
    requireWritable(ctx, b.enforced === false);
    if (typeof b.enforced !== 'boolean') throw fail(400, 'enforced: true or false', { code: 'sso_field_invalid', field: 'enforced' });
    if (b.enforced && u.session.method !== 'sso') throw fail(409, 'Sign in through SSO first – that proves it works before local sign-in is switched off', { code: 'sso_enforce_needs_sso_session' });
    await db.update(organizations).set({ ssoEnforcedAt: b.enforced ? ctx.now() : null }).where(eq(organizations.id, u.organizationId));
    // switched on: password and passkey sessions of non-admins end now, not at their expiry
    if (b.enforced) {
      await db
        .update(sessions)
        .set({ revokedAt: ctx.now() })
        .where(and(eq(sessions.organizationId, u.organizationId), sql`${sessions.revokedAt} is null`, sql`${sessions.method} <> 'sso'`, sql`${sessions.userId} in (select id from users where organization_id = ${u.organizationId} and role <> 'admin')`));
    }
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'sso.enforce', key: b.enforced ? 'on' : 'off' });
    return c.json({ enforced: b.enforced });
  });
}
