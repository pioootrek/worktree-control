/**
 * The runtime actions in the delegations, credential ceilings and memberships
 * that earlier releases stored. No decision grants anything from them.
 */
export const runtimeActions = ["projects:read", "claims:manage", "runtime:control", "profiles:select", "config:write", "tests:run", "logs:read", "storage:read", "capacity:read"] as const;
export type RuntimeAction = typeof runtimeActions[number];
