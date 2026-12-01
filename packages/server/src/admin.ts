/** Setup operations used by `envguard-server create-project` / `create-token` (before users and the admin UI exist). */
import { randomBytes } from 'node:crypto';
import { PROJECT_SLUG, parseProjectRef } from '@envguardhq/core';
import { and, asc, eq, isNotNull, ne, sql } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { customers, organizations, projects } from './db/schema.js';
import { fail } from './http.js';

/**
 * Taken first in every transaction that writes SSO role rules or deletes a client (client DELETE, provider POST / PATCH):
 * one organization at a time, so a rule can never be stored for a client that is deleted in between.
 */
export async function lockClientsSso(tx: Pick<Db, 'execute'>, organizationId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`envguard:clients-sso:${organizationId}`}))`);
}

/**
 * Serializes the bare-name rule per organization: creating or moving a project checks `assertBareNameFree` / the target
 * name and writes under this lock, so a client project `acme/x` cannot appear between the check and the write of a bare `x`.
 */
export async function lockProjectNames(tx: Pick<Db, 'execute'>, organizationId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`envguard:project-names:${organizationId}`}))`);
}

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

export type FoundProject = { id: string; slug: string; customerId: string | null; ref: string; viaAlias: boolean };

/** The full name `<client>/<project>` (bare slug without a client); needs `leftJoin(customers, …)`. Null when `projects` is left-joined and missing. */
export const projectRefSql = sql<string | null>`coalesce(${customers.slug} || '/', '') || ${projects.slug}`;

/**
 * A project by its full name: `a/b` = project b of client a; bare `b` = project b without a client, else (alias for
 * the old name) the project-bound token's own project b, else the only client project b – several = 'ambiguous'.
 * An invalid name is not found.
 */
export async function resolveProject(db: Db, organizationId: string, ref: string, boundProjectId?: string | null): Promise<FoundProject | 'ambiguous' | undefined> {
  const name = parseProjectRef(ref);
  if (!name) return undefined;
  // every project with this slug: at most one per client and one without
  const rows = await db
    .select({ id: projects.id, slug: projects.slug, customerId: projects.customerId, ref: sql<string>`${projectRefSql}` }) // projects is the base table: never null
    .from(projects)
    .leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId)))
    .where(and(eq(projects.organizationId, organizationId), eq(projects.slug, name.slug)));
  const exact = rows.find((r) => r.ref === ref);
  if (exact || name.customer !== null) return exact && { ...exact, viaAlias: false };
  const alias = rows.find((r) => r.id === boundProjectId) ?? (rows.length === 1 ? rows[0] : undefined);
  if (alias) return { ...alias, viaAlias: true };
  return rows.length > 1 ? 'ambiguous' : undefined;
}

/** A bare name several clients use; only for a caller who sees every project. The clients are never named. */
export const projectAmbiguous = (ref: string) => fail(409, `Project ${ref} exists for several clients; use <client>/${ref}`, { code: 'project_ambiguous' });

/**
 * resolveProject without a token binding; an ambiguous bare name is 409 project_ambiguous. A caller without the global
 * permission (`global` false: a grant only) must give the full name – a bare-name alias, ambiguous or not, is not
 * found, so the answer never depends on projects of other clients.
 */
export async function findProject(db: Db, organizationId: string, ref: string, global = true): Promise<FoundProject | undefined> {
  const p = await resolveProject(db, organizationId, ref);
  if (p === 'ambiguous') {
    if (global) throw projectAmbiguous(ref);
    return undefined;
  }
  return !global && p?.viaAlias ? undefined : p;
}

/** A project without a client may not take a slug client projects use (the bare name is their alias); a moved project does not block itself. */
export async function assertBareNameFree(db: Db, organizationId: string, slug: string, exceptProjectId?: string): Promise<void> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.organizationId, organizationId), eq(projects.slug, slug), isNotNull(projects.customerId), ...(exceptProjectId ? [ne(projects.id, exceptProjectId)] : [])))
    .limit(1);
  if (row) throw fail(409, `${slug} is used by client projects; pick another name or a client`, { code: 'project_name_taken_by_alias' });
}

/**
 * Where the bare name of a project without a client leads once that project stops using it: the single client project
 * with the same slug (the bare name is its alias), else nowhere (none, or several = ambiguous). A client project has no bare name to give away.
 */
export async function bareNameHeir(db: Pick<Db, 'select'>, organizationId: string, p: { id: string; slug: string; customerId: string | null }): Promise<string | null> {
  if (p.customerId !== null) return null;
  const rows = await db
    .select({ ref: sql<string>`${projectRefSql}` })
    .from(projects)
    .leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId)))
    .where(and(eq(projects.organizationId, organizationId), eq(projects.slug, p.slug), isNotNull(projects.customerId), ne(projects.id, p.id)))
    .limit(2);
  return rows.length === 1 ? (rows[0] as { ref: string }).ref : null;
}

export async function findCustomer(db: Db, organizationId: string, slug: string) {
  if (!PROJECT_SLUG.test(slug)) return undefined; // a client slug has the project slug's form; anything else (a NUL too) is no client
  const [row] = await db
    .select({ id: customers.id, slug: customers.slug, name: customers.name })
    .from(customers)
    .where(and(eq(customers.organizationId, organizationId), eq(customers.slug, slug)))
    .limit(1);
  return row;
}
