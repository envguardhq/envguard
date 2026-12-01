import type { Key } from '../i18n.js';
import { can, canIn, type Me } from './api.js';

/** byClient: the client picker in the menu filters this page (it sits in the framed group above "Whole organization"). grantable: an Enterprise grant for a single project / environment is enough to open the page (the server filters). */
export const ROUTES: { id: string; href: string; label: Key; permission?: string; grantable?: boolean; enterprise?: boolean; byClient?: boolean }[] = [
  { id: 'overview', href: '/', label: 'navOverview', byClient: true },
  { id: 'schema', href: '/schema', label: 'navSchema', permission: 'manifest:read', grantable: true, byClient: true },
  { id: 'diff', href: '/diff', label: 'navReleaseDiff', byClient: true },
  { id: 'inspector', href: '/inspector', label: 'navInspector', permission: 'env:read', grantable: true, byClient: true },
  { id: 'vault', href: '/vault', label: 'navVault', permission: 'vault:read', grantable: true, byClient: true },
  { id: 'approvals', href: '/approvals', label: 'navApprovals', enterprise: true, byClient: true },
  { id: 'audit', href: '/audit', label: 'navAudit', permission: 'audit:read', byClient: true },
  { id: 'tokens', href: '/tokens', label: 'navTokens', permission: 'tokens:manage', grantable: true, byClient: true },
  { id: 'users', href: '/users', label: 'navUsers', permission: 'users:manage' },
  { id: 'send', href: '/send', label: 'sendNav', permission: 'send' },
  { id: 'system', href: '/system', label: 'navSystem', permission: 'system:manage' },
];

export const allowed = (me: Me, permission: string) => (ROUTES.find((r) => r.permission === permission)?.grantable ? canIn(me, permission) : can(me, permission));

export const navRoutes = (me: Me, edition: 'community' | 'enterprise') =>
  ROUTES.filter((r) => (!r.permission || allowed(me, r.permission)) && (!r.enterprise || edition === 'enterprise'));

/** Ids of the pages the client picker filters: only there the picker value goes into the URL. */
export const BY_CLIENT = new Set(ROUTES.filter((r) => r.byClient).map((r) => r.id));
