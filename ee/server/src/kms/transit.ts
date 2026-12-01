/**
 * HashiCorp Vault / OpenBao Transit as the KMS of the vault root key (backup C). Transit does the cryptography; this
 * only moves bytes over HTTP. Nothing secret (token, token file, response body, key, blob) ever goes into a KmsError
 * or describe() – admins see both verbatim.
 */
import { KmsError, type KeyWrapper } from '@envguardhq/server';

export interface TransitOptions {
  addr: string;
  /** Mount path of the Transit engine, e.g. "transit". */
  mount: string;
  key: string;
  /** Called for every request, so a token file rewritten by operations applies without a restart. */
  token: () => string;
  namespace?: string;
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 10_000;
const b64 = (v: string | Uint8Array) => Buffer.from(v).toString('base64');
const segments = (path: string) => path.split('/').filter(Boolean).map(encodeURIComponent).join('/');

export function transitKms(o: TransitOptions): KeyWrapper {
  const u = new URL(o.addr);
  // credentials in the address are dropped: they would otherwise leak through describe() and into the requests
  const base = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  const f = o.fetch ?? fetch;

  async function call(op: 'encrypt' | 'decrypt', key: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    let token: string;
    try {
      token = o.token();
    } catch {
      throw new KmsError('transit', 'Transit token unreadable');
    }
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-vault-token': token };
    if (o.namespace) headers['x-vault-namespace'] = o.namespace;
    let res: Response;
    try {
      // no redirects: a 3xx must not carry the token anywhere else
      res = await f(`${base}/v1/${segments(o.mount)}/${op}/${encodeURIComponent(key)}`, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      // coarse on purpose: the cause (DNS, TLS, refused) would map the network
      throw new KmsError('transit', `Transit ${op} failed: ${(e as Error).name === 'TimeoutError' ? 'timeout' : 'unreachable'}`);
    }
    const text = await res.text().catch(() => ''); // the body is parsed on success, never shown
    if (res.status < 200 || res.status >= 300) throw new KmsError('transit', `Transit ${op} failed: HTTP ${res.status}`);
    try {
      return ((JSON.parse(text) as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
    } catch {
      throw new KmsError('transit', `Transit ${op} failed: unexpected response`);
    }
  }

  return {
    provider: 'transit',
    keyRef: o.key,
    describe: () => `HashiCorp Vault Transit ${base} key ${o.key}`,
    async wrap(key, ctx) {
      // associated_data binds the blob to the organization (AEAD): another organization's unwrap fails
      const data = await call('encrypt', o.key, { plaintext: b64(key), associated_data: b64(ctx.organizationId) });
      if (typeof data.ciphertext !== 'string' || !data.ciphertext) throw new KmsError('transit', 'Transit encrypt failed: unexpected response');
      return data.ciphertext;
    },
    async unwrap(wrapped, keyRef, ctx) {
      const data = await call('decrypt', keyRef, { ciphertext: wrapped, associated_data: b64(ctx.organizationId) });
      const key = typeof data.plaintext === 'string' ? new Uint8Array(Buffer.from(data.plaintext, 'base64')) : null;
      if (!key || key.length !== 32) throw new KmsError('transit', `Transit decrypt failed: ${key ? 'unexpected key length' : 'unexpected response'}`);
      return key;
    },
  };
}
