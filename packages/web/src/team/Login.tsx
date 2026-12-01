import { useEffect, useState, type ReactNode } from 'react';
import { codeText, type Lang } from '../i18n.js';
import { startAuthentication } from '@simplewebauthn/browser';
import { ApiFailure, api, ssoStart } from './api.js';
import type { T } from './TeamApp.js';
import { LegalLinks } from '../ui.js';
import { ErrorText, Field, btn, input } from './ui.js';

export function LangSwitch({ lang, setLang }: { lang: Lang; setLang: (l: Lang) => void }) {
  return (
    <div className="flex gap-0.5 bg-neutral-bg rounded-lg p-0.75">
      {(['sk', 'en'] as const).map((l) => (
        <button key={l} type="button" aria-pressed={lang === l} onClick={() => setLang(l)} className={`border-0 rounded-md min-w-11 min-h-8 text-xs font-bold cursor-pointer ${lang === l ? 'bg-white text-ink shadow-sm' : 'bg-transparent text-ink-2'}`}>
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

/** Two-column frame from docs/design/screenshots/Login.png. */
export type Edition = 'community' | 'enterprise';

export function AuthFrame({ t, lang, setLang, edition, children }: { t: T; lang: Lang; setLang: (l: Lang) => void; edition: Edition | null; children: ReactNode }) {
  return (
    <div className="flex flex-wrap min-h-screen">
      <aside className="flex-[1_1_420px] bg-navy text-white px-14 py-12 flex flex-col gap-8 box-border">
        <div className="flex items-center gap-2.5">
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.5l8 3v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10v-6l8-3z" fill="#6366F1" /><circle cx="12" cy="10.5" r="2.2" fill="#fff" /><path d="M12 12.5v3.5" stroke="#fff" strokeWidth="2" strokeLinecap="round" /></svg>
          <span className="font-display text-xl font-bold">EnvGuard</span>
        </div>
        <h1 className="m-0 font-display text-[38px] leading-[1.12] tracking-[-0.02em] max-w-115">{t('loginHero')}</h1>
        <p className="m-0 text-side text-[17px] max-w-115">{t('loginHeroText')}</p>
        <div className="font-mono text-[13px] bg-navy-2 border border-navy-line rounded-[14px] p-5 flex flex-col gap-1.5 max-w-115 text-[#E6EAF0]">
          <div className="flex justify-between text-side-dim"><span>v1.2.0 → v1.30.0</span><span>.env</span></div>
          <div className="flex justify-between"><span><span className="text-[#4ADE80]">+</span> APP_KEY</span><span className="text-side-dim">SET · e40b77d1</span></div>
          <div className="flex justify-between"><span><span className="text-[#4ADE80]">+</span> MAILER</span><span className="text-[#A5B4FC]">smtp</span></div>
          <div className="flex justify-between"><span><span className="text-[#A5B4FC]">→</span> SMTP_HOST</span><span className="text-side-dim">MAIL_HOST</span></div>
          <div className="text-side-dim line-through"><span className="text-[#F87171]">−</span> LEGACY_CACHE</div>
        </div>
        <ul className="m-0 p-0 list-none flex flex-col gap-2.5 text-[15px] text-[#E6EAF0]">
          {(['loginPoint1', 'loginPoint2', 'loginPoint3'] as const).map((k) => (
            <li key={k} className="flex gap-2.5"><span className="text-[#4ADE80]">✓</span>{t(k)}</li>
          ))}
        </ul>
        <div className="mt-auto flex flex-col gap-1.5 text-xs text-side-dim">
          {edition && <span>{t('selfHosted', { edition: edition === 'enterprise' ? 'Enterprise' : 'Community' })}</span>}
          <LegalLinks t={t} />
        </div>
      </aside>
      <main className="flex-[1_1_480px] bg-white px-8 py-8 flex flex-col box-border">
        <div className="flex justify-end">
          <LangSwitch lang={lang} setLang={setLang} />
        </div>
        <div className="flex-1 flex items-center justify-center">
          <div className="w-full max-w-100 flex flex-col gap-5">{children}</div>
        </div>
        <div className="flex justify-center">
          {edition && <span className="text-xs font-semibold text-renamed bg-renamed-bg rounded-full px-3 py-1">{t(edition === 'enterprise' ? 'enterpriseEdition' : 'communityEdition')}</span>}
        </div>
      </main>
    </div>
  );
}

/** ssoError: the code an SSO round trip came back with (TeamApp takes it off the URL). */
export function Login({ t, lang, setLang, onDone, edition, ssoError }: { t: T; lang: Lang; setLang: (l: Lang) => void; onDone: () => void; edition: Edition | null; ssoError?: string | null }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(() => (ssoError ? codeText(lang, { code: ssoError }, t('code_sso_failed')) : null));
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<{ slug: string; name: string }[]>([]);
  useEffect(() => {
    api.get<{ providers: { slug: string; name: string }[] }>('/api/v1/auth/sso/providers').then((r) => setProviders(r.providers), () => {});
  }, []);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/v1/auth/login', { email, password, ...(needCode ? { code } : {}) });
      setPassword('');
      onDone();
    } catch (e) {
      const f = e as ApiFailure;
      if (f.data?.totpRequired) {
        setNeedCode(true);
      } else {
        setError(f.message);
        if (needCode) setCode('');
      }
    } finally {
      setBusy(false);
    }
  };

  const passkey = async () => {
    if (!email) return setError(t('passkeyEmailFirst'));
    setBusy(true);
    setError(null);
    try {
      const { challengeId, options } = await api.post<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>('/api/v1/auth/passkey/login/options', { email });
      const response = await startAuthentication({ optionsJSON: options });
      await api.post('/api/v1/auth/passkey/login/verify', { challengeId, response });
      onDone();
    } catch (e) {
      setError((e as Error).name === 'NotAllowedError' ? t('passkeyCancelled') : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthFrame t={t} lang={lang} setLang={setLang} edition={edition}>
      <div>
        <h2 className="m-0 font-display text-[30px] tracking-[-0.02em]">{t('loginTitle')}</h2>
        <p className="m-0 mt-1 text-ink-2">{t('loginSubtitle')}</p>
      </div>
      {providers.length > 0 && (
        <div className="flex flex-col gap-3">
          {providers.map((p) => (
            <a key={p.slug} className={`${btn.primary} no-underline text-center`} href={ssoStart(p.slug)}>
              {t('signInSso', { name: p.name })}
            </a>
          ))}
          <div className="flex items-center gap-3 text-xs text-ink-2"><span className="flex-1 border-t border-line" />{t('or')}<span className="flex-1 border-t border-line" /></div>
        </div>
      )}
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={t('email')}>
          <input className={input} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} disabled={needCode} />
        </Field>
        <Field label={t('password')}>
          <input className={input} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} disabled={needCode} />
        </Field>
        {needCode && (
          <Field label={t('totpCode')} hint={t('totpCodeHint')}>
            <input className={`${input} font-mono tracking-[0.3em] text-lg`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
          </Field>
        )}
        <ErrorText>{error}</ErrorText>
        <button type="submit" className={btn.primary} disabled={busy || (needCode && code.length !== 6)}>
          {t('signIn')}
        </button>
      </form>
      <button type="button" className={btn.secondary} disabled={busy} onClick={() => void passkey()}>
        🔑 {t('signInPasskey')}
      </button>
      <div className="flex gap-3 items-start bg-[#F9FAFB] border border-line rounded-xl p-4 text-[13px] text-ink-2">
        <span aria-hidden="true">🛡</span>
        <span>{t('loginNote')}</span>
      </div>
    </AuthFrame>
  );
}
