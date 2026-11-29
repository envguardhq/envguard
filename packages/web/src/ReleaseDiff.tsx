/** Release Diff – docs/design/screenshots/Main.png */
import { useEffect, useState, type ReactNode } from 'react';
import { api } from './api.js';
import type { Key } from './i18n.js';
import { checklist, checklistName, newOptions, releaseView, syncCommand, v, versionChoices, type DiffTab, type DiffType } from './model.js';
import type { DiffRow, Info, ReleaseDiffResponse } from './types.js';
import { Select } from './Select.js';
import { replaceQuery } from './team/useProject.js';
import { Badge, card, Message, PageHeader, type Tone, Loader } from './ui.js';

type T = (k: Key, p?: Record<string, string | number>) => string;

const TYPE_TONE: Record<DiffType, Tone> = { added: 'added', changed: 'changed', renamed: 'renamed', removed: 'removed' };
const TYPE_SIGN: Record<DiffType, string> = { added: '+', changed: '~', renamed: '→', removed: '–' };
const TEXT: Record<DiffType, string> = { added: 'text-added', changed: 'text-changed', renamed: 'text-renamed', removed: 'text-removed' };
const DOT: Record<DiffType, string> = { added: '#12B76A', changed: '#F79009', renamed: '#6172F3', removed: '#F04438' };
const ACTION: Record<DiffRow['action'], [Key, Tone]> = { auto: ['auto', 'auto'], decision: ['decision', 'changed'], external: ['extKey', 'removed'], none: ['noAction', 'neutral'] };
const kindTone = (kind: string): Tone => (kind === 'secret' ? 'secret' : kind === 'select' ? 'renamed' : 'neutral');
const show = (x: unknown) => (x === undefined ? '–' : typeof x === 'string' ? x : JSON.stringify(x));
const Mono = ({ children, className = '' }: { children: ReactNode; className?: string }) => <span className={`font-mono ${className}`}>{children}</span>;

function Description({ row, t }: { row: DiffRow; t: T }) {
  const spec = row.spec;
  const label = spec?.label;
  const parts: ReactNode[] = [];
  if (row.type === 'added') {
    if (label) parts.push(label);
    if (spec?.kind === 'secret' && spec.generate) parts.push(<>{t('generated')} <Mono>{spec.generate}</Mono></>);
    if (row.action === 'external' && spec?.pattern) parts.push(<>{t('format')} <Mono>{spec.pattern}</Mono></>);
  }
  if (row.type === 'changed' || (row.type === 'renamed' && row.fields)) {
    for (const f of row.fields ?? []) {
      if (f.field === 'options') {
        const added = newOptions(row);
        if (added.length) parts.push(<>{t('newOption')} {added.map((o) => <Mono key={o} className="bg-added-bg text-added px-1.5 py-px rounded">{o}</Mono>)} · {t('stillValid')}</>);
      } else if (f.field === 'default') {
        parts.push(<>{t('dfltCap')} <Mono className="line-through">{String(f.before ?? '–')}</Mono> → <Mono>{String(f.after ?? '–')}</Mono></>);
      } else if (f.field === 'min' && f.after !== undefined) parts.push(t('newMin', { min: String(f.after) }));
      else if (f.field === 'max' && f.after !== undefined) parts.push(t('newMax', { max: String(f.after) }));
      else if (f.field === 'required' && f.after === undefined) parts.push(t('nowRequired'));
      else if (f.field === 'description') parts.push(t('schemaDescriptionChanged')); // free text, often long: only the fact
      else if (f.field === 'label' || f.field === 'hint') parts.push(`${f.field}: ${show(f.before)} → ${show(f.after)}`);
      else if (f.field !== 'since') parts.push(<>{f.field}: <Mono>{show(f.before)}</Mono> → <Mono>{show(f.after)}</Mono></>);
    }
  }
  if (row.type === 'renamed') parts.unshift(t('renameDesc', { since: row.since ?? '' }));
  if (row.type === 'removed') parts.push(row.since ? t('removedSince', { since: row.since }) : '', row.reason ?? '', t('removedSafe'));
  const shown = parts.filter((p) => p !== '');
  if (!shown.length) return null;
  return (
    <span className="text-[13px] text-ink-2">
      {shown.map((p, i) => (
        <span key={i}>
          {i > 0 && ' · '}
          {p}
        </span>
      ))}
    </span>
  );
}

function Row({ row, t }: { row: DiffRow; t: T }) {
  const [actionKey, actionTone] = ACTION[row.action];
  const options = row.type === 'added' && row.kind === 'select' ? (row.spec?.options ?? []) : [];
  const head = (
    <div className="flex flex-wrap items-center gap-4">
      <Badge tone={TYPE_TONE[row.type]}>{TYPE_SIGN[row.type]}</Badge>
      <div className="flex-[1_1_320px] flex flex-col gap-1">
        {row.type === 'renamed' ? (
          <span className="font-mono text-sm font-semibold">
            <span className="text-ink-2">{row.from}</span> → {row.key}
          </span>
        ) : (
          <span className={`font-mono text-sm font-semibold ${row.type === 'removed' ? 'line-through text-ink-2' : ''}`}>{row.key}</span>
        )}
        <Description row={row} t={t} />
      </div>
      {row.type !== 'renamed' && row.type !== 'removed' && <Badge tone={kindTone(row.kind)}>{row.kind}</Badge>}
      <Badge tone={actionTone}>{t(actionKey)}</Badge>
    </div>
  );
  if (!options.length) return <div className="px-5 py-4 border-t border-line-2">{head}</div>;
  return (
    <div className="px-5 py-4 border-t border-line-2 bg-[#FAFAFF] flex flex-col gap-3">
      {head}
      <div className="flex flex-wrap items-center gap-2 pl-11">
        <span className="text-xs text-ink-2 mr-1">{t('options')}</span>
        {options.map((o) =>
          String(row.spec?.default) === o ? (
            <Badge key={o} className="font-mono bg-white border-2 border-accent text-[#3730A3]">{o} · {t('dflt')}</Badge>
          ) : (
            <Badge key={o} className="font-mono bg-white border border-[#D0D5DD] text-neutral">{o}</Badge>
          ),
        )}
      </div>
    </div>
  );
}

function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

/**
 * Local mode loads from envguard ui; team mode passes `load` (manifests from the server, diff computed with core).
 * `loading`: the versions of `info.project` are still on the way – the header (with the project select in `children`)
 * stays mounted, so keyboard focus survives a project change (UX-14).
 */
export function ReleaseDiff({ info, t, profile, load, loading = false, children }: { info: Info; t: T; profile: string; load?: (from: string, to: string) => Promise<ReleaseDiffResponse>; loading?: boolean; children?: ReactNode }) {
  const versions = info.versions;
  // ?from=&to= in the URL survive a reload and can be shared; invalid values fall back to the defaults
  const [fromPick, setFrom] = useState(() => new URLSearchParams(location.search).get('from') ?? '');
  const [toPick, setTo] = useState(() => new URLSearchParams(location.search).get('to') ?? '');
  const [data, setData] = useState<ReleaseDiffResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<DiffTab>('all');
  const [copied, setCopied] = useState(false);
  // another project: start over (versions, data, tab) without remounting the header
  const [shown, setShown] = useState(info.project);
  if (shown !== info.project) {
    setShown(info.project);
    setFrom('');
    setTo('');
    setData(null);
    setError(null);
    setTab('all');
  }
  const choices = versionChoices(versions, fromPick, toPick);
  const { from, to } = choices;
  const same = from === to;

  useEffect(() => {
    if (!loading) replaceQuery(versions.length ? { from, to } : { from: null, to: null }); // a ?from=&to= link survives the loading
  }, [from, to, versions.length, loading]);

  useEffect(() => {
    if (!from || same) return;
    let live = true; // a late answer for the previous project/versions must not land here
    setError(null);
    (load ? load(from, to) : api.get<ReleaseDiffResponse>(`/api/release-diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&profile=${encodeURIComponent(profile)}`)).then(
      (d) => live && setData(d),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [from, to, same, profile, load]);

  const select = (label: Key, value: string, set: (x: string) => void, options: string[], strong: boolean) => (
    <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
      {t(label)}
      <Select
        label={t(label)}
        value={value}
        onChange={set}
        options={options.map((o) => ({ value: o, label: v(o) }))}
        mono
        className={`min-w-36 min-h-11 px-3.5 rounded-[10px] bg-white text-[15px] font-semibold text-ink ${strong ? 'border-2 border-accent' : 'border border-[#D0D5DD]'}`}
      />
    </label>
  );

  const header = (
    <PageHeader crumb={`${info.project ?? ''} / Release Diff`} title={t('title')}>
      <div className="flex flex-wrap items-end gap-3">
        {children}
        {versions.length > 0 && select('from', from, setFrom, choices.fromOptions, false)}
        {versions.length > 0 && <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#5B6474" strokeWidth="2" aria-hidden="true" className="mb-3"><path d="M5 12h14M13 6l6 6-6 6" /></svg>}
        {versions.length > 0 && select('to', to, setTo, choices.toOptions, true)}
      </div>
    </PageHeader>
  );
  // the header (with the project select in team mode) stays in every state
  if (loading) return <>{header}<Loader messages={[t('loading'), t('loadingStill')]} cycle={false} /></>;
  if (!versions.length) return <>{header}<Message title={t('noManifestYet')} text={t(load ? 'noManifestTeam' : 'noManifest')} /></>;
  if (same) return <>{header}<Message title={t('sameVersionTitle')} text={t('sameVersionText', { version: v(to) })} /></>;
  if (error) return <>{header}<Message title={t('errorTitle')} text={error} /></>;
  if (!data) return <>{header}<Loader messages={[t('loading'), t('loadingStill')]} cycle={false} /></>;

  const view = releaseView(data, tab);
  const command = syncCommand(profile, data.toVersion);
  const labels = { auto: t('auto'), decision: t('decision'), external: t('extKey'), none: t('noAction') };

  return (
    <>
      {header}
      <section aria-label={t('summary')} className="grid grid-cols-4 gap-4">
        {(['added', 'changed', 'renamed', 'removed'] as const).map((type) => (
          <div key={type} className="bg-white border border-line rounded-[14px] px-5 py-4.5 flex flex-col gap-1.5">
            <span className={`flex items-center gap-2 text-[13px] font-semibold ${TEXT[type]}`}>
              <span className="w-2 h-2 rounded-full" style={{ background: DOT[type] }} />
              {t(type)}
            </span>
            <span className="font-display text-4xl font-bold">{view.counts[type]}</span>
          </div>
        ))}
      </section>

      <section className="bg-navy text-[#E6EAF0] rounded-2xl px-7 py-6 flex flex-wrap gap-6 items-center justify-between">
        <div className="flex flex-col gap-3 flex-[1_1_420px]">
          <span className="text-xs font-semibold tracking-[0.08em] uppercase text-[#A5B4FC]">{t('prep')}</span>
          <p className="m-0 text-lg leading-normal text-white">
            {t('prep1')}
            <strong>{t('prepAuto', { n: view.auto })}</strong>
            {view.decisions + view.external.length === 0 ? (
              t('prepNothing')
            ) : (
              <>
                {t('prep2')}
                {view.decisions > 0 && <strong>{t('prepDec', { n: view.decisions })}</strong>}
                {view.decisions > 0 && view.external.length > 0 && t('prep3')}
                {view.external.length > 0 && <strong>{t('prepKey', { n: view.external.length })}</strong>}
                {t('prepEnd')}
              </>
            )}
          </p>
          {(view.selects > 0 || view.external.length > 0) && (
            <div className="flex flex-wrap gap-2">
              {view.selects > 0 && <Badge className="bg-[#1B2A4A] text-[#C7D2FE]">{t('chipSelect', { n: view.selects })}</Badge>}
              {view.external.length > 0 && <Badge className="bg-[#3A2410] text-[#FEC84B]">{t('chipKey', { n: view.external.length, keys: view.external.join(', ') })}</Badge>}
            </div>
          )}
        </div>
        <div className="flex flex-col gap-2.5 flex-[0_1_380px]">
          <div className="font-mono flex items-center justify-between gap-3 bg-navy-2 border border-navy-line rounded-[10px] px-3.5 py-3 text-[13px] text-[#E6EAF0]">
            <span>{command}</span>
            <button
              type="button"
              aria-label={copied ? t('copied') : t('copy')}
              title={copied ? t('copied') : t('copy')}
              onClick={() => navigator.clipboard?.writeText(command).then(() => setCopied(true))}
              className="bg-transparent border-0 text-[#A5B4FC] cursor-pointer p-1 min-w-8 min-h-8"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
            </button>
          </div>
          <button
            type="button"
            onClick={() => download(checklistName(data), checklist(data, profile, labels))}
            className="flex items-center justify-center min-h-11 rounded-[10px] bg-accent-2 text-white border-0 font-semibold text-sm cursor-pointer"
          >
            {t('checklist')}
          </button>
        </div>
      </section>

      <section className={`${card} overflow-hidden`}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <h2 className="m-0 text-[17px] font-semibold">{t('listTitle')}</h2>
          <div role="tablist" className="flex gap-1 bg-neutral-bg rounded-[10px] p-1">
            {([['all', 'tabAll'], ['action', 'tabAction'], ['auto', 'auto']] as const).map(([id, key]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
                className={`border-0 rounded-lg px-3.5 py-2 text-[13px] cursor-pointer ${tab === id ? 'bg-white shadow-[0_1px_2px_rgba(16,24,40,.08)] font-semibold text-ink' : 'bg-transparent font-medium text-ink-2'}`}
              >
                {t(key)} · {view.tabs[id]}
              </button>
            ))}
          </div>
        </div>
        {view.groups.length === 0 && <p className="px-5 py-6 m-0 border-t border-line-2 text-ink-2">{t('noChanges')}</p>}
        {view.groups.map((g) => (
          <div key={g.type}>
            <div className={`px-5 py-2.5 bg-[#F9FAFB] border-t border-line-2 text-xs font-semibold tracking-[0.06em] uppercase ${TEXT[g.type]}`}>{t(g.type)}</div>
            {g.rows.map((r) => (
              <Row key={`${r.type}-${r.key}`} row={r} t={t} />
            ))}
          </div>
        ))}
      </section>
    </>
  );
}
