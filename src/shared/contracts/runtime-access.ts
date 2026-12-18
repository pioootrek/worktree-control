/**
 * Scoped agent runtime actions delivered by A2. Each is granted only explicitly;
 * none implies another and no role bundle grants profiles, configuration or
 * finite test execution. Diagnostics require their own explicit grants; ENV stays separate.
 */
export const runtimeActions = ["projects:read", "claims:manage", "runtime:control", "profiles:select", "config:write", "tests:run", "logs:read", "storage:read", "capacity:read"] as const;
export type RuntimeAction = typeof runtimeActions[number];

export function isRuntimeAction(value: unknown): value is RuntimeAction {
  return typeof value === "string" && (runtimeActions as readonly string[]).includes(value);
}

/** Owner-sponsored delegation of runtime actions on one registered project to one agent. */
export interface RuntimeDelegation {
  principalId: string;
  projectId: string;
  /** Derived from the authenticated owner session; never supplied by the request. */
  sponsorId: string;
  actions: RuntimeAction[];
  revision: number;
  expiresAt: string | null;
  updatedAt: string;
  revokedAt: string | null;
}

/**
 * Immutable per-credential ceiling, fixed when an earlier release issued or
 * rotated the credential. Its issue and rotation were removed (D3-1c, rows
 * 11.21 and 11.22); stored ceilings are still read.
 */
export interface RuntimeCredentialScope {
  credentialId: string;
  projectId: string;
  actions: RuntimeAction[];
  createdAt: string;
}

/** Current effective authority: credential ceiling ∩ active delegation, bounded by both expiries. */
export interface RuntimeAccessEntry {
  projectId: string;
  actions: RuntimeAction[];
  expiresAt: string | null;
}

/** Safe scoped-agent views. Fields are an explicit allowlist; never spread internal records into them. */
export type ScopedClaimRelation = "none" | "own" | "other";
export interface ScopedOwnClaim {
  reservationId: string;
  worktreePath: string;
  expiresAt: string | null;
  maximumExpiresAt: string | null;
}
export interface ScopedProjectSummary {
  id: string;
  name: string;
  port: number;
  actions: RuntimeAction[];
  phase: "stopped" | "starting" | "running" | "stopping" | "failed";
  worktreePath: string | null;
  claim: ScopedClaimRelation;
}
export interface ScopedProjectStatus extends ScopedProjectSummary {
  selectedWorktreePath: string | null;
  startedAt: string | null;
  managedServer: boolean;
  ownClaim: ScopedOwnClaim | null;
}
export interface ScopedWorktree {
  path: string;
  branch: string | null;
  head: string;
  shortHead: string;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  dirty: boolean;
}
export interface ScopedClaimResult {
  projectId: string;
  reservationId: string;
  worktreePath: string;
  expiresAt: string | null;
  maximumExpiresAt: string | null;
  startRequested: boolean;
  error: { code: string; message: string } | null;
  leaseHeld: true;
  /** Null unless the credential also holds projects:read. */
  status: ScopedProjectStatus | null;
}
export interface ScopedRuntimeReceipt {
  schemaVersion: 1;
  operationId: string;
  action: "start" | "restart" | "stop";
  projectId: string;
  reservationId: string;
  outcome: "completed" | "noop" | "failed";
  replayed: boolean;
  observedAt: string;
  port: number;
  claimedWorktreePath: string;
  runtime: { phase: ScopedProjectSummary["phase"]; worktreePath: string | null; startedAt: string | null };
  error: { code: string; message: string } | null;
  leaseHeld: boolean;
}
