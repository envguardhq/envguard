/**
 * Vendor tool – run offline, on the machine that keeps the private key (never on a customer server):
 *   pnpm --filter @envguardhq/ee-server license keygen --out <private-key-file>
 *   pnpm --filter @envguardhq/ee-server license sign --key <private-key-file> --customer "Acme s.r.o." --expires 2027-12-31 [--users 50] [--id L-2026-001]
 *   pnpm --filter @envguardhq/ee-server license verify --public-key <base64> <licence>
 * keygen prints the public key for src/trusted-keys.ts; sign prints the licence (EGL1.…) for the customer;
 * verify prints what the licence means today (JSON) and exits 0 only when it is valid under that public key.
 * The bundle (dist/license-tool.mjs, node builtins only) is what envguardhq/licensing runs in GitHub Actions.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import sodium from 'libsodium-wrappers';
import { licenseInfo, signLicense } from './license.js';

await sodium.ready;
const [command, ...rest] = process.argv.slice(2);
const fail = (msg: string): never => {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(2);
};

if (command === 'keygen') {
  const { values } = parseArgs({ args: rest, options: { out: { type: 'string' } }, strict: true });
  if (!values.out) fail('--out <file> is required');
  const k = sodium.crypto_sign_keypair();
  // wx: never overwrite an existing key – losing it means no licence could be renewed under it
  try {
    writeFileSync(values.out!, `${sodium.to_base64(k.privateKey)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (e) {
    fail((e as NodeJS.ErrnoException).code === 'EEXIST' ? `${values.out} already exists – refusing to overwrite a key` : (e as Error).message);
  }
  process.stdout.write(`Private key written to ${values.out} (0600) – keep it offline and backed up.\nPublic key (add to ee/server/src/trusted-keys.ts):\n${sodium.to_base64(k.publicKey)}\n`);
} else if (command === 'sign') {
  const { values } = parseArgs({ args: rest, options: { key: { type: 'string' }, customer: { type: 'string' }, expires: { type: 'string' }, users: { type: 'string' }, id: { type: 'string' } }, strict: true });
  if (!values.key || !values.customer || !values.expires) fail('--key, --customer and --expires are required');
  const expires = new Date(values.expires!);
  if (Number.isNaN(expires.getTime())) fail('--expires must be a date (2027-12-31)');
  const users = values.users === undefined ? undefined : Number(values.users);
  if (users !== undefined && !(Number.isInteger(users) && users > 0)) fail('--users must be a positive integer');
  const privateKey = sodium.from_base64(readFileSync(values.key!, 'utf8').trim());
  const license = signLicense({ v: 1, id: values.id ?? randomUUID(), customer: values.customer!, edition: 'enterprise', issuedAt: new Date().toISOString(), expiresAt: expires.toISOString(), ...(users !== undefined ? { users } : {}) }, privateKey);
  process.stdout.write(`${license}\n`);
} else if (command === 'verify') {
  const { values, positionals } = parseArgs({ args: rest, options: { 'public-key': { type: 'string' } }, allowPositionals: true, strict: true });
  if (!values['public-key'] || positionals.length !== 1) fail('usage: license verify --public-key <base64> <licence>');
  const info = licenseInfo(positionals[0]!, [values['public-key']!], new Date());
  process.stdout.write(`${JSON.stringify(info)}\n`);
  process.exit(info.state === 'valid' ? 0 : 1);
} else {
  fail('usage: license keygen --out <file> | license sign --key <file> --customer <name> --expires <date> [--users N] [--id ID] | license verify --public-key <base64> <licence>');
}
