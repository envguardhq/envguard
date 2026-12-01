import { describe, expect, it } from 'vitest';
import { BY_CLIENT, navRoutes } from '../src/team/navRoutes.js';
import type { Me } from '../src/team/api.js';
import { navGroups, type NavItem } from '../src/Layout.js';

const me = (permissions: string[], grants: Me['grants'] = []): Me => ({ user: { id: '1', email: 'v@x', name: 'V', role: 'none' }, permissions, csrfToken: '', setupRequired: [], grants });
const ids = (m: Me) => navRoutes(m, 'enterprise').map((r) => r.id);

describe('navRoutes (menu items: global role, or an Enterprise grant on grantable pages)', () => {
  const grantOnly = me([], [{ project: 'api', customer: 'acme', env: null, role: 'viewer', permissions: ['manifest:read', 'env:read'] }]);
  it('role none with a grant sees Schema (it is grantable, the server filters projects)', () => {
    expect(ids(grantOnly)).toContain('schema');
    expect(ids(grantOnly)).toContain('inspector');
  });
  it('role none without a grant does not see Schema', () => expect(ids(me([]))).not.toContain('schema'));
  it('global-only pages stay hidden for a grant-only user', () => {
    expect(ids(grantOnly)).not.toContain('users');
    expect(ids(grantOnly)).not.toContain('audit');
  });
});

describe('BY_CLIENT (pages the client picker filters)', () => {
  it('holds exactly the eight filtered pages, not Users, Send or System', () => {
    expect([...BY_CLIENT].sort()).toEqual(['approvals', 'audit', 'diff', 'inspector', 'overview', 'schema', 'tokens', 'vault']);
    for (const id of ['users', 'send', 'system']) expect(BY_CLIENT.has(id)).toBe(false);
  });
});

describe('navGroups (the menu grouping in Layout)', () => {
  const item = (id: string, byClient = false): NavItem => ({ id, href: `/${id}`, label: id, icon: null, byClient });
  it('a Viewer (no org-level page) gets the client group and no orphan "Whole organization" heading', () => {
    expect(navGroups([item('overview', true), item('schema', true)], true)).toEqual({ client: [item('overview', true), item('schema', true)], org: [] });
  });
  it('org-level pages form their own group next to the client group', () => {
    expect(navGroups([item('overview', true), item('users')], true)).toEqual({ client: [item('overview', true)], org: [item('users')] });
  });
  it('without the picker (or with no filtered page) the menu is one list', () => {
    expect(navGroups([item('overview', true), item('users')], false)).toBeNull();
    expect(navGroups([item('users')], true)).toBeNull();
  });
});
