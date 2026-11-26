/** System (docs/design/static/sk/System.html): server and database, login policy, licence (Community). */
import { useEffect, useState, type ReactNode } from 'react';
import { Badge, Message, PageHeader } from '../ui.js';
import { api } from './api.js';
import type { Screen } from './TeamApp.js';
import { Panel } from './ui.js';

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
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.get<SystemInfo>('/api/v1/system').then(setInfo, (e: Error) => setError(e.message));
  }, []);
  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (!info) return <p className="text-ink-2">{t('loading')}</p>;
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
