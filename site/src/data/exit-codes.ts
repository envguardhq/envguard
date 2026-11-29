/** CLI exit codes (CLAUDE.md decision 8, packages/cli/src/exit-codes.ts). Wording follows the README table; test/exit-codes.test.ts keeps them in sync. */
export const EXIT_CODES: { code: number; meaning: string }[] = [
  { code: 0, meaning: 'OK' },
  { code: 1, meaning: 'unexpected error' },
  { code: 2, meaning: 'invalid usage' },
  { code: 3, meaning: 'sync required' },
  { code: 4, meaning: 'invalid values' },
  { code: 5, meaning: 'warnings only (with --strict)' },
  { code: 6, meaning: 'target unreachable' },
  { code: 7, meaning: 'manifest not found' },
  { code: 8, meaning: 'authentication' },
  { code: 9, meaning: 'waiting for approval (Enterprise)' },
];
