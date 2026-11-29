// Pure helpers for the hero's `.env` grid (no DOM, unit-tested in test/grid.test.ts).

export const VARS = [
  'APP_ENV', 'APP_KEY', 'APP_URL', 'APP_DEBUG', 'LOG_LEVEL', 'DATABASE_URL', 'DB_POOL_SIZE', 'REDIS_URL',
  'CACHE_DRIVER', 'QUEUE_DRIVER', 'SESSION_TTL', 'SESSION_SECRET', 'JWT_SECRET', 'SMTP_HOST', 'SMTP_PORT',
  'SMTP_USER', 'SMTP_PASSWORD', 'MAILER', 'MAIL_FROM', 'PAYMENT_API_KEY', 'PAYMENT_WEBHOOK_SECRET',
  'SENTRY_DSN', 'S3_BUCKET', 'S3_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'CDN_URL',
  'OAUTH_CLIENT_ID', 'OAUTH_CLIENT_SECRET', 'STRIPE_PUBLIC_KEY', 'ALLOWED_ORIGINS', 'RATE_LIMIT_RPM',
  'FEATURE_NEW_CHECKOUT', 'TZ', 'PORT', 'HOST', 'WORKER_CONCURRENCY', 'ELASTIC_URL', 'LEGACY_CACHE',
  'MAIL_HOST', 'OTEL_EXPORTER_ENDPOINT', 'ENCRYPTION_KEY',
] as const satisfies readonly string[];

export type CellState = 'ok' | 'add' | 'chg' | 'ren' | 'rem' | 'sec';

/** Integer hash of `n` mapped to [0, 1). Same input, same output. */
export function hash(n: number): number {
  let h = Math.imul(n | 0, 0x9e3779b1);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 2 ** 32;
}

// Cumulative shares: ok 55 %, add 12 %, chg 10 %, ren 8 %, rem 7 %, sec 8 %.
const SHARES: readonly [number, CellState][] = [
  [0.55, 'ok'],
  [0.67, 'add'],
  [0.77, 'chg'],
  [0.85, 'ren'],
  [0.92, 'rem'],
  [1, 'sec'],
];

export function stateFor(index: number): CellState {
  const r = hash(index);
  return SHARES.find(([limit]) => r < limit)?.[1] ?? 'sec';
}

const GLYPHS: Record<CellState, string> = { ok: '', add: '+', chg: '~', ren: '→', rem: '−', sec: '●' };

export function glyph(state: CellState): string {
  return GLYPHS[state];
}

/** 1 at the centre, 0 at and beyond `radius`, smoothstep in between. */
export function falloff(distance: number, radius: number): number {
  const t = Math.min(Math.max(1 - distance / radius, 0), 1);
  return t * t * (3 - 2 * t);
}

/** Exponential decay of `level` toward 0 over `dtMs`. */
export function decay(level: number, dtMs: number, halfLifeMs = 350): number {
  return level * 2 ** (-dtMs / halfLifeMs);
}

/** `#rrggbb` → `hsl()` with the same hue at a new lightness: a diff colour made readable on navy. */
export function tint(hex: string, lightness: number): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.trim().slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d !== 0) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return `hsl(${Math.round(((h * 60) + 360) % 360)} ${Math.round(s * 100)}% ${lightness}%)`;
}
