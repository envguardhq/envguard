/** Sync from the UI (local mode only): plan → answers → typed confirmation → one atomic write on the server. */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiFailure } from './api.js';
import type { Key } from './i18n.js';
import { v } from './model.js';
import type { SyncPlanView, SyncResult } from './types.js';
import { Select } from './Select.js';
import { Loader } from './ui.js';

type T = (k: Key, p?: Record<string, string | number>) => string;

const input = 'w-full min-h-10 px-3 border border-[#D0D5DD] rounded-lg bg-white text-sm font-mono text-ink';

export function SyncDialog({ profile, t, onClose, onDone }: { profile: string; t: T; onClose: () => void; onDone: () => void }) {
  const [plan, setPlan] = useState<SyncPlanView | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [updates, setUpdates] = useState<string[]>([]);
  const [removed, setRemoved] = useState<SyncPlanView['removedAction']>('comment');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; reload: boolean } | null>(null);
  const [result, setResult] = useState<SyncResult | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  const load = () => {
    setError(null);
    setPlan(null);
    api.post<SyncPlanView>('/api/sync/plan', { profile }).then(
      (p) => {
        setPlan(p);
        setRemoved(p.removedAction);
        setAnswers(Object.fromEntries(p.ask.map((a) => [a.key, a.default ?? (a.options?.[0] ?? '')])));
        setUpdates(p.updateDefaults.map((u) => u.key));
      },
      (e: Error) => setError({ text: e.message, reload: true }),
    );
  };
  useEffect(load, [profile]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  useEffect(() => {
    dialog.current?.querySelector<HTMLElement>('input, button')?.focus();
  }, [plan, result]);

  const multiline = Object.values(answers).some((a) => /[\r\n]/.test(a));
  const canWrite = plan && !busy && !multiline && (!plan.confirm || confirm === plan.profile) && plan.ask.every((a) => (answers[a.key] ?? '') !== '');

  async function submit(e: FormEvent) {
    e.preventDefault(); // CSP form-action 'none': never a native submit
    if (!plan || !canWrite) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<SyncResult>('/api/sync/apply', { planId: plan.planId, answers, updateDefaults: updates, removed, ...(plan.confirm ? { confirm } : {}) });
      setAnswers({}); // do not keep secrets in memory longer than needed
      setResult(r);
    } catch (err) {
      const status = err instanceof ApiFailure ? err.status : 0;
      setError({ text: (err as Error).message, reload: status === 409 || status === 410 });
    } finally {
      setBusy(false);
    }
  }

  const section = 'flex flex-col gap-2';
  const h3 = 'm-0 text-xs font-semibold tracking-[0.06em] uppercase text-ink-2';

  return (
    <div className="fixed inset-0 z-20 bg-[rgba(11,18,32,0.55)] flex items-start justify-center overflow-y-auto py-12 px-4">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="sync-title" className="bg-white rounded-[16px] w-full max-w-[640px] shadow-2xl flex flex-col">
        <div className="px-6 pt-5 pb-4 border-b border-line-2 flex flex-col gap-1">
          <h2 id="sync-title" className="m-0 font-display text-xl font-bold">{t('syncTitle', { profile })}</h2>
          {plan && (
            <span className="font-mono text-xs text-ink-2 [overflow-wrap:anywhere]">
              {plan.target} · {plan.fromVersion ? v(plan.fromVersion) : t('noVersion')} → {v(plan.toVersion)}
            </span>
          )}
        </div>

        {result ? (
          <div className="px-6 py-5 flex flex-col gap-4" role="status">
            <p className="m-0 text-[15px]">
              {result.written ? (
                <>
                  <strong>{t('syncDone')}</strong>
                  {result.backup && <> · {t('syncBackup', { file: result.backup })}</>} ·{' '}
                  {result.check?.exitCode === 0 ? <span className="text-added">{t('syncCheckOk')}</span> : <span className="text-removed">{t('syncCheckFail', { code: result.check?.exitCode ?? '?' })}</span>}
                </>
              ) : (
                t('syncNothingWritten')
              )}
            </p>
            <div className="flex justify-end">
              <button type="button" onClick={onDone} className="min-h-10 px-4 rounded-[10px] bg-accent-2 text-white border-0 font-semibold text-sm cursor-pointer">{t('close')}</button>
            </div>
          </div>
        ) : !plan ? (
          <div className="px-6 py-5 flex flex-col gap-3">
            {error ? <p className="m-0 text-removed" role="alert">{error.text}</p> : <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />}
            <div className="flex justify-end gap-2">
              {error?.reload && <button type="button" onClick={load} className="min-h-10 px-4 rounded-[10px] border border-[#D0D5DD] bg-white text-sm cursor-pointer">{t('syncReload')}</button>}
              <button type="button" onClick={onClose} className="min-h-10 px-4 rounded-[10px] border border-[#D0D5DD] bg-white text-sm cursor-pointer">{t('syncCancel')}</button>
            </div>
          </div>
        ) : plan.upToDate ? (
          <div className="px-6 py-5 flex flex-col gap-4">
            <p className="m-0">{t('syncUpToDate', { profile })}</p>
            <div className="flex justify-end">
              <button type="button" onClick={onClose} className="min-h-10 px-4 rounded-[10px] border border-[#D0D5DD] bg-white text-sm cursor-pointer">{t('close')}</button>
            </div>
          </div>
        ) : (
          <form onSubmit={submit} className="px-6 py-5 flex flex-col gap-5" autoComplete="off">
            {(plan.renames.length > 0 || plan.generate.length > 0) && (
              <div className={section}>
                <h3 className={h3}>{t('syncAutoTitle')}</h3>
                <ul className="m-0 pl-0 list-none flex flex-col gap-1.5 text-sm">
                  {plan.renames.map((r) => (
                    <li key={r.from}><span className="font-mono font-semibold">{r.from} → {r.to}</span> <span className="text-ink-2">· {t('syncCarried')}</span></li>
                  ))}
                  {plan.generate.map((g) => (
                    <li key={g.key}><span className="font-mono font-semibold">{g.key}</span> <span className="text-ink-2">· {t('syncGenerated', { spec: g.generate })}</span></li>
                  ))}
                </ul>
              </div>
            )}
            {plan.removals.length > 0 && (
              <div className={section}>
                <h3 className={h3}>{t('syncRemovedTitle')}</h3>
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span className="font-mono font-semibold">{plan.removals.map((r) => r.key).join(', ')}</span>
                  <Select
                    label={t('syncRemovedTitle')}
                    value={removed}
                    onChange={(x) => setRemoved(x as SyncPlanView['removedAction'])}
                    options={[
                      { value: 'comment', label: t('syncRemoveComment') },
                      { value: 'remove', label: t('syncRemoveDelete') },
                      { value: 'keep', label: t('syncRemoveKeep') },
                    ]}
                    className="min-h-9 px-2.5 border border-[#D0D5DD] rounded-lg bg-white text-sm"
                  />
                </div>
              </div>
            )}
            {plan.ask.length > 0 && (
              <div className={section}>
                <h3 className={h3}>{t('syncQuestions')}</h3>
                {plan.ask.map((a) => (
                  <label key={a.key} className="flex flex-col gap-1 text-sm">
                    <span>
                      <span className="font-mono font-semibold">{a.key}</span>
                      {a.label && <span className="text-ink-2"> – {a.label}</span>}
                      {a.reason === 'invalid' && <span className="text-removed"> · {t('syncWasInvalid')}</span>}
                    </span>
                    {a.options ? (
                      <Select
                        label={a.key}
                        value={answers[a.key] ?? ''}
                        onChange={(x) => setAnswers({ ...answers, [a.key]: x })}
                        options={a.options.map((o) => ({ value: o, hint: o === a.default ? t('dflt') : undefined }))}
                        mono
                        className={input}
                      />
                    ) : (
                      <input
                        type={a.sensitive ? 'password' : 'text'}
                        autoComplete="off"
                        spellCheck={false}
                        value={answers[a.key] ?? ''}
                        placeholder={a.placeholder ?? a.hint ?? (a.pattern ? a.pattern : '')}
                        onChange={(e) => setAnswers({ ...answers, [a.key]: e.target.value })}
                        className={input}
                      />
                    )}
                    {(answers[a.key] ?? '') === '' && <span className="text-xs text-ink-2">{t('syncRequired')}</span>}
                  </label>
                ))}
                {multiline && <p className="m-0 text-xs text-removed">{t('syncMultiline')}</p>}
              </div>
            )}
            {plan.updateDefaults.length > 0 && (
              <div className={section}>
                <h3 className={h3}>{t('syncDefaults')}</h3>
                {plan.updateDefaults.map((u) => (
                  <label key={u.key} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={updates.includes(u.key)}
                      onChange={(e) => setUpdates(e.target.checked ? [...updates, u.key] : updates.filter((k) => k !== u.key))}
                      className="w-4 h-4 accent-accent"
                    />
                    <span className="font-mono font-semibold">{u.key}</span> <span className="text-ink-2">· {t('syncDefaultUpdate', { to: u.to })}</span>
                  </label>
                ))}
              </div>
            )}
            {plan.invalidLines.length > 0 && <p className="m-0 text-xs text-changed">{t('syncInvalidLines', { lines: plan.invalidLines.join(', ') })}</p>}
            {plan.confirm && (
              <label className="flex flex-col gap-1 text-sm">
                <span>{t('syncConfirm', { profile })}</span>
                <input type="text" autoComplete="off" spellCheck={false} value={confirm} onChange={(e) => setConfirm(e.target.value)} className={input} />
              </label>
            )}
            {error && (
              <p className="m-0 text-sm text-removed" role="alert">
                {error.text}{' '}
                {error.reload && <button type="button" onClick={load} className="underline bg-transparent border-0 text-accent cursor-pointer p-0">{t('syncReload')}</button>}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} disabled={busy} className="min-h-10 px-4 rounded-[10px] border border-[#D0D5DD] bg-white text-sm cursor-pointer">{t('syncCancel')}</button>
              <button type="submit" disabled={!canWrite} className="min-h-10 px-4 rounded-[10px] bg-accent-2 text-white border-0 font-semibold text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
                {busy ? t('syncWriting') : t('syncWrite')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
