import type { AccountId, ProjectId } from "@/shared/contracts/operations";
import type { CredentialRef } from "./authentication-context";
import { copySession, sameSession } from "./coordination-binding";
import { OperationError } from "./errors";
import {
  isSlotName, resourceKinds,
  type IntentOrigin, type ResolvedResource, type ResolvedResources, type ResourceRef, type ResourceRelation, type StoredPrincipal,
} from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * Port mapping typed references to their current project. Called inside an
 * admitted phase. Each kind is looked up only in its own namespace: an ID that
 * happens to exist in another namespace is not found here.
 */
export interface ResourceResolver {
  /**
   * Exactly one current mapping, or `null` for not-found. `at` (D3-5) is the
   * runner's phase time: a resolution that depends on time (a claim's expiry)
   * evaluates it at `at.now`, the same sample the phase's decision, handler
   * and store share, never at a clock sample of its own. Without `at` (a
   * caller outside a runner phase) the resolver may read its own clock.
   */
  resolve(ref: ResourceRef, at?: ResolutionTime): ResolvedResource | null;
  /** Every current project, for collection queries. Released only after per-item filtering. */
  listProjects(): readonly ProjectId[];
}

/** The phase time a resolution is evaluated at (D3-5): milliseconds of the runtime clock, sampled once per phase. */
export interface ResolutionTime {
  readonly now: number;
  /** Only a test_intent lookup needs the revalidated caller to address the stored proof. */
  readonly intentCaller?: { readonly principal: StoredPrincipal; readonly credential: CredentialRef };
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** Deep, frozen copy of a stored principal; `undefined` when malformed. Reads own data properties only. */
export function copyPrincipal(value: unknown): StoredPrincipal | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const kind = own(value, "kind");
  if (kind === "installation" || kind === "operator") return Object.freeze({ kind });
  if (kind !== "account") return undefined;
  const accountId = own(value, "accountId");
  return isText(accountId) ? Object.freeze({ kind, accountId: accountId as AccountId }) : undefined;
}

/**
 * Deep, frozen copy of an intent origin; `undefined` when malformed. The
 * project is a non-empty string or an explicit `null` (an intent on a
 * parentless resource); a missing or `undefined` project, like any other
 * value, is malformed.
 */
function copyOrigin(value: unknown): IntentOrigin | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const principal = copyPrincipal(own(value, "principal"));
  const fields = ["credentialId", "worktree", "preset", "key", "digest"].map(name => own(value, name));
  const projectId = own(value, "projectId");
  const credentialGeneration = own(value, "credentialGeneration"), digestVersion = own(value, "digestVersion");
  if (!principal || !fields.every(isText) || !(projectId === null || isText(projectId))
    || !Number.isSafeInteger(credentialGeneration) || !Number.isSafeInteger(digestVersion)) return undefined;
  const [credentialId, worktree, preset, key, digest] = fields as string[];
  return Object.freeze({
    principal, credentialId, credentialGeneration: credentialGeneration as number, projectId: projectId as ProjectId | null,
    worktree, preset, key, digest, digestVersion: digestVersion as number,
  });
}

/** Deep, frozen copy of a relation; `undefined` when malformed. */
export function copyRelation(value: unknown): ResourceRelation | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  switch (source.kind) {
    case "claim": {
      const holder = copySession(source.holder);
      return holder === undefined ? undefined : Object.freeze({ kind: "claim", holder });
    }
    case "test_run": {
      // A complete session reference or an explicit `null`; the legacy `{ sessionId, credentialId }` origin is malformed.
      const origin = copySession(source.origin);
      return origin === undefined ? undefined : Object.freeze({ kind: "test_run", origin });
    }
    case "worker_attempt": {
      if (source.assignee === null) return Object.freeze({ kind: "worker_attempt", assignee: null });
      if (typeof source.assignee !== "object" || source.assignee === undefined) return undefined;
      const assignee = source.assignee as object;
      // Exactly `{ accountId, session }`: the legacy `{ accountId, sessionId }` assignee, or one with both, is malformed.
      const keys = Reflect.ownKeys(assignee);
      if (keys.length !== 2 || !keys.includes("accountId") || !keys.includes("session")) return undefined;
      const accountId = own(assignee, "accountId");
      const session = copySession(own(assignee, "session"));
      if (!(accountId === null || isText(accountId)) || !session) return undefined;
      return Object.freeze({ kind: "worker_attempt", assignee: Object.freeze({ accountId: accountId as AccountId | null, session }) });
    }
    case "schedule": {
      const owner = source.owner === null ? null : copyPrincipal(source.owner);
      return owner !== undefined ? Object.freeze({ kind: "schedule", owner }) : undefined;
    }
    case "remote_request": {
      const submitter = copyPrincipal(source.submitter);
      return submitter ? Object.freeze({ kind: "remote_request", submitter }) : undefined;
    }
    case "test_intent": {
      const origin = copyOrigin(source.origin);
      return origin ? Object.freeze({ kind: "test_intent", origin }) : undefined;
    }
    default: return undefined;
  }
}

const invalidSlots = () => new OperationError("internal", "invalid_resource_slot");

/** Data value of an own property, never an accessor and never anything inherited. */
function own(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** Slot names of a plain record: every own key, validated. Throws `internal`/`invalid_resource_slot`. */
function slotsOf(record: unknown): string[] {
  if (typeof record !== "object" || record === null) throw invalidSlots();
  const prototype: unknown = Object.getPrototypeOf(record);
  // A `__proto__` literal key makes the reference the prototype; it would otherwise vanish from every check.
  if (prototype !== null && prototype !== Object.prototype) throw invalidSlots();
  const keys = Reflect.ownKeys(record);
  if (!keys.every(isSlotName)) throw invalidSlots();
  return keys as string[];
}

/** Syntax errors of a reference, most general first. The reported reason is the first one any reference has. */
const SYNTAX_REASONS = Object.freeze(["invalid_resource_reference", "unknown_resource_kind", "invalid_resource_id"] as const);
type SyntaxReason = typeof SYNTAX_REASONS[number];

/** A frozen copy of a well-formed reference, or the reason it is malformed. Reads own data properties only. */
function referenceOf(value: unknown): ResourceRef | SyntaxReason {
  if (typeof value !== "object" || value === null) return "invalid_resource_reference";
  const kind = own(value, "kind"), id = own(value, "id");
  if (!(resourceKinds as readonly unknown[]).includes(kind)) return "unknown_resource_kind";
  if (!isText(id)) return "invalid_resource_id";
  return Object.freeze({ kind: kind as ResourceRef["kind"], id });
}

/** Slots in code-unit order, so no answer depends on the order in which an operation listed its references. */
const byName = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Resolves every slot and verifies the adapter answered for the same
 * namespace and ID. A wrong or malformed answer is treated as not-found,
 * never as a hint to try another namespace. Slot names must satisfy
 * `isSlotName`; the result is a deep, frozen, null-prototype copy.
 *
 * Decision X, three passes, so that no answer depends on the order of the
 * references or on whether a resource the caller cannot see exists:
 *
 * 1. Syntax of every reference, before any lookup. Any malformed reference is
 *    `invalid_request`, whatever exists; with several, the reason is the first
 *    of `SYNTAX_REASONS` that any of them has.
 * 2. Every reference is resolved, without stopping at a miss or a failure.
 * 3. One answer. A failed lookup (the resolver threw or returned a thenable)
 *    wins over a miss: the failure of the first failing slot in code-unit
 *    order is thrown, so a fault is never hidden as `not_found` and never
 *    depends on what the other references are. Otherwise any miss is
 *    `not_found`/`resource_not_found`, the same value `decide` gives when it
 *    masks an invisible resource.
 */
export function resolveAll(resolver: ResourceResolver, refs: Readonly<Record<string, ResourceRef>>, at?: ResolutionTime): ResolvedResources {
  return resolveWith(resolver, refs, new Set(), at);
}

/**
 * `resolveAll` where the slots in `optional` may be missing: such a slot is
 * left out of the result instead of answering `not_found`. Used only for the
 * declared transition slots of a release or replay, whose resulting state may
 * be removal. Syntax, failure precedence and every other slot are unchanged.
 */
export function resolveAllowingMissing(resolver: ResourceResolver, refs: Readonly<Record<string, ResourceRef>>, optional: ReadonlySet<string>,
  at?: ResolutionTime): ResolvedResources {
  return resolveWith(resolver, refs, optional, at);
}

function resolveWith(resolver: ResourceResolver, refs: Readonly<Record<string, ResourceRef>>, optional: ReadonlySet<string>,
  at: ResolutionTime | undefined): ResolvedResources {
  // One frozen copy of the phase time for every lookup of this resolution; a time that is not a number is `internal`.
  // Its domain is the adapter's to check (the SQLite resolver refuses one outside the claim time domain).
  let time: ResolutionTime | undefined;
  if (at !== undefined) {
    const now: unknown = typeof at === "object" && at !== null ? (at as { now?: unknown }).now : undefined;
    if (typeof now !== "number") throw new OperationError("internal", "invalid_phase_time");
    time = Object.freeze({ now });
  }
  const names = slotsOf(refs).sort(byName);
  // 1. Syntax.
  const references: ResourceRef[] = [];
  const malformed = new Set<SyntaxReason>();
  for (const name of names) {
    const reference = referenceOf(own(refs, name));
    if (typeof reference === "string") malformed.add(reference); else references.push(reference);
  }
  const reason = SYNTAX_REASONS.find(candidate => malformed.has(candidate));
  if (reason) throw new OperationError("invalid_request", reason);

  // 2. Every lookup.
  const answers = references.map((reference): { found: ResolvedResource | null } | { failed: unknown } => {
    try {
      const phase = reference.kind === "test_intent" && time && at?.intentCaller
        ? Object.freeze({ ...time, intentCaller: at.intentCaller }) : time;
      const answer: unknown = phase ? resolver.resolve({ ...reference }, phase) : resolver.resolve({ ...reference });
      if (isThenable(answer)) { absorb(answer); return { failed: new OperationError("internal", "resolver_not_synchronous") }; }
      const copy = copyResolved(answer);
      return { found: copy && copy.ref.kind === reference.kind && copy.ref.id === reference.id ? copy : null };
    } catch (error) {
      return { failed: error };
    }
  });

  // 3. One answer.
  const failure = answers.find(answer => "failed" in answer);
  if (failure && "failed" in failure) throw failure.failed;
  if (answers.some((answer, index) => (!("found" in answer) || !answer.found) && !optional.has(names[index]))) {
    throw new OperationError("not_found", "resource_not_found");
  }
  const resolved = Object.create(null) as Record<string, ResolvedResource>;
  answers.forEach((answer, index) => {
    if ("found" in answer && answer.found) Object.defineProperty(resolved, names[index], { value: answer.found, enumerable: true });
  });
  return Object.freeze(resolved);
}

/** Validated, frozen copy of one resolution; `null` when malformed. */
function copyResolved(value: unknown): ResolvedResource | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  const ref = source.ref, projectId = source.projectId, version = source.version;
  if (typeof ref !== "object" || ref === null) return null;
  const kind = (ref as Record<string, unknown>).kind, id = (ref as Record<string, unknown>).id;
  // `null` is the explicit parentless state; anything else that is not a non-empty string (absent, empty, another type) is malformed.
  if (!(resourceKinds as readonly unknown[]).includes(kind) || !isText(id) || !(projectId === null || isText(projectId)) || !Number.isSafeInteger(version)) return null;
  const relation = copyRelation(source.relation);
  if (relation === undefined) return null;
  return Object.freeze({ ref: Object.freeze({ kind: kind as ResourceRef["kind"], id }), projectId: projectId as ProjectId | null, version: version as number, relation });
}

/**
 * Validated deep copy of a resources record read back from a store (for
 * example a retained idempotency record). `null` when anything is malformed.
 */
export function copyResolution(value: unknown): ResolvedResources | null {
  try {
    const copy = Object.create(null) as Record<string, ResolvedResource>;
    for (const name of slotsOf(value)) {
      const resource = copyResolved(own(value as object, name));
      if (!resource) return null;
      Object.defineProperty(copy, name, { value: resource, enumerable: true });
    }
    return Object.freeze(copy);
  } catch {
    return null;
  }
}

/**
 * Whether every slot still maps to the same reference, project and relation
 * version. Compares every own slot of both records, whatever its name. A
 * parentless slot (`projectId: null`) equals only a parentless slot: a change
 * between no project and a project is a mapping change like any other.
 */
export function sameResolution(before: ResolvedResources, after: ResolvedResources): boolean {
  let left: string[], right: string[];
  try { left = slotsOf(before); right = slotsOf(after); } catch { return false; }
  if (left.length !== right.length) return false;
  return left.every(name => {
    if (!right.includes(name)) return false;
    const a = own(before, name) as ResolvedResource | undefined, b = own(after, name) as ResolvedResource | undefined;
    // Run and intent versions track their registration. Also pin the immutable origin across release and replay.
    return !!a && !!b && a.ref.kind === b.ref.kind && a.ref.id === b.ref.id && a.projectId === b.projectId && a.version === b.version
      && (a.ref.kind !== "test_run" && a.ref.kind !== "test_intent" || sameRelation(a.relation, b.relation));
  });
}

function samePrincipal(left: StoredPrincipal, right: StoredPrincipal): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind !== "account" || (right.kind === "account" && left.accountId === right.accountId);
}

type RelationOf<K extends ResourceRelation["kind"]> = Extract<ResourceRelation, { kind: K }>;

/** Structural equality of two validated relations (or both `null`). */
export function sameRelation(left: ResourceRelation | null, right: ResourceRelation | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "claim": return sameSession(left.holder, (right as RelationOf<"claim">).holder);
    case "test_run": return sameSession(left.origin, (right as RelationOf<"test_run">).origin);
    case "worker_attempt": {
      const a = left.assignee, b = (right as RelationOf<"worker_attempt">).assignee;
      return !a || !b ? a === b : a.accountId === b.accountId && sameSession(a.session, b.session);
    }
    case "schedule": {
      const other = (right as RelationOf<"schedule">).owner;
      return !left.owner || !other ? left.owner === other : samePrincipal(left.owner, other);
    }
    case "remote_request": return samePrincipal(left.submitter, (right as RelationOf<"remote_request">).submitter);
    case "test_intent": {
      const a = left.origin, b = (right as RelationOf<"test_intent">).origin;
      return samePrincipal(a.principal, b.principal) && a.credentialId === b.credentialId && a.credentialGeneration === b.credentialGeneration
        && a.projectId === b.projectId && a.worktree === b.worktree && a.preset === b.preset && a.key === b.key
        && a.digest === b.digest && a.digestVersion === b.digestVersion;
    }
  }
}

/** Validated, frozen copy of one resolution read back from a store; `null` when malformed. */
export function copyResolvedResource(value: unknown): ResolvedResource | null {
  return copyResolved(value);
}
