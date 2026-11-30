import { describe, expect, it } from 'vitest';
import { canAt, canIn, grantTargets, type Me } from '../src/team/api.js';

const me = (permissions: string[], grants: Me['grants'] = []): Me => ({ user: { id: '1', email: 'v@x', name: 'V', role: 'viewer' }, permissions, csrfToken: '', setupRequired: [], grants });

describe('canIn (menu and buttons follow the server: global role or an Enterprise grant)', () => {
  const v = me(['manifest:read', 'env:read'], [{ project: 'shop', env: 'prod', role: 'maintainer', permissions: ['vault:read', 'vault:write'] }, { project: 'blog', env: null, role: 'operator', permissions: ['vault:read'] }]);
  it('global permissions apply everywhere', () => expect(canIn(v, 'env:read', 'any', 'any')).toBe(true));
  it('an environment grant: that project and environment, or "somewhere"', () => {
    expect(canIn(v, 'vault:write', 'shop', 'prod')).toBe(true);
    expect(canIn(v, 'vault:write', 'shop', 'staging')).toBe(false);
    expect(canIn(v, 'vault:write', 'shop')).toBe(true);
    expect(canIn(v, 'vault:write')).toBe(true);
    expect(canIn(v, 'vault:write', 'blog')).toBe(false);
  });
  it('a project grant covers every environment', () => expect(canIn(v, 'vault:read', 'blog', 'staging')).toBe(true));
  it('no grants (Community): only the global role', () => expect(canIn(me(['env:read']), 'vault:read')).toBe(false));
});

describe('canAt (exactly where the server checks: an environment, or the whole project when env is null)', () => {
  const v = me(['manifest:read', 'env:read'], [{ project: 'shop', env: 'prod', role: 'maintainer', permissions: ['vault:write', 'manifest:publish'] }]);
  it('an environment grant counts in its environment only, never for the whole project', () => {
    expect(canAt(v, 'vault:write', 'shop', 'prod')).toBe(true);
    expect(canAt(v, 'vault:write', 'shop', 'staging')).toBe(false);
    expect(canAt(v, 'manifest:publish', 'shop', null)).toBe(false); // QA-20: no project-wide scope from an env grant
  });
});

describe('grantTargets (the menu counts grants, not the projects a client grant reaches)', () => {
  it('one client grant over many projects is one, project grants stay one each', () => {
    const p = (project: string, customer: string | null, env: string | null = null, role = 'viewer') => ({ project, customer, env, role, permissions: [] });
    const g = grantTargets([p('a', 'acme'), p('b', 'acme'), p('c', 'acme'), p('shop', null, 'prod', 'maintainer'), p('a', 'acme', null, 'operator')]);
    expect(g).toEqual([
      { customer: 'acme', project: null, env: null, role: 'viewer' },
      { customer: null, project: 'shop', env: 'prod', role: 'maintainer' },
      { customer: 'acme', project: null, env: null, role: 'operator' },
    ]);
  });
});
