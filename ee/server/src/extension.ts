/** The Enterprise extension of the core server: licence → edition (docs/ANALYSIS.md → Licencia). */
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fail, type EditionInfo, type KeyWrapper, type LicenseInfo, type ServerExtension } from '@envguardhq/server';
import { approvalRoutes, interceptApproval } from './approvals.js';
import { auditExportJob, auditExportRoutes } from './audit-export.js';
import { DEVICE_PUBLIC, DEVICE_SIGN_IN, deviceRoutes } from './device.js';
import { grantRoutes, previewMove, revokeAfterMove } from './grants.js';
import { scimRoutes } from './scim.js';
import { SSO_PUBLIC, SSO_SIGN_IN, ssoRoutes } from './sso.js';
import { licenseInfo } from './license.js';

export interface LicenseSource {
  /** Shown to admins: where to put the licence. */
  describe: string;
  /** The licence text, or null when there is none. Throws when it exists but cannot be read. */
  read(): string | null;
  /** Saves a new licence (System in the web). Absent: the licence comes from ENVGUARD_LICENSE and is changed there. */
  write?(text: string): void;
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
    write(text) {
      // temp file + fsync + rename (docs/ANALYSIS.md → Licencia); a reader never sees half a key
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        writeFileSync(fd, `${text}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        renameSync(tmp, file);
      } catch (e) {
        rmSync(tmp, { force: true });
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
export function enterprise(source: LicenseSource, trustedKeys: readonly string[], kms: KeyWrapper | null = null): ServerExtension {
  let cached: { at: number; info: LicenseInfo } | null = null;
  const ext: ServerExtension = {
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
      /**
       * An admin pastes the key under System. Not gated by the licence: a Community server must be able to activate,
       * and an expired one to renew. Only a valid key (or one in grace) is saved – a typo never replaces a working one.
       */
      app.put('/api/v1/license', async (c) => {
        const u = ctx.user(c, 'system:manage');
        ctx.requireReauth(c);
        if (!source.write) throw fail(409, 'The licence comes from ENVGUARD_LICENSE – change it there', { code: 'license_from_env' });
        const b = (await c.req.json().catch(() => undefined)) as { license?: unknown } | undefined;
        const text = typeof b?.license === 'string' ? b.license.trim() : '';
        const info: LicenseInfo = text && text.length <= 8192 ? licenseInfo(text, trustedKeys, ctx.now()) : { state: 'invalid', problem: 'malformed' };
        if (info.state !== 'valid' && info.state !== 'grace') {
          const problem = info.problem ?? info.state;
          throw fail(400, `Licence not accepted: ${problem}`, { code: 'license_rejected', problem });
        }
        try {
          source.write(text);
        } catch (e) {
          throw fail(409, `Cannot write ${source.describe} (${(e as NodeJS.ErrnoException).code ?? 'error'}) – save the licence there by hand`, { code: 'license_unwritable', source: source.describe });
        }
        cached = null;
        await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'license.set', key: info.id ?? null, toVersion: info.expiresAt ?? null });
        return c.json({ license: ext.edition(ctx.now()).license });
      });
    },
    /** Unlocking never depends on the licence; turning KMS on does (the core checks that). Built once, never per call. */
    keyWrapper: () => kms,
    background: auditExportJob,
    intercept: interceptApproval,
    projectAccessChanged: revokeAfterMove,
    previewProjectMove: previewMove,
    publicPath: new RegExp(`${SSO_PUBLIC.source}|${DEVICE_PUBLIC.source}`),
    signInPath: new RegExp(`${SSO_SIGN_IN.source}|${DEVICE_SIGN_IN.source}`),
  };
  return ext;
}
