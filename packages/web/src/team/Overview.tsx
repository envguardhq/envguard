/** Prehľad (docs/design/screenshots/Projects.png): projects, recent activity, expiring tokens, quick start. */
import { useEffect, useId, useState } from 'react';
import { Badge, card, Message, PageHeader, Loader } from '../ui.js';
import { ago, api, can } from './api.js';
import { auditTitle, type AuditEvent } from './Audit.js';
import type { Screen } from './TeamApp.js';
import { AskAdmin, ErrorText, Field, Panel, btn, input } from './ui.js';

interface Project {
  slug: string;
  name: string;
  versions: number;
  latestVersion: string | null;
  lastPublishedAt: string | null;
}
interface TokenRow {
  id: string;
  name: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export function Overview({ s }: { s: Screen }) {
  const { t, me, lang, go } = s;
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [expiring, setExpiring] = useState<TokenRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    api.get<{ projects: Project[] }>('/api/v1/projects').then((r) => setProjects(r.projects), (e: Error) => setError(e.message));
    if (can(me, 'audit:read')) api.get<{ events: AuditEvent[] }>('/api/v1/audit?limit=6').then((r) => setEvents(r.events), () => {});
    if (can(me, 'tokens:manage')) {
      api.get<{ tokens: TokenRow[] }>('/api/v1/tokens').then((r) => {
        const soon = Date.now() + 30 * 86_400_000;
        setExpiring(r.tokens.filter((x) => !x.revokedAt && x.expiresAt && new Date(x.expiresAt).getTime() < soon).sort((a, b) => (a.expiresAt ?? '').localeCompare(b.expiresAt ?? '')));
      }, () => {});
    }
  }, [me, reload]);

  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (!projects) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  return (
    <>
      <PageHeader crumb={t('projectsCount', { n: projects.length })} title={t('navOverview')}>
        {can(me, 'project:create') && (
          <button type="button" className={btn.secondary} onClick={() => setCreating((x) => !x)}>
            + {t('newProject')}
          </button>
        )}
      </PageHeader>
      {creating && <NewProject s={s} onDone={() => { setCreating(false); setReload((x) => x + 1); }} />}
      {!projects.length && <Message title={t('noProjects')} text={t('noProjectsText')} action={can(me, 'project:create') ? undefined : <AskAdmin s={s} who="maintainer" />} />}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
        {projects.map((p) => (
          <article key={p.slug} className={`${card} p-5 flex flex-col gap-3`} data-testid={`project-${p.slug}`}>
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="m-0 font-mono text-[17px] font-semibold">{p.slug}</h2>
                <p className="m-0 mt-1 text-[13px] text-ink-2">
                  {p.latestVersion ? <>{t('latestManifest')} <strong className="font-mono text-ink">v{p.latestVersion}</strong></> : t('noManifestYet')}
                </p>
              </div>
              <Badge tone={p.latestVersion ? 'added' : 'neutral'}>{t('versionsCount', { n: p.versions })}</Badge>
            </div>
            <p className="m-0 text-[13px] text-ink-2 border-t border-line-2 pt-3">
              {p.lastPublishedAt ? t('lastPublish', { when: ago(p.lastPublishedAt, lang) }) : t('publishHint')}
            </p>
            {p.versions > 1 && (
              <button type="button" className="min-h-10 rounded-[10px] border-0 bg-renamed-bg text-renamed text-sm font-semibold cursor-pointer" onClick={() => go(`/diff?project=${encodeURIComponent(p.slug)}`)}>
                {t('openReleaseDiff')}
              </button>
            )}
          </article>
        ))}
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(320px,1fr))] gap-4 items-start">
        {can(me, 'audit:read') && (
          <Panel title={t('recentActivity')} actions={<button type="button" className={btn.link} onClick={() => go('/audit')}>{t('fullAudit')}</button>}>
            {!events.length && <p className="m-0 px-5 pb-5 text-sm text-ink-2">{t('noActivity')}</p>}
            {events.map((e) => (
              <div key={e.id} className="flex justify-between gap-3 px-5 py-3.5 border-t border-line-2 text-sm">
                <span>{auditTitle(e, t)}</span>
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
                {expiring.map((x) => (
                  <div key={x.id} className="flex justify-between text-sm">
                    <span className="font-mono">{x.name}</span>
                    <Badge tone="removed">{ago(x.expiresAt, lang)}</Badge>
                  </div>
                ))}
                <button type="button" className={`${btn.link} self-start mt-1`} onClick={() => go('/tokens')}>{t('manageTokens')}</button>
              </div>
            </Panel>
          )}
          <div className="bg-navy rounded-[16px] p-5 flex flex-col gap-3 text-white">
            <span className="text-xs font-semibold tracking-[0.08em] uppercase text-[#A5B4FC]">{t('quickStart')}</span>
            <span className="text-[15px]">{t('quickStartText')}</span>
            <pre className="m-0 font-mono text-[13px] bg-navy-2 border border-navy-line rounded-[10px] p-3.5 text-[#E6EAF0] whitespace-pre-wrap">{`envguard login --registry ${location.origin}\nenvguard init\nenvguard export --version 1.0.0 --publish\nenvguard check --profile local`}</pre>
          </div>
        </div>
      </div>
    </>
  );
}

function NewProject({ s, onDone }: { s: Screen; onDone: () => void }) {
  const { t } = s;
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<Error | null>(null);
  const hintId = useId();
  return (
    <Panel title={t('newProject')} subtitle={t('newProjectText')}>
      <form
        className="px-5 pb-5 grid grid-cols-[1fr_1fr_auto] gap-3 items-end"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          s.run(() => api.post('/api/v1/projects', { slug, ...(name ? { name } : {}) })).then(onDone, (err: Error) => setError(err));
        }}
      >
        <Field label={t('projectSlug')}>
          {/* = SLUG in packages/server/src/routes/manage.ts */}
          <input className={`${input} font-mono`} required pattern="[a-z0-9][a-z0-9._\-]*" maxLength={100} title={t('projectSlugHint')} aria-describedby={hintId} value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="shop-backend" />
        </Field>
        <Field label={t('projectName')}>
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <button type="submit" className={btn.primary}>{t('create')}</button>
        {/* below the row, not as a Field hint: the inputs and the button stay aligned */}
        <span id={hintId} className="col-span-3 -mt-1 text-xs text-ink-2">{t('projectSlugHint')}</span>
        <div className="col-span-3"><ErrorText error={error} /></div>
      </form>
    </Panel>
  );
}
