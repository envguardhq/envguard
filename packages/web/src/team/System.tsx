/** System (docs/design/static/sk/System.html): server and database, login policy, licence (Community). */
import { useEffect, useState, type ReactNode } from 'react';
import { Badge, Message, PageHeader, Loader } from '../ui.js';
import { codeText } from '../i18n.js';
import { ApiFailure, api, failTitle } from './api.js';
import type { Screen } from './TeamApp.js';
import { Panel, btn, input } from './ui.js';

interface SystemInfo {
  version: string;
  edition: string;
  database: { postgres: string | null; migrations: { name: string; appliedAt: string }[] };
  audit: { retentionDays: number };
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex justify-between gap-4 py-2.5 border-t border-line-2 text-sm">
    <span className="text-ink-2">{label}</span>
    <span className="text-right">{children}</span>
  </div>
);

export function System({ s }: { s: Screen }) {
  const { t } = s;
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    api.get<SystemInfo>('/api/v1/system').then(setInfo, (e: Error) => setError(e));
  }, []);
  if (error) return <Message title={t(failTitle(error))} text={error.message} />;
  if (!info) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  const last = info.database.migrations.at(-1);
  return (
    <>
      <PageHeader crumb={t('navSystem')} title={t('systemTitle')} />
      <div className="grid grid-cols-[repeat(auto-fit,minmax(380px,1fr))] gap-5 items-start">
        <Panel title={<span className="flex items-center gap-2">{t('serverDb')} <Badge tone="added">{t('ok')}</Badge></span>}>
          <div className="px-5 pb-4">
            <Row label={t('serverVersion')}><span className="font-mono">{info.version}</span></Row>
            <Row label={t('database')}>PostgreSQL {info.database.postgres}</Row>
            <Row label={t('dbSchema')}>{t('migrationsN', { n: info.database.migrations.length })}</Row>
            <Row label={t('lastMigration')}><span className="font-mono text-[13px]">{last?.name ?? '—'}</span></Row>
            <Row label={t('auditRetentionLabel')}>{t('daysN', { n: info.audit.retentionDays })}</Row>
          </div>
        </Panel>
        <Panel title={t('loginSessions')}>
          <div className="px-5 pb-4">
            <Row label={t('required2fa')}>✓</Row>
            <Row label={t('idleLogout')}>1 h</Row>
            <Row label={t('maxSession')}>12 h</Row>
            <Row label={t('lockout')}>{t('lockoutValue')}</Row>
            <Row label={t('reauthWindow')}>5 min</Row>
          </div>
        </Panel>
        <VaultCard s={s} />
        <Panel title={<span className="flex items-center gap-2">{t('licence')} <Badge tone="neutral">Community</Badge></span>}>
          <div className="px-5 pb-4">
            <Row label={t('edition')}>Community</Row>
            <Row label={t('enterpriseFeatures')}><span className="text-ink-2">{t('enterpriseLocked')}</span></Row>
          </div>
        </Panel>
      </div>
    </>
  );
}

interface VaultInfo {
  state: 'disabled' | 'locked' | 'ready';
  problem: string | null;
  provider: string;
  encryption: string;
  backupMethod: string | null;
  confirmedAt: string | null;
  lastRecoveryTestAt: string | null;
  projects: { slug: string; enabled: boolean }[];
}

function VaultCard({ s }: { s: Screen }) {
  const { t, lang, go } = s;
  const [v, setV] = useState<VaultInfo | null>(null);
  const [bundle, setBundle] = useState('');
  /** The server's answer, translated by its `code` when shown – so the text follows a language switch. */
  const [msg, setMsg] = useState<{ ok: boolean; data: Record<string, unknown> } | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<VaultInfo>('/api/v1/vault').then(setV, () => {});
  }, [reload]);
  if (!v) return null;
  const fmt = (x: string | null) => (x ? new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(x)) : '—');
  const tone = v.state === 'ready' ? 'added' : v.state === 'locked' ? 'removed' : 'neutral';
  return (
    <Panel title={<span className="flex items-center gap-2">Vault <Badge tone={tone}>{t(`vaultState_${v.state}` as never)}</Badge></span>}>
      <div className="px-5 pb-5 flex flex-col">
        <Row label={t('vaultRootKey')}>{v.provider}</Row>
        <Row label={t('vaultEncryptionLabel')}><span className="font-mono text-[13px]">{v.encryption}</span></Row>
        <Row label={t('vaultBackup')}>{v.backupMethod ? `${t('vsA')} · ${fmt(v.confirmedAt)}` : '—'}</Row>
        <Row label={t('vaultLastTest')}>{fmt(v.lastRecoveryTestAt)}</Row>
        {v.state === 'disabled' && (
          <div className="mt-3 bg-changed-bg border border-[#FEDF89] rounded-[12px] p-4 text-sm text-changed flex flex-col gap-2 items-start">
            <strong>{t('vaultNoBackup')}</strong>
            <button type="button" className={btn.link} onClick={() => go('/vault/setup')}>{t('vaultSetupLink')} →</button>
          </div>
        )}
        {v.state === 'locked' && <p className="m-0 mt-3 text-sm text-removed">{v.problem}</p>}
        {v.state !== 'disabled' && (
          <form
            className="mt-3 flex flex-col gap-2"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              api.post<Record<string, unknown>>('/api/v1/vault/recovery-test', { bundle }).then(
                (r) => {
                  setBundle('');
                  setMsg({ ok: true, data: r });
                  setReload((x) => x + 1);
                },
                (err: Error) => setMsg({ ok: false, data: err instanceof ApiFailure ? err.data : { error: err.message } }),
              );
            }}
          >
            <span className="text-sm font-semibold">{t('vaultTest')}</span>
            <div className="flex gap-2">
              <input className={`${input} font-mono`} type="password" placeholder="EGRK1-…" value={bundle} onChange={(e) => setBundle(e.target.value)} aria-label={t('vaultTest')} />
              <button type="submit" className={btn.secondary}>{t('vaultTestRun')}</button>
            </div>
            {msg && <span role={msg.ok ? 'status' : 'alert'} className={`text-sm ${msg.ok ? 'text-added' : 'text-removed'}`}>{codeText(lang, msg.data, typeof msg.data.error === 'string' ? msg.data.error : msg.ok ? t('code_recovery_key_matches') : t('errorTitle'))}</span>}
          </form>
        )}
        <span className="mt-4 text-sm font-semibold">{t('vaultProjects')}</span>
        {v.projects.map((p) => (
          <Row key={p.slug} label={p.slug}>{p.enabled ? '✓' : '—'}</Row>
        ))}
        <span className="mt-3 text-xs text-ink-2">{t('vaultRotationLater')}</span>
      </div>
    </Panel>
  );
}
