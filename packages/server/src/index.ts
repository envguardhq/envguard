#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import type { Db } from './db/client.js';
import * as schema from './db/schema.js';
import { main, type ServerIo } from './main.js';

const io: ServerIo = {
  env: process.env,
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  now: () => new Date(),
  cwd: process.cwd(),
  async stdin() {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  },
  defaultWebDir: fileURLToPath(new URL('../../cli/dist/web', import.meta.url)),
  async connect(url) {
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    return {
      db: drizzle(pool, { schema }) as unknown as Db,
      sql: pool,
      dedicated: () => pool.connect(),
      close: () => pool.end(),
    };
  },
  listen: (app, port, host, onReady) =>
    new Promise((resolve) => {
      const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => onReady(`http://${host === '127.0.0.1' || host === '0.0.0.0' ? 'localhost' : host}:${info.port}`));
      const stop = () => server.close(() => resolve());
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }),
};

process.exitCode = await main(process.argv.slice(2), io);
