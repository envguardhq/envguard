/**
 * Monthly partitions of audit_events (UTC months), named audit_events_y2026m11.
 * The server creates the current month and the next ones at start and again whenever a write lands in a month it has
 * not prepared yet (a server running across midnight of the 1st). There is no DEFAULT partition on purpose: rows in it
 * would block creating the real partition later.
 */
import type { SqlClient } from './migrate.js';

const name = (y: number, m: number) => `audit_events_y${y}m${String(m + 1).padStart(2, '0')}`;
const monthStart = (y: number, m: number) => new Date(Date.UTC(y, m, 1)).toISOString();

/** Creates partitions for the month of `from` and the following `ahead` months. Idempotent. */
export async function ensureAuditPartitions(client: SqlClient, from: Date, ahead = 2): Promise<void> {
  for (let i = 0; i <= ahead; i++) {
    const y = from.getUTCFullYear();
    const m = from.getUTCMonth() + i;
    const d = new Date(Date.UTC(y, m, 1));
    const [py, pm] = [d.getUTCFullYear(), d.getUTCMonth()];
    await client.query(
      `create table if not exists ${name(py, pm)} partition of audit_events for values from ('${monthStart(py, pm)}') to ('${monthStart(py, pm + 1)}')`,
    );
  }
}

/** Drops whole months that ended before `cutoff` (Community keeps 90 days). Returns the dropped partition names. */
export async function dropAuditPartitionsBefore(client: SqlClient, cutoff: Date): Promise<string[]> {
  const parts = await client.query<{ name: string }>(
    `select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'audit_events'::regclass`,
  );
  const dropped: string[] = [];
  for (const { name: part } of parts.rows) {
    const m = /^audit_events_y(\d{4})m(\d{2})$/.exec(part);
    if (!m) continue;
    const end = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1)); // month index m[2] is 1-based → start of next month
    if (end <= cutoff) {
      await client.query(`drop table ${part}`);
      dropped.push(part);
    }
  }
  return dropped.sort();
}
