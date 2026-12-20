import type { SessionDescription } from "@/features/projects/project-reads-client";
import type { KnowledgeCredential, KnowledgeIdentity } from "./knowledge-client";

/**
 * View-only helpers of the Knowledge feature. Nothing here authorizes: the
 * controller decides every request, and these values only key remounts and
 * choose which controls a view offers.
 */

const credentialKeys = new WeakMap<object, string>();
let credentialSequence = 0;

/**
 * A remount key for one mounted session's credential handle. It is derived
 * from the handle's identity alone, never from a credential value, so it can
 * appear in React keys and comparison strings without carrying a secret.
 */
export function credentialKey(token: KnowledgeCredential): string {
  if (typeof token !== "object" || token === null) return "none";
  let key = credentialKeys.get(token);
  if (!key) {
    credentialSequence += 1;
    key = `session-${credentialSequence}`;
    credentialKeys.set(token, key);
  }
  return key;
}

const sameList = <T,>(left: readonly T[], right: readonly T[]) => left.length === right.length && left.every((item, index) => item === right[index]);

function sameDescription(left: SessionDescription, right: SessionDescription): boolean {
  return left.actor.kind === right.actor.kind && left.actor.accountId === right.actor.accountId
    && left.mode === right.mode && left.listener === right.listener && left.fullAuthority === right.fullAuthority
    && sameList(left.installationPermissions, right.installationPermissions)
    && left.projectsTruncated === right.projectsTruncated
    && left.freshLogin.state === right.freshLogin.state && left.freshLogin.validUntil === right.freshLogin.validUntil
    && left.projects.length === right.projects.length
    && left.projects.every((project, index) => project.projectId === right.projects[index].projectId && sameList(project.permissions, right.projects[index].permissions));
}

/** True when nothing a view reads changed, so reads keyed on the identity object do not repeat. */
export function sameKnowledgeIdentity(current: KnowledgeIdentity | null, next: KnowledgeIdentity): boolean {
  return current !== null && current.principal.id === next.principal.id && current.principal.kind === next.principal.kind
    && current.installationAuthority === next.installationAuthority && sameDescription(current.description, next.description);
}

/** Whether the description lists a permission on a project: `unknown` when a truncated description leaves the project out. */
type Held = "held" | "missing" | "unknown";
function projectPermission(description: SessionDescription, projectId: string, permission: string): Held {
  const entry = description.projects.find(project => project.projectId === projectId);
  if (!entry) return description.projectsTruncated ? "unknown" : "missing";
  return (entry.permissions as readonly string[]).includes(permission) ? "held" : "missing";
}
function projectPermissions(description: SessionDescription, projectId: string, permissions: readonly string[]): Held {
  const states = permissions.map(permission => projectPermission(description, projectId, permission));
  return states.includes("missing") ? "missing" : states.includes("unknown") ? "unknown" : "held";
}

/**
 * Which approval control the memory view offers. `allowed`: full authority,
 * or a human whose description lists `knowledge:approve` and `knowledge:read`
 * on the project (or a truncated description that leaves it out) with a fresh
 * login. `relogin`: the same human with a stale login. `denied`: an agent, or
 * a listed project without those permissions.
 */
export type KnowledgeApprovalHint = "allowed" | "relogin" | "denied";
export function approvalHint(identity: KnowledgeIdentity, projectId: string): KnowledgeApprovalHint {
  const { description } = identity;
  if (identity.installationAuthority) return "allowed";
  if (description.actor.kind !== "human") return "denied";
  if (projectPermissions(description, projectId, ["knowledge:approve", "knowledge:read"]) === "missing") return "denied";
  const fresh = description.freshLogin.state;
  if (fresh === "stale") return "relogin";
  return fresh === "satisfied" || fresh === "exempt" ? "allowed" : "denied";
}

/** Whether the task view offers a context export: false only when the description lists the project without `knowledge:export` and `knowledge:read`. */
export function exportHint(identity: KnowledgeIdentity, projectId: string): boolean {
  return identity.installationAuthority || projectPermissions(identity.description, projectId, ["knowledge:export", "knowledge:read"]) !== "missing";
}
