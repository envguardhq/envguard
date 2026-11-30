import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Select, type Option } from '../Select.js';
import { Message, card } from '../ui.js';
import { ApiFailure } from './api.js';
import type { Key } from '../i18n.js';
import type { Screen, T } from './TeamApp.js';
import { ALL_CUSTOMERS, NO_CUSTOMER } from '../model.js';
import { useCustomer, useCustomers } from './useCustomer.js';

/** In place of an action the user may not take: who can, and the user's own role – not a silently missing button. */
export function AskAdmin({ s, who, text = 'askRole' }: { s: Screen; who: 'admin' | 'maintainer'; text?: 'askRole' | 'vaultReadOnly' }) {
  return <p className="m-0 text-sm text-ink-2">{s.t(text, { who: s.t(`role_${who}` as Key), role: s.t(`role_${s.me.user.role}` as Key) })}</p>;
}

/** A project page without a project: none at all, or none of the customer picked in the menu. */
export function NoProjects({ t, any }: { t: T; any: boolean }) {
  return any ? <Message title={t('noCustomerProjects')} text={t('noCustomerProjectsText')} /> : <Message title={t('noProjects')} text={t('noProjectsText')} />;
}

/**
 * Audit and Approvals: the client picked in the menu filters by default; this chip shows it and turns it off on the page.
 * Returns [client slug to send as `?customer=` (null = none), a filter by project for "no client" (in the browser – the
 * server has no such query; null = none), the chip (null without a client)].
 */
export function useCustomerFilter(t: T): [string | null, ((project: string | null) => boolean) | null, ReactNode] {
  const [customer, , ready] = useCustomer();
  const { customers, looseSlugs } = useCustomers();
  const [off, setOff] = useState(false);
  const one = ready && customer !== ALL_CUSTOMERS && customer !== NO_CUSTOMER ? customers.find((c) => c.slug === customer) : undefined;
  const loose = ready && customer === NO_CUSTOMER;
  const keep = useMemo(() => {
    const slugs = new Set(looseSlugs);
    return (project: string | null) => project !== null && slugs.has(project);
  }, [looseSlugs]);
  const chip = one || loose ? (
    <button type="button" aria-pressed={!off} onClick={() => setOff((x) => !x)} className={`min-h-10 px-3.5 rounded-full text-sm font-medium cursor-pointer ${off ? 'border border-line bg-white text-ink' : 'border-2 border-accent bg-renamed-bg text-accent'}`}>
      {t('customer')}: {one ? one.name : t('noCustomer')}
    </button>
  ) : null;
  return [one && !off ? one.slug : null, loose && !off ? keep : null, chip];
}

export const btn = {
  primary: 'inline-flex items-center justify-center gap-2 min-h-11 px-5 rounded-[10px] border-0 bg-accent text-white text-[15px] font-semibold cursor-pointer hover:bg-[#4338CA] disabled:opacity-60 disabled:cursor-not-allowed',
  secondary: 'inline-flex items-center justify-center gap-2 min-h-10 px-4 rounded-[10px] border border-[#D0D5DD] bg-white text-ink text-sm font-semibold cursor-pointer hover:bg-[#F9FAFB] disabled:opacity-60',
  link: 'border-0 bg-transparent p-0 text-accent text-sm font-semibold cursor-pointer hover:underline',
  danger: 'border-0 bg-transparent p-0 text-removed text-sm font-semibold cursor-pointer hover:underline',
  /** the confirming button of an action that changes who may see what (Move) */
  dangerFill: 'inline-flex items-center justify-center gap-2 min-h-10 px-4 rounded-[10px] border-0 bg-removed text-white text-sm font-semibold cursor-pointer hover:bg-[#912018] disabled:opacity-60 disabled:cursor-not-allowed',
};
export const input = 'min-h-11 px-3.5 rounded-[10px] border border-[#D0D5DD] bg-white text-[15px] text-ink w-full box-border focus:outline-2 focus:outline-accent';

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex flex-col gap-1.5 text-sm font-semibold text-ink">
        {label}
        {children}
      </label>
      {hint && <span className="text-xs font-normal text-ink-2">{hint}</span>}
    </div>
  );
}

export function Panel({ title, subtitle, actions, children, className = '' }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`${card} overflow-hidden ${className}`}>
      {(title || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5 pb-4">
          <div className="flex flex-col gap-1">
            {title && <h2 className="m-0 text-[17px] font-semibold">{title}</h2>}
            {subtitle && <p className="m-0 text-[13px] text-ink-2">{subtitle}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="bg-[#F9FAFB] text-left text-xs font-semibold text-ink-2">
            {head.map((h, i) => (
              <th key={i} className="px-4 py-3 border-y border-line-2 font-semibold">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
export const td = 'px-4 py-3.5 border-b border-line-2 align-top';

/**
 * A message under a form: `children`, or the message of `error`. An ApiFailure with `data.cancelled` (the user closed
 * the 2FA prompt) is not a failure – shown neutral and announced politely.
 */
export function ErrorText({ children, error }: { children?: ReactNode; error?: Error | null }) {
  const text = children || error?.message;
  if (!text) return null;
  const info = error instanceof ApiFailure && error.data.cancelled === true;
  return (
    <p role={info ? 'status' : 'alert'} className={`m-0 text-sm ${info ? 'text-ink-2' : 'text-removed'}`}>
      {text}
    </p>
  );
}

/** Environment name: free text (a new environment is allowed), known ones offered; a hint flags a new name (typo → orphan). */
export function EnvField({ label, newHint, value, onChange, known, none }: { label: string; newHint: string; value: string; onChange: (v: string) => void; known: string[]; /** label of "no environment" (optional field) */ none?: string }) {
  const v = value.trim();
  // the current value stays in the list even when it is new
  const options: Option[] = [...(none ? [{ value: '', label: none }] : []), ...known, ...(v && !known.includes(v) ? [v] : [])];
  return (
    <Field label={label} hint={v && known.length > 0 && !known.includes(v) ? newHint : undefined}>
      <Select label={label} className={input} mono creatable value={value} onChange={onChange} options={options} placeholder="prod" />
    </Field>
  );
}

/** A confirmation for the top of the page: a plain success, or a value shown exactly once (token, password, link). */
export interface Notice {
  title: string;
  /** Shown once, with Copy – the server keeps only a hash or never had it. */
  value?: string;
  note?: string;
}

/**
 * Every confirmation sits at the top of the content, full width, until closed or another page opens – a one-time value
 * missed below the fold is lost for good. Scrolls itself into view; a one-time value gets the focus on Copy.
 */
export function NoticeBar({ notice, t, onClose }: { notice: Notice; t: T; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setCopied(false);
    panel.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    copy.current?.focus({ preventScroll: true });
  }, [notice]);
  const close = (
    <button type="button" className="border-0 bg-transparent p-0 text-sm font-semibold cursor-pointer opacity-80 hover:opacity-100 text-inherit" onClick={onClose}>
      {t('close')}
    </button>
  );
  if (notice.value === undefined) {
    return (
      <div ref={panel} role="status" className="mb-5 scroll-mt-4 rounded-xl border border-[#ABEFC6] bg-added-bg px-4 py-3 text-sm text-added flex items-start gap-3">
        <div className="flex-1">
          <strong>✓ {notice.title}</strong>
          {notice.note && <div className="mt-0.5">{notice.note}</div>}
        </div>
        {close}
      </div>
    );
  }
  const value = notice.value;
  return (
    <div ref={panel} role="status" className="mb-5 scroll-mt-4 bg-navy rounded-2xl p-5 flex flex-col gap-3 text-white">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-semibold text-[#4ADE80]">✓ {notice.title}</span>
        {close}
      </div>
      <div className="flex items-center gap-3 bg-navy-2 border border-navy-line rounded-[10px] px-3.5 py-2.5">
        <code className="font-mono text-[13px] break-all flex-1" data-testid="one-time-value">
          {value}
        </code>
        <button
          ref={copy}
          type="button"
          className="border-0 rounded-lg bg-accent-2 text-white text-xs font-semibold px-3 py-2 cursor-pointer"
          onClick={() => navigator.clipboard?.writeText(value).then(() => setCopied(true))}
        >
          {copied ? t('copied') : t('copyValue')}
        </button>
      </div>
      {notice.note && <p className="m-0 text-[13px] text-[#FBBF24]">{notice.note}</p>}
    </div>
  );
}

/** Modal asking for a TOTP code; resolves with the code or null (cancelled). */
/** `noCode`: the account has no authenticator app – only the other ways (`extra`, passkey) are offered. */
export function CodePrompt({ title, text, submit, cancel, onDone, error, passkeyLabel, onPasskey, extra, noCode }: { title: string; text: string; submit: string; cancel: string; onDone: (code: string | null) => void; error?: string | null; passkeyLabel?: string; onPasskey?: () => void; extra?: ReactNode; noCode?: boolean }) {
  const [code, setCode] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div className="fixed inset-0 bg-[rgba(11,18,32,0.55)] flex items-center justify-center p-4 z-50" onKeyDown={(e) => e.key === 'Escape' && onDone(null)}>
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`${card} w-full max-w-105 p-6 flex flex-col gap-4`}
        onSubmit={(e) => {
          e.preventDefault();
          onDone(code.trim());
        }}
      >
        <h2 className="m-0 text-lg font-semibold">{title}</h2>
        <p className="m-0 text-sm text-ink-2">{text}</p>
        {!noCode && <input ref={ref} className={`${input} font-mono tracking-[0.3em] text-lg`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="\d{6}" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} aria-label={title} />}
        <ErrorText>{error}</ErrorText>
        {extra}
        <div className="flex justify-end gap-2">
          {onPasskey && (
            <button type="button" className={`${btn.secondary} mr-auto`} onClick={onPasskey}>
              🔑 {passkeyLabel}
            </button>
          )}
          <button type="button" className={btn.secondary} onClick={() => onDone(null)}>
            {cancel}
          </button>
          {!noCode && (
            <button type="submit" className={btn.primary} disabled={code.length !== 6}>
              {submit}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
