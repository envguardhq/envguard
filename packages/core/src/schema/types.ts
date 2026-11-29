/**
 * Types for env.schema.yaml and env.manifest.json.
 * Source of truth: docs/ANALYSIS.md → "Schéma (env.schema.yaml) a manifest".
 */

export type Kind = 'secret' | 'select' | 'string' | 'url' | 'email' | 'number' | 'port' | 'boolean';

/** `hex:32`, `base64:32`, `base64url:32`, `alnum:24` or `uuid`. */
export type GenerateSpec = `${'hex' | 'base64' | 'base64url' | 'alnum'}:${number}` | 'uuid';

export interface VarOverrides {
  required?: boolean;
  default?: string | number | boolean;
}

export interface VarSpec {
  kind: Kind;
  required?: boolean; // default: true
  default?: string | number | boolean;
  options?: string[]; // select only
  pattern?: string;
  min?: number;
  max?: number;
  generate?: GenerateSpec; // secret only
  label?: string;
  hint?: string;
  description?: string;
  placeholder?: string;
  env?: Record<string, VarOverrides>;
  source?: `vault:${string}`;
  since?: string;
  deprecated?: string;
}

export type Migration =
  | { since: string; rename: string; to: string }
  | { since: string; remove: string; reason?: string };

export interface Manifest {
  /** Format version. The integer part is the major version; readers reject a higher major. */
  manifestVersion: number;
  project: string;
  version: string;
  gitSha?: string;
  createdAt: string;
  vars: Record<string, VarSpec>;
  migrations: Migration[];
  sha256: string;
}
