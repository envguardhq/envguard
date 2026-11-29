/** Environment Inspector, local mode – docs/design/screenshots/Inspector.png */
import { useEffect, useState } from 'react';
import { api } from './api.js';
import type { Key } from './i18n.js';
import { inspectorView, joinList, syncSummary, v, type CompareFilter, type CompareStatus } from './model.js';
import type { CompareResponse, CompareRow, Info, Side } from './types.js';
import { Badge, card, Message, PageHeader, type Tone, Loader } from './ui.js';

type T = (k: Key, p?: Record<string, string | number>) => string;

const STATUS: Record<CompareStatus, [Key, Tone]> = { same: ['same', 'neutral'], diff: ['diff', 'changed'], miss: ['miss', 'removed'], only: ['only', 'secret'] };
const ROW_BG: Record<CompareStatus, string> = { same: 'bg-white', diff: 'bg-white', miss: 'bg-[#FFFBFA]', only: 'bg-[#FCFCFF]' };

function Value({ side, t }: { side: CompareRow['left']; t: T }) {
  if (side.state === 'missing') return <td className="font-mono text-[13px] px-4 py-3.5 border-b border-line-2 text-[#667085]">—</td>;
  const text = side.fingerprint ? `SET · ${side.fingerprint}` : side.state === 'empty' ? t('emptyValue') : (side.value ?? 'SET');
  return <td className="font-mono text-[13px] px-4 py-3.5 border-b border-line-2 text-ink [overflow-wrap:anywhere]">{text}</td>;
}

function ProfileCard({ side, all, onPick, t, strong }: { side: Side; all: string[]; onPick: (p: string) => void; t: T; strong: boolean }) {
  const [open, setOpen] = useState(false);
  const remote = !side.target.startsWith('file:');
  return (
    <div className={`relative bg-white rounded-[14px] flex items-center gap-3.5 ${strong ? 'border-2 border-accent px-[19px] py-[15px]' : 'border border-line px-5 py-4'}`}>
      <span className={`w-10 h-10 rounded-[10px] flex items-center justify-center ${remote ? 'bg-removed-bg' : 'bg-renamed-bg'}`}>
        {remote ? (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#B42318" strokeWidth="2" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /></svg>
        ) : (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4F46E5" strokeWidth="2" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
        )}
      </span>
      <div className="flex-1 min-w-0 flex flex-col gap-[3px]">
        <span className="text-[15px] font-semibold">{side.profile}</span>
        <span className="font-mono text-xs text-ink-2 [overflow-wrap:anywhere]">
          {side.target} · {side.exists ? (side.version ? v(side.version) : t('noVersion')) : t('noFile')}
        </span>
      </div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="min-h-10 px-3 border border-[#D0D5DD] rounded-lg bg-white text-[13px] font-medium cursor-pointer">
        {t('change')}
      </button>
      {open && (
        <div role="listbox" aria-label={t('pickProfile')} className="absolute right-4 top-full mt-1 z-10 bg-white border border-line rounded-[10px] shadow-lg py-1 min-w-40">
          {all.map((p) => (
            <button
              key={p}
              type="button"
              role="option"
              aria-selected={p === side.profile}
              onClick={() => {
                setOpen(false);
                onPick(p);
              }}
              className={`block w-full text-left px-3 py-2 text-sm border-0 bg-transparent cursor-pointer hover:bg-page ${p === side.profile ? 'font-semibold' : ''}`}
            >
              {p}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Inspector({ info, t, initialRight, onSync, reloadKey }: { info: Info; t: T; initialRight: string; onSync: (profile: string) => void; reloadKey: number }) {
  const profiles = info.profiles.filter((p) => !p.error).map((p) => p.name);
  const [left, setLeft] = useState(profiles.includes('local') ? 'local' : (profiles[0] ?? 'local'));
  const [right, setRight] = useState(initialRight);
  const [data, setData] = useState<CompareResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CompareFilter>('all');
  const [onlyDiffs, setOnlyDiffs] = useState(false);

  useEffect(() => {
    setError(null);
    setData(null);
    api.get<CompareResponse>(`/api/compare?left=${encodeURIComponent(left)}&right=${encodeURIComponent(right)}`).then(setData, (e: Error) => setError(e.message));
  }, [left, right, reloadKey]);

  const header = (
    <PageHeader crumb={`${info.project ?? ''} / Environment Inspector`} title={t('inspectorTitle')}>
      <div className="flex flex-wrap items-center gap-2.5">
        <div role="group" aria-label={t('modeLabel')} className="flex gap-0.5 bg-[#E9ECF1] rounded-lg p-[3px]">
          <button type="button" aria-pressed="true" className="border-0 rounded-md min-h-8 px-3 text-xs font-semibold bg-white text-ink">{t('local')}</button>
          <button type="button" aria-pressed="false" disabled title={t('teamSoon')} className="border-0 rounded-md min-h-8 px-3 text-xs font-semibold bg-transparent text-ink-2 cursor-not-allowed">{t('team')}</button>
        </div>
        <Badge tone="added" className="px-3 py-1.5 text-[13px]">
          <span className="w-2 h-2 rounded-full bg-[#12B76A]" />
          {t('localBadge')}
        </Badge>
      </div>
    </PageHeader>
  );
  if (error) return <>{header}<Message title={t('errorTitle')} text={error} /></>;
  if (!data) return <>{header}<Loader messages={[t('loading'), t('loadingStill')]} cycle={false} /></>;

  const view = inspectorView(data, filter, onlyDiffs);
  const sync = syncSummary(data);
  const rp = data.right.profile;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const parts = [
    sync.missing.length && t('ctaAdds', { keys: joinList(sync.missing, t('and')) }),
    sync.renamed.length && t('ctaRenames', { keys: joinList(sync.renamed, t('and')) }),
    sync.deprecated.length && t('ctaComments', { keys: joinList(sync.deprecated, t('and')) }),
    sync.invalid.length && t('ctaFixes', { keys: joinList(sync.invalid, t('and')) }),
  ].filter(Boolean) as string[];
  const title = sync.missing.length
    ? t('ctaMissing', { profile: cap(rp), version: data.right.version ? v(data.right.version) : t('noVersion'), n: sync.missing.length, to: data.manifestVersion })
    : sync.needed
      ? t('ctaPending', { profile: cap(rp), to: data.manifestVersion })
      : t('ctaUpToDate', { profile: cap(rp), to: data.manifestVersion });
  const filters: [CompareFilter, Key, string][] = [
    ['all', 'all', 'bg-white border border-line text-neutral'],
    ['same', 'same', 'bg-neutral-bg text-neutral'],
    ['diff', 'diff', 'bg-changed-bg text-changed'],
    ['miss', 'miss', 'bg-removed-bg text-removed'],
    ['only', 'only', 'bg-secret-bg text-secret'],
  ];

  return (
    <div className="contents" data-ready="inspector">
      {header}
      <section className="grid grid-cols-2 gap-4">
        {/* picking the other side's profile swaps the sides, so both never show the same one */}
        <ProfileCard side={data.left} all={profiles} onPick={(p) => { if (p === right) setRight(left); setLeft(p); }} t={t} strong={false} />
        <ProfileCard side={data.right} all={profiles} onPick={(p) => { if (p === left) setLeft(right); setRight(p); }} t={t} strong />
      </section>
      <section className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap gap-2">
          {filters.map(([id, key, cls]) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => setFilter(filter === id ? 'all' : id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[13px] font-semibold whitespace-nowrap cursor-pointer ${cls} ${filter === id && id !== 'all' ? 'ring-2 ring-accent' : ''} ${id === 'all' ? '' : 'border-0'}`}
            >
              {t(key, { profile: rp })} {view.counts[id]}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-2.5 text-[13px] font-medium text-neutral cursor-pointer">
          <input type="checkbox" checked={onlyDiffs} onChange={(e) => setOnlyDiffs(e.target.checked)} className="w-[18px] h-[18px] accent-accent" />
          {t('onlyDiffs')}
        </label>
      </section>
      <section className={`${card} overflow-hidden`}>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse min-w-[820px]">
            <thead>
              <tr>
                {[t('colVar'), data.left.profile, rp, t('colStatus')].map((h, i) => (
                  <th key={i} className={`text-xs font-semibold text-ink-2 text-left px-4 py-3 bg-[#F9FAFB] border-b border-line-2 ${i === 0 ? 'w-[26%]' : i < 3 ? 'w-[28%]' : ''}`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {view.rows.map((r) => {
                const [statusKey, tone] = STATUS[r.status];
                const sub = r.removedSince
                  ? t('deprecated', { version: r.removedSince })
                  : r.renamedTo
                    ? t('renamedTo', { key: r.renamedTo })
                    : [r.kind ?? t('notInSchema'), r.since ? t('newIn', { version: r.since }) : ''].filter(Boolean).join(' · ');
                return (
                  <tr key={r.key} className={ROW_BG[r.status]}>
                    <td className="px-4 py-3.5 border-b border-line-2 align-middle">
                      <div className="flex flex-col gap-1">
                        <span className="font-mono text-[13px] font-semibold">{r.key}</span>
                        <span className="text-[11.5px] text-ink-2">{sub}</span>
                      </div>
                    </td>
                    <Value side={r.left} t={t} />
                    <Value side={r.right} t={t} />
                    <td className="px-4 py-3.5 border-b border-line-2 align-middle">
                      <div className="flex flex-col items-start gap-1">
                        <Badge tone={tone}>{t(statusKey, { profile: rp })}</Badge>
                        {r.sameSecret && <span className="text-[11.5px] text-removed font-medium">{t('sameSecretLocal')}</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 px-5 py-3.5 bg-[#F9FAFB] text-xs text-ink-2">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
          {t('footerLocal')}
        </div>
      </section>
      <section className="bg-navy rounded-[16px] px-6 py-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1.5 flex-[1_1_380px]">
          <span className="text-white text-base font-semibold">{title}</span>
          <span className="text-side text-[13px]">{parts.length ? `${t('ctaSync')} ${parts.join(t('and'))}. ${t('ctaBackup')}` : t('ctaNothing')}</span>
        </div>
        {sync.needed && (
          <button type="button" onClick={() => onSync(rp)} className="inline-flex items-center gap-2 min-h-11 px-[18px] rounded-[10px] bg-accent-2 text-white border-0 font-semibold text-sm cursor-pointer">
            {t('ctaBtn', { profile: rp })}
          </button>
        )}
      </section>
    </div>
  );
}
