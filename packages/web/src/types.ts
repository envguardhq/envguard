/** Shapes of the envguard ui JSON API (packages/cli/src/ui/api.ts). */
import type { ChangeAction, CompareItem, Manifest, ManifestChange, ReleaseDiff, VarSpec } from '@envguardhq/core';

export interface ProfileInfo {
  name: string;
  target?: string;
  confirm?: boolean;
  env?: string;
  error?: string;
}

export interface Info {
  cliVersion: string;
  project: string | null;
  versions: string[];
  latest: string | null;
  /** env.schema.yaml exists (the Schema screen offers the working copy) */
  schemaWorking?: boolean;
  profiles: ProfileInfo[];
}

/** A problem in env.schema.yaml, as GET /api/schema reports it and the Schema Inspector lists it. */
export interface SchemaError {
  line: number;
  col: number;
  path: string;
  message: string;
}

/** GET /api/schema: exported manifests (redacted, semver ascending) and the compiled working copy or its errors. */
export interface SchemaResponse {
  manifests: Manifest[];
  working: Manifest | null;
  workingErrors: SchemaError[];
}

export type DiffRow = ManifestChange & { action: ChangeAction; spec: VarSpec | null };
export type ReleaseDiffResponse = Omit<ReleaseDiff, 'changes'> & {
  changes: DiffRow[];
  actions: Record<ChangeAction, number>;
};

export interface Side {
  profile: string;
  target: string;
  exists: boolean;
  version: string | null;
  confirm: boolean;
}

export type CompareRow = CompareItem & { since: string | null; removedSince: string | null; renamedTo?: string | null };

export interface CompareResponse {
  manifestVersion: string;
  left: Side;
  right: Side;
  items: CompareRow[];
  rightCheck: {
    exitCode: number;
    summary: Record<string, number>;
    needsInput: string[];
    missing: string[];
    renamed: { from: string; to: string }[];
    deprecated: string[];
    invalid: string[];
  };
}

export interface SyncPlanView {
  planId: string;
  profile: string;
  target: string;
  confirm: boolean;
  fromVersion: string | null;
  toVersion: string;
  upToDate: boolean;
  renames: { from: string; to: string; since: string }[];
  removals: { key: string; since: string; reason?: string }[];
  removedAction: 'comment' | 'remove' | 'keep';
  generate: { key: string; generate: string; label: string | null }[];
  ask: {
    key: string;
    kind: string;
    reason: 'missing' | 'invalid';
    message: string | null;
    label: string | null;
    hint: string | null;
    placeholder: string | null;
    options: string[] | null;
    pattern: string | null;
    default: string | null;
    sensitive: boolean;
  }[];
  updateDefaults: { key: string; to: string }[];
  invalidLines: number[];
}

export interface SyncResult {
  ok: true;
  written: boolean;
  backup?: string | null;
  check?: { exitCode: number };
}
