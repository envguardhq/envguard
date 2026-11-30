/** Setup operations used by `envguard-server create-project` / `create-token` (before users and the admin UI exist). */
import { randomBytes } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { customers, organizations, projects } from './db/schema.js';

/** The single organization of a self-hosted install (the data model already allows more). */
export async function defaultOrganization(db: Db): Promise<string> {
  const [org] = await db.select({ id: organizations.id }).from(organizations).orderBy(asc(organizations.id)).limit(1);
  if (org) return org.id;
  const [created] = await db.insert(organizations).values({ name: 'Default' }).returning({ id: organizations.id });
  return (created as { id: string }).id;
}

export async function createProject(db: Db, input: { slug: string; name?: string; organizationId?: string; customerId?: string }): Promise<{ id: string; organizationId: string }> {
  const organizationId = input.organizationId ?? (await defaultOrganization(db));
  const [row] = await db
    .insert(projects)
    .values({ organizationId, slug: input.slug, name: input.name ?? input.slug, fingerprintKey: randomBytes(32).toString('hex'), customerId: input.customerId ?? null })
    .returning({ id: projects.id });
  return { id: (row as { id: string }).id, organizationId };
}

export async function findProject(db: Db, organizationId: string, slug: string) {
  const [row] = await db
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(and(eq(projects.organizationId, organizationId), eq(projects.slug, slug)))
    .limit(1);
  return row;
}

export async function findCustomer(db: Db, organizationId: string, slug: string) {
  const [row] = await db
    .select({ id: customers.id, slug: customers.slug, name: customers.name })
    .from(customers)
    .where(and(eq(customers.organizationId, organizationId), eq(customers.slug, slug)))
    .limit(1);
  return row;
}
