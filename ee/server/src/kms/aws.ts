/**
 * AWS KMS as the KMS of the vault root key (backup C). KMS does the cryptography (the root key is 32 bytes, well under
 * the 4096-byte Encrypt limit); this only moves bytes. Nothing from the SDK (error message, metadata, credentials,
 * request ids) ever goes into a KmsError or describe(): admins see both verbatim, so only the error name is kept.
 */
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { KmsError, type KeyWrapper } from '@envguardhq/server';

export interface AwsOptions {
  /** Key id, key ARN or alias (an alias or ARN is not secret). */
  keyId: string;
  /** Tests inject a mocked client; otherwise one is created here, once, with the SDK's default credential chain. */
  client?: KMSClient;
}

const TIMEOUT_MS = 10_000;

/** Region of a key ARN, used only when the environment has none. */
const arnRegion = (keyId: string) => /^arn:aws[a-z-]*:kms:([a-z0-9-]+):/.exec(keyId)?.[1];

/** Only a plain exception name is kept: anything else could carry text from the SDK. */
const errorName = (e: unknown) => {
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error';
};

export function awsKms(o: AwsOptions): KeyWrapper {
  const region = process.env.AWS_REGION ? undefined : arnRegion(o.keyId);
  const client = o.client ?? new KMSClient({ ...(region ? { region } : {}), requestHandler: { requestTimeout: TIMEOUT_MS, connectionTimeout: TIMEOUT_MS } });

  async function send<T>(op: 'encrypt' | 'decrypt', run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      throw new KmsError('aws', `AWS KMS ${op} failed: ${errorName(e)}`);
    }
  }

  return {
    provider: 'aws',
    keyRef: o.keyId,
    describe: () => `AWS KMS ${o.keyId}`,
    async wrap(key, ctx) {
      // the encryption context binds the blob to the organization: another organization's unwrap fails
      const r = await send('encrypt', () => client.send(new EncryptCommand({ KeyId: o.keyId, Plaintext: key, EncryptionContext: { organization_id: ctx.organizationId } })));
      if (!r.CiphertextBlob?.length) throw new KmsError('aws', 'AWS KMS encrypt failed: unexpected response');
      return Buffer.from(r.CiphertextBlob).toString('base64'); // the blob is not secret
    },
    async unwrap(wrapped, keyRef, ctx) {
      const r = await send('decrypt', () => client.send(new DecryptCommand({ CiphertextBlob: Buffer.from(wrapped, 'base64'), KeyId: keyRef, EncryptionContext: { organization_id: ctx.organizationId } })));
      const plain = r.Plaintext;
      if (!plain) throw new KmsError('aws', 'AWS KMS decrypt failed: unexpected response');
      const key = new Uint8Array(plain); // a copy: the SDK's buffer may be pooled
      plain.fill(0);
      if (key.length !== 32) {
        key.fill(0);
        throw new KmsError('aws', 'AWS KMS decrypt failed: unexpected key length');
      }
      return key;
    },
  };
}
