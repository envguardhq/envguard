/** Shapes of the envguard ui JSON API (packages/cli/src/ui/api.ts). */
import type { ChangeAction, CompareItem, ManifestChange, ReleaseDiff, VarSpec } from '@envguard/core';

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
  profiles: ProfileInfo[];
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
