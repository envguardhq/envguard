/** The Enterprise extension of the core server: licence → edition (docs/ANALYSIS.md → Licencia). */
import { readFileSync } from 'node:fs';
import type { EditionInfo, LicenseInfo, ServerExtension } from '@envguardhq/server';
import { approvalRoutes, interceptApproval } from './approvals.js';
import { auditExportJob, auditExportRoutes } from './audit-export.js';
import { DEVICE_PUBLIC, DEVICE_SIGN_IN, deviceRoutes } from './device.js';
import { grantRoutes } from './grants.js';
import { scimRoutes } from './scim.js';
import { SSO_PUBLIC, SSO_SIGN_IN, ssoRoutes } from './sso.js';
import { licenseInfo } from './license.js';

export interface LicenseSource {
  /** Shown to admins: where to put the licence. */
  describe: string;
  /** The licence text, or null when there is none. Throws when it exists but cannot be read. */
  read(): string | null;
}

/** ENVGUARD_LICENSE (the text) wins; otherwise ENVGUARD_LICENSE_FILE or <ENVGUARD_DATA_DIR>/license.key. */
export function licenseSourceFrom(env: Record<string, string | undefined>, cwd: string): LicenseSource {
  if (env.ENVGUARD_LICENSE) {
    const text = env.ENVGUARD_LICENSE;
    return { describe: 'ENVGUARD_LICENSE', read: () => text };
  }
  const file = env.ENVGUARD_LICENSE_FILE ?? `${env.ENVGUARD_DATA_DIR ?? `${cwd}/data`}/license.key`;
  return {
    describe: file,
    read() {
      try {
        return readFileSync(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
  };
}

const RELOAD_MS = 60_000;
const ENTERPRISE = new Set<LicenseInfo['state']>(['valid', 'grace', 'expired']);

/**
 * A missing, unreadable or invalid licence never stops the server: it runs as Community and the admin sees why.
 * The licence is read again at most once a minute, so a renewed file applies without a restart.
 */
export function enterprise(source: LicenseSource, trustedKeys: readonly string[]): ServerExtension {
  let cached: { at: number; info: LicenseInfo } | null = null;
  return {
    edition(now: Date): EditionInfo {
      if (!cached || now.getTime() - cached.at >= RELOAD_MS || now.getTime() < cached.at) {
        let info: LicenseInfo;
        try {
          const text = source.read();
          info = text === null ? { state: 'none' } : licenseInfo(text, trustedKeys, now);
        } catch {
          info = { state: 'invalid', problem: 'unreadable' };
        }
        cached = { at: now.getTime(), info: { ...info, source: source.describe } };
      }
      return { edition: ENTERPRISE.has(cached.info.state) ? 'enterprise' : 'community', license: cached.info };
    },
    routes(app, ctx) {
      grantRoutes(app, ctx);
      ssoRoutes(app, ctx);
      approvalRoutes(app, ctx);
      auditExportRoutes(app, ctx);
      deviceRoutes(app, ctx);
      scimRoutes(app, ctx);
    },
    background: auditExportJob,
    intercept: interceptApproval,
    publicPath: new RegExp(`${SSO_PUBLIC.source}|${DEVICE_PUBLIC.source}`),
    signInPath: new RegExp(`${SSO_SIGN_IN.source}|${DEVICE_SIGN_IN.source}`),
  };
}
