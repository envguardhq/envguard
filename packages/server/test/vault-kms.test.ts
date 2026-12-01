import { describe, expect, it } from 'vitest';
import { enterpriseWritable, type EditionInfo } from '../src/edition.js';
import { vaultConfig } from '../src/db/schema.js';
import { setup } from './helpers.js';

const KEY_CHECK = 'a'.repeat(64);
const base = { backupMethod: 'kms', keyCheck: KEY_CHECK, confirmedAt: new Date('2026-11-26T07:00:00Z') };

describe('vault_config KMS columns', () => {
  it('vault_config refuses kms without all three kms columns and accepts a complete row', async () => {
    const t = await setup();
    const organizationId = await t.org('A');
    const incomplete = { organizationId, ...base, kmsProvider: 'aws', kmsKeyRef: 'arn:aws:kms:eu-1:1:key/x' };
    await expect(t.db.insert(vaultConfig).values(incomplete)).rejects.toThrow();
    await t.db.insert(vaultConfig).values({ ...incomplete, wrappedRootKey: 'wrapped' });
    const [row] = await t.db.select().from(vaultConfig);
    expect(row).toMatchObject({ backupMethod: 'kms', kmsProvider: 'aws', wrappedRootKey: 'wrapped', emergencyBundle: false });

    const other = await t.org('B');
    await expect(t.db.insert(vaultConfig).values({ organizationId: other, ...base, kmsProvider: 'gcp', kmsKeyRef: 'k', wrappedRootKey: 'w' })).rejects.toThrow();
    // a non-kms method must not carry kms columns
    await expect(t.db.insert(vaultConfig).values({ organizationId: other, ...base, backupMethod: 'bundle', kmsProvider: 'aws', kmsKeyRef: 'k', wrappedRootKey: 'w' })).rejects.toThrow();
  });
});

describe('enterpriseWritable', () => {
  it('enterpriseWritable mirrors the ee guard', () => {
    const ent = (state: 'valid' | 'grace' | 'expired'): EditionInfo => ({ edition: 'enterprise', license: { state } });
    expect(enterpriseWritable({ edition: 'community' })).toBe('enterprise_required');
    expect(enterpriseWritable(ent('expired'))).toBe('license_expired');
    expect(enterpriseWritable(ent('valid'))).toBeNull();
    expect(enterpriseWritable(ent('grace'))).toBeNull();
  });
});
