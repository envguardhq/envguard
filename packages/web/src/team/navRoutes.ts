import type { Key } from '../i18n.js';
import { can, canIn, type Me } from './api.js';

/** grantable: an Enterprise grant for a single project / environment is enough to open the page (the server filters). */
export const ROUTES: { id: string; href: string; label: Key; permission?: string; grantable?: boolean; enterprise?: boolean }[] = [
  { id: 'overview', href: '/', label: 'navOverview' },
  { id: 'schema', href: '/schema', label: 'navSchema', permission: 'manifest:read', grantable: true },
  { id: 'diff', href: '/diff', label: 'navReleaseDiff' },
  { id: 'inspector', href: '/inspector', label: 'navInspector', permission: 'env:read', grantable: true },
  { id: 'vault', href: '/vault', label: 'navVault', permission: 'vault:read', grantable: true },
  { id: 'approvals', href: '/approvals', label: 'navApprovals', enterprise: true },
  { id: 'audit', href: '/audit', label: 'navAudit', permission: 'audit:read' },
  { id: 'tokens', href: '/tokens', label: 'navTokens', permission: 'tokens:manage', grantable: true },
  { id: 'users', href: '/users', label: 'navUsers', permission: 'users:manage' },
  { id: 'send', href: '/send', label: 'sendNav', permission: 'send' },
  { id: 'system', href: '/system', label: 'navSystem', permission: 'system:manage' },
];

export const allowed = (me: Me, permission: string) => (ROUTES.find((r) => r.permission === permission)?.grantable ? canIn(me, permission) : can(me, permission));

export const navRoutes = (me: Me, edition: 'community' | 'enterprise') =>
  ROUTES.filter((r) => (!r.permission || allowed(me, r.permission)) && (!r.enterprise || edition === 'enterprise'));
