/**
 * EnvGuard Send (docs/design/static/sk/Send.html): the sender screen (signed in) and the recipient page /s/<id>#k=…
 * (public). Encryption and decryption happen here, in the browser (sendCrypto.ts); the server sees only ciphertext.
 * Extra password: Argon2id wraps the key in the link (#p=…); the recipient's password is checked here before the link is consumed.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { codeText, initialLang, saveLang, translate, type Lang } from '../i18n.js';
import { Badge, PageHeader, card, Loader } from '../ui.js';
import { LangSwitch } from './Login.js';
import { ago, api } from './api.js';
import { MIN_PASSWORD, decryptSend, encryptSend, isPrivateKey, keyFromHash, lockKey, lockedFromHash, unlockKey, warmSodium, type SendPayload } from './sendCrypto.js';
import type { Screen, T } from './TeamApp.js';
import { ErrorText, Field, OneTime, Panel, Table, btn, input, td } from './ui.js';

const MAX_BYTES = 10 * 1024 * 1024;
const HOURS = [
  { h: 1, label: 'sendH1' },
  { h: 24, label: 'sendH24' },
  { h: 168, label: 'sendD7' },
] as const;
const VIEWS = [1, 3];

interface SendRow {
  id: string;
  createdAt: string;
  expiresAt: string;
  viewsLeft: number;
  size: number;
  privateKey: boolean;
  openedAt: string | null;
  revokedAt: string | null;
}

/** Lets the browser paint the new caption before the next (blocking) crypto step. */
const paint = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));
type SendPhase = 'load' | 'encrypt' | 'kdf' | 'upload';
type OpenPhase = 'load' | 'kdf' | 'download' | 'decrypt';
const SEND_PHASES: Record<SendPhase, [string, string]> = {
  load: ['sendPhLoad1', 'sendPhLoad2'],
  encrypt: ['sendPhEnc1', 'sendPhEnc2'],
  kdf: ['sendPhKdf1', 'sendPhKdf2'],
  upload: ['sendPhUp1', 'sendPhUp2'],
};
const OPEN_PHASES: Record<OpenPhase, [string, string]> = {
  load: ['sendPhLoad1', 'sendPhLoad2'],
  kdf: ['sendPhCheck1', 'sendPhCheck2'],
  download: ['sendPhDown1', 'sendPhDown2'],
  decrypt: ['sendPhDec1', 'sendPhDec2'],
};

const size = (n: number, lang: string) => (n < 1024 ? `${n} B` : `${new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(n / 1024)} kB`);
const chip = (on: boolean) =>
  `min-h-10 px-3.5 rounded-full text-sm font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${on ? 'border-2 border-accent bg-renamed-bg text-accent' : 'border border-[#D0D5DD] bg-white text-neutral'}`;

export function Send({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [file, setFile] = useState<{ name: string; type: string; data: Uint8Array } | null>(null);
  const [text, setText] = useState('');
  const [hours, setHours] = useState(24);
  const [views, setViews] = useState(1);
  const [usePassword, setUsePassword] = useState(false);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<SendPhase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [rows, setRows] = useState<SendRow[] | null>(null);
  const [reload, setReload] = useState(0);
  const loaded = useRef(false);

  useEffect(() => {
    void warmSodium().catch(() => {}); // whoever opens Send will encrypt – load the crypto now, not on click
  }, []);
  useEffect(() => {
    api.get<{ sends: SendRow[] }>('/api/v1/send').then(
      (r) => {
        loaded.current = true;
        setRows(r.sends);
      },
      (e: Error) => !loaded.current && setError(e.message), // a failed background refresh keeps the last list
    );
  }, [reload]);
  // the recipient opens the link elsewhere: refresh when the sender comes back to this tab.
  // ponytail: no polling – it would keep the session alive past the 1 h idle timeout; add a capped poll if needed.
  useEffect(() => {
    const refresh = () => document.visibilityState === 'visible' && setReload((x) => x + 1);
    addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  const payload: SendPayload | null = file ?? (text ? { name: '', type: 'text/plain', data: new TextEncoder().encode(text) } : null);
  const pk = payload ? isPrivateKey(payload.name, payload.data) : false;
  const effHours = pk ? Math.min(hours, 24) : hours;
  const effViews = pk ? 1 : views;
  const withPassword = pk || usePassword;

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    if (f.size > MAX_BYTES) return setError(t('sendTooLarge'));
    setFile({ name: f.name, type: f.type, data: new Uint8Array(await f.arrayBuffer()) });
    setText('');
  };

  const submit = async () => {
    if (!payload) return;
    if (payload.data.length > MAX_BYTES) return setError(t('sendTooLarge'));
    if (withPassword && pw.length < MIN_PASSWORD) return setError(t('sendPwShort', { n: MIN_PASSWORD }));
    if (withPassword && pw !== pw2) return setError(t('passwordsDiffer'));
    setBusy(true);
    setError(null);
    try {
      setPhase('load');
      await paint();
      await warmSodium();
      setPhase('encrypt');
      await paint();
      const { blob, key } = await encryptSend(payload);
      let fragment = `k=${key}`;
      if (withPassword) {
        setPhase('kdf');
        await paint();
        fragment = `p=${await lockKey(key, pw)}`;
      }
      setPhase('upload');
      await paint();
      const q = new URLSearchParams({ hours: String(effHours), views: String(effViews), ...(pk ? { privateKey: '1' } : {}), ...(withPassword ? { password: '1' } : {}) });
      const r = await api.post<{ id: string }>(`/api/v1/send?${q}`, blob);
      setLink(`${location.origin}/s/${r.id}#${fragment}`);
      setFile(null);
      setText('');
      setPw('');
      setPw2('');
      setUsePassword(false);
      setReload((x) => x + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setPhase(null);
    }
  };

  const state = (r: SendRow) => {
    if (r.revokedAt) return <Badge tone="neutral">{t('sendStateRevoked')}</Badge>;
    if (r.viewsLeft === 0) return <Badge tone="added">{t('sendStateUsed')}</Badge>;
    if (new Date(r.expiresAt).getTime() <= Date.now()) return <Badge tone="removed">{t('sendStateExpired')}</Badge>;
    return <Badge tone="changed">{t('sendStateWaiting', { n: r.viewsLeft })}</Badge>;
  };
  const active = (r: SendRow) => !r.revokedAt && r.viewsLeft > 0 && new Date(r.expiresAt).getTime() > Date.now();
  const revoke = (id: string) => api.del(`/api/v1/send/${id}`).then(() => setReload((x) => x + 1), (e: Error) => setError(e.message));

  return (
    <>
      <PageHeader crumb={t('sendCrumb')} title={t('sendTitle')} />
      <div className="grid grid-cols-[440px_minmax(0,1fr)] max-[1100px]:grid-cols-1 gap-5 items-start">
        <Panel title={t('sendStep1')}>
          <div className="px-5 pb-5 flex flex-col gap-4">
            <label
              className="flex flex-col items-center gap-1.5 text-center border-2 border-dashed border-[#C7D2FE] bg-[#F8FAFF] rounded-[14px] px-4 py-6 cursor-pointer"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void pick(e.dataTransfer.files[0]);
              }}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#4F46E5" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 16V4M6 10l6-6 6 6M4 20h16" /></svg>
              <span className="text-[15px] font-semibold">{t('sendDrop')}</span>
              <span className="text-[13px] text-ink-2">{t('sendDropSub')}</span>
              <span className="text-sm font-semibold text-accent mt-1">{t('sendChooseFile')}</span>
              <input type="file" className="sr-only" aria-label={t('sendChooseFile')} onChange={(e) => {
                  void pick(e.target.files?.[0]);
                  e.target.value = ''; // the same file can be picked again after Remove
                }}
              />
            </label>
            {file ? (
              <div className="flex items-center gap-3 border border-line rounded-[12px] px-4 py-3">
                <div className="flex flex-col min-w-0 flex-1">
                  <span className="font-mono text-sm font-semibold truncate">{file.name}</span>
                  <span className="text-xs text-added">{size(file.data.length, lang)} · {t('sendEncrypted')}</span>
                </div>
                <button type="button" className={btn.danger} onClick={() => setFile(null)}>{t('sendClear')}</button>
              </div>
            ) : (
              <label className="flex flex-col gap-1.5 text-sm font-semibold">
                {t('sendTextLabel')}
                <textarea
                  className="min-h-24 px-3.5 py-2.5 rounded-[10px] border border-[#D0D5DD] bg-white text-[14px] font-mono font-normal text-ink w-full box-border focus:outline-2 focus:outline-accent"
                  value={text}
                  placeholder={t('sendTextPlaceholder')}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setText(e.target.value)}
                />
              </label>
            )}
            {pk && (
              <div className="bg-changed-bg border border-[#FEDF89] rounded-[12px] px-4 py-3 flex flex-col gap-1 text-sm" role="note">
                <span className="font-semibold text-changed">⚠ {t('sendPkTitle')}</span>
                <span className="text-[#93370D]">{t('sendPkText')}</span>
                <span className="text-[#93370D] font-semibold">{t('sendPkCsr')}</span>
              </div>
            )}
            <fieldset className="border-0 p-0 m-0 flex flex-col gap-2">
              <legend className="text-sm font-semibold mb-2">{t('sendExpiry')}</legend>
              <div className="flex gap-2">
                {HOURS.map((o) => (
                  <button key={o.h} type="button" aria-pressed={effHours === o.h} disabled={pk && o.h > 24} onClick={() => setHours(o.h)} className={chip(effHours === o.h)}>
                    {t(o.label)}
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset className="border-0 p-0 m-0 flex flex-col gap-2">
              <legend className="text-sm font-semibold mb-2">{t('sendViews')}</legend>
              <div className="flex gap-2">
                {VIEWS.map((v) => (
                  <button key={v} type="button" aria-pressed={effViews === v} disabled={pk && v > 1} onClick={() => setViews(v)} className={chip(effViews === v)}>
                    {t('sendViewsN', { n: v })}
                  </button>
                ))}
              </div>
            </fieldset>
            <div className="flex flex-col gap-2.5">
              <label className="flex items-center gap-2.5 text-sm font-semibold">
                <input type="checkbox" className="w-[18px] h-[18px] accent-accent" checked={withPassword} disabled={pk} onChange={(e) => setUsePassword(e.target.checked)} />
                {t('sendPwToggle')}
                {pk && <Badge tone="changed">{t('sendPwRequired')}</Badge>}
              </label>
              {withPassword && (
                <>
                  <Field label={t('sendPwLabel')} hint={t('sendPwHint', { n: MIN_PASSWORD })}>
                    <input className={input} type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
                  </Field>
                  <Field label={t('sendPwAgain')}>
                    <input className={input} type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
                  </Field>
                </>
              )}
            </div>
            <ErrorText>{error}</ErrorText>
            <button type="button" className={btn.primary} disabled={busy || !payload} onClick={() => void submit()}>
              {t('sendSubmit')}
            </button>
            {phase && (() => {
              const order: SendPhase[] = withPassword ? ['load', 'encrypt', 'kdf', 'upload'] : ['load', 'encrypt', 'upload'];
              return <Loader boxed messages={SEND_PHASES[phase].map((k) => t(k as never))} step={[order.indexOf(phase) + 1, order.length]} />;
            })()}
            {link && <OneTime title={t('sendLinkTitle')} value={link} note={link.includes('#p=') ? t('sendLinkNotePw') : t('sendLinkNote')} copyLabel={t('copyValue')} copiedLabel={t('copied')} />}
          </div>
        </Panel>
        <div className="flex flex-col gap-5 min-w-0">
          <Panel title={t('sendMine')} subtitle={t('sendMineText')}>
            {rows ? (
              <Table head={[t('sendColCreated'), t('sendColSize'), t('sendColState'), t('sendColExpires'), '']}>
                {rows.map((r) => (
                  <tr key={r.id} className={active(r) ? '' : 'opacity-60'} data-testid={`send-${r.id}`}>
                    <td className={td}>
                      <div>{ago(r.createdAt, lang)}</div>
                      {r.privateKey && <div className="text-xs text-changed">{t('sendPrivateKey')}</div>}
                    </td>
                    <td className={`${td} font-mono`}>{size(r.size, lang)}</td>
                    <td className={td}>{state(r)}</td>
                    <td className={`${td} text-ink-2`}>{ago(r.expiresAt, lang)}</td>
                    <td className={td}>{active(r) && <button type="button" className={btn.danger} onClick={() => void revoke(r.id)}>{t('revoke')}</button>}</td>
                  </tr>
                ))}
                {!rows.length && <tr><td colSpan={5} className={`${td} text-ink-2`}>{t('sendNone')}</td></tr>}
              </Table>
            ) : (
              <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} className="p-5" />
            )}
          </Panel>
          <div className={`${card} p-5 flex flex-col gap-2`}>
            <span className="text-sm font-semibold">{t('sendCli')}</span>
            <code className="font-mono text-[13px] text-accent bg-renamed-bg rounded-lg px-3 py-2">envguard send cert.pem --expires 24h --views 1</code>
          </div>
        </div>
      </div>
    </>
  );
}

// --- recipient (public, no login) ----------------------------------------------------------------------------------
interface Meta {
  exists: boolean;
  expiresAt?: string;
  expired?: boolean;
  viewsLeft?: number;
  password?: boolean;
  size?: number;
}
type View = { kind: 'loading' } | { kind: 'ready'; meta: Meta } | { kind: 'gone'; title: 'sendUsedTitle' | 'sendExpiredTitle' | 'sendNotFoundTitle' } | { kind: 'done'; payload: SendPayload; url: string | null } | { kind: 'error'; text: string };

export function SendRecipient() {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const t = useCallback<T>((key, params) => translate(lang, key, params), [lang]);
  const setLang = (l: Lang) => {
    saveLang(l);
    setLangState(l);
  };
  const id = location.pathname.split('/')[2] ?? '';
  const [key] = useState(() => keyFromHash(location.hash));
  const [locked] = useState(() => lockedFromHash(location.hash));
  const [pw, setPw] = useState('');
  const [pwError, setPwError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<OpenPhase | null>(null);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  useEffect(() => {
    void warmSodium().catch(() => {}); // the recipient will decrypt – load the crypto while they read the page
  }, []);
  useEffect(() => {
    // a new #… is a same-document navigation: start over like a new document (a spent link then says "already used")
    const restart = () => location.reload();
    addEventListener('hashchange', restart);
    return () => removeEventListener('hashchange', restart);
  }, []);
  useEffect(() => {
    api.get<Meta>(`/api/v1/s/${encodeURIComponent(id)}/meta`).then(
      (m) => {
        if (!m.exists) setView({ kind: 'gone', title: 'sendNotFoundTitle' });
        else if (!m.viewsLeft) setView({ kind: 'gone', title: 'sendUsedTitle' });
        else if (m.expired) setView({ kind: 'gone', title: 'sendExpiredTitle' });
        else setView({ kind: 'ready', meta: m });
      },
      (e: Error) => setView({ kind: 'error', text: e.message }),
    );
  }, [id]);

  const open = async () => {
    if (!key && !locked) return;
    setBusy(true);
    setPwError(null);
    try {
      setPhase('load');
      await paint();
      await warmSodium();
      // with a password, unlock the key first – locally; a wrong password never consumes the link
      let k = key;
      if (locked) {
        setPhase('kdf');
        await paint();
        try {
          k = await unlockKey(locked, pw);
        } catch (e) {
          return setPwError((e as Error).name === 'WrongPassword' ? t('sendPwWrong') : t('sendNoKey'));
        }
      }
      if (!k) return;
      setPhase('download');
      await paint();
      const res = await fetch(`/api/v1/s/${encodeURIComponent(id)}/open`, { method: 'POST', credentials: 'omit' });
      if (res.status === 410) return setView({ kind: 'gone', title: 'sendUsedTitle' });
      if (res.status === 404) return setView({ kind: 'gone', title: 'sendNotFoundTitle' });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return setView({ kind: 'error', text: codeText(lang, data, typeof data.error === 'string' ? data.error : res.statusText) });
      }
      const blob = new Uint8Array(await res.arrayBuffer());
      let payload: SendPayload;
      setPhase('decrypt');
      await paint();
      try {
        payload = await decryptSend(blob, k);
      } catch {
        return setView({ kind: 'error', text: t('sendDecryptFailed') });
      }
      history.replaceState(null, '', location.pathname); // the key is spent – drop it from the address bar
      const isText = !payload.name && payload.type.startsWith('text/');
      // SEC-12: never a type the sender picked – a blob: URL lives in this origin
      const url = isText ? null : URL.createObjectURL(new Blob([payload.data as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
      setView({ kind: 'done', payload, url });
      if (url) {
        const a = document.createElement('a');
        a.href = url;
        a.download = payload.name || 'envguard-send';
        a.click();
      }
    } finally {
      setBusy(false);
      setPhase(null);
    }
  };

  let body: ReactNode;
  if (view.kind === 'loading') body = <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} tone="dark" />;
  else if (view.kind === 'error') body = <Gone title={t('errorTitle')} text={view.text} />;
  else if (view.kind === 'gone') body = <Gone title={t(view.title)} text={t(view.title === 'sendNotFoundTitle' ? 'sendNotFoundText' : 'sendUsedText')} />;
  else if (view.kind === 'ready') {
    const m = view.meta;
    body = (
      <>
        <span className="w-16 h-16 rounded-[16px] bg-navy-active flex items-center justify-center" aria-hidden="true">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#A5B4FC" strokeWidth="2"><rect x="4" y="10" width="16" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg>
        </span>
        <h1 className="m-0 text-[22px] font-semibold text-center">{t('sendRecvTitle')}</h1>
        <span className="font-mono text-[13px] text-side">{t('sendRecvSize', { size: size(m.size ?? 0, lang) })}</span>
        <span className="text-xs font-semibold text-[#FBBF24] bg-[#3B2A0B] rounded-full px-3 py-1">
          {t('sendRecvLeft', { n: m.viewsLeft ?? 0, time: new Date(m.expiresAt ?? '').toLocaleString(lang) })}
        </span>
        {!key && !locked && <p role="alert" className="m-0 text-sm text-[#F87171] text-center">{t('sendNoKey')}</p>}
        {locked && (
          <label className="w-full flex flex-col gap-1.5 text-sm font-semibold">
            {t('sendPwAsk')}
            <input className="min-h-11 px-3.5 rounded-[10px] border border-navy-line bg-navy-2 text-[15px] text-white w-full box-border focus:outline-2 focus:outline-accent-2" type="password" autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void open()} />
            <span className="text-xs font-normal text-side-dim">{t('sendPwAskHint')}</span>
          </label>
        )}
        {pwError && <p role="alert" className="m-0 text-sm text-[#F87171] text-center">{pwError}</p>}
        <button type="button" className={`${btn.primary} w-full`} disabled={busy || (!key && !locked) || (!!locked && !pw)} onClick={() => void open()}>
          {t('sendOpen')}
        </button>
        {phase && (() => {
          const order: OpenPhase[] = locked ? ['load', 'kdf', 'download', 'decrypt'] : ['load', 'download', 'decrypt'];
          return <Loader boxed tone="dark" className="w-full" messages={OPEN_PHASES[phase].map((k) => t(k as never))} step={[order.indexOf(phase) + 1, order.length]} />;
        })()}
        <p className="m-0 text-xs text-side-dim text-center">{t('sendPreview')}</p>
      </>
    );
  } else {
    const p = view.payload;
    body = (
      <>
        <span className="text-[#4ADE80] text-lg font-semibold">✓ {t('sendDoneTitle')}</span>
        {view.url ? (
          <a className={`${btn.primary} no-underline`} href={view.url} download={p.name || 'envguard-send'}>{t('sendDownload', { name: p.name || 'envguard-send' })}</a>
        ) : (
          <>
            <pre className="m-0 w-full box-border whitespace-pre-wrap break-all font-mono text-[13px] bg-navy-2 border border-navy-line rounded-[10px] p-3.5" data-testid="send-text">{new TextDecoder().decode(p.data)}</pre>
            <CopyText text={new TextDecoder().decode(p.data)} label={t('copyValue')} done={t('copied')} />
          </>
        )}
        <p className="m-0 text-[13px] text-side text-center">{t(view.url ? 'sendDoneText' : 'sendDoneTextPlain')}</p>
      </>
    );
  }

  return (
    <div className="min-h-screen bg-navy text-white flex flex-col px-6 py-6 box-border">
      <div className="flex items-center justify-between">
        <span className="text-xs font-bold tracking-[0.08em] uppercase text-[#A5B4FC]">EnvGuard Send</span>
        <LangSwitch lang={lang} setLang={setLang} />
      </div>
      <main className="flex-1 flex items-center justify-center">
        <div className="w-full max-w-[440px] flex flex-col items-center gap-4">{body}</div>
      </main>
    </div>
  );
}

function CopyText({ text, label, done }: { text: string; label: string; done: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={btn.primary} onClick={() => navigator.clipboard?.writeText(text).then(() => setCopied(true))}>
      {copied ? done : label}
    </button>
  );
}

function Gone({ title, text }: { title: string; text: string }) {
  return (
    <div className="flex flex-col items-center gap-2 text-center" role="alert">
      <span className="w-12 h-12 rounded-full bg-[#3A1414] text-[#F87171] flex items-center justify-center text-xl" aria-hidden="true">✕</span>
      <h1 className="m-0 text-[20px] font-semibold">{title}</h1>
      <p className="m-0 text-sm text-side">{text}</p>
    </div>
  );
}
