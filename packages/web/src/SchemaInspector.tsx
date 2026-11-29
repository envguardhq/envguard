/**
 * Schema Inspector – a read-only view of env.schema.yaml (docs/superpowers/specs/2026-11-29-schema-inspector-design.md).
 * Holds no data and fetches nothing: local mode (LocalSchema) and team mode pass the manifests in. All texts go through
 * React (escaped); defaults are shown only through the view model (schemaView.ts), the YAML only through snippetYaml (schemaView.ts).
 */
import { compareVersions, type Manifest } from '@envguardhq/core';
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { initialLang } from './i18n.js';
import { NO_FILTERS, overrideLines, ruleLines, schemaRows, sinceVersion, snippetYaml, type SchemaFilters, type SchemaRow, type T } from './schemaView.js';
import { Select } from './Select.js';
import type { SchemaError } from './types.js';
import { Badge, card, Loader, PageHeader } from './ui.js';

const th = 'px-4 py-2.5 text-left text-[11px] uppercase tracking-[0.04em] font-semibold text-[#667085] border-b border-line';
const td = 'px-4 py-3 align-top border-b border-line-2';
const heading = 'm-0 mb-2 mt-5 text-[11px] uppercase tracking-[0.04em] font-semibold text-[#667085]';
const linkBtn = 'bg-transparent border-0 p-0 text-[13px] font-semibold text-accent cursor-pointer hover:underline';

function Required({ row, t }: { row: SchemaRow; t: T }) {
  const r = row.required;
  if (r.type === 'yes') return <>{t('schemaYes')}</>;
  if (r.type === 'no') return <span className="text-ink-2">{t('schemaNo')}</span>;
  return <Badge tone="changed">{t(r.type === 'only' ? 'schemaRequiredOnly' : 'schemaRequiredExcept', { envs: r.envs.join(', ') })}</Badge>;
}

function Value({ row, t }: { row: SchemaRow; t: T }) {
  const v = row.value;
  if (v.type === 'vault') return <Badge tone="renamed">vault</Badge>;
  if (v.type === 'default') return <span className="text-ink-2">{t('schemaValueDefault')} <span className="font-mono text-ink wrap-anywhere">{v.text}</span></span>;
  return <span className="text-ink-2">{t(v.type === 'defaultHidden' ? 'schemaValueDefaultHidden' : v.type === 'generate' ? 'schemaValueGenerated' : 'schemaValueOperator')}</span>;
}

function Copy({ text, label, t }: { text: () => string; label: string; t: T }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={linkBtn} onClick={() => navigator.clipboard?.writeText(text()).then(() => setDone(true))} onBlur={() => setDone(false)}>
      {done ? t('copied') : label}
    </button>
  );
}

export function SchemaInspector(props: {
  t: T;
  versions: { value: string; label: string }[];
  version: string;
  onVersion: (v: string) => void;
  manifest: Manifest | null;
  previous?: Manifest;
  history: Manifest[];
  errors?: SchemaError[];
  selected: string | null;
  onSelect: (key: string) => void;
  diffHref?: string;
  projectPicker?: ReactNode;
  /** Summary only (export date, short sha256). */
  meta?: { createdAt?: string; sha256?: string };
  /** The working copy (env.schema.yaml, never exported): "not exported" summary, chip and Since. */
  working?: boolean;
}) {
  const { t, manifest: m, previous, history, errors, selected, onSelect, meta } = props;
  const [filters, setFilters] = useState<SchemaFilters>(NO_FILTERS);
  const [query, setQuery] = useState('');
  const unexported = props.working ?? false;

  const summary: string[] = [];
  if (m) {
    summary.push(t('schemaSummaryVars', { n: Object.keys(m.vars).length }), t('schemaSummaryMigrations', { n: m.migrations.length }));
    if (unexported) summary.push(t('schemaNotExported'));
    if (meta?.createdAt && !Number.isNaN(Date.parse(meta.createdAt))) summary.push(t('schemaExportedAt', { date: new Intl.DateTimeFormat(initialLang(), { dateStyle: 'medium' }).format(new Date(meta.createdAt)) }));
    if (meta?.sha256) summary.push(`sha256 ${meta.sha256.slice(0, 8)}…`);
  }

  const chips: [keyof SchemaFilters, string][] = [
    ['secrets', t('schemaFilterSecrets')],
    ['vault', t('schemaFilterVault')],
    ['generated', t('schemaFilterGenerated')],
    ['isNew', unexported || !m ? t('schemaFilterNewWorking') : t('schemaFilterNew', { version: m.version })],
    ['deprecated', t('schemaFilterDeprecated')],
  ];

  const header = (
    <>
      <PageHeader crumb={`${m?.project ?? history.at(-1)?.project ?? ''} / Schema`} title={t('navSchema')}>
        {summary.length > 0 && <span className="text-[13px] text-ink-2 pb-1.5">{summary.join(' · ')}</span>}
      </PageHeader>
      <section className="flex flex-wrap items-center gap-2.5">
        {props.projectPicker}
        <Select
          label={t('schemaVersion')}
          value={props.version}
          onChange={props.onVersion}
          options={props.versions}
          mono
          className="min-w-36 min-h-11 px-3.5 rounded-[10px] bg-white border border-[#D0D5DD] text-[15px] font-semibold text-ink"
        />
        {m && (
          <>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('schemaSearch')}
              aria-label={t('schemaSearch')}
              className="flex-[1_1_220px] min-h-11 px-3.5 rounded-[10px] bg-white border border-[#D0D5DD] text-sm text-ink"
            />
            <div role="group" aria-label={t('schemaFilters')} className="flex flex-wrap gap-2">
              {chips.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={filters[id]}
                  onClick={() => setFilters({ ...filters, [id]: !filters[id] })}
                  className={`min-h-8 px-3 rounded-full border text-[13px] font-medium cursor-pointer whitespace-nowrap ${filters[id] ? 'bg-[#EEF2FF] border-accent-2 text-renamed' : 'bg-white border-line text-neutral'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
      </section>
    </>
  );

  if (errors?.length) {
    return (
      <div className="contents" data-ready="schema">
        {header}
        <section className={`${card} p-6 flex flex-col gap-3`} role="alert">
          <h2 className="m-0 text-[17px] font-semibold">{t('schemaErrors')}</h2>
          <p className="m-0 text-ink-2 text-sm">{t('schemaErrorsHint')}</p>
          <ul className="m-0 pl-0 list-none flex flex-col gap-1.5 font-mono text-[13px]">
            {errors.map((e, i) => (
              <li key={i} className="wrap-anywhere">
                <span className="text-removed font-semibold">{e.line}:{e.col}</span> <span className="text-ink-2">{e.path}</span> {e.message}
              </li>
            ))}
          </ul>
        </section>
      </div>
    );
  }
  if (!m) return <>{header}<Loader messages={[t('loading'), t('loadingStill')]} cycle={false} /></>;

  const all = schemaRows(m, previous, NO_FILTERS, '');
  const rows = schemaRows(m, previous, filters, query);
  const filtered = query.trim() !== '' || Object.values(filters).some(Boolean);
  const current = all.find((r) => r.key === selected) ?? null;
  // roving tabindex: one tab stop in the table – the selected row, or the first when it is not shown
  const tabStop = rows.some((r) => r.key === selected) ? selected : (rows[0]?.key ?? null);

  const onKey = (e: KeyboardEvent<HTMLTableRowElement>, key: string) => {
    if (e.key === 'Enter') onSelect(key);
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault(); // also at the ends: the page must not scroll instead
    const to = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
    if (to instanceof HTMLElement && to.dataset.key) {
      to.focus();
      onSelect(to.dataset.key);
    }
  };

  const migrations = [...m.migrations].sort((a, b) => compareVersions(a.since, b.since));

  return (
    <div className="contents" data-ready="schema">
      {header}
      <div className="grid grid-cols-1 min-[900px]:grid-cols-[1.35fr_1fr] gap-4 items-start">
        <div className="flex flex-col gap-4 min-w-0">
          <section className={`${card} overflow-hidden`}>
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  <th className={th}>{t('schemaColVar')}</th>
                  <th className={th}>{t('schemaColType')}</th>
                  <th className={th}>{t('schemaColRequired')}</th>
                  <th className={th}>{t('schemaColValue')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.key}
                    data-key={r.key}
                    tabIndex={r.key === tabStop ? 0 : -1}
                    aria-current={r.key === selected ? 'true' : undefined}
                    onClick={() => onSelect(r.key)}
                    onKeyDown={(e) => onKey(e, r.key)}
                    className={`cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${r.key === selected ? 'bg-[#EEF2FF]' : 'hover:bg-page'}`}
                  >
                    <td className={td}>
                      <div className="font-mono font-medium wrap-anywhere">{r.key}</div>
                      {r.spec.label && <div className="text-xs text-ink-2">{r.spec.label}</div>}
                    </td>
                    <td className={td}><Badge tone={r.spec.kind === 'secret' ? 'secret' : 'neutral'}>{r.spec.kind}</Badge></td>
                    <td className={td}><Required row={r} t={t} /></td>
                    <td className={td}>
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <Value row={r} t={t} />
                        {r.isNew && <Badge tone="added">{t('schemaNew')}</Badge>}
                        {r.deprecated && <Badge tone="removed">{t('schemaDeprecated')}</Badge>}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 && (
              <div className="px-5 py-6 flex flex-wrap items-center gap-3 text-ink-2">
                {filtered ? t('schemaNoMatch') : t('schemaNoVars')}
                {filtered && (
                  <button type="button" onClick={() => { setFilters(NO_FILTERS); setQuery(''); }} className="min-h-9 px-3 rounded-lg border border-[#D0D5DD] bg-white text-[13px] font-medium text-ink cursor-pointer">
                    {t('schemaClearFilters')}
                  </button>
                )}
              </div>
            )}
          </section>
          {migrations.length > 0 && (
            <section>
              <h2 className={heading}>{t('schemaMigrations')}</h2>
              <div className={`${card} overflow-hidden`}>
                {migrations.map((s, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-3 px-4 py-2.5 border-t border-line-2 first:border-t-0 text-sm">
                    <span className="font-mono text-xs text-ink-2 w-16">{s.since}</span>
                    {'rename' in s ? (
                      <><Badge tone="renamed">{t('schemaRenamed')}</Badge><span className="font-mono wrap-anywhere">{s.rename} → {s.to}</span></>
                    ) : (
                      <><Badge tone="removed">{t('schemaRemoved')}</Badge><span className="font-mono wrap-anywhere">{s.remove}</span>{s.reason && <span className="text-ink-2">· {s.reason}</span>}</>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
        {current && <Detail row={current} t={t} manifest={m} previous={previous} history={history} diffHref={props.diffHref} unexported={unexported} />}
      </div>
    </div>
  );
}

function Detail({ row, t, manifest, previous, history, diffHref, unexported }: { row: SchemaRow; t: T; manifest: Manifest; previous: Manifest | undefined; history: Manifest[]; diffHref: string | undefined; unexported: boolean }) {
  const { key, spec } = row;
  // `null` from sinceVersion is either "fewer than two exports" or "in none": for the working copy only a new (or every, before the first export) variable is unexported
  const since = sinceVersion(key, manifest, history) ?? (unexported && (history.length === 0 || row.isNew) ? t('schemaUnexported') : null);
  const rules = [...ruleLines(key, spec, t), ...(since ? [{ label: t('schemaSince'), text: since }] : [])];
  const envs = overrideLines(spec, t);
  const yaml = snippetYaml(key, spec);
  return (
    <aside aria-label={key} className={`${card} p-5 min-w-0 min-[900px]:sticky min-[900px]:top-6`}>
      <div className="flex items-start justify-between gap-3">
        <h2 className="m-0 font-mono text-base font-bold wrap-anywhere">{key}</h2>
        <Copy text={() => location.href} label={t('schemaCopyLink')} t={t} />
      </div>
      {spec.label && <p className="m-0 mt-1 text-ink-2 text-sm">{spec.label}</p>}
      {spec.description ? (
        <pre className="m-0 mt-3 font-sans text-sm whitespace-pre-wrap wrap-anywhere bg-[#F9FAFB] border-l-3 border-accent-2 rounded-md px-3 py-2">{spec.description}</pre>
      ) : (
        <p className="m-0 mt-3 text-sm text-ink-2 italic">{t('schemaEmptyDescription')}</p>
      )}
      <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-2 m-0 mt-4 text-sm">
        {rules.map((l) => (
          <div key={l.label} className="contents">
            <dt className="text-[#667085]">{l.label}</dt>
            {'vault' in l && l.vault ? (
              <dd className="m-0 wrap-anywhere">
                <span className="inline-flex items-center gap-1.5 flex-wrap">
                  <Badge tone="renamed">vault</Badge>
                  <span className="font-mono text-[13px] font-semibold text-[#3538CD]">{l.vault}</span>
                </span>
                <span className="block mt-0.5 text-xs text-ink-2">{t('schemaRuleVaultFallback')}</span>
              </dd>
            ) : (
              <dd className="m-0 wrap-anywhere">{l.text}</dd>
            )}
          </div>
        ))}
      </dl>
      {envs.length > 0 && (
        <>
          <h3 className={heading}>{t('schemaByEnv')}</h3>
          <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1.5 m-0 text-sm">
            {envs.map((o) => (
              <div key={o.env} className="contents">
                <dt className="font-mono">{o.env}</dt>
                <dd className="m-0 wrap-anywhere">{o.text}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      <div className="flex items-baseline justify-between">
        <h3 className={heading}>{t('schemaYaml')}</h3>
        <Copy text={() => yaml} label={t('schemaCopy')} t={t} />
      </div>
      <pre className="m-0 bg-navy text-[#E4E7EC] rounded-[10px] px-3.5 py-3 font-mono text-xs overflow-x-auto">{yaml}</pre>
      {diffHref && previous && (
        <p className="m-0 mt-4 text-[13px]">
          <a href={diffHref} className="font-semibold text-accent no-underline hover:underline">{t('schemaCompare', { version: previous.version })}</a>
        </p>
      )}
    </aside>
  );
}
