import { compileManifest, loadSchema, type Manifest } from '../src/index.js';

/** Builds a manifest from inline YAML; throws on schema errors so tests fail loudly. */
export async function manifest(yaml: string, version = '1.0.0', project = 'shop'): Promise<Manifest> {
  const { schema, errors } = loadSchema(yaml);
  if (errors.length) throw new Error(errors.map((e) => `${e.line}: ${e.message}`).join('\n'));
  return compileManifest(schema, { project, version, createdAt: '2026-11-26T00:00:00Z' });
}

/** A value that must never show up in any output. */
export const SENTINEL = 'sentinel-5f3a9c-do-not-print';
