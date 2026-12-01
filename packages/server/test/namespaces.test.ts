import { describe, expect, it } from 'vitest';
import { customers, projects } from '../src/db/schema.js';
import { setup } from './helpers.js';

const KEY = 'a'.repeat(64);

describe('unique slug per client', () => {
  async function world() {
    const t = await setup();
    const org = await t.org('A');
    const client = async (slug: string) => {
      const [c] = await t.db.insert(customers).values({ organizationId: org, slug, name: slug }).returning({ id: customers.id });
      return (c as { id: string }).id;
    };
    const acme = await client('acme');
    const globex = await client('globex');
    const add = (slug: string, customerId: string | null) =>
      t.db.insert(projects).values({ organizationId: org, slug, name: slug, fingerprintKey: KEY, customerId });
    return { acme, globex, add };
  }

  it('the same slug is allowed under two clients', async () => {
    const w = await world();
    await w.add('x', w.acme);
    await w.add('x', w.globex);
  });

  it('a second slug under the same client is rejected', async () => {
    const w = await world();
    await w.add('x', w.acme);
    await expect(w.add('x', w.acme)).rejects.toThrow();
  });

  it('two projects without a client cannot share a slug', async () => {
    const w = await world();
    await w.add('x', null);
    await expect(w.add('x', null)).rejects.toThrow();
  });
});
