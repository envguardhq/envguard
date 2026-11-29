import type { APIRoute } from 'astro';
import schema from '../../../../schema/envguard-schema-v1.json?raw';

/** The JSON Schema of env.schema.yaml at a stable URL, byte-identical to the repository file (test/agent.test.ts). */
export const GET: APIRoute = () => new Response(schema, { headers: { 'Content-Type': 'application/schema+json' } });
