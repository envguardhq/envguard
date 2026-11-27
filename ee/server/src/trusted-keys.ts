/**
 * Public keys (base64, Ed25519) that sign EnvGuard licences. Several = key rotation: add the new key, keep the old one
 * until every licence it signed has expired. Empty = no licence validates (the server runs as Community).
 * The private key never enters this repo – it is created and kept offline: `pnpm --filter @envguard/ee-server license keygen --out <file>`.
 */
export const TRUSTED_LICENSE_KEYS: readonly string[] = [];
