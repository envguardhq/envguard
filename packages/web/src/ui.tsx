/** Small shared building blocks with the exact look of docs/design/screenshots. */
import { useEffect, useState, type ReactNode } from 'react';
import type { Key } from './i18n.js';

export const card = 'bg-white border border-line rounded-2xl';

/**
 * AGPL-3.0 §13: everyone who uses the server over the network is offered its source – shown on the sign-in page and
 * at the bottom of "Môj účet" (every signed-in user). The local `envguard ui` (127.0.0.1 only, no remote users) has no
 * link; /THIRD_PARTY_LICENSES.txt is still served there. A modified build must point SOURCE_URL to its own source.
 */
export const SOURCE_URL = 'https://github.com/envguardhq/envguard';
export function LegalLinks({ t, className = '' }: { t: (k: Key) => string; className?: string }) {
  const link = 'text-inherit no-underline hover:underline underline-offset-2';
  return (
    <p className={`m-0 flex flex-wrap gap-x-3 gap-y-1 text-xs ${className}`}>
      <a className={link} href={SOURCE_URL} target="_blank" rel="noopener noreferrer">{t('sourceCode')}</a>
      <a className={link} href="/THIRD_PARTY_LICENSES.txt" target="_blank" rel="noopener">{t('thirdPartyLicences')}</a>
    </p>
  );
}

export function Badge({ children, tone = 'neutral', className = '' }: { children: ReactNode; tone?: Tone; className?: string }) {
  // a caller's padding replaces the default: with both, the winner would depend on the order of the classes in the CSS
  const pad = /(^|\s)p[xy]?-/.test(className) ? '' : 'px-2.25 py-0.75';
  return <span className={`inline-flex items-center gap-1.5 ${pad} rounded-full text-xs font-semibold whitespace-nowrap ${TONES[tone]} ${className}`}>{children}</span>;
}

export type Tone = 'added' | 'changed' | 'renamed' | 'removed' | 'secret' | 'neutral' | 'auto';
export const TONES: Record<Tone, string> = {
  added: 'bg-added-bg text-added',
  auto: 'bg-added-bg text-added',
  changed: 'bg-changed-bg text-changed',
  renamed: 'bg-renamed-bg text-renamed',
  removed: 'bg-removed-bg text-removed',
  secret: 'bg-secret-bg text-secret',
  neutral: 'bg-neutral-bg text-neutral',
};

export function PageHeader({ crumb, title, children }: { crumb: string; title: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-5">
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] text-ink-2">{crumb}</span>
        <h1 className="m-0 font-display text-[32px] leading-[1.15] tracking-[-0.02em] font-bold">{title}</h1>
      </div>
      {children}
    </header>
  );
}

export function Message({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  return (
    <div className={`${card} p-8 flex flex-col gap-3 items-start`} role="alert">
      <h2 className="m-0 text-[17px] font-semibold">{title}</h2>
      <p className="m-0 text-ink-2">{text}</p>
      {action}
    </div>
  );
}

/**
 * Spinner with a caption that changes while the user waits: `messages` are shown in turn (every 2.4 s).
 * `cycle: false` stops at the last one (e.g. "Loading…" → "Still a moment…"). Announced politely to screen readers;
 * the spinner and the fade respect prefers-reduced-motion.
 */
export function Loader({ messages, tone = 'light', cycle = true, className = '', step, boxed = false }: { messages: string[]; tone?: 'light' | 'dark'; cycle?: boolean; className?: string; step?: [number, number]; boxed?: boolean }) {
  const [i, setI] = useState(0);
  const key = messages.join('|');
  useEffect(() => {
    setI(0);
    if (messages.length < 2) return;
    const id = setInterval(() => setI((x) => (x + 1 < messages.length ? x + 1 : cycle ? 0 : x)), 2400);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restart only when the captions change
  }, [key, cycle]);
  const dark = tone === 'dark';
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex items-center gap-3 ${boxed ? (dark ? 'bg-navy-2 border border-navy-line rounded-xl px-4 py-3' : 'bg-[#F5F5FF] border border-[#E0E7FF] rounded-xl px-4 py-3') : ''} ${className}`}
    >
      <span
        aria-hidden="true"
        className={`w-5 h-5 shrink-0 rounded-full border-2 animate-spin motion-reduce:animate-none ${dark ? 'border-[#A5B4FC]/30 border-t-[#A5B4FC]' : 'border-accent/20 border-t-accent'}`}
      />
      <span key={i} className={`text-sm animate-[eg-fade_350ms_ease-out] motion-reduce:animate-none ${dark ? 'text-side' : 'text-ink-2'}`}>
        {messages[i]}
      </span>
      {step && (
        <span className="ml-auto flex items-center gap-1.5 pl-2" aria-label={`${step[0]} / ${step[1]}`}>
          {Array.from({ length: step[1] }, (_, n) => (
            <span
              key={n}
              className={`h-1.5 rounded-full transition-all duration-300 motion-reduce:transition-none ${n < step[0] ? (dark ? 'w-4 bg-[#A5B4FC]' : 'w-4 bg-accent') : dark ? 'w-1.5 bg-navy-line' : 'w-1.5 bg-[#C7D2FE]'}`}
            />
          ))}
        </span>
      )}
    </div>
  );
}
