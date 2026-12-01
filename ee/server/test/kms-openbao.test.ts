import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KmsError } from '@envguardhq/server';
import { kmsFromEnv } from '../src/kms/index.js';

/**
 * Against a real OpenBao (skipped without OPENBAO_ADDR):
 *   docker run -d --rm --name eg-openbao -p 8200:8200 -e BAO_DEV_ROOT_TOKEN_ID=dev openbao/openbao server -dev
 *   OPENBAO_ADDR=http://127.0.0.1:8200 OPENBAO_TOKEN=dev pnpm vitest run ee/server/test/kms-openbao.test.ts
 */
const addr = process.env.OPENBAO_ADDR;
const token = process.env.OPENBAO_TOKEN ?? 'dev';

describe.skipIf(!addr)('transit against OpenBao', () => {
  it('wraps, unwraps, and another organization fails', async () => {
    const admin = (path: string, body: unknown) => fetch(`${addr}/v1/${path}`, { method: 'POST', headers: { 'x-vault-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const mount = `eg-${randomBytes(4).toString('hex')}`;
    expect((await admin(`sys/mounts/${mount}`, { type: 'transit' })).status).toBeLessThan(300);
    expect((await admin(`${mount}/keys/envguard`, { type: 'aes256-gcm96' })).status).toBeLessThan(300);

    const w = kmsFromEnv({ ENVGUARD_KMS: 'transit', ENVGUARD_KMS_KEY: 'envguard', ENVGUARD_KMS_TRANSIT_ADDR: addr, ENVGUARD_KMS_TRANSIT_MOUNT: mount, ENVGUARD_KMS_TRANSIT_TOKEN: token })!;
    expect(w.misconfigured).toBeFalsy();
    const key = new Uint8Array(randomBytes(32));
    const blob = await w.wrap(key, { organizationId: 'org-a' });
    expect(blob).toMatch(/^vault:v1:/);
    expect(await w.unwrap(blob, w.keyRef, { organizationId: 'org-a' })).toEqual(key);
    await expect(w.unwrap(blob, w.keyRef, { organizationId: 'org-b' })).rejects.toBeInstanceOf(KmsError);
  });
});
