import type { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { freshPg } from './helpers.js';
import { dropAuditPartitionsBefore, ensureAuditPartitions } from '../src/db/audit-partitions.js';
import { migrate } from '../src/db/migrate.js';
import { uuidv7 } from '../src/ids.js';

const insert = (pg: PGlite, at: string) =>
  pg.query(`insert into audit_events (organization_id, id, occurred_at, actor_type, action) values ($1, $2, $3, 'system', 'publish')`, [uuidv7(), uuidv7(), at]);
const parts = async (pg: PGlite) =>
  (await pg.query<{ n: string }>(`select c.relname as n from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'audit_events'::regclass order by 1`)).rows.map((r) => r.n);

describe('audit partitions', () => {
  it('creates this month and the next two across a year boundary, idempotently', async () => {
    const pg = await freshPg();
    await migrate(pg);
    await ensureAuditPartitions(pg, new Date('2026-11-20T10:00:00Z'));
    await ensureAuditPartitions(pg, new Date('2026-11-20T10:00:00Z'));
    expect(await parts(pg)).toEqual(['audit_events_y2026m11', 'audit_events_y2026m12', 'audit_events_y2027m01']);
    await insert(pg, '2026-11-01T00:00:00Z');
    await insert(pg, '2026-12-31T23:59:59.999Z');
    await insert(pg, '2027-01-31T23:59:59Z'); // next month after next – still prepared
    await expect(insert(pg, '2027-02-01T00:00:00Z')).rejects.toThrow(/no partition/);
    const r = await pg.query<{ n: string }>(`select tableoid::regclass::text as n from audit_events where occurred_at = '2026-12-31T23:59:59.999Z'`);
    expect(r.rows).toEqual([{ n: 'audit_events_y2026m12' }]);
  });

  it('drops only whole months that ended before the cutoff', async () => {
    const pg = await freshPg();
    await migrate(pg);
    await ensureAuditPartitions(pg, new Date('2026-11-05T00:00:00Z'));
    expect(await dropAuditPartitionsBefore(pg, new Date('2026-12-15T00:00:00Z'))).toEqual(['audit_events_y2026m11']);
    expect(await parts(pg)).toEqual(['audit_events_y2026m12', 'audit_events_y2027m01']);
  });
});
