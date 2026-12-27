/**
 * The runtime actions in the delegations, credential ceilings and memberships
 * that earlier releases stored. No decision grants anything from them.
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
  /** The owner whose session delegated it. */
  sponsorId: string;
  actions: RuntimeAction[];
  revision: number;
  expiresAt: string | null;
  updatedAt: string;
  revokedAt: string | null;
}

/** Immutable per-credential ceiling, fixed when an earlier release issued or rotated the credential. */
export interface RuntimeCredentialScope {
  credentialId: string;
  projectId: string;
  actions: RuntimeAction[];
  createdAt: string;
}
