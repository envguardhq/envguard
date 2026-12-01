/** What the Enterprise entrypoint (ee/server) builds on. No side effects on import – index.ts is the one that runs. */
export { main, type ServerIo } from './main.js';
export { nodeIo } from './node-io.js';
export type { EditionInfo, Intercepted, LicenseInfo, LicenseProblem, LicenseState, MoveImpact, ServerExtension } from './edition.js';
// building blocks for Enterprise routes (ee/server) – the same checks and tables the core uses
export { KMS_PROVIDERS, KmsError, type KeyWrapper, type KmsContext, type KmsProvider } from './vault/keys.js';
export { enterpriseWritable } from './edition.js';
export { fail, ENV, UUID, type AppCtx, type Ctx, type Env, type ProjectAccess } from './http.js';
export { findCustomer, findProject, lockClientsSso, projectRefSql } from './admin.js';
export { ANY_ENV, GLOBAL_ONLY, effectivePermissions, grantAllows, grantRows, grantsWithSlugs, loadGrants, visibleProjectIds, type Grant } from './access.js';
export { ROLE_PERMISSIONS } from './auth.js';
export { GRANT_ROLES, projects, roleGrants, users, type GrantRole } from './db/schema.js';
export { MAX_MS, SESSION_COOKIE, createSession, hashPassword, sessionPrincipal } from './auth.js';
export { open, seal } from './vault/crypto.js';
export { ROLES, identities, organizations, sessions, ssoProviders, type Role } from './db/schema.js';
export { uuidv7 } from './ids.js';
export { APPROVAL_KINDS, approvalRequests, tokens, type ApprovalKind } from './db/schema.js';
export { auditEvents, auditExports } from './db/schema.js';
export { createToken } from './tokens.js';
export { SCOPES, type Scope } from './db/schema.js';
export { scimTokens } from './db/schema.js';
export { revokeSessions } from './auth.js';
export { customers, manifests } from './db/schema.js';
