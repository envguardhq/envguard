/**
 * Zapnutie vaultu (docs/design/screenshots/VaultSetup.png). The root key is generated on the server and shown once
 * as a recovery bundle; the vault is switched on only after the admin retypes two of its groups.
 * B (Shamir) is not built yet, C (KMS) is Enterprise.
 */
import { useState } from 'react';
import { Badge, card, PageHeader } from '../ui.js';
import { api } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, btn, input } from './ui.js';

export function VaultSetup({ s }: { s: Screen }) {
  const { t, go } = s;
  const [method, setMethod] = useState<'bundle' | 'shamir'>('bundle');
  const [setup, setSetup] = useState<{ setupId: string; method: 'bundle' | 'shamir'; bundle?: string; ask?: number[]; shares?: string[] } | null>(null);
  const [sharesBack, setSharesBack] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [stored, setStored] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [copied, setCopied] = useState(false);
  const step = done ? 4 : setup ? 3 : 1;

  const start = () => {
    setError(null);
    s.run(() => api.post<NonNullable<typeof setup>>('/api/v1/vault/setup/start', { method })).then(setSetup, (e: Error) => setError(e));
  };
  const confirm = () => {
    if (!setup) return;
    setError(null);
    s.run(() => api.post('/api/v1/vault/setup/confirm', setup.method === 'shamir' ? { setupId: setup.setupId, shares: sharesBack } : { setupId: setup.setupId, answers })).then(
      () => {
        setSetup(null); // the bundle leaves the page state as soon as it is not needed
        setAnswers({});
        setSharesBack('');
        setDone(true);
      },
      (e: Error) => setError(e),
    );
  };

  return (
    <>
      <PageHeader crumb={`${t('navSystem')} / Vault`} title={t('vsTitle')} />
      <p className="m-0 -mt-3 text-ink-2 max-w-[680px]">{t('vsIntro')}</p>
      <ol className="m-0 p-0 list-none flex flex-wrap items-center gap-4 text-sm">
        {(['vsStep1', 'vsStep2', 'vsStep3', 'vsStep4'] as const).map((k, i) => (
          <li key={k} className="flex items-center gap-2">
            <span className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold ${i + 1 <= step ? 'bg-accent text-white' : 'bg-neutral-bg text-ink-2'}`}>{i + 1}</span>
            <span className={i + 1 === step ? 'font-semibold' : 'text-ink-2'}>{t(k)}</span>
          </li>
        ))}
      </ol>

      {done ? (
        <div className={`${card} p-8 flex flex-col gap-4 items-start`}>
          <h2 className="m-0 text-xl font-semibold">✓ {t('vsDone')}</h2>
          <p className="m-0 text-ink-2">{t('vsDoneText')}</p>
          <button type="button" className={btn.primary} onClick={() => go('/vault')}>{t('vsOpenVault')}</button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-3 max-[1000px]:grid-cols-1 gap-4">
            {([
              ['bundle', '📄', 'vsA', 'vsAText', 'vsASimple', 'added'],
              ['shamir', '🧩', 'vsB', 'vsBText', 'vsBSafer', 'secret'],
            ] as const).map(([m, icon, title, text, badge, tone]) => (
              <button
                key={m}
                type="button"
                aria-pressed={method === m}
                disabled={!!setup}
                onClick={() => setMethod(m)}
                className={`${card} p-5 flex flex-col gap-2 text-left cursor-pointer disabled:cursor-default ${method === m ? 'border-2 !border-accent' : ''}`}
              >
                <span className="flex justify-between w-full">
                  <span className="text-2xl" aria-hidden="true">{icon}</span>
                  <span className={`w-5 h-5 rounded-full ${method === m ? 'border-[5px] border-accent' : 'border-2 border-line'}`} aria-hidden="true" />
                </span>
                <span className="text-[17px] font-semibold">{t(title)}</span>
                <span className="text-sm text-ink-2">{t(text)}</span>
                <Badge tone={tone} className="self-start">{t(badge)}</Badge>
              </button>
            ))}
            <div className={`${card} p-5 flex flex-col gap-2 border-dashed opacity-60`}>
              <div className="flex justify-between"><span className="text-2xl" aria-hidden="true">☁️</span><Badge tone="renamed">Enterprise</Badge></div>
              <h3 className="m-0 text-[17px]">{t('vsC')}</h3>
              <p className="m-0 text-sm text-ink-2">{t('vsCText')}</p>
            </div>
          </div>

          {!setup ? (
            <div className={`${card} p-6 flex flex-wrap items-center justify-between gap-4`}>
              <p className="m-0 text-sm text-ink-2 max-w-[640px]">{t('vsStartText')}</p>
              <button type="button" className={btn.primary} onClick={start}>{t('vsGenerate')}</button>
            </div>
          ) : (
            <form
              className={`${card} p-6 flex flex-col gap-4`}
              onSubmit={(e) => {
                e.preventDefault();
                confirm();
              }}
            >
              <h2 className="m-0 text-lg font-semibold">{setup.method === 'shamir' ? t('vsSaveShares') : t('vsSaveKey')}</h2>
              {setup.method === 'shamir' ? (
                <>
                  <p className="m-0 text-sm text-ink-2">{t('vsSharesText')}</p>
                  <ol className="m-0 p-0 list-none flex flex-col gap-2">
                    {(setup.shares ?? []).map((sh, i) => (
                      <li key={sh} className="bg-navy rounded-[12px] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                        <span className="text-xs font-semibold text-[#A5B4FC]">{t('vsShareN', { n: i + 1 })}</span>
                        <code className="font-mono text-[13px] text-white break-all flex-1" data-testid="recovery-share">{sh}</code>
                        <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-3 min-h-9 text-xs font-semibold cursor-pointer" onClick={() => navigator.clipboard?.writeText(sh)}>{t('copyValue')}</button>
                      </li>
                    ))}
                  </ol>
                  <p className="m-0 text-sm text-changed">{t('vsOnce')}</p>
                  <label className="flex items-center gap-2.5 text-sm">
                    <input type="checkbox" className="w-[18px] h-[18px] accent-accent" checked={stored} onChange={(e) => setStored(e.target.checked)} />
                    {t('vsSharesStored')}
                  </label>
                  <Field label={t('vsSharesBack')}>
                    <textarea className={`${input} font-mono min-h-24 py-2.5`} value={sharesBack} onChange={(e) => setSharesBack(e.target.value)} spellCheck={false} />
                  </Field>
                </>
              ) : (
                <>
              <div className="bg-navy rounded-[14px] p-5 flex flex-wrap items-center justify-between gap-3">
                <code className="font-mono text-[17px] tracking-[0.04em] text-white break-all" data-testid="recovery-bundle">
                  {/* the prefix is dimmed: it is not one of the numbered groups (textContent stays the exact key) */}
                  <span className="text-[#A5B4FC]">{setup.bundle?.slice(0, 6)}</span>
                  {setup.bundle?.slice(6)}
                </code>
                <div className="flex gap-2">
                  <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => print()}>{t('vsPrint')}</button>
                  <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => navigator.clipboard?.writeText(setup.bundle ?? '').then(() => setCopied(true))}>{copied ? t('copied') : t('copyValue')}</button>
                </div>
              </div>
              <p className="m-0 text-sm text-changed">{t('vsOnce')}</p>
              <p className="m-0 text-sm text-ink-2">{t('vsGroupHint')}</p>
              <div className="flex flex-wrap items-end justify-between gap-4">
                <label className="flex items-center gap-2.5 text-sm">
                  <input type="checkbox" className="w-[18px] h-[18px] accent-accent" checked={stored} onChange={(e) => setStored(e.target.checked)} />
                  {t('vsStored')}
                </label>
                <div className="flex gap-3">
                  {(setup.ask ?? []).map((i) => (
                    <Field key={i} label={t('vsGroup', { n: i })}>
                      <input className={`${input} font-mono w-28 uppercase`} maxLength={5} value={answers[String(i)] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [String(i)]: e.target.value }))} />
                    </Field>
                  ))}
                </div>
              </div>
                </>
              )}
              <ErrorText error={error} />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="bg-changed-bg border border-[#FEDF89] rounded-[10px] px-3.5 py-2.5 text-[13px] text-changed">⚠ {t('vsWarn')}</span>
                <button type="submit" className={btn.primary} disabled={!stored}>{t('vsConfirm')}</button>
              </div>
            </form>
          )}
          {!setup && <ErrorText error={error} />}
        </>
      )}
    </>
  );
}
