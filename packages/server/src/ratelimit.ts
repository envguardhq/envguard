/** Per-client limits for public endpoints (Send recipient, sign-in) and the client IP behind them (SEC-04, SEC-11). */
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Ctx } from './http.js';

/**
 * Fixed window per key. ponytail: in-memory, per process – with several instances each has its own buckets; move to
 * PostgreSQL (ANALYSIS: rate limiting in PostgreSQL) when the server runs as more than one process.
 */
export function rateLimiter(now: () => Date, max = 30, windowMs = 60_000) {
  const hits = new Map<string, { n: number; until: number }>();
  return (key: string) => {
    const t = now().getTime();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.until <= t) hits.delete(k);
    const h = hits.get(key);
    if (!h || h.until <= t) {
      hits.set(key, { n: 1, until: t + windowMs });
      return true;
    }
    h.n += 1;
    return h.n <= max;
  };
}

/**
 * The client's IP: the socket address, or – with ENVGUARD_TRUST_PROXY – the first X-Forwarded-For entry. The first
 * entry is only trustworthy when the proxy replaces the header (not when it appends to what the client sent).
 * null when unknown (app.request in tests has no socket).
 */
export function clientIp(c: Ctx, trustProxy: boolean): string | null {
  if (trustProxy) {
    const first = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}
