import { describe, expect, it } from 'vitest';
import { ALL_CUSTOMERS, NO_CUSTOMER, customerForProject, customerSlug, filterByCustomer, groupByCustomer, inProjects, projectOptions, projectRefs, showCustomerPicker } from '../src/model.js';

const projects = [
  { slug: 'shop', ref: 'acme/shop', customer: { slug: 'acme', name: 'ACME' } },
  { slug: 'blog', ref: 'blog', customer: null },
  { slug: 'crm', ref: 'beta/crm', customer: { slug: 'beta', name: 'Beta' } },
  { slug: 'api', ref: 'acme/api', customer: { slug: 'acme', name: 'ACME' } },
];
// GET /api/v1/vault lists the customer as a slug
const vault = [
  { slug: 'shop', ref: 'acme/shop', customer: 'acme' },
  { slug: 'blog', ref: 'blog', customer: null },
];

describe('filterByCustomer', () => {
  it('all clients: every project', () => {
    expect(filterByCustomer(projects, ALL_CUSTOMERS)).toEqual(projects);
  });
  it('no client: only projects without a customer', () => {
    expect(filterByCustomer(projects, NO_CUSTOMER).map((p) => p.slug)).toEqual(['blog']);
    expect(filterByCustomer(vault, NO_CUSTOMER).map((p) => p.slug)).toEqual(['blog']);
  });
  it('a slug: only that customer’s projects (object or slug form)', () => {
    expect(filterByCustomer(projects, 'acme').map((p) => p.slug)).toEqual(['shop', 'api']);
    expect(filterByCustomer(vault, 'acme').map((p) => p.slug)).toEqual(['shop']);
    expect(filterByCustomer(projects, 'gone')).toEqual([]);
  });
});

describe('customerForProject', () => {
  it('the customer of the project from the URL', () => {
    expect(customerForProject(projects, 'beta/crm')).toBe('beta');
    expect(customerForProject(vault, 'acme/shop')).toBe('acme');
    expect(customerForProject(projects, 'crm')).toBe('beta'); // an old bare-slug link
    expect(customerForProject([...projects, { slug: 'shop', ref: 'globex/shop', customer: { slug: 'globex', name: 'Globex' } }], 'shop')).toBeNull(); // ambiguous: not guessed
  });
  it('NO_CUSTOMER for a project without a customer, null for an unknown project', () => {
    expect(customerForProject(projects, 'blog')).toBe(NO_CUSTOMER);
    expect(customerForProject(projects, 'nope')).toBeNull();
  });
});

describe('projectOptions', () => {
  it('under All: grouped by client name, projects without a client last; the value is the full name', () => {
    expect(projectOptions(projects, true, 'Bez zákazníka')).toEqual([
      { value: 'acme/shop', group: 'ACME' },
      { value: 'acme/api', group: 'ACME' },
      { value: 'beta/crm', group: 'Beta' },
      { value: 'blog', group: 'Bez zákazníka' },
    ]);
  });
  it('a client given as a slug (vault) is headed by the slug', () => {
    expect(projectOptions(vault, true, 'none')).toEqual([{ value: 'acme/shop', group: 'acme' }, { value: 'blog', group: 'none' }]);
  });
  it('no project with a client (an organization without clients): no group at all, even under All', () => {
    expect(projectOptions([{ ref: 'blog', customer: null }, { ref: 'docs', customer: null }], true, 'none')).toEqual(['blog', 'docs']);
    expect(projectOptions([], true, 'none')).toEqual([]);
  });
  it('not grouped: plain full names, no group', () => {
    expect(projectOptions(filterByCustomer(projects, 'acme'), false, 'none')).toEqual(['acme/shop', 'acme/api']);
  });
});

describe('rows of a client’s projects (tokens, audit, approvals carry the full name)', () => {
  it('matches the project field against the full names, not the short slugs', () => {
    const refs = projectRefs(filterByCustomer(projects, 'acme'));
    expect(inProjects(refs, 'acme/shop')).toBe(true);
    expect(inProjects(refs, 'shop')).toBe(false);
    expect(inProjects(refs, 'blog')).toBe(false);
    expect(inProjects(refs, null)).toBe(false);
    expect(inProjects(projectRefs(filterByCustomer(projects, NO_CUSTOMER)), 'blog')).toBe(true);
  });
});

describe('customerSlug', () => {
  it('derives a valid slug from the typed name', () => {
    expect(customerSlug('ACME Corp')).toBe('acme-corp');
    expect(customerSlug('  Žilinská   teplárenská, a.s. ')).toBe('zilinska-teplarenska-a.s.');
    expect(customerSlug('--x')).toBe('x');
    expect(customerSlug('!!!')).toBe('');
    expect(customerSlug('ACME –')).toBe('acme'); // no trailing dash
    expect(customerSlug(`${'a'.repeat(99)} b`)).toBe('a'.repeat(99));
    expect(customerSlug('a'.repeat(150))).toHaveLength(100);
  });
});

describe('groupByCustomer', () => {
  it('groups by customer name, projects without a customer last, empty customers left out', () => {
    const customers = [
      { slug: 'beta', name: 'Beta' },
      { slug: 'acme', name: 'ACME' },
      { slug: 'empty', name: 'Empty' },
    ];
    expect(groupByCustomer(projects, customers).map((g) => [g.customer?.slug ?? null, g.projects.map((p) => p.slug)])).toEqual([
      ['acme', ['shop', 'api']],
      ['beta', ['crm']],
      [null, ['blog']],
    ]);
  });
});

describe('showCustomerPicker', () => {
  const one = [{ slug: 'acme' }];
  it('needs a customer, and more than one or also projects without one (loose)', () => {
    expect(showCustomerPicker([], true)).toBe(false);
    expect(showCustomerPicker(one, false)).toBe(false);
    expect(showCustomerPicker(one, true)).toBe(true);
    expect(showCustomerPicker([...one, { slug: 'beta' }], false)).toBe(true);
  });
});
