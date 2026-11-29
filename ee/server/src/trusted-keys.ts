/**
 * Public keys (base64, Ed25519) that sign EnvGuard licences. Several = key rotation: add the new key, keep the old one
 * until every licence it signed has expired. Empty = no licence validates (the server runs as Community).
 * The private key never enters this repo – it is created and kept offline: `pnpm --filter @envguardhq/ee-server license keygen --out <file>`.
 */
export const TRUSTED_LICENSE_KEYS: readonly string[] = [
  '8BJ9QorDNOZwjKe3icZzbn8D7GrhSuRqmWBPF7TcPdE', // 2026-11-29, signs licences from envguardhq/licensing
];
