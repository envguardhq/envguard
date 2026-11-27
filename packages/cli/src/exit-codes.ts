/** Exit codes – binding contract for bash deploy scripts (docs/ANALYSIS.md → CLI príkazy). */
export const ExitCode = {
  Ok: 0,
  Unexpected: 1,
  Usage: 2,
  SyncRequired: 3,
  InvalidValues: 4,
  WarningsOnly: 5,
  TargetUnreachable: 6,
  ManifestNotFound: 7,
  AuthFailed: 8,
  /** Enterprise four-eyes: the release is not approved for this protected environment yet (server answers once approvals exist). */
  ApprovalPending: 9,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];
