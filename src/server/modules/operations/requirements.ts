import {
  isInstallationPermission, isProjectPermission,
  type AccountId, type InstallationPermission, type ProjectId, type ProjectPermission,
} from "@/shared/contracts/operations";
import type { CoordinationSessionRef } from "./coordination-binding";

/**
 * Typed reference to something an operation acts on. Each kind resolves in its
 * own namespace to exactly one project, to "no project" (parentless) or to
 * not-found.
 */
export type ResourceKind =
  | "project" | "registration" | "claim" | "test_run" | "profile" | "knowledge_record" | "worker_attempt"
  | "project_claim" | "schedule" | "remote_request" | "test_intent";
export const resourceKinds: readonly ResourceKind[] = Object.freeze([
  "project", "registration", "claim", "test_run", "profile", "knowledge_record", "worker_attempt",
  "project_claim", "schedule", "remote_request", "test_intent",
]);
/**
 * A typed reference. Kinds added by the slice 4 contract extensions:
 *
 * - `project_claim`: the claim slot of one managed registration; its ID is the
 *   registration ID (D3-4 decision L1). It resolves while the registration
 *   exists, to the registration's current parent project (or to no project,
 *   as a parentless `registration` does), with a `claim` relation whose holder
 *   is `null` when no live claim exists. Absence of a claim is therefore a
 *   resolved, versioned fact, never a missing resource.
 * - `claim`: one claim instance of one registration, identified by the pair
 *   of registration ID and claim ID (fresh for every acquisition); the
 *   canonical encoding of that pair is the one `claim-address.ts` produces.
 *   It resolves only while that exact instance is live (not released, not
 *   expired, not superseded) and belongs to that registration, to the
 *   registration's current parent project, with a `claim` relation naming
 *   its holder. A released, expired, superseded or unknown claim ID is not
 *   found, and so is a claim ID presented with another registration, a
 *   sibling under the same parent project included.
 * - `schedule`: an export schedule or one of its executions, with its durable
 *   owner, or the vacant place of a new schedule in a project, whose owner is
 *   `null` (`schedule-address.ts` encodes the three). Like an empty claim slot,
 *   a vacant place is a resolved fact and never a missing schedule.
 * - `remote_request`: a remote verification request, with its stored submitter.
 * - `worker_attempt`: the execution of such a request by a worker, with the
 *   executor of the registration it was assigned under.
 * - `test_intent`: a saved original test-run intent, with its origin.
 */
export interface ResourceRef { kind: ResourceKind; id: string }

/**
 * A principal stored durably with a resource (a schedule owner, a request
 * submitter, an intent origin). Never a session: an account, or one of the two
 * full-authority actor kinds.
 */
export type StoredPrincipal = { kind: "account"; accountId: AccountId } | { kind: "installation" } | { kind: "operator" };

/**
 * Origin of a saved test-run intent (I1, `intent_origin`). The digest binds the
 * other fields under an explicit digest version (`intentOriginDigest`).
 */
export interface IntentOrigin {
  principal: StoredPrincipal;
  credentialId: string;
  credentialGeneration: number;
  /**
   * The project the intent was saved in, or `null` for an intent on a
   * parentless resource. Always stated explicitly: a missing value is
   * malformed. `intent_origin` requires it to equal the resolved project
   * exactly (`null` matches only `null`).
   */
  projectId: ProjectId | null;
  worktree: string;
  preset: string;
  key: string;
  digest: string;
  digestVersion: number;
}

/**
 * Relation facts used by ownership and assignment predicates. A worker holds
 * no session: long work and a restarted worker outlive one. Every session
 * fact is a complete `CoordinationSessionRef` (ID, session generation and
 * binding), compared whole; there is no session ID or credential ID alone.
 */
export type ResourceRelation =
  | { kind: "claim"; holder: CoordinationSessionRef | null }
  /** The session that started the run, or `null` when it has none. */
  | { kind: "test_run"; origin: CoordinationSessionRef | null }
  /** The one executor that may report the attempt: an agent account, or the installation (`accountId: null`). `null`: nobody any more. */
  | { kind: "worker_attempt"; assignee: { accountId: AccountId | null } | null }
  | { kind: "schedule"; owner: StoredPrincipal | null }
  | { kind: "remote_request"; submitter: StoredPrincipal }
  | { kind: "test_intent"; origin: IntentOrigin };

export interface ResolvedResource {
  readonly ref: ResourceRef;
  /**
   * The project the resource belongs to, or `null` when it explicitly has no
   * project (parentless, for example a registration without a parent
   * project). `null` is a resolved fact, never a missing or malformed value:
   * a resolver states it deliberately and never invents a ProjectId or
   * substitutes another ID. Only full authority can see a parentless
   * resource; to every account it is `not_found`, like a missing one.
   */
  readonly projectId: ProjectId | null;
  /**
   * Changes whenever the resource's project mapping or relation changes, and is
   * never reused for the same reference, including after delete and recreate.
   * Replay and every recheck compare it.
   */
  readonly version: number;
  readonly relation: ResourceRelation | null;
}
/**
 * Resolved resources by slot name. Built by `resolveAll` as a frozen
 * null-prototype record, so no slot name can reach a prototype.
 */
export type ResolvedResources = Readonly<Record<string, ResolvedResource>>;

/**
 * Resource slot names: an identifier of at most 64 characters. Rejects
 * `__proto__`, `constructor` look-alikes with leading underscores, empty names
 * and anything that is not a plain identifier. Checked when an operation is
 * registered and again whenever resources are resolved or compared. The
 * pattern is private and created per call, so no caller can reach or change
 * a shared `RegExp` (its `lastIndex`, flags or methods).
 */
export const isSlotName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value);

export type PredicateName =
  | "claim_holder" | "run_originating_session" | "worker_assignment"
  | "claim_holder_if_claimed" | "schedule_owner" | "request_submitter" | "intent_origin";

export type Requirement =
  | { kind: "authenticated" }
  | { kind: "installation"; permission: InstallationPermission }
  | { kind: "project"; permission: ProjectPermission; resource: string }
  | { kind: "all"; of: readonly Requirement[] }
  /** A query over many projects: items are released per project holding `permission`. */
  | { kind: "collection"; permission: ProjectPermission }
  /**
   * An aggregate: `permission` on at least one current project. Decided at
   * every decision point, independently of collection filtering. Full
   * authority passes, also on an installation without projects.
   */
  | { kind: "any_project"; permission: ProjectPermission }
  /**
   * Every named slot is present and all resolve to one value: the same
   * project, or all no project (parentless, reachable for full authority
   * only). Otherwise `not_found`.
   */
  | { kind: "same_project"; resources: readonly string[] }
  | { kind: "predicate"; predicate: PredicateName; resource: string };

/** The complete requirement of an operation, evaluated at every decision point. */
export interface OperationRequirement {
  require: Requirement;
  /** `false`: agents may never run it, whatever their grants. */
  agents?: false;
  /** Requires a human login within the fresh-login window, from provider evidence. */
  freshLogin?: true;
  /**
   * Requires a live active coordination session (D3-4 decision L5). Every
   * decision point of the operation (first admission, the recheck before an
   * effect, a buffered release, the replay of a retained result) refuses with
   * `unauthenticated`/`coordination_session_required` when the revalidated
   * authority carries no coordination session, after the authority
   * revalidation, the listener exclusion, the release policy and the account
   * gate, and before the grants, any resolution or any record lookup. A
   * presented session that is invalid, closed, expired or changed keeps the
   * revalidation's own refusal. A keyed request's fingerprint also binds the
   * complete session reference (decision L6). Such an operation is never
   * registered on a listener without coordination sessions (`worker`,
   * `offline`).
   */
  liveSession?: true;
}

// Every constructor returns a frozen value, so a requirement shared by an operation cannot be changed by a holder.
export const authenticated = (): Requirement => Object.freeze({ kind: "authenticated" });
export const installation = (permission: InstallationPermission): Requirement => Object.freeze({ kind: "installation", permission });
export const onProject = (permission: ProjectPermission, resource: string): Requirement => Object.freeze({ kind: "project", permission, resource });
export const allOf = (...of: Requirement[]): Requirement => Object.freeze({ kind: "all", of: Object.freeze([...of]) });
export const collection = (permission: ProjectPermission): Requirement => Object.freeze({ kind: "collection", permission });
export const claimHolder = (resource: string): Requirement => Object.freeze({ kind: "predicate", predicate: "claim_holder", resource });
export const runOriginatingSession = (resource: string): Requirement => Object.freeze({ kind: "predicate", predicate: "run_originating_session", resource });
export const workerAssignment = (resource: string): Requirement => Object.freeze({ kind: "predicate", predicate: "worker_assignment", resource });
export const claimHolderIfClaimed = (resource: string): Requirement => Object.freeze({ kind: "predicate", predicate: "claim_holder_if_claimed", resource });
export const scheduleOwner = (resource: string): Requirement => Object.freeze({ kind: "predicate", predicate: "schedule_owner", resource });
/** The stored submitter, or whoever holds installation `workers:manage` (an administrator, full authority). */
export const requestSubmitter = (resource: string): Requirement => Object.freeze({ kind: "predicate", predicate: "request_submitter", resource });
export const intentOrigin = (resource: string): Requirement => Object.freeze({ kind: "predicate", predicate: "intent_origin", resource });
export const anyProject = (permission: ProjectPermission): Requirement => Object.freeze({ kind: "any_project", permission });
export const sameProject = (...resources: string[]): Requirement => Object.freeze({ kind: "same_project", resources: Object.freeze([...resources]) });

const PREDICATES: readonly PredicateName[] = Object.freeze([
  "claim_holder", "run_originating_session", "worker_assignment",
  "claim_holder_if_claimed", "schedule_owner", "request_submitter", "intent_origin",
]);

/**
 * Validates a requirement and returns a deeply frozen copy. Throws `TypeError`
 * for an unknown kind, permission or predicate, a malformed slot name, an
 * empty conjunction or nesting deeper than 16. Used at registration.
 */
export function frozenRequirement(value: unknown, depth = 0): Requirement {
  if (depth > 16 || typeof value !== "object" || value === null) throw new TypeError("Invalid requirement.");
  const source = value as Record<string, unknown>;
  switch (source.kind) {
    case "authenticated": return authenticated();
    case "installation":
      if (!isInstallationPermission(source.permission)) throw new TypeError("Unknown installation permission in requirement.");
      return installation(source.permission);
    case "project":
      if (!isProjectPermission(source.permission)) throw new TypeError("Unknown project permission in requirement.");
      if (!isSlotName(source.resource)) throw new TypeError("Invalid resource slot name in requirement.");
      return onProject(source.permission, source.resource);
    case "collection":
      if (!isProjectPermission(source.permission)) throw new TypeError("Unknown project permission in requirement.");
      return collection(source.permission);
    case "any_project":
      if (!isProjectPermission(source.permission)) throw new TypeError("Unknown project permission in requirement.");
      return anyProject(source.permission);
    case "same_project": {
      const names: unknown = source.resources;
      if (!Array.isArray(names) || names.length < 2 || names.length > 16 || !names.every(isSlotName) || new Set(names).size !== names.length) {
        throw new TypeError("`same_project` needs two to sixteen distinct valid slot names.");
      }
      return sameProject(...(names as string[]));
    }
    case "predicate":
      if (!(PREDICATES as readonly unknown[]).includes(source.predicate)) throw new TypeError("Unknown predicate in requirement.");
      if (!isSlotName(source.resource)) throw new TypeError("Invalid resource slot name in requirement.");
      return Object.freeze({ kind: "predicate", predicate: source.predicate as PredicateName, resource: source.resource });
    case "all": {
      if (!Array.isArray(source.of) || source.of.length === 0) throw new TypeError("A conjunction needs at least one requirement.");
      return allOf(...source.of.map(part => frozenRequirement(part, depth + 1)));
    }
    default: throw new TypeError("Unknown requirement kind.");
  }
}

/** Validated, deeply frozen copy of a complete operation requirement. */
export function frozenOperationRequirement(value: unknown): OperationRequirement {
  if (typeof value !== "object" || value === null) throw new TypeError("Invalid operation requirement.");
  const source = value as Record<string, unknown>;
  if (source.agents !== undefined && source.agents !== false) throw new TypeError("`agents` is either absent or false.");
  if (source.freshLogin !== undefined && source.freshLogin !== true) throw new TypeError("`freshLogin` is either absent or true.");
  if (source.liveSession !== undefined && source.liveSession !== true) throw new TypeError("`liveSession` is either absent or true.");
  return Object.freeze({
    require: frozenRequirement(source.require),
    ...(source.agents === false ? { agents: false as const } : {}),
    ...(source.freshLogin === true ? { freshLogin: true as const } : {}),
    ...(source.liveSession === true ? { liveSession: true as const } : {}),
  });
}

/** Resource slots a requirement refers to. Every slot must be resolved before a decision. */
export function requiredSlots(requirement: Requirement): string[] {
  switch (requirement.kind) {
    case "project": case "predicate": return [requirement.resource];
    case "same_project": return [...requirement.resources];
    case "all": return [...new Set(requirement.of.flatMap(requiredSlots))];
    default: return [];
  }
}

/**
 * Every collection permission of a requirement. Release of a collection item
 * requires all of them on the item's project, plus visibility.
 */
export function collectionPermissions(requirement: Requirement): ProjectPermission[] {
  if (requirement.kind === "collection") return [requirement.permission];
  if (requirement.kind === "all") return [...new Set(requirement.of.flatMap(collectionPermissions))];
  return [];
}

/** Whether a requirement contains an `any_project` part (the runner then reads the current project list). */
export function usesAnyProject(requirement: Requirement): boolean {
  if (requirement.kind === "any_project") return true;
  return requirement.kind === "all" && requirement.of.some(usesAnyProject);
}

/** Every predicate part of a requirement (a requirement is a conjunction, so each one must hold). */
export function predicatesOf(requirement: Requirement): { predicate: PredicateName; resource: string }[] {
  if (requirement.kind === "predicate") return [{ predicate: requirement.predicate, resource: requirement.resource }];
  if (requirement.kind === "all") return requirement.of.flatMap(predicatesOf);
  return [];
}
