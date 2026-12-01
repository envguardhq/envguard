import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KmsError } from '@envguardhq/server';
import { enterprise } from '../src/extension.js';
import { kmsFromEnv, transitKms } from '../src/kms/index.js';

const ORG = '0192f3a4-0000-7000-8000-000000000001';
const KEY = new Uint8Array(32).fill(7);
const b64 = (s: string | Uint8Array) => Buffer.from(s).toString('base64');

type Call = { url: string; init: RequestInit; body: Record<string, string> };
/** A Transit that "encrypts" by prefixing; `answer` overrides the reply. */
function fake(answer?: (url: string) => Response) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
    calls.push({ url, init: init ?? {}, body });
    if (answer) return answer(url);
    return url.includes('/encrypt/')
      ? Response.json({ data: { ciphertext: `vault:v1:${body.plaintext}` } })
      : Response.json({ data: { plaintext: body.ciphertext?.replace('vault:v1:', '') } });
  }) as typeof fetch;
  return { calls, f };
}
const wrapper = (f: typeof fetch, token: () => string = () => 'tok') => transitKms({ addr: 'https://vault.example:8200', mount: 'transit', key: 'envguard', token, fetch: f });
const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);

describe('transit key wrapper', () => {
  it('transit wraps and unwraps through encrypt/decrypt with the organization as associated data', async () => {
    const { calls, f } = fake();
    const w = transitKms({ addr: 'https://vault.example:8200/', mount: 'transit', key: 'envguard', token: () => 'tok', namespace: 'team-a', fetch: f });
    expect(w.provider).toBe('transit');
    expect(w.keyRef).toBe('envguard');
    expect(w.describe()).toBe('HashiCorp Vault Transit https://vault.example:8200 key envguard');
    const blob = await w.wrap(KEY, { organizationId: ORG });
    expect(blob).toBe(`vault:v1:${b64(KEY)}`);
    expect(calls[0]).toMatchObject({ url: 'https://vault.example:8200/v1/transit/encrypt/envguard', body: { plaintext: b64(KEY), associated_data: b64(ORG) } });
    expect(calls[0]!.init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(header(calls[0]!, 'x-vault-token')).toBe('tok');
    expect(header(calls[0]!, 'x-vault-namespace')).toBe('team-a');
    expect(await w.unwrap(blob, 'envguard', { organizationId: ORG })).toEqual(KEY);
    expect(calls[1]).toMatchObject({ url: 'https://vault.example:8200/v1/transit/decrypt/envguard', body: { ciphertext: blob, associated_data: b64(ORG) } });
  });

  it('unwrap uses the stored key name and refuses a key of the wrong size', async () => {
    const { calls, f } = fake(() => Response.json({ data: { plaintext: b64('short') } }));
    await expect(wrapper(f).unwrap('vault:v1:x', 'old-key', { organizationId: ORG })).rejects.toThrow(new KmsError('transit', 'Transit decrypt failed: unexpected key length'));
    expect(calls[0]!.url).toBe('https://vault.example:8200/v1/transit/decrypt/old-key');
  });

  it('transit errors carry only the HTTP status – never the token or the response body', async () => {
    const { f } = fake(() => new Response('"permission denied token=SENTINEL"', { status: 403 }));
    const w = wrapper(f, () => 'SENTINEL');
    for (const op of [() => w.wrap(KEY, { organizationId: ORG }), () => w.unwrap('vault:v1:x', 'envguard', { organizationId: ORG })]) {
      const e = (await op().catch((x: unknown) => x)) as KmsError;
      expect(e).toBeInstanceOf(KmsError);
      expect(e.message).toMatch(/^Transit (encrypt|decrypt) failed: HTTP 403$/);
      expect(e.message).not.toContain('SENTINEL');
    }
    expect(w.describe()).not.toContain('SENTINEL');
  });

  it('transit errors on network failure, a garbled reply or an unreadable token do not leak either', async () => {
    const net = wrapper((async () => { throw new Error('connect ECONNREFUSED 10.0.0.5 SENTINEL'); }) as typeof fetch);
    await expect(net.wrap(KEY, { organizationId: ORG })).rejects.toThrow(new KmsError('transit', 'Transit encrypt failed: unreachable'));
    const junk = wrapper(fake(() => new Response('<html>SENTINEL</html>')).f);
    await expect(junk.wrap(KEY, { organizationId: ORG })).rejects.toThrow(new KmsError('transit', 'Transit encrypt failed: unexpected response'));
    const noToken = wrapper(fake().f, () => { throw new Error('ENOENT /secret/path SENTINEL'); });
    await expect(noToken.wrap(KEY, { organizationId: ORG })).rejects.toThrow(new KmsError('transit', 'Transit token unreadable'));
  });

  it('transit refuses redirects', async () => {
    const { calls, f } = fake(() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/' } }));
    await expect(wrapper(f).wrap(KEY, { organizationId: ORG })).rejects.toThrow('Transit encrypt failed: HTTP 307');
    expect(calls).toHaveLength(1);
  });

  it('describe never shows credentials from the address', () => {
    const w = transitKms({ addr: 'https://user:pw@vault.example/', mount: 'transit', key: 'k', token: () => 't', fetch: fake().f });
    expect(w.describe()).toBe('HashiCorp Vault Transit https://vault.example key k');
  });
});

describe('transit settings from the environment', () => {
  it('the token file is read on every call', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'eg-kms-')), 'token');
    writeFileSync(file, 'first\n');
    const { calls, f } = fake();
    const w = kmsFromEnv({ ENVGUARD_KMS: 'transit', ENVGUARD_KMS_KEY: 'envguard', ENVGUARD_KMS_TRANSIT_ADDR: 'https://vault.example', ENVGUARD_KMS_TRANSIT_TOKEN_FILE: file }, { fetch: f })!;
    await w.wrap(KEY, { organizationId: ORG });
    writeFileSync(file, 'second\n');
    await w.wrap(KEY, { organizationId: ORG });
    expect(calls.map((c) => header(c, 'x-vault-token'))).toEqual(['first', 'second']);
  });

  it('kmsFromEnv: none → null; bad settings → a wrapper that fails with the reason and never throws at start', async () => {
    const base = { ENVGUARD_KMS: 'transit', ENVGUARD_KMS_KEY: 'envguard', ENVGUARD_KMS_TRANSIT_ADDR: 'https://vault.example', ENVGUARD_KMS_TRANSIT_TOKEN: 'tok' };
    expect(kmsFromEnv({})).toBeNull();
    expect(kmsFromEnv({ ENVGUARD_KMS: '' })).toBeNull();
    const cases: [string, Record<string, string | undefined>, string | null][] = [
      ['unknown provider', { ...base, ENVGUARD_KMS: 'gcp' }, 'unknown provider "gcp"'],
      ['no key', { ...base, ENVGUARD_KMS_KEY: undefined }, 'ENVGUARD_KMS_KEY is missing'],
      ['no address', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: undefined }, 'ENVGUARD_KMS_TRANSIT_ADDR is missing'],
      ['no token', { ...base, ENVGUARD_KMS_TRANSIT_TOKEN: undefined }, 'ENVGUARD_KMS_TRANSIT_TOKEN or ENVGUARD_KMS_TRANSIT_TOKEN_FILE is missing'],
      ['bad address', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: 'vault.example' }, 'ENVGUARD_KMS_TRANSIT_ADDR is not a valid URL'],
      ['credentials', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: 'https://u:p@vault.example' }, 'ENVGUARD_KMS_TRANSIT_ADDR must not contain credentials'],
      ['http remote', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: 'http://vault.example' }, 'http:// is allowed only for 127.0.0.1, ::1 and localhost'],
      ['http remote 2', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: 'http://127.0.0.1.example:8200' }, 'http:// is allowed only for 127.0.0.1, ::1 and localhost'],
      ['ok https', base, null],
      ['ok http 127', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: 'http://127.0.0.1:8200' }, null],
      ['ok http ::1', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: 'http://[::1]:8200' }, null],
      ['ok http localhost', { ...base, ENVGUARD_KMS_TRANSIT_ADDR: 'http://localhost:8200' }, null],
      ['aws', { ENVGUARD_KMS: 'aws', ENVGUARD_KMS_KEY: 'alias/x' }, 'aws not available in this build'],
    ];
    for (const [name, env, reason] of cases) {
      const w = kmsFromEnv(env, { fetch: fake().f })!;
      expect(w, name).not.toBeNull();
      if (reason === null) {
        expect(w.misconfigured, name).toBeFalsy();
        continue;
      }
      expect(w.misconfigured, name).toBe(true);
      expect(w.describe(), name).toBe(`KMS misconfigured: ${reason}`);
      await expect(w.wrap(KEY, { organizationId: ORG }), name).rejects.toThrow(new KmsError(w.provider, `KMS misconfigured: ${reason}`));
      await expect(w.unwrap('x', 'k', { organizationId: ORG }), name).rejects.toBeInstanceOf(KmsError);
    }
  });

  it('a bad address never reaches the log with its credentials', () => {
    const w = kmsFromEnv({ ENVGUARD_KMS: 'transit', ENVGUARD_KMS_KEY: 'k', ENVGUARD_KMS_TRANSIT_ADDR: 'http://user:SENTINEL@vault.example', ENVGUARD_KMS_TRANSIT_TOKEN: 'SENTINEL' })!;
    expect(w.describe()).not.toContain('SENTINEL');
  });
});

describe('enterprise extension and KMS', () => {
  it('the enterprise extension hands its wrapper to the core regardless of the licence', () => {
    const w = wrapper(fake().f);
    const ext = enterprise({ describe: 'x', read: () => null }, [], w);
    expect(ext.keyWrapper!()).toBe(w);
    expect(enterprise({ describe: 'x', read: () => null }, []).keyWrapper!()).toBeNull();
  });
});
