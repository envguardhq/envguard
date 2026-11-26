/**
 * Zapnutie vaultu (docs/design/static/sk/VaultSetup.html). The root key is generated on the server and shown once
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
  const [setup, setSetup] = useState<{ setupId: string; bundle: string; ask: number[] } | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [stored, setStored] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const step = done ? 4 : setup ? 3 : 1;

  const start = () => {
    setError(null);
    s.run(() => api.post<{ setupId: string; bundle: string; ask: number[] }>('/api/v1/vault/setup/start')).then(setSetup, (e: Error) => setError(e.message));
  };
  const confirm = () => {
    if (!setup) return;
    setError(null);
    s.run(() => api.post('/api/v1/vault/setup/confirm', { setupId: setup.setupId, answers })).then(
      () => {
        setSetup(null); // the bundle leaves the page state as soon as it is not needed
        setAnswers({});
        setDone(true);
      },
      (e: Error) => setError(e.message),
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
            <div className={`${card} p-5 flex flex-col gap-2 border-2 !border-accent`}>
              <div className="flex justify-between"><span className="text-2xl" aria-hidden="true">📄</span><span className="w-5 h-5 rounded-full border-[5px] border-accent" aria-hidden="true" /></div>
              <h3 className="m-0 text-[17px]">{t('vsA')}</h3>
              <p className="m-0 text-sm text-ink-2">{t('vsAText')}</p>
              <Badge tone="added" className="self-start">{t('vsASimple')}</Badge>
            </div>
            <div className={`${card} p-5 flex flex-col gap-2 opacity-60`}>
              <span className="text-2xl" aria-hidden="true">🧩</span>
              <h3 className="m-0 text-[17px]">{t('vsB')}</h3>
              <p className="m-0 text-sm text-ink-2">{t('vsBText')}</p>
              <Badge tone="neutral" className="self-start">{t('vsSoon')}</Badge>
            </div>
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
              <h2 className="m-0 text-lg font-semibold">{t('vsSaveKey')}</h2>
              <div className="bg-navy rounded-[14px] p-5 flex flex-wrap items-center justify-between gap-3">
                <code className="font-mono text-[17px] tracking-[0.04em] text-white break-all" data-testid="recovery-bundle">{setup.bundle}</code>
                <div className="flex gap-2">
                  <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => print()}>{t('vsPrint')}</button>
                  <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => navigator.clipboard?.writeText(setup.bundle).then(() => setCopied(true))}>{copied ? t('copied') : t('copyValue')}</button>
                </div>
              </div>
              <p className="m-0 text-sm text-changed">{t('vsOnce')}</p>
              <div className="flex flex-wrap items-end justify-between gap-4">
                <label className="flex items-center gap-2.5 text-sm">
                  <input type="checkbox" className="w-[18px] h-[18px] accent-accent" checked={stored} onChange={(e) => setStored(e.target.checked)} />
                  {t('vsStored')}
                </label>
                <div className="flex gap-3">
                  {setup.ask.map((i) => (
                    <Field key={i} label={t('vsGroup', { n: i })}>
                      <input className={`${input} font-mono w-28 uppercase`} maxLength={5} value={answers[String(i)] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [String(i)]: e.target.value }))} />
                    </Field>
                  ))}
                </div>
              </div>
              <ErrorText>{error}</ErrorText>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="bg-changed-bg border border-[#FEDF89] rounded-[10px] px-3.5 py-2.5 text-[13px] text-changed">⚠ {t('vsWarn')}</span>
                <button type="submit" className={btn.primary} disabled={!stored || setup.ask.some((i) => (answers[String(i)] ?? '').length !== 5 && (answers[String(i)] ?? '').length < 1)}>{t('vsConfirm')}</button>
              </div>
            </form>
          )}
          {!setup && <ErrorText>{error}</ErrorText>}
        </>
      )}
    </>
  );
}
