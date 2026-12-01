/** KMS settings from the environment (spec: Nastavenie). Bad settings never stop the server: see misconfigured(). */
import { readFileSync } from 'node:fs';
import { KMS_PROVIDERS, KmsError, type KeyWrapper, type KmsProvider } from '@envguardhq/server';
import type { KMSClient } from '@aws-sdk/client-kms';
import { awsKms } from './aws.js';
import { transitKms } from './transit.js';

export { awsKms, type AwsOptions } from './aws.js';
export { transitKms, type TransitOptions } from './transit.js';

type Env = Record<string, string | undefined>;

/** Every call fails with the reason; the vault stays locked and the admin sees the reason instead of a crash. */
function misconfigured(provider: KmsProvider, keyRef: string, reason: string): KeyWrapper {
  const message = `KMS misconfigured: ${reason}`;
  const fail = () => Promise.reject(new KmsError(provider, message));
  return { provider, keyRef, misconfigured: true, describe: () => message, wrap: fail, unwrap: fail };
}

const fail = (m: string): never => {
  throw new Error(m);
};
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** null when ENVGUARD_KMS is unset. Never throws. */
export function kmsFromEnv(env: Env, deps: { fetch?: typeof fetch; awsClient?: unknown } = {}): KeyWrapper | null {
  const kind = env.ENVGUARD_KMS?.trim();
  if (!kind) return null;
  const keyRef = env.ENVGUARD_KMS_KEY?.trim() ?? '';
  const bad = (provider: KmsProvider, reason: string) => misconfigured(provider, keyRef, reason);

  if (kind === 'aws') {
    if (!keyRef) return bad('aws', 'ENVGUARD_KMS_KEY is missing');
    try {
      return awsKms({ keyId: keyRef, ...(deps.awsClient ? { client: deps.awsClient as KMSClient } : {}) }); // one client for the process
    } catch {
      return bad('aws', 'AWS client could not be created'); // the cause is not echoed
    }
  }
  if (kind !== 'transit') return bad(KMS_PROVIDERS.includes(kind as KmsProvider) ? (kind as KmsProvider) : 'transit', `unknown provider "${kind.slice(0, 40)}"`);
  if (!keyRef) return bad('transit', 'ENVGUARD_KMS_KEY is missing');

  const addr = env.ENVGUARD_KMS_TRANSIT_ADDR?.trim();
  if (!addr) return bad('transit', 'ENVGUARD_KMS_TRANSIT_ADDR is missing');
  const file = env.ENVGUARD_KMS_TRANSIT_TOKEN_FILE?.trim();
  const fixed = env.ENVGUARD_KMS_TRANSIT_TOKEN?.trim();
  if (!file && !fixed) return bad('transit', 'ENVGUARD_KMS_TRANSIT_TOKEN or ENVGUARD_KMS_TRANSIT_TOKEN_FILE is missing');
  let url: URL;
  try {
    url = new URL(addr);
  } catch {
    return bad('transit', 'ENVGUARD_KMS_TRANSIT_ADDR is not a valid URL'); // the value is not echoed: it may hold credentials
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return bad('transit', 'ENVGUARD_KMS_TRANSIT_ADDR must be an http(s) URL');
  if (url.username || url.password) return bad('transit', 'ENVGUARD_KMS_TRANSIT_ADDR must not contain credentials');
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) return bad('transit', 'http:// is allowed only for 127.0.0.1, ::1 and localhost');

  return transitKms({
    addr,
    mount: env.ENVGUARD_KMS_TRANSIT_MOUNT?.trim() || 'transit',
    key: keyRef,
    // the file wins and is read on every call: operations rotate the token there
    token: file ? () => readFileSync(file, 'utf8').trim() || fail('empty token file') : () => fixed as string,
    ...(env.ENVGUARD_KMS_TRANSIT_NAMESPACE?.trim() ? { namespace: env.ENVGUARD_KMS_TRANSIT_NAMESPACE.trim() } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
}
