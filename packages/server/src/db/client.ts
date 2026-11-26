import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type * as schema from './schema.js';

/** Drizzle over node-postgres in production, over PGlite in tests – the same query API. */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
