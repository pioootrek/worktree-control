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
