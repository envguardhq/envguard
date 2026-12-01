/** System (docs/design/screenshots/System.png): server and database, login policy, licence (Community). */
import { useEffect, useState, type ReactNode } from 'react';
import { Badge, Message, PageHeader, Loader } from '../ui.js';
import { codeText } from '../i18n.js';
import { ApiFailure, api, failTitle } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Panel, btn, input } from './ui.js';
import { AuditExportCard } from './AuditExport.js';

interface SystemInfo {
  version: string;
  edition: 'community' | 'enterprise';
  /** null: this build has no Enterprise code. */
  license: LicenseInfo | null;
  users: { active: number };
  database: { postgres: string | null; migrations: { name: string; appliedAt: string }[] };
  audit: { retentionDays: number | null };
}

interface LicenseInfo {
  state: 'none' | 'invalid' | 'valid' | 'grace' | 'expired';
  problem?: string;
  customer?: string;
  expiresAt?: string;
  graceUntil?: string;
  users?: number;
  source?: string;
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
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<SystemInfo>('/api/v1/system').then(setInfo, (e: Error) => setError(e));
  }, [reload]);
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
            <Row label={t('auditRetentionLabel')}>{info.audit.retentionDays === null ? t('auditUnlimited') : t('daysN', { n: info.audit.retentionDays })}</Row>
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
        <LicenseCard s={s} info={info} onSaved={() => setReload((x) => x + 1)} />
        {info.edition === 'enterprise' && <AuditExportCard s={s} />}
      </div>
    </>
  );
}

export interface VaultInfo {
  state: 'disabled' | 'locked' | 'ready';
  problem: string | null;
  /** for backup C: "<provider> KMS · <key>" */
  provider: string;
  encryption: string;
  backupMethod: 'bundle' | 'shamir' | 'kms' | null;
  confirmedAt: string | null;
  lastRecoveryTestAt: string | null;
  /** backup C only (admin) */
  emergencyBundle: boolean | null;
  /** backup C, unlocked (admin): through the KMS or from the key file – then kmsProblem says why not the KMS */
  unlockedFrom: 'kms' | 'file' | null;
  kmsProblem: string | null;
  /** can backup C be set up now (admin; otherwise available false, reason null) */
  kmsSetup: { available: boolean; reason: null | 'enterprise_required' | 'license_expired' | 'kms_not_configured' | 'kms_misconfigured'; describe: string | null };
  projects: { ref: string; enabled: boolean }[];
}

const BACKUP_TITLE = { bundle: 'vsA', shamir: 'vsB', kms: 'vsC' } as const;

const LICENSE_TONE = { none: 'neutral', invalid: 'removed', valid: 'added', grace: 'changed', expired: 'removed' } as const;

function LicenseCard({ s, info, onSaved }: { s: Screen; info: SystemInfo; onSaved: () => void }) {
  const { t, lang } = s;
  const l = info.license;
  const [key, setKey] = useState('');
  const [err, setErr] = useState<Error | null>(null);
  const [open, setOpen] = useState(false);
  const fromEnv = l?.source === 'ENVGUARD_LICENSE';
  const fmt = (x?: string) => (x ? new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(x)) : '—');
  const enterprise = info.edition === 'enterprise';
  const over = l?.users !== undefined && info.users.active > l.users;
  return (
    <Panel title={<span className="flex items-center gap-2">{t('licence')} <Badge tone={l ? LICENSE_TONE[l.state] : 'neutral'}>{l ? t(`licenseState_${l.state}` as never) : 'Community'}</Badge></span>}>
      <div className="px-5 pb-4">
        <Row label={t('edition')}>{enterprise ? 'Enterprise' : 'Community'}</Row>
        {enterprise && l ? (
          <>
            <Row label={t('licenseCustomer')}>{l.customer}</Row>
            <Row label={t('licenseExpires')}>{fmt(l.expiresAt)}</Row>
            <Row label={t('licenseUsers')}><span className={over ? 'text-removed' : ''}>{l.users === undefined ? t('licenseUsersUnlimited', { active: info.users.active }) : t('licenseUsersOf', { active: info.users.active, limit: l.users })}</span></Row>
          </>
        ) : (
          <Row label={t('enterpriseFeatures')}><span className="text-ink-2">{t('enterpriseLocked')}</span></Row>
        )}
        {l?.state === 'grace' && <p className="m-0 mt-3 text-sm text-changed">{t('licenseGraceText', { date: fmt(l.graceUntil) })}</p>}
        {l?.state === 'expired' && <p className="m-0 mt-3 text-sm text-removed">{t('licenseExpiredText')}</p>}
        {over && <p className="m-0 mt-3 text-sm text-removed">{t('licenseOverLimit')}</p>}
        {l?.state === 'invalid' && <p className="m-0 mt-3 text-sm text-removed">{t(`licenseProblem_${l.problem ?? 'malformed'}` as never)}</p>}
        {(l?.state === 'none' || l?.state === 'invalid') && !fromEnv && <p className="m-0 mt-3 text-sm text-ink-2">{t('licenseWhere', { source: l.source ?? '' })}</p>}
        {fromEnv && <p className="m-0 mt-3 text-sm text-ink-2">{t('licenseFromEnv')}</p>}
        {!l && <p className="m-0 mt-3 text-sm text-ink-2">{t('licenseNotInBuild')}</p>}
        {l?.state === 'valid' && !fromEnv && !open && (
          <button type="button" className={`${btn.secondary} mt-4`} onClick={() => setOpen(true)}>{t('licenseReplaceButton')}</button>
        )}
        {l && !fromEnv && (l.state !== 'valid' || open) && (
          <form
            className="mt-4 flex flex-col gap-2"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              setErr(null);
              s.run(() => api.put<{ license: LicenseInfo }>('/api/v1/license', { license: key })).then(
                (r) => {
                  setKey('');
                  setOpen(false);
                  s.setEdition('enterprise');
                  s.notify({ title: t('licenseSaved', { customer: r.license.customer ?? '', date: fmt(r.license.expiresAt) }) });
                  onSaved();
                },
                (x: Error) => setErr(x instanceof ApiFailure && x.data.code === 'license_rejected' ? new Error(t(`licenseProblem_${String(x.data.problem)}` as never)) : x instanceof ApiFailure ? new ApiFailure(x.status, codeText(lang, x.data, x.message), x.data) : x),
              );
            }}
          >
            <label className="text-sm font-semibold" htmlFor="licence-key">{t(enterprise ? 'licenseReplace' : 'licenseEnter')}</label>
            <textarea id="licence-key" className={`${input} font-mono text-[13px] min-h-20 py-2.5 break-all`} placeholder="EGL1.…" value={key} onChange={(e) => setKey(e.target.value)} spellCheck={false} autoCorrect="off" autoCapitalize="off" />
            <button type="submit" className={`${btn.secondary} self-start`} disabled={!key.trim()}>{t('licenseActivate')}</button>
            <ErrorText error={err} />
          </form>
        )}
      </div>
    </Panel>
  );
}

function VaultCard({ s }: { s: Screen }) {
  const { t, lang, go } = s;
  const [v, setV] = useState<VaultInfo | null>(null);
  const [bundle, setBundle] = useState('');
  /** The server's answer, translated by its `code` when shown – so the text follows a language switch. */
  const [msg, setMsg] = useState<Record<string, unknown> | null>(null); // a failed recovery test (success goes to the top)
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<VaultInfo>('/api/v1/vault').then(setV, () => {});
  }, [reload]);
  if (!v) return null;
  const fmt = (x: string | null) => (x ? new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(x)) : '—');
  const tone = v.state === 'ready' ? 'added' : v.state === 'locked' ? 'removed' : 'neutral';
  const kmsOnly = v.backupMethod === 'kms' && v.emergencyBundle === false; // nothing to test a recovery with
  return (
    <Panel title={<span className="flex items-center gap-2">Vault <Badge tone={tone}>{t(`vaultState_${v.state}` as never)}</Badge></span>}>
      <div className="px-5 pb-5 flex flex-col">
        <Row label={t('vaultRootKey')}>{v.provider}</Row>
        <Row label={t('vaultEncryptionLabel')}><span className="font-mono text-[13px]">{v.encryption}</span></Row>
        <Row label={t('vaultBackup')}>{v.backupMethod ? `${t(BACKUP_TITLE[v.backupMethod])} · ${fmt(v.confirmedAt)}` : '—'}</Row>
        <Row label={t('vaultLastTest')}>{kmsOnly ? t('vaultKmsBackup') : fmt(v.lastRecoveryTestAt)}</Row>
        {v.state === 'disabled' && (
          <div className="mt-3 bg-changed-bg border border-[#FEDF89] rounded-xl p-4 text-sm text-changed flex flex-col gap-2 items-start">
            <strong>{t('vaultNoBackup')}</strong>
            <button type="button" className={btn.link} onClick={() => go('/vault/setup')}>{t('vaultSetupLink')} →</button>
          </div>
        )}
        {v.state === 'locked' && <p className="m-0 mt-3 text-sm text-removed">{v.problem}</p>}
        {v.backupMethod === 'kms' && v.unlockedFrom === 'file' && <p className="m-0 mt-3 text-sm text-changed">{v.kmsProblem ? t('vaultFromFile', { problem: v.kmsProblem }) : t('vaultFromFileNoReason')}</p>}
        {v.state !== 'disabled' && !kmsOnly && (
          <form
            className="mt-3 flex flex-col gap-2"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              api.post<Record<string, unknown>>('/api/v1/vault/recovery-test', { bundle }).then(
                (r) => {
                  setBundle('');
                  setMsg(null);
                  s.notify({ title: codeText(lang, r, t('code_recovery_key_matches')) });
                  setReload((x) => x + 1);
                },
                (err: Error) => setMsg(err instanceof ApiFailure ? err.data : { error: err.message }),
              );
            }}
          >
            <span className="text-sm font-semibold">{t('vaultTest')}</span>
            <div className="flex gap-2">
              <input className={`${input} font-mono`} type="password" placeholder="EGRK1-…" value={bundle} onChange={(e) => setBundle(e.target.value)} aria-label={t('vaultTest')} />
              <button type="submit" className={btn.secondary}>{t('vaultTestRun')}</button>
            </div>
            {msg && <span role="alert" className="text-sm text-removed">{codeText(lang, msg, typeof msg.error === 'string' ? msg.error : t('errorTitle'))}</span>}
          </form>
        )}
        <span className="mt-4 text-sm font-semibold">{t('vaultProjects')}</span>
        {v.projects.map((p) => (
          <Row key={p.ref} label={p.ref}>{p.enabled ? '✓' : '—'}</Row>
        ))}
        <span className="mt-3 text-xs text-ink-2">{t('vaultRotationLater')}</span>
      </div>
    </Panel>
  );
}
