import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KmsError } from '@envguardhq/server';
import { enterprise } from '../src/extension.js';
import { awsKms, kmsFromEnv, transitKms } from '../src/kms/index.js';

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
      ['aws no key', { ENVGUARD_KMS: 'aws' }, 'ENVGUARD_KMS_KEY is missing'],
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

describe('aws kms', () => {
  const KEY_ID = 'arn:aws:kms:eu-west-1:111122223333:key/abcd';
  const blob = (s: string) => new TextEncoder().encode(s);
  afterEach(() => vi.unstubAllEnvs());

  it('aws wraps with the organization as encryption context and unwraps with the stored key id', async () => {
    const client = new KMSClient({ region: 'eu-west-1' });
    const mock = mockClient(client);
    mock.on(EncryptCommand).resolves({ CiphertextBlob: blob('sealed') });
    mock.on(DecryptCommand).resolves({ Plaintext: KEY.slice() });
    const w = awsKms({ keyId: KEY_ID, client });
    expect(w.provider).toBe('aws');
    expect(w.keyRef).toBe(KEY_ID);
    expect(w.describe()).toBe(`AWS KMS ${KEY_ID}`);

    const wrapped = await w.wrap(KEY, { organizationId: ORG });
    expect(wrapped).toBe(b64('sealed'));
    const enc = mock.commandCalls(EncryptCommand)[0]!.args[0].input;
    expect(enc).toMatchObject({ KeyId: KEY_ID, EncryptionContext: { organization_id: ORG } });
    expect(Buffer.from(enc.Plaintext as Uint8Array)).toEqual(Buffer.from(KEY));

    const key = await w.unwrap(wrapped, 'arn:aws:kms:eu-west-1:111122223333:key/stored', { organizationId: ORG });
    expect(key).toEqual(KEY);
    const dec = mock.commandCalls(DecryptCommand)[0]!.args[0].input;
    expect(dec).toMatchObject({ KeyId: 'arn:aws:kms:eu-west-1:111122223333:key/stored', EncryptionContext: { organization_id: ORG } });
    expect(Buffer.from(dec.CiphertextBlob as Uint8Array).toString()).toBe('sealed');
  });

  it('aws unwrap with an alias leaves KeyId out (a re-pointed alias still unwraps); with a key ARN or id it sends KeyId', async () => {
    const client = new KMSClient({ region: 'eu-west-1' });
    const mock = mockClient(client);
    mock.on(DecryptCommand).callsFake(() => ({ Plaintext: KEY.slice() }));
    const w = awsKms({ keyId: 'alias/envguard', client });
    const refs = ['alias/envguard', 'arn:aws:kms:eu-west-1:111122223333:alias/envguard', KEY_ID, 'abcd-1234'];
    for (const ref of refs) await w.unwrap('c2VhbGVk', ref, { organizationId: ORG });
    const inputs = mock.commandCalls(DecryptCommand).map((c) => c.args[0].input);
    expect(inputs.map((i) => 'KeyId' in i)).toEqual([false, false, true, true]);
    expect(inputs.slice(2).map((i) => i.KeyId)).toEqual([KEY_ID, 'abcd-1234']);
    for (const i of inputs) expect(i.EncryptionContext).toEqual({ organization_id: ORG });
  });

  it('aws unwrap returns a fresh array, zeroes the SDK buffer and insists on 32 bytes', async () => {
    const client = new KMSClient({ region: 'eu-west-1' });
    const mock = mockClient(client);
    const sdk = Buffer.from(KEY);
    mock.on(DecryptCommand).resolvesOnce({ Plaintext: sdk }).resolvesOnce({ Plaintext: new Uint8Array(16).fill(9) }).resolvesOnce({});
    const w = awsKms({ keyId: KEY_ID, client });
    const key = await w.unwrap('c2VhbGVk', KEY_ID, { organizationId: ORG });
    expect(key).toEqual(KEY);
    expect(key.buffer).not.toBe(sdk.buffer);
    expect([...sdk]).toEqual(new Array(32).fill(0));
    await expect(w.unwrap('c2VhbGVk', KEY_ID, { organizationId: ORG })).rejects.toThrow(new KmsError('aws', 'AWS KMS decrypt failed: unexpected key length'));
    await expect(w.unwrap('c2VhbGVk', KEY_ID, { organizationId: ORG })).rejects.toThrow(new KmsError('aws', 'AWS KMS decrypt failed: unexpected response'));
  });

  it('aws errors carry only the error name', async () => {
    const client = new KMSClient({ region: 'eu-west-1' });
    const mock = mockClient(client);
    const err = Object.assign(new Error('SENTINEL arn:aws:iam::1:user/x secret'), { name: 'AccessDeniedException', $metadata: { requestId: 'SENTINEL' } });
    mock.on(EncryptCommand).rejects(err);
    mock.on(DecryptCommand).rejects(Object.assign(new Error('SENTINEL'), { name: 'SENTINEL bad name' }));
    const w = awsKms({ keyId: KEY_ID, client });
    const e1 = await w.wrap(KEY, { organizationId: ORG }).catch((e: unknown) => e);
    expect(e1).toEqual(new KmsError('aws', 'AWS KMS encrypt failed: AccessDeniedException'));
    const e2 = await w.unwrap('c2VhbGVk', KEY_ID, { organizationId: ORG }).catch((e: unknown) => e);
    expect(e2).toEqual(new KmsError('aws', 'AWS KMS decrypt failed: Error (check AWS region and credentials)'));
    for (const e of [e1, e2]) expect(JSON.stringify([(e as Error).message, (e as Error).stack?.split('\n')[0]])).not.toContain('SENTINEL');
  });

  it('aws region comes from the key ARN when AWS_REGION is not set', async () => {
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    const mock = mockClient(KMSClient);
    mock.on(EncryptCommand).resolves({ CiphertextBlob: blob('x') });
    await awsKms({ keyId: 'arn:aws:kms:ap-south-1:111122223333:key/abcd' }).wrap(KEY, { organizationId: ORG });
    const used = mock.send.thisValues[0] as KMSClient;
    expect(await used.config.region()).toBe('ap-south-1');
    expect(await used.config.maxAttempts()).toBe(1); // no SDK retries: a locked vault must not wait 3 × 10 s (I1)
    mock.restore();
  });

  it('aws leaves the region to the environment when AWS_REGION is set', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-2');
    const mock = mockClient(KMSClient);
    mock.on(EncryptCommand).resolves({ CiphertextBlob: blob('x') });
    await awsKms({ keyId: 'arn:aws:kms:ap-south-1:111122223333:key/abcd' }).wrap(KEY, { organizationId: ORG });
    expect(await (mock.send.thisValues[0] as KMSClient).config.region()).toBe('us-east-2');
    mock.restore();
  });

  it('kmsFromEnv builds the AWS wrapper for ENVGUARD_KMS=aws', async () => {
    const client = new KMSClient({ region: 'eu-west-1' });
    const mock = mockClient(client);
    mock.on(EncryptCommand).resolves({ CiphertextBlob: blob('sealed') });
    const w = kmsFromEnv({ ENVGUARD_KMS: 'aws', ENVGUARD_KMS_KEY: 'alias/envguard' }, { awsClient: client })!;
    expect(w.misconfigured).toBeFalsy();
    expect(w.provider).toBe('aws');
    expect(w.keyRef).toBe('alias/envguard');
    expect(w.describe()).toBe('AWS KMS alias/envguard');
    await w.wrap(KEY, { organizationId: ORG });
    await w.wrap(KEY, { organizationId: ORG });
    expect(mock.commandCalls(EncryptCommand)).toHaveLength(2);
    expect(kmsFromEnv({ ENVGUARD_KMS: 'aws' })).toMatchObject({ misconfigured: true, provider: 'aws' });
  });

  it('the AWS client is created once, not per call', async () => {
    vi.stubEnv('AWS_REGION', 'eu-west-1');
    const mock = mockClient(KMSClient);
    mock.on(EncryptCommand).resolves({ CiphertextBlob: blob('x') });
    const w = kmsFromEnv({ ENVGUARD_KMS: 'aws', ENVGUARD_KMS_KEY: 'alias/envguard' })!;
    await w.wrap(KEY, { organizationId: ORG });
    await w.wrap(KEY, { organizationId: ORG });
    expect(mock.send.thisValues[0]).toBe(mock.send.thisValues[1]);
    mock.restore();
  });
});
