/** Team mode (web served by envguard-server): login, first-login setup, then the admin screens. */
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { initialLang, saveLang, translate, type Key, type Lang } from '../i18n.js';
import { ICONS, Layout, type NavItem } from '../Layout.js';
import { Message, Loader } from '../ui.js';
import { ApiFailure, SSO_RETURN, api, grantTargets, setCsrf, ssoChannel, ssoResult, ssoReturnPath, ssoStart, type Me } from './api.js';
import { BY_CLIENT, ROUTES, allowed as allowedFor, navRoutes } from './navRoutes.js';
import { codeText } from '../i18n.js';
import { startAuthentication } from '@simplewebauthn/browser';
import { Account } from './Account.js';
import { Approvals } from './Approvals.js';
import { Audit } from './Audit.js';
import { Device } from './Device.js';
import { Login } from './Login.js';
import { Overview } from './Overview.js';
import { Send, SendRecipient } from './Send.js';
import { Setup } from './Setup.js';
import { System } from './System.js';
import { TeamDiff } from './TeamDiff.js';
import { TeamInspector } from './TeamInspector.js';
import { TeamSchema } from './TeamSchema.js';
import { Vault } from './Vault.js';
import { VaultSetup } from './VaultSetup.js';
import { Tokens } from './Tokens.js';
import { Users } from './Users.js';
import { CodePrompt, NoticeBar, btn, type Notice } from './ui.js';
import { Select } from '../Select.js';
import { ALL_CUSTOMERS, NO_CUSTOMER } from '../model.js';
import { loadCustomers, useCustomer, useCustomers } from './useCustomer.js';
import { replaceQuery } from './useProject.js';

export type T = (key: Key, params?: Record<string, string | number>) => string;
export interface Screen {
  me: Me;
  t: T;
  lang: Lang;
  go: (href: string) => void;
  edition: 'community' | 'enterprise';
  /** After a licence was activated under System – the menu shows the Enterprise screens without a reload. */
  setEdition: (e: 'community' | 'enterprise') => void;
  /** Runs an API call; if the server asks for a fresh TOTP code, asks for it, confirms and retries once. */
  run: <R>(fn: () => Promise<R>) => Promise<R>;
  /** A confirmation at the top of the page (full width) until closed or another page opens. */
  notify: (n: Notice) => void;
}

const PASSKEY = '__passkey__';
/** The SSO popup reported a confirmed session: nothing to post, the action is retried (the server checks it again). */
const SSO_DONE = '__sso__';
/** Confirms the session with a passkey instead of a TOTP code. */
async function passkeyReauth() {
  const { challengeId, options } = await api.post<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>('/api/v1/auth/reauth/passkey/options');
  const response = await startAuthentication({ optionsJSON: options });
  await api.post('/api/v1/auth/reauth/passkey/verify', { challengeId, response });
}

const under = (path: string, href: string) => path === href || path.startsWith(`${href}/`);
const routeOf = (path: string) => (path === '/' ? 'overview' : under(path, '/account') ? 'account' : under(path, '/device') ? 'device' : (ROUTES.find((r) => r.href !== '/' && under(path, r.href))?.id ?? 'notfound'));
/** The permission a path needs (the vault setup is an admin task, like System). */
const permissionOf = (path: string) => (under(path, '/vault/setup') ? 'system:manage' : ROUTES.find((r) => r.id === routeOf(path))?.permission);

/** /s/<id>#k=… is the public Send recipient page: rendered before (and without) the login. */
export function TeamApp() {
  return location.pathname.startsWith('/s/') ? <SendRecipient /> : location.pathname === SSO_RETURN ? <SsoReturn /> : <SignedIn />;
}

/**
 * The SSO re-authentication popup lands here: it tells the prompt that opened it the result and closes. A channel, not
 * window.opener – the server's COOP (same-origin) cuts the opener off once the popup has been at the IdP.
 */
function SsoReturn() {
  useEffect(() => {
    const { n, error } = ssoResult(location.search);
    const ch = new BroadcastChannel(ssoChannel(n));
    ch.postMessage({ error });
    ch.close();
    close();
  }, []);
  const lang = initialLang();
  return <div className="p-10"><Message title={translate(lang, 'ssoReturnTitle')} text={translate(lang, 'ssoReturnText')} /></div>;
}

function SignedIn() {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const t = useCallback<T>((key, params) => translate(lang, key, params), [lang]);
  const [me, setMe] = useState<Me | null | 'anonymous'>(null);
  /** null until /api/v1/edition answers: no edition badge is shown before that, so an Enterprise server never flashes "Community". */
  const [loadedEdition, setEdition] = useState<'community' | 'enterprise' | null>(null);
  const edition = loadedEdition ?? 'community';
  /** An SSO re-authentication or link that failed comes back to the page with ?sso_error=<code>. */
  const [ssoError] = useState(() => {
    const code = new URLSearchParams(location.search).get('sso_error');
    if (code) history.replaceState(history.state, '', location.pathname + location.search.replace(/[?&]sso_error=[^&]*/, '').replace(/^&/, '?'));
    return code;
  });
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState(location.pathname + location.search);
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => setNotice(null), [path]); // a confirmation belongs to the page it was made on
  const [prompt, setPrompt] = useState<{ resolve: (code: string | null) => void; error: string | null } | null>(null);

  const loadMe = useCallback(() => {
    api.get<Me>('/api/v1/auth/me').then(
      (m) => {
        setCsrf(m.csrfToken);
        setMe(m);
      },
      (e: ApiFailure) => (e.status === 401 ? setMe('anonymous') : setError(e.message)),
    );
  }, []);
  useEffect(loadMe, [loadMe]);
  const userId = me && me !== 'anonymous' && !me.setupRequired.length ? me.user.id : null;
  useEffect(() => {
    if (userId) loadCustomers(userId);
  }, [userId]);
  const [customer, setCustomer, customersReady] = useCustomer();
  const { customers, loose, shown: customerPicker } = useCustomers();
  // go() pushes a bare href: the picked customer goes back into the URL of every page it filters (only once checked)
  useEffect(() => {
    if (userId && customersReady && BY_CLIENT.has(routeOf(path.split('?')[0] ?? '/'))) replaceQuery({ customer: customer === ALL_CUSTOMERS ? null : customer });
  }, [path, customer, customersReady, userId]);
  useEffect(() => {
    api.get<{ edition: 'community' | 'enterprise' }>('/api/v1/edition').then((e) => setEdition(e.edition), () => {});
  }, []);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  useEffect(() => {
    const onPop = () => setPath(location.pathname + location.search);
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);

  const go = (href: string) => {
    history.pushState(null, '', href);
    setPath(href);
    scrollTo(0, 0);
  };
  const setLang = (l: Lang) => {
    saveLang(l);
    setLangState(l);
  };

  const askCode = (err: string | null) => new Promise<string | null>((resolve) => setPrompt({ resolve, error: err }));
  const runRef = useRef<Screen['run']>(async (fn) => fn());
  runRef.current = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiFailure) || !e.data.reauthRequired) throw e;
      let err: string | null = null;
      for (;;) {
        const code = await askCode(err);
        if (code === null) {
          setPrompt(null);
          throw new ApiFailure(403, t('reauthCancelled'), { cancelled: true }); // ErrorText shows it neutral, not as a failure
        }
        try {
          if (code === PASSKEY) await passkeyReauth();
          else if (code !== SSO_DONE) await api.post('/api/v1/auth/reauth', { code });
        } catch (e2) {
          err = (e2 as Error).message;
          continue;
        }
        setPrompt(null);
        return await fn(); // its own error (e.g. wrong current password) goes to the form, not back into the 2FA prompt
      }
    }
  };
  const run: Screen['run'] = (fn) => runRef.current(fn);

  // SSO re-authentication runs in a popup, so the page – the filled-in form, the action waiting in run() – stays as it
  // is and the action goes on once the IdP has confirmed, like after a TOTP code. A blocked popup falls back to the
  // link's full-page round trip (then the action has to be repeated by hand).
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const ssoRef = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (prompt) return;
    ssoRef.current?.close();
    ssoRef.current = null;
  }, [prompt]);
  useEffect(() => () => ssoRef.current?.close(), []);
  const ssoPopup = (slug: string, e: MouseEvent) => {
    const n = crypto.randomUUID();
    const ch = new BroadcastChannel(ssoChannel(n));
    ch.onmessage = (m: MessageEvent<{ error?: unknown }>) => {
      const code = typeof m.data?.error === 'string' ? m.data.error : null;
      if (!code) promptRef.current?.resolve(SSO_DONE);
      else setPrompt((p) => p && { ...p, error: codeText(lang, { code }, t('code_sso_failed')) });
    };
    if (!open(ssoStart(slug, 'reauth', ssoReturnPath(n)), 'envguard-sso', 'popup,width=520,height=720')) return ch.close(); // blocked
    e.preventDefault();
    ssoRef.current?.close();
    ssoRef.current = ch;
  };

  if (error) return <div className="p-10"><Message title={t('errorTitle')} text={error} /></div>;
  if (me === null) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} className="p-10" />;
  if (me === 'anonymous') return <Login t={t} lang={lang} setLang={setLang} onDone={loadMe} edition={loadedEdition} ssoError={ssoError} />;
  if (me.setupRequired.length) return <Setup t={t} me={me} onDone={loadMe} lang={lang} setLang={setLang} edition={loadedEdition} />;

  const screen: Screen = { me, t, lang, go, run, edition, setEdition, notify: setNotice };
  const allowed = (permission: string) => allowedFor(me, permission);
  const pathname = path.split('?')[0] ?? '/';
  const route = routeOf(pathname);
  const needs = permissionOf(pathname);
  const nav: NavItem[] = navRoutes(me, edition).map((r) => ({ id: r.id, href: r.href, label: t(r.label), icon: ICONS[r.id], byClient: customerPicker && !!r.byClient }));
  let content: ReactNode;
  const back = <button type="button" className={btn.secondary} onClick={() => go('/')}>{t('backToOverview')}</button>;
  if (route === 'notfound') content = <Message title={t('notFoundTitle')} text={t('notFoundText')} action={back} />;
  else if (needs && !allowed(needs)) content = <Message title={t('noPermissionTitle')} text={t('noPermissionText')} action={back} />;
  else if (route === 'diff') content = <TeamDiff s={screen} />;
  else if (route === 'schema') content = <TeamSchema s={screen} />;
  else if (route === 'inspector') content = <TeamInspector s={screen} />;
  else if (route === 'vault') content = under(pathname, '/vault/setup') ? <VaultSetup s={screen} /> : <Vault s={screen} />;
  else if (route === 'audit') content = <Audit s={screen} />;
  // QA-23: an Enterprise page opened on a Community server (old bookmark, shared link) says why, not "not found"
  else if ((route === 'approvals' || route === 'device') && edition !== 'enterprise') content = <Message title={t('enterpriseOnlyTitle')} text={t('enterpriseOnlyText')} action={back} />;
  else if (route === 'approvals') content = <Approvals s={screen} />;
  else if (route === 'device') content = <Device s={screen} />;
  else if (route === 'tokens') content = <Tokens s={screen} />;
  else if (route === 'users') content = <Users s={screen} />;
  else if (route === 'system') content = <System s={screen} />;
  else if (route === 'account') content = <Account s={screen} />;
  else if (route === 'send') content = <Send s={screen} />;
  else content = <Overview s={screen} />;

  // a client grant comes per project from /auth/me – count and list the grants themselves
  const grants = grantTargets(me.grants ?? []);
  const grantLabel = (g: (typeof grants)[number]) => `${g.customer ? `${t('customer')}: ${customers.find((c) => c.slug === g.customer)?.name ?? g.customer}` : g.project}${g.env ? `/${g.env}` : ''}: ${t(`role_${g.role}` as Key)}`;
  const footer = (
    <div className="flex items-center gap-2.5 px-2 py-3 border-t border-navy-active">
      <span className="w-8 h-8 rounded-full bg-accent-2 text-white flex items-center justify-center text-sm font-semibold" aria-hidden="true">
        {(me.user.name || me.user.email).slice(0, 1).toUpperCase()}
      </span>
      <span className="flex flex-col min-w-0 flex-1">
        <a href="/account" onClick={(e) => { e.preventDefault(); go('/account'); }} className="text-white text-sm font-medium truncate no-underline hover:underline">{me.user.name}</a>
        {/* QA-22: Enterprise grants add to the global role – show that they exist (details: tooltip) */}
        <span className="text-xs text-side-dim" title={grants.map(grantLabel).join('\n') || undefined}>
          {t(`role_${me.user.role}` as Key)}{grants.length ? ` · ${t('grantsCount', { n: grants.length })}` : ''}
        </span>
      </span>
      <button
        type="button"
        className="border-0 bg-transparent text-side-dim text-xs cursor-pointer hover:text-white"
        onClick={() =>
          // an SSO session signs out at the IdP too (its end-session page sends the browser back to /)
          (me.signInMethod === 'sso' ? api.post<{ location?: string | null }>('/api/v1/sso/logout').catch(() => api.post<{ location?: null }>('/api/v1/auth/logout')) : api.post<{ location?: null }>('/api/v1/auth/logout'))
            .catch(() => ({ location: null }))
            .then((r) => {
              if (r.location) return location.assign(r.location);
              history.replaceState(null, '', '/'); // the next user starts on the Overview, not on this user's page
              setPath('/');
              setMe('anonymous');
            })
        }
      >
        {t('logout')}
      </button>
    </div>
  );
  // the heading of the framed menu group (the pages it filters); shown on every page while there is something to choose.
  // An empty fragment, not null: Layout would put its local-mode project box in place of null.
  const top = customerPicker ? (
    <div className="flex flex-col gap-1.5">
      <span className="px-2 text-[11px] text-side-dim uppercase tracking-[0.06em]" aria-hidden="true">{t('customer')}</span>
      <Select
        label={t('customer')}
        value={customer}
        onChange={setCustomer}
        options={[
          { value: ALL_CUSTOMERS, label: t('allCustomers') },
          ...[...customers].sort((a, b) => a.name.localeCompare(b.name)).map((c) => ({ value: c.slug, label: c.name })),
          ...(loose ? [{ value: NO_CUSTOMER, label: t('noCustomer') }] : []),
        ]}
        className="w-full min-h-11 px-3 rounded-[10px] bg-navy-2 border border-navy-line text-white text-sm font-semibold hover:bg-navy-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2"
      />
    </div>
  ) : (
    <></>
  );

  return (
    <>
      <Layout t={t} lang={lang} setLang={setLang} page="diff" go={() => {}} project={null} nav={nav} active={route} onNavigate={go} footer={footer} top={top} edition={loadedEdition}>
        {ssoError && <div role="alert" className="mb-5 rounded-xl border border-[#FDA29B] bg-removed-bg px-4 py-3 text-sm text-removed">{codeText(lang, { code: ssoError }, t('code_sso_failed'))}</div>}
        {notice && <NoticeBar notice={notice} t={t} onClose={() => setNotice(null)} />}
        {content}
      </Layout>
      {prompt && (
        <CodePrompt
          noCode={me.totp === false && !!me.sso?.length}
          title={me.totp === false && me.sso?.length ? t('reauthSsoTitle') : t('reauthTitle')}
          text={me.totp === false && me.sso?.length ? t('reauthSsoText') : t('reauthText')}
          submit={t('confirm')}
          cancel={t('cancel')}
          error={prompt.error}
          onDone={(c) => prompt.resolve(c)}
          passkeyLabel={t('usePasskey')}
          onPasskey={() => prompt.resolve(PASSKEY)}
          // SSO: the IdP confirms in a popup (ssoPopup); the href is the full-page fallback when the popup is blocked
          extra={(me.sso ?? []).map((p) => (
            <a key={p.slug} className={`${btn.secondary} no-underline text-center`} href={ssoStart(p.slug, 'reauth')} onClick={(e) => ssoPopup(p.slug, e)}>
              {t('reauthSso', { name: p.name })}
            </a>
          ))}
        />
      )}
    </>
  );
}
