/**
 * Who may do what where (docs/ANALYSIS.md → Prihlásenie do administrácie, Enterprise funkcie).
 * Community: one global role per user (users.role). Enterprise adds role grants for one project or one environment
 * (role_grants) for one project, one environment or a whole customer (all its projects, also later ones); a grant only
 * ever adds to the global role. Some permissions exist only globally.
 */
import { and, eq, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { ROLE_PERMISSIONS, type Principal } from './auth.js';
import type { Db } from './db/client.js';
import { customers, projects, roleGrants, type GrantRole } from './db/schema.js';

/** "In at least one environment of the project" – for lists, which then filter row by row with `can`. */
export const ANY_ENV = Symbol('any environment');
/** undefined = the project as a whole (only global roles and grants for every environment count). */
export type EnvScope = string | typeof ANY_ENV | undefined;

/** Never given by a grant: organisation-wide things (projects, users, system, Send, the org-wide audit). */
export const GLOBAL_ONLY: ReadonlySet<string> = new Set(['project:create', 'users:manage', 'system:manage', 'send']);

export interface Grant {
  id: string;
  projectId: string;
  /** null = every environment of the project */
  env: string | null;
  role: GrantRole;
  /** Set when the grant was given to a customer and expanded into this project. */
  customerId: string | null;
  source: 'manual' | 'sso';
}

const covers = (g: Grant, env: EnvScope) => g.env === null || (env !== undefined && (env === ANY_ENV || g.env === env));

/** Does a grant of this project give `perm` in `env`? */
export function grantAllows(grants: readonly Grant[], perm: string, projectId: string, env: EnvScope): boolean {
  if (GLOBAL_ONLY.has(perm)) return false;
  return grants.some((g) => g.projectId === projectId && covers(g, env) && ROLE_PERMISSIONS[g.role].includes(perm));
}

/** Everything the user may do in (project, env): global role ∪ matching grants. */
export function effectivePermissions(global: ReadonlySet<string>, grants: readonly Grant[], projectId: string, env: EnvScope): Set<string> {
  const out = new Set(global);
  for (const g of grants) {
    if (g.projectId !== projectId || !covers(g, env)) continue;
    for (const p of ROLE_PERMISSIONS[g.role]) if (!GLOBAL_ONLY.has(p)) out.add(p);
  }
  return out;
}

/** A grant lands on a project directly (project_id) or through the customer the project belongs to (customer_id). */
const reachesProject = or(eq(projects.id, roleGrants.projectId), eq(projects.customerId, roleGrants.customerId));
const projectJoin = and(eq(projects.organizationId, roleGrants.organizationId), reachesProject);

/** A user's grants (one project or all), customer grants expanded to one per project. Call only when the server runs as Enterprise – Community ignores grants. */
export async function loadGrants(db: Db, organizationId: string, userId: string, projectId?: string): Promise<Grant[]> {
  const rows = await db
    .select({ id: roleGrants.id, projectId: projects.id, env: roleGrants.env, role: roleGrants.role, customerId: roleGrants.customerId, source: roleGrants.source })
    .from(roleGrants)
    .innerJoin(projects, projectJoin)
    .where(and(eq(roleGrants.organizationId, organizationId), eq(roleGrants.userId, userId), ...(projectId ? [eq(projects.id, projectId)] : [])));
  return rows as Grant[];
}

/** The project's own client (the plain `customers` join below is the grant's client). */
const projectCustomer = alias(customers, 'project_customer');
const projectCustomerJoin = and(eq(projectCustomer.organizationId, projects.organizationId), eq(projectCustomer.id, projects.customerId));
/** The project's full name `<client>/<project>`; null without a project (a customer grant as stored). */
const projectRef = sql<string | null>`coalesce(${projectCustomer.slug} || '/', '') || ${projects.slug}`;

/** Grants with project (and customer) slugs, customer grants expanded – for /auth/me and the web. */
export async function grantsWithSlugs(db: Db, organizationId: string, userId: string) {
  return db
    .select({ id: roleGrants.id, project: projectRef, customer: customers.slug, env: roleGrants.env, role: roleGrants.role })
    .from(roleGrants)
    .innerJoin(projects, projectJoin)
    .leftJoin(projectCustomer, projectCustomerJoin)
    .leftJoin(customers, and(eq(customers.organizationId, roleGrants.organizationId), eq(customers.id, roleGrants.customerId)))
    .where(and(eq(roleGrants.organizationId, organizationId), eq(roleGrants.userId, userId)))
    .orderBy(projects.slug, roleGrants.env);
}

/** The grants as stored (a customer grant stays one row) – for the grants panel. */
export async function grantRows(db: Db, organizationId: string, userId: string) {
  return db
    .select({ id: roleGrants.id, project: projectRef, customer: customers.slug, env: roleGrants.env, role: roleGrants.role, source: roleGrants.source })
    .from(roleGrants)
    .leftJoin(projects, and(eq(projects.organizationId, roleGrants.organizationId), eq(projects.id, roleGrants.projectId)))
    .leftJoin(projectCustomer, projectCustomerJoin)
    .leftJoin(customers, and(eq(customers.organizationId, roleGrants.organizationId), eq(customers.id, roleGrants.customerId)))
    .where(and(eq(roleGrants.organizationId, organizationId), eq(roleGrants.userId, userId)))
    .orderBy(projects.slug, customers.slug, roleGrants.env);
}

/** Projects a user may see at all: 'all' with a global manifest:read, else those reached by a grant (none in Community, none for tokens). */
export async function visibleProjectIds(db: Db, principal: Principal, enterprise: boolean): Promise<Set<string> | 'all'> {
  if (principal.kind !== 'user') return new Set();
  if (principal.permissions.has('manifest:read')) return 'all';
  if (!enterprise) return new Set();
  return new Set((await loadGrants(db, principal.organizationId, principal.id)).map((g) => g.projectId));
}
