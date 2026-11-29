/** Licence checks for Enterprise routes (docs/ANALYSIS.md → Licencia). */
import { fail, type AppCtx } from '@envguardhq/server';

/** Enterprise is active (valid, grace or expired licence). Reading Enterprise settings needs only this. */
export function requireEnterprise(ctx: AppCtx) {
  const e = ctx.edition();
  if (e.edition !== 'enterprise') throw fail(403, 'This needs an Enterprise licence', { code: 'enterprise_required' });
  return e;
}

/**
 * Changing Enterprise settings: valid or grace. After the grace period they are read-only – nothing else stops –
 * except changes that only reduce risk (`reducing`: revoke, disable, delete), which stay possible (SEC-33: a leaked
 * SCIM token or a compromised IdP must be shut off even with an expired licence).
 */
export function requireWritable(ctx: AppCtx, reducing = false) {
  const e = requireEnterprise(ctx);
  if (e.license?.state === 'expired' && !reducing) throw fail(403, 'The Enterprise licence has expired – Enterprise settings are read-only', { code: 'license_expired' });
  return e;
}
