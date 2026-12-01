/**
 * Prehľad (docs/design/screenshots/Projects.png): projects (of the customer picked in the menu; all of them grouped by
 * customer), recent activity, expiring tokens, quick start; with project:create also the customers (rename, delete) and
 * Manage ▾ on a project card: Move… (another client), Rename…, Delete… – each after a preview of what changes, and 2FA.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge, card, Message, PageHeader, Loader } from '../ui.js';
import { ALL_CUSTOMERS, NO_CUSTOMER, customerSlug, deleteConfirmed, deleteImpactLine, filterByCustomer, groupByCustomer, inProjects, moveNewNameKey, projectRefs, rememberedAfterRename, renameRef, type DeletePreview } from '../model.js';
import { Select } from '../Select.js';
import { ApiFailure, ago, api, can } from './api.js';
import { auditTitle, type AuditEvent } from './Audit.js';
import type { Screen } from './TeamApp.js';
import { AskAdmin, ErrorText, Field, NoProjects, Panel, btn, input } from './ui.js';
import { reloadCustomers, useCustomer, useCustomers, type Customer } from './useCustomer.js';
import { PROJECT_KEY } from './useProject.js';

interface Project {
  slug: string;
  /** the full name `client/project` (a bare slug without a client) – what identifies the project */
  ref: string;
  name: string;
  customer: { slug: string; name: string } | null;
  versions: number;
  latestVersion: string | null;
  lastPublishedAt: string | null;
}
/** GET /projects/:p/move-preview */
interface MoveImpact {
  gain: number;
  lose: number;
  tokens: number;
  /** the full name after the move (`client/project`, a bare slug without a client) */
  newRef: string;
  /** a rename of a project without a client: the client project the old bare name then leads to */
  oldNameGoesTo?: string | null;
}
interface TokenRow {
  id: string;
  name: string;
  project: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** The customer slug for a picked or typed value (Select `creatable`): an existing one, or a new customer named as typed. */
async function ensureCustomer(s: Screen, value: string, customers: Customer[]): Promise<string | null> {
  if (!value) return null;
  if (customers.some((c) => c.slug === value)) return value;
  const slug = customerSlug(value);
  const same = customers.find((c) => c.slug === slug);
  if (same) {
    // the same client typed again: use it; another one that happens to get this short name: say so
    if (same.name.trim().toLocaleLowerCase() === value.trim().toLocaleLowerCase()) return slug;
    throw new Error(s.t('customerSlugTaken', { name: same.name }));
  }
  try {
    // an empty slug (nothing usable typed) gets the server's slug_invalid
    await s.run(() => api.post('/api/v1/customers', { slug: slug || value, name: value.trim() }));
  } catch (e) {
    // created by a previous attempt whose project then failed (or by someone else meanwhile): use it
    if (!(e instanceof ApiFailure && e.data.code === 'customer_exists')) throw e;
  }
  return slug;
}

const customerOptions = (t: Screen['t'], customers: Customer[]) => [
  { value: '', label: t('noCustomer') },
  ...[...customers].sort((a, b) => a.name.localeCompare(b.name)).map((c) => ({ value: c.slug, label: c.name })),
];

export function Overview({ s }: { s: Screen }) {
  const { t, me, lang, go } = s;
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [expiring, setExpiring] = useState<TokenRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** the create form open under the header (Create ▾) */
  const [creating, setCreating] = useState<'project' | 'customer' | null>(null);
  /** the one Manage panel open (Move / Rename / Delete) and its project */
  const [panel, setPanel] = useState<{ ref: string; kind: 'move' | 'rename' | 'delete' } | null>(null);
  const [reload, setReload] = useState(0);
  const [customer] = useCustomer();
  const { customers } = useCustomers();
  const manage = can(me, 'project:create');
  /** after a change of customers or of a project's customer: the menu's list too */
  const changed = () => {
    setReload((x) => x + 1);
    reloadCustomers();
  };
  const one = customer !== ALL_CUSTOMERS && customer !== NO_CUSTOMER ? customer : null;
  const { looseRefs } = useCustomers();

  useEffect(() => {
    api.get<{ projects: Project[] }>('/api/v1/projects').then((r) => setProjects(r.projects), (e: Error) => setError(e.message));
  }, [me, reload]);
  useEffect(() => {
    // "no client": the server has no such filter – a longer page, filtered here by the projects without a client
    const loose = customer === NO_CUSTOMER ? new Set(looseRefs) : null;
    let live = true; // an answer for the previous client must not overwrite this one
    if (can(me, 'audit:read')) api.get<{ events: AuditEvent[] }>(`/api/v1/audit?limit=${loose ? 200 : 6}${one ? `&customer=${encodeURIComponent(one)}` : ''}`).then((r) => live && setEvents(r.events.filter((e) => !loose || inProjects(loose, e.project)).slice(0, 6)), () => {});
    if (can(me, 'tokens:manage')) {
      api.get<{ tokens: TokenRow[] }>('/api/v1/tokens').then((r) => {
        const soon = Date.now() + 30 * 86_400_000;
        setExpiring(r.tokens.filter((x) => !x.revokedAt && x.expiresAt && new Date(x.expiresAt).getTime() < soon).sort((a, b) => (a.expiresAt ?? '').localeCompare(b.expiresAt ?? '')));
      }, () => {});
    }
    return () => {
      live = false;
    };
  }, [me, reload, one, customer, looseRefs]);

  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (!projects) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  const shown = filterByCustomer(projects, customer);
  const refs = projectRefs(shown);
  // all customers: grouped under the customer's name (from the projects themselves), without a customer last
  const groups =
    customer === ALL_CUSTOMERS && projects.some((p) => p.customer)
      ? groupByCustomer(projects, [...new Map(projects.flatMap((p) => (p.customer ? [[p.customer.slug, p.customer] as const] : []))).values()])
      : [{ customer: null, projects: shown }];
  const card_ = (p: Project) => (
    <article key={p.ref} className={`${card} p-5 flex flex-col gap-3`} data-testid={`project-${p.ref}`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="m-0 font-mono text-[17px] font-semibold">{p.ref}</h2>
          <p className="m-0 mt-1 text-[13px] text-ink-2">
            {p.latestVersion ? <>{t('latestManifest')} <strong className="font-mono text-ink">v{p.latestVersion}</strong></> : t('noManifestYet')}
          </p>
        </div>
        <Badge tone={p.latestVersion ? 'added' : 'neutral'}>{t('versionsCount', { n: p.versions })}</Badge>
      </div>
      {/* the client text only when there are clients (as the menu picker); Manage ▾ always – Move… only with a target: another client, or none */}
      {(manage || p.customer || customers.length > 0) && (
        <div className="flex items-center justify-between gap-2 text-[13px] text-ink-2">
          <span className="min-w-0 truncate">{(p.customer || customers.length > 0) && (p.customer ? t('projectCustomer', { name: p.customer.name }) : t('noCustomer'))}</span>
          {manage && panel?.ref !== p.ref && (
            <Menu
              label={t('manage')}
              className={`${btn.secondary} shrink-0 min-h-9 px-3 text-[13px]`}
              items={[
                ...(p.customer || customers.length > 0 ? [{ key: 'move', label: t('moveProject'), onPick: () => setPanel({ ref: p.ref, kind: 'move' }) }] : []),
                { key: 'rename', label: t('renameProject'), onPick: () => setPanel({ ref: p.ref, kind: 'rename' }) },
                { key: 'delete', label: t('deleteProject'), danger: true, onPick: () => setPanel({ ref: p.ref, kind: 'delete' }) },
              ]}
            />
          )}
        </div>
      )}
      {panel?.ref === p.ref && panel.kind === 'move' && <MoveProject s={s} project={p} customers={customers} onCancel={() => setPanel(null)} onDone={() => { setPanel(null); changed(); }} />}
      {panel?.ref === p.ref && panel.kind === 'rename' && <RenameProject s={s} project={p} onCancel={() => setPanel(null)} onDone={() => { setPanel(null); changed(); }} />}
      {panel?.ref === p.ref && panel.kind === 'delete' && <DeleteProject s={s} project={p} onCancel={() => setPanel(null)} onDone={() => { setPanel(null); changed(); }} />}
      <p className="m-0 text-[13px] text-ink-2 border-t border-line-2 pt-3">
        {p.lastPublishedAt ? t('lastPublish', { when: ago(p.lastPublishedAt, lang) }) : t('publishHint')}
      </p>
      {p.versions > 1 && (
        <button type="button" className="min-h-10 rounded-[10px] border-0 bg-renamed-bg text-renamed text-sm font-semibold cursor-pointer" onClick={() => go(`/diff?project=${encodeURIComponent(p.ref)}`)}>
          {t('openReleaseDiff')}
        </button>
      )}
    </article>
  );
  return (
    <>
      <PageHeader crumb={t('projectsCount', { n: shown.length })} title={t('navOverview')}>
        {manage && (
          <Menu
            label={<>+ {t('create')}</>}
            items={(['project', 'customer'] as const).map((what) => ({ key: what, label: t(what), onPick: () => setCreating(what) }))}
          />
        )}
      </PageHeader>
      {creating === 'project' && <NewProject s={s} customers={customers} initial={one ?? ''} onDone={() => { setCreating(null); changed(); }} />}
      {creating === 'customer' && <NewCustomer s={s} customers={customers} onCancel={() => setCreating(null)} onDone={() => { setCreating(null); changed(); }} />}
      {!projects.length && <Message title={t('noProjects')} text={t('noProjectsText')} action={manage ? undefined : <AskAdmin s={s} who="maintainer" />} />}
      {projects.length > 0 && !shown.length && <NoProjects t={t} any />}
      {groups.map((g) => (
        <section key={g.customer?.slug ?? NO_CUSTOMER} className="flex flex-col gap-3" aria-label={groups.length > 1 ? (g.customer?.name ?? t('noCustomer')) : undefined}>
          {groups.length > 1 && <h2 className="m-0 text-xs font-semibold tracking-[0.08em] uppercase text-ink-2">{g.customer?.name ?? t('noCustomer')}</h2>}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-4">{g.projects.map(card_)}</div>
        </section>
      ))}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(320px,100%),1fr))] gap-4 items-start">
        {can(me, 'audit:read') && (
          <Panel title={t('recentActivity')} actions={<button type="button" className={btn.link} onClick={() => go('/audit')}>{t('fullAudit')}</button>}>
            {!events.length && <p className="m-0 px-5 pb-5 text-sm text-ink-2">{t('noActivity')}</p>}
            {events.map((e) => (
              <div key={e.id} className="flex justify-between gap-3 px-5 py-3.5 border-t border-line-2 text-sm">
                <span>{auditTitle(e, t, customers)}</span>
                <span className="text-xs text-ink-2 whitespace-nowrap">{ago(e.occurredAt, lang)} · {e.actorLabel ?? t(`actor_${e.actorType}` as never)}</span>
              </div>
            ))}
          </Panel>
        )}
        <div className="flex flex-col gap-4">
          {can(me, 'tokens:manage') && (
            <Panel title={t('expiringTokens')}>
              <div className="px-5 pb-5 flex flex-col gap-2">
                {!expiring.length && <span className="text-sm text-ink-2">{t('noExpiring')}</span>}
                {expiring.filter((x) => customer === ALL_CUSTOMERS || !x.project || inProjects(refs, x.project)).map((x) => (
                  <div key={x.id} className="flex justify-between text-sm">
                    <span className="font-mono">{x.name}</span>
                    <Badge tone="removed">{ago(x.expiresAt, lang)}</Badge>
                  </div>
                ))}
                <button type="button" className={`${btn.link} self-start mt-1`} onClick={() => go('/tokens')}>{t('manageTokens')}</button>
              </div>
            </Panel>
          )}
          {/* also with no client yet: says how to make one (Create ▾ → Client), then Move… */}
          {manage && <Customers s={s} customers={customers} onChanged={changed} />}
          <div className="bg-navy rounded-2xl p-5 flex flex-col gap-3 text-white">
            <span className="text-xs font-semibold tracking-[0.08em] uppercase text-[#A5B4FC]">{t('quickStart')}</span>
            <span className="text-[15px]">{t('quickStartText')}</span>
            <pre className="m-0 font-mono text-[13px] bg-navy-2 border border-navy-line rounded-[10px] p-3.5 text-[#E6EAF0] whitespace-pre-wrap">{`envguard login --registry ${location.origin}\nenvguard init\nenvguard export --version 1.0.0 --publish\nenvguard check --profile local`}</pre>
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * A button with a drop-down menu (Create ▾ in the header, Manage ▾ on a project card): focus lands on the first item,
 * arrows move, Esc closes and gives the focus back to the button, a click outside closes.
 */
function Menu({ label, items, className = btn.secondary }: { label: ReactNode; items: { key: string; label: string; danger?: boolean; onPick: () => void }[]; className?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const triggerId = useId();
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    const outside = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const keys = (e: KeyboardEvent) => {
    const all = [...(box.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      setOpen(false);
      trigger.current?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      all[(at + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
    }
  };
  return (
    <div ref={box} className="relative" onKeyDown={open ? keys : undefined}>
      <button ref={trigger} id={triggerId} type="button" className={className} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen((x) => !x)}>
        {label}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {open && (
        <div id={menuId} role="menu" aria-labelledby={triggerId} className="absolute right-0 top-full mt-1.5 z-70 min-w-44 flex flex-col py-1 bg-white border border-line rounded-xl shadow-[0_12px_32px_rgba(11,18,32,0.14)]">
          {items.map((it) => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              className={`min-h-10 px-4 text-left border-0 bg-transparent text-sm font-medium ${it.danger ? 'text-removed' : 'text-ink'} cursor-pointer hover:bg-[#F9FAFB] focus-visible:bg-[#F2F4F7] focus-visible:outline-none`}
              onClick={() => {
                setOpen(false);
                it.onPick();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function NewCustomer({ s, customers, onCancel, onDone }: { s: Screen; customers: Customer[]; onCancel: () => void; onDone: () => void }) {
  const { t } = s;
  const [name, setName] = useState('');
  const [error, setError] = useState<Error | null>(null);
  return (
    <Panel title={t('newCustomer')}>
      <form
        className="px-5 pb-5 flex flex-wrap items-center gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          // as in the new-project form: short name from the name, an existing client of the same name is reused
          ensureCustomer(s, name, customers).then(onDone, (err: Error) => setError(err));
        }}
      >
        <input className={`${input} flex-1 min-w-48`} aria-label={t('newCustomer')} placeholder="ACME s.r.o." autoFocus required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className={btn.primary}>{t('create')}</button>
        <button type="button" className={btn.secondary} onClick={onCancel}>{t('cancel')}</button>
        <div className="basis-full"><ErrorText error={error} /></div>
      </form>
    </Panel>
  );
}

function NewProject({ s, customers, initial, onDone }: { s: Screen; customers: Customer[]; initial: string; onDone: () => void }) {
  const { t } = s;
  /** typed by hand; '' = follow the name */
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const shownSlug = slug || customerSlug(name);
  const [customer, setCustomer] = useState(initial);
  const [error, setError] = useState<Error | null>(null);
  /** the fixed `client/` before the slug – the picked client, or the slug a typed new one gets */
  const prefix = customer ? `${customers.find((c) => c.slug === customer)?.slug ?? customerSlug(customer)}/` : '';
  const hintId = useId();
  return (
    <Panel title={t('newProject')} subtitle={t('newProjectText')}>
      <form
        className="px-5 pb-5 grid grid-cols-[1fr_1fr_1fr_auto] max-[900px]:grid-cols-1 gap-3 items-end"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          // a typed new customer is created first (then kept, even if the project fails – the retry uses it)
          ensureCustomer(s, customer, customers)
            .then((c) => s.run(() => api.post('/api/v1/projects', { slug: shownSlug, ...(name ? { name } : {}), ...(c ? { customer: c } : {}) })))
            .then(onDone, (err: Error) => setError(err));
        }}
      >
        <Field label={t('projectName')}>
          <input className={input} autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Shop backend" />
        </Field>
        <Field label={t('projectSlug')}>
          {/* = SLUG in packages/server/src/routes/manage.ts; made from the name until typed by hand */}
          <span className="flex items-stretch rounded-[10px] border border-[#D0D5DD] bg-white overflow-hidden focus-within:outline-2 focus-within:outline-accent">
            {prefix && <span data-testid="slug-prefix" className="flex items-center px-2.5 bg-[#F6F7F9] text-ink-2 font-mono text-sm font-medium border-r border-[#D0D5DD]">{prefix}</span>}
            <input className={`${input} font-mono min-w-0 flex-1 !border-0 !rounded-none focus:!outline-0`} required pattern="[a-z0-9][a-z0-9._\-]*" maxLength={100} title={t('projectSlugHint')} aria-describedby={hintId} value={shownSlug} onChange={(e) => setSlug(e.target.value)} placeholder="shop-backend" />
          </span>
        </Field>
        <Field label={t('customer')}>
          <Select label={t('customer')} className={input} creatable value={customer} onChange={setCustomer} options={customerOptions(t, customers)} placeholder={t('noCustomer')} />
        </Field>
        <button type="submit" className={btn.primary}>{t('create')}</button>
        {/* below the row, not as a Field hint: the inputs and the button stay aligned */}
        <span id={hintId} className="col-span-full -mt-1 text-xs text-ink-2">{t('projectSlugHint')}</span>
        <div className="col-span-full"><ErrorText error={error} /></div>
      </form>
    </Panel>
  );
}

/**
 * Moving a project to another client (project:create): pick the target (an existing client or none – clients are made
 * in the new-project form), read what changes (server preview, counts only), then confirm – the server asks for 2FA.
 */
function MoveProject({ s, project, customers, onCancel, onDone }: { s: Screen; project: Project; customers: Customer[]; onCancel: () => void; onDone: () => void }) {
  const { t } = s;
  /** '' = nothing picked yet; NO_CUSTOMER = out of its client */
  const [to, setTo] = useState('');
  const [impact, setImpact] = useState<MoveImpact | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const target = to === NO_CUSTOMER ? '' : to;
  const options = [
    ...(project.customer ? [{ value: NO_CUSTOMER, label: t('noCustomer') }] : []),
    ...customerOptions(t, customers).filter((o) => o.value && o.value !== project.customer?.slug),
  ];
  const path = `/api/v1/projects/${encodeURIComponent(project.ref)}`;
  useEffect(() => {
    setImpact(null);
    setError(null);
    if (!to) return;
    let live = true; // the answer for a previous pick must not show for this one
    api.get<MoveImpact>(`${path}/move-preview?customer=${encodeURIComponent(target)}`).then((r) => live && setImpact(r), (e: Error) => live && setError(e));
    return () => {
      live = false;
    };
  }, [to, path, target]);
  const confirm = () => {
    setError(null);
    s.run(() => api.patch(path, { customer: target || null })).then(onDone, (e: Error) => setError(e));
  };
  return (
    <div role="group" aria-label={t('moveProjectTitle', { slug: project.ref })} className="flex flex-col gap-2.5 bg-changed-bg border border-[#FEDF89] rounded-[10px] p-3 text-sm text-ink">
      <strong className="font-semibold">{t('moveProjectTitle', { slug: project.ref })}</strong>
      <Select label={t('moveTarget')} value={to} onChange={setTo} options={options} placeholder={t('moveTargetPick')} className="min-h-10 px-3 rounded-lg border border-[#D0D5DD] bg-white text-sm text-ink" />
      {to && !error && <span aria-live="polite" className="font-semibold text-changed">{impact ? t('moveImpact', { gain: impact.gain, lose: impact.lose, tokens: impact.tokens }) : t('moveImpactLoading')}</span>}
      {impact && <span className="text-[13px] text-ink">{t(moveNewNameKey(project), { ref: impact.newRef, old: project.ref })}</span>}
      <span className="text-[13px] text-ink-2">{t('moveImpactText')}</span>
      <div className="flex justify-end gap-2">
        {/* focus lands on the safe choice */}
        <button type="button" className={btn.secondary} autoFocus onClick={onCancel}>{t('cancel')}</button>
        <button type="button" className={btn.dangerFill} disabled={!impact} onClick={confirm}>{t('moveConfirm')}</button>
      </div>
      <ErrorText error={error} />
    </div>
  );
}

/**
 * Renaming a project in place (project:create): the client stays, only the slug changes. The server preview (300 ms after
 * typing stops) gives the new full name, or why it is taken, and where the old bare name would then lead; then 2FA.
 */
function RenameProject({ s, project, onCancel, onDone }: { s: Screen; project: Project; onCancel: () => void; onDone: () => void }) {
  const { t } = s;
  const [slug, setSlug] = useState(project.slug);
  const [preview, setPreview] = useState<MoveImpact | null>(null);
  /** the preview's error (a taken or invalid name) gates Rename; a failed submit (cancelled 2FA too) does not – a retry stays possible */
  const [error, setError] = useState<Error | null>(null);
  const [submitError, setSubmitError] = useState<Error | null>(null);
  /** a request in flight: a double-click sends one */
  const [busy, setBusy] = useState(false);
  const path = `/api/v1/projects/${encodeURIComponent(project.ref)}`;
  const changedSlug = slug !== project.slug;
  useEffect(() => {
    setPreview(null);
    setError(null);
    setSubmitError(null);
    if (!changedSlug) return;
    let live = true; // the answer for a previous name must not show for this one
    const wait = setTimeout(() => api.get<MoveImpact>(`${path}/move-preview?slug=${encodeURIComponent(slug)}`).then((r) => live && setPreview(r), (e: Error) => live && setError(e)), 300);
    return () => {
      live = false;
      clearTimeout(wait);
    };
  }, [slug, changedSlug, path]);
  // the preview of exactly this name (not of one typed before)
  const ready = changedSlug && !error && preview?.newRef === renameRef(project, slug);
  const label = t('renameProjectTitle', { ref: project.ref });
  return (
    <form
      aria-label={label}
      className="flex flex-col gap-2.5 bg-changed-bg border border-[#FEDF89] rounded-[10px] p-3 text-sm text-ink"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || busy) return;
        setSubmitError(null);
        setBusy(true);
        s.run(() => api.patch<{ ref: string }>(path, { slug })).then((r) => {
          try {
            const next = rememberedAfterRename(localStorage.getItem(PROJECT_KEY), project.ref, r.ref);
            if (next) localStorage.setItem(PROJECT_KEY, next);
          } catch {
            // no storage (private mode): nothing remembered to follow
          }
          onDone();
        }, (err: Error) => setSubmitError(err)).finally(() => setBusy(false));
      }}
    >
      <strong className="font-semibold">{label}</strong>
      <Field label={t('renameNewName')}>
        {/* as the new-project form: the client is a fixed prefix, only the slug is typed */}
        <span className="flex items-stretch rounded-[10px] border border-[#D0D5DD] bg-white overflow-hidden focus-within:outline-2 focus-within:outline-accent">
          {project.customer && <span className="flex items-center px-2.5 bg-[#F6F7F9] text-ink-2 font-mono text-sm font-medium border-r border-[#D0D5DD]">{project.customer.slug}/</span>}
          <input className={`${input} font-mono min-w-0 flex-1 !border-0 !rounded-none focus:!outline-0`} required maxLength={100} spellCheck={false} autoComplete="off" value={slug} onChange={(e) => setSlug(e.target.value)} />
        </span>
      </Field>
      {changedSlug && !error && !preview && <span aria-live="polite" className="font-semibold text-changed">{t('moveImpactLoading')}</span>}
      {ready && <span className="text-[13px] text-ink">{t('renameNewNameText', { ref: preview.newRef, old: project.ref })}</span>}
      <span className="text-[13px] text-ink-2">{t('renameKeeps')}</span>
      {ready && preview.oldNameGoesTo && <span className="font-semibold text-changed">⚠ {t('oldNameGoesTo', { old: project.ref, ref: preview.oldNameGoesTo })}</span>}
      <div className="flex justify-end gap-2">
        {/* focus lands on the safe choice */}
        <button type="button" className={btn.secondary} autoFocus onClick={onCancel}>{t('cancel')}</button>
        <button type="submit" className={btn.dangerFill} disabled={!ready || busy}>{t('renameConfirm')}</button>
      </div>
      <ErrorText error={error ?? submitError} />
    </form>
  );
}

/**
 * Deleting a project for good (project:create): what goes with it (server preview, counts only), and only the exact full
 * name typed confirms (no trimming, no case folding); then 2FA. The audit log stays.
 */
function DeleteProject({ s, project, onCancel, onDone }: { s: Screen; project: Project; onCancel: () => void; onDone: () => void }) {
  const { t } = s;
  const [preview, setPreview] = useState<DeletePreview | null>(null);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<Error | null>(null);
  /** a request in flight: a double-click sends one */
  const [busy, setBusy] = useState(false);
  const path = `/api/v1/projects/${encodeURIComponent(project.ref)}`;
  const typeId = useId();
  useEffect(() => {
    let live = true;
    api.get<DeletePreview>(`${path}/delete-preview`).then((r) => live && setPreview(r), (e: Error) => live && setError(e));
    return () => {
      live = false;
    };
  }, [path]);
  const ready = !!preview && deleteConfirmed(typed, project.ref);
  const label = t('deleteProjectTitle', { ref: project.ref });
  return (
    <form
      aria-label={label}
      className="flex flex-col gap-2.5 bg-removed-bg border border-removed rounded-[10px] p-3 text-sm text-ink"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || busy) return;
        setError(null);
        setBusy(true);
        s.run(() => api.call('DELETE', path, { confirm: typed })).then(() => {
          // a remembered deleted project is dropped: its bare name could now lead to another project (chooseProject)
          try {
            if (localStorage.getItem(PROJECT_KEY) === project.ref) localStorage.removeItem(PROJECT_KEY);
          } catch {
            // no storage: nothing remembered
          }
          onDone();
        }, (err: Error) => setError(err)).finally(() => setBusy(false));
      }}
    >
      <strong className="font-semibold text-removed">{label}</strong>
      {preview ? <span className="font-semibold text-removed">{deleteImpactLine(preview, t)}</span> : !error && <span aria-live="polite" className="text-ink-2">{t('moveImpactLoading')}</span>}
      {!!preview?.vaultValues && <span className="font-semibold text-removed">⚠ {t('deleteVaultWarning')}</span>}
      <span className="text-[13px] text-ink">{t('deleteText')}</span>
      {preview?.oldNameGoesTo && <span className="font-semibold text-changed">⚠ {t('oldNameGoesTo', { old: project.ref, ref: preview.oldNameGoesTo })}</span>}
      <label htmlFor={typeId} className="text-[13px] font-semibold text-ink">{t('deleteTypeName', { ref: project.ref })}</label>
      <input id={typeId} className={`${input} font-mono`} autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
      <div className="flex justify-end gap-2">
        {/* focus lands on the safe choice */}
        <button type="button" className={btn.secondary} autoFocus onClick={onCancel}>{t('cancel')}</button>
        <button type="submit" className={btn.dangerFill} disabled={!ready || busy}>{t('deleteConfirm')}</button>
      </div>
      <ErrorText error={error} />
    </form>
  );
}

/** Customers on the Overview (project:create): rename, delete an empty one – no screen of their own; added via Create ▾. */
function Customers({ s, customers, onChanged }: { s: Screen; customers: Customer[]; onChanged: () => void }) {
  const { t } = s;
  const [edit, setEdit] = useState<{ slug: string; name: string } | null>(null);
  /** the client whose deletion waits for a confirmation (the server also removes the access granted for it) */
  const [removing, setRemoving] = useState<Customer | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const done = () => {
    setEdit(null);
    setRemoving(null);
    onChanged();
  };
  const remove = (c: Customer) => {
    setError(null);
    if (c.projects > 0) return setError(new Error(t('customerNotEmpty')));
    setEdit(null);
    setRemoving(c);
  };
  const confirmRemove = (c: Customer) => s.run(() => api.del(`/api/v1/customers/${encodeURIComponent(c.slug)}`)).then(done, (err: Error) => setError(err));
  return (
    <Panel title={t('customersTitle')}>
      <div className="px-5 pb-5 flex flex-col gap-3">
        {!customers.length && <p className="m-0 text-sm text-ink-2">{t('noCustomersYet')}</p>}
        {[...customers].sort((a, b) => a.name.localeCompare(b.name)).map((c) =>
          edit?.slug === c.slug ? (
            <form
              key={c.slug}
              className="flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                setError(null);
                s.run(() => api.patch(`/api/v1/customers/${encodeURIComponent(c.slug)}`, { name: edit.name.trim() })).then(done, (err: Error) => setError(err));
              }}
            >
              <input className={`${input} flex-1 min-w-40`} aria-label={t('customer')} autoFocus required value={edit.name} onChange={(e) => setEdit({ slug: c.slug, name: e.target.value })} />
              <button type="submit" className={btn.link}>{t('save')}</button>
              <button type="button" className={btn.link} onClick={() => setEdit(null)}>{t('cancel')}</button>
            </form>
          ) : (
            <div key={c.slug} className="flex items-center justify-between gap-3 text-sm">
              <span className="flex flex-col min-w-0">
                <span className="font-semibold truncate">{c.name}</span>
                <span className="text-xs text-ink-2"><span className="font-mono">{c.slug}</span> · {t('projectsCount', { n: c.projects })}</span>
              </span>
              <span className="flex gap-3 shrink-0">
                <button type="button" className={btn.link} onClick={() => { setError(null); setRemoving(null); setEdit({ slug: c.slug, name: c.name }); }}>{t('edit')}</button>
                <button type="button" className={btn.danger} onClick={() => remove(c)}>{t('remove')}</button>
              </span>
            </div>
          ),
        )}
        {removing && (
          <div role="group" aria-label={t('remove')} className="flex flex-col gap-2.5 bg-removed-bg border border-[#FECDCA] rounded-[10px] p-3 text-sm text-removed">
            <span>{t('customerDeleteConfirm', { name: removing.name })}</span>
            <div className="flex justify-end gap-2">
              {/* focus lands on the safe choice */}
              <button type="button" className={btn.secondary} autoFocus onClick={() => setRemoving(null)}>{t('cancel')}</button>
              <button type="button" className={btn.secondary} onClick={() => void confirmRemove(removing)}>{t('remove')}</button>
            </div>
          </div>
        )}
        <ErrorText error={error} />
      </div>
    </Panel>
  );
}
