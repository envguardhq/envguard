import { defineConfig } from 'drizzle-kit';

// Generates SQL migrations from src/db/schema.ts. Review every file, then commit it; nothing syncs the schema automatically.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: process.env.DRIZZLE_OUT ?? './migrations',
});
