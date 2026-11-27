import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Select, type Option } from '../Select.js';
import { card } from '../ui.js';
import { ApiFailure } from './api.js';

export const btn = {
  primary: 'inline-flex items-center justify-center gap-2 min-h-11 px-5 rounded-[10px] border-0 bg-accent text-white text-[15px] font-semibold cursor-pointer hover:bg-[#4338CA] disabled:opacity-60 disabled:cursor-not-allowed',
  secondary: 'inline-flex items-center justify-center gap-2 min-h-10 px-4 rounded-[10px] border border-[#D0D5DD] bg-white text-ink text-sm font-semibold cursor-pointer hover:bg-[#F9FAFB] disabled:opacity-60',
  link: 'border-0 bg-transparent p-0 text-accent text-sm font-semibold cursor-pointer hover:underline',
  danger: 'border-0 bg-transparent p-0 text-removed text-sm font-semibold cursor-pointer hover:underline',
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

/** A value shown exactly once (token, temporary password): dark panel + copy button. */
export function OneTime({ title, value, note, copyLabel, copiedLabel }: { title: string; value: string; note: string; copyLabel: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="bg-navy rounded-[16px] p-5 flex flex-col gap-3 text-white">
      <span className="text-sm font-semibold text-[#4ADE80]">✓ {title}</span>
      <div className="flex items-center gap-3 bg-navy-2 border border-navy-line rounded-[10px] px-3.5 py-2.5">
        <code className="font-mono text-[13px] break-all flex-1" data-testid="one-time-value">
          {value}
        </code>
        <button
          type="button"
          className="border-0 rounded-lg bg-accent-2 text-white text-xs font-semibold px-3 py-2 cursor-pointer"
          onClick={() => navigator.clipboard?.writeText(value).then(() => setCopied(true))}
        >
          {copied ? copiedLabel : copyLabel}
        </button>
      </div>
      <p className="m-0 text-[13px] text-[#FBBF24]">{note}</p>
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
        className={`${card} w-full max-w-[420px] p-6 flex flex-col gap-4`}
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
