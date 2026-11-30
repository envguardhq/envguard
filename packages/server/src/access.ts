/**
 * Who may do what where (docs/ANALYSIS.md → Prihlásenie do administrácie, Enterprise funkcie).
 * Community: one global role per user (users.role). Enterprise adds role grants for one project or one environment
 * (role_grants); a grant only ever adds to the global role. Some permissions exist only globally.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import { ROLE_PERMISSIONS } from './auth.js';
import type { Db } from './db/client.js';
import { projects, roleGrants, type GrantRole } from './db/schema.js';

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

/** A user's grants (one project or all). Call only when the server runs as Enterprise – Community ignores grants. */
export async function loadGrants(db: Db, organizationId: string, userId: string, projectId?: string): Promise<Grant[]> {
  const rows = await db
    .select({ id: roleGrants.id, projectId: roleGrants.projectId, env: roleGrants.env, role: roleGrants.role })
    .from(roleGrants)
    .where(and(eq(roleGrants.organizationId, organizationId), eq(roleGrants.userId, userId), isNotNull(roleGrants.projectId), ...(projectId ? [eq(roleGrants.projectId, projectId)] : [])));
  return rows as Grant[];
}

/** Grants with project slugs – for /auth/me and the web. */
export async function grantsWithSlugs(db: Db, organizationId: string, userId: string) {
  return db
    .select({ id: roleGrants.id, project: projects.slug, env: roleGrants.env, role: roleGrants.role })
    .from(roleGrants)
    .innerJoin(projects, and(eq(projects.organizationId, roleGrants.organizationId), eq(projects.id, roleGrants.projectId)))
    .where(and(eq(roleGrants.organizationId, organizationId), eq(roleGrants.userId, userId)))
    .orderBy(projects.slug, roleGrants.env);
}
