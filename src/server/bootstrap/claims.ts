import { admissionOf, databaseAdmissionFailure } from "../database-admission";
import {
  createClaimOperations, OperationError,
  type ClaimAcquireAnswer, type ClaimOperations, type ClaimPorts, type ClaimPreparation, type ClaimReleaseAnswer, type ClaimRenewAnswer,
  type ClaimSlotResolution, type StoredClaimAnswer, type StoredPrincipal, type WorktreeGit,
} from "../modules/operations";
import type { SqliteStateStore } from "../sqlite-store";
import type { Lease } from "../modules/operations";

/**
 * The bootstrap ports of the four claim operations (D3-4a, mounted with the
 * runtime operations in D3-5) over the store owner's connection. The
 * operations composition (`operations-runtime.ts`) builds them with the
 * runtime lifecycle's hold and change notification.
 *
 * Sources:
 *
 * - The claim slot port of the store (`SqliteStateStore.claimSlots()`), read
 *   in the operation's admitted phase and written by its compare-and-set
 *   transactions, which start outside any transaction and own theirs. It is
 *   taken once per call, never cached across calls.
 * - The registration row (`getProject`) for its repository path, read in its
 *   own admitted phase during `prepare`, and Git outside admission: one
 *   `git worktree list` (`WorktreeGit.listTrees`, the listing the operations'
 *   worktree discovery uses), under the request's signal, so an abort stops
 *   it while it is queued or running. The verdict needs only the exact path
 *   and the prunable flag, so no tree's status is read.
 * - The project directory (`projectDirectoryReader().project`) for the parent
 *   project's status.
 *
 * Mapping of the store's answers to the operations' (`outcome` → `kind`):
 *
 * | Store | Operations |
 * | --- | --- |
 * | `acquired` | `acquired`, the stored claim and its version |
 * | `held_by_same_session` | `held_by_same_session` |
 * | `held_by_another` (a live foreign claim or legacy occupancy) | `held_by_another_session` |
 * | `registration_missing` | `registration_missing` |
 * | `renewed` / `released` | `renewed` / `released` |
 * | `another_holder`, `not_live` | the same |
 * | `clock_reversal` | thrown `internal`/`claim_clock_reversal`: never a success and never an absence |
 * | anything else | thrown `internal`/`unexpected_claim_answer` |
 *
 * Every answer the operations receive is a frozen copy built here; past the
 * commit point the operations accept only the exact success they predicted,
 * so a thrown answer is an unknown outcome there. The audit actor of a
 * release or a forced release is {@link claimAuditActor}: the acting stored
 * principal, never a credential, a session or a secret.
 */
export interface ClaimPortOptions {
  /** The controller's Git reader; only `listTrees` is used, never a status read. */
  readonly git: Pick<WorktreeGit, "listTrees">;
  /**
   * The registration's lifecycle hold (`registrationHold` of
   * `runtime-lifecycle.ts`, over `ProjectLifecycle.holdRegistration`), with
   * the operations' refusals. `claim.acquire` takes it inside its
   * preparation, before the Git listing, and the preparation's lease
   * releases it; the other three claim mutations take it through
   * `ClaimPorts.hold` in their own `acquire`. Exactly one hold per mutation,
   * held through the store write and the runner's confirmation.
   */
  readonly hold: (registrationId: string, signal: AbortSignal | undefined) => Promise<Lease>;
  /**
   * The registration's change notification (the composition passes the
   * runtime lifecycle's `changed`), called once with the registration ID
   * after each fresh successful store write: `acquired`, `renewed`, and
   * `released` of a release or a forced release. Never for a refusal, a
   * replay (the runner never reaches the port) or a clock reversal. A throw
   * or a rejected promise is absorbed: a notification never decides.
   */
  readonly changed?: (registrationId: string) => unknown;
}

/** The claim ports with the lifecycle hold of the slot changes (D3-5). */
export type HeldClaimPorts = ClaimPorts & { hold(registrationId: string, signal: AbortSignal | undefined): Promise<Lease> };

type ClaimSlots = ReturnType<SqliteStateStore["claimSlots"]>;

/** The longest audit actor the store accepts. */
const ACTOR_LIMIT = 200;

const internal = (reason: string) => new OperationError("internal", reason);
const cancelled = () => new OperationError("unavailable", "request_cancelled", { retry: "retry" });

const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The audit actor of a release: `account:<account ID>`, `installation` or
 * `operator`. The prefix keeps an account named like the other two apart.
 * Anything else, or text the store could not record, is `internal`.
 */
export function claimAuditActor(by: StoredPrincipal): string {
  const kind = own(by, "kind");
  let actor: string | undefined;
  if (kind === "installation" || kind === "operator") actor = kind;
  else if (kind === "account") {
    const accountId = own(by, "accountId");
    if (typeof accountId === "string" && accountId.length > 0) actor = `account:${accountId}`;
  }
  if (actor === undefined || actor.length > ACTOR_LIMIT || actor.includes("\0")) throw internal("invalid_audit_actor");
  return actor;
}

/** The stored claim of a successful write, as a frozen copy of the operations' shape. */
function storedClaim(claim: unknown): StoredClaimAnswer {
  const claimId = own(claim, "claimId"), registrationId = own(claim, "registrationId"), worktreePath = own(claim, "worktreePath");
  const expiresAt = own(claim, "expiresAt"), version = own(claim, "version");
  if (typeof claimId !== "string" || typeof registrationId !== "string" || typeof worktreePath !== "string"
    || !Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(version)) throw internal("unexpected_claim_answer");
  return Object.freeze({ claimId, registrationId, worktreePath, expiresAt: expiresAt as number, version: version as number });
}

/** The outcome of a store answer; a clock reversal is a failure here, so it never reads as success or absence. */
function outcomeOf(answer: unknown): string {
  const outcome = own(answer, "outcome");
  if (outcome === "clock_reversal") throw internal("claim_clock_reversal");
  if (typeof outcome !== "string") throw internal("unexpected_claim_answer");
  return outcome;
}

function acquisition(answer: unknown): ClaimAcquireAnswer {
  switch (outcomeOf(answer)) {
    case "acquired": return Object.freeze({ kind: "acquired" as const, claim: storedClaim(own(answer, "claim")) });
    case "held_by_same_session": return Object.freeze({ kind: "held_by_same_session" as const });
    case "held_by_another": return Object.freeze({ kind: "held_by_another_session" as const });
    case "registration_missing": return Object.freeze({ kind: "registration_missing" as const });
    default: throw internal("unexpected_claim_answer");
  }
}

function renewal(answer: unknown): ClaimRenewAnswer {
  switch (outcomeOf(answer)) {
    case "renewed": return Object.freeze({ kind: "renewed" as const, claim: storedClaim(own(answer, "claim")) });
    case "another_holder": return Object.freeze({ kind: "another_holder" as const });
    case "not_live": return Object.freeze({ kind: "not_live" as const });
    default: throw internal("unexpected_claim_answer");
  }
}

function release(answer: unknown, forced: boolean): ClaimReleaseAnswer {
  switch (outcomeOf(answer)) {
    case "released": {
      const registrationId = own(answer, "registrationId"), claimId = own(answer, "claimId"), version = own(answer, "version");
      if (typeof registrationId !== "string" || typeof claimId !== "string" || !Number.isSafeInteger(version)) throw internal("unexpected_claim_answer");
      return Object.freeze({ kind: "released" as const, registrationId, claimId, version: version as number });
    }
    // A forced release has no holder to compare: the store never answers another holder for it.
    case "another_holder": if (forced) throw internal("unexpected_claim_answer"); return Object.freeze({ kind: "another_holder" as const });
    case "not_live": return Object.freeze({ kind: "not_live" as const });
    default: throw internal("unexpected_claim_answer");
  }
}

/** A preparation that owns the registration's lifecycle hold; its lease releases it, once. */
function preparation(worktreeAvailable: boolean, hold: Lease): ClaimPreparation {
  let released = false;
  return Object.freeze({ worktreeAvailable, release: () => { if (released) return; released = true; hold.release(); } });
}

/** The ports of the four claim operations over `store`. Construction touches no store method. */
export function claimPorts(store: SqliteStateStore, options: ClaimPortOptions): HeldClaimPorts {
  const git = options?.git;
  if (typeof git?.listTrees !== "function") throw new TypeError("Claim ports need a Git reader.");
  const takeHold = options.hold;
  if (typeof takeHold !== "function") throw new TypeError("Claim ports need the lifecycle hold.");
  /** The hold as a lease whose release runs at most once and never throws to the runner. */
  const hold = async (registrationId: string, signal: AbortSignal | undefined): Promise<Lease> => {
    const lease: unknown = await takeHold(registrationId, signal);
    const release = own(lease, "release");
    if (typeof release !== "function") throw internal("lifecycle_hold_failed");
    let released = false;
    return Object.freeze({ release: () => {
      if (released) return;
      released = true;
      try { Reflect.apply(release, lease, []); } catch { /* the chain entry is the lifecycle's; a failing release changes nothing here */ }
    } });
  };
  const slots = (): ClaimSlots => store.claimSlots();
  const publish = options.changed;
  if (publish !== undefined && typeof publish !== "function") throw new TypeError("The claim change notification must be a function.");
  /** Total: a failing or rejecting notification changes nothing here. */
  const notify = (registrationId: string): void => {
    if (!publish) return;
    try {
      const returned: unknown = publish(registrationId);
      if (typeof returned === "object" && returned !== null && typeof (returned as { then?: unknown }).then === "function") {
        Promise.resolve(returned).catch(() => undefined);
      }
    } catch { /* best effort */ }
  };
  /** Publishes the registration of a fresh success, after the answer was mapped (an unexpected answer publishes nothing). */
  const published = <T extends { readonly kind: string }>(registrationId: string, success: string, answer: T): T => {
    if (answer.kind === success) notify(registrationId);
    return answer;
  };

  /** The registration's repository path, or null when it no longer exists. Read in its own admitted phase. */
  const repositoryOf = (registrationId: string, signal: AbortSignal | undefined): Promise<string | null> =>
    admissionOf(store).run(() => {
      let row: unknown;
      try { row = store.getProject(registrationId); } catch { throw internal("invalid_stored_registration"); }
      if (row === null || row === undefined) return null;
      const path = own(row, "repositoryPath");
      if (typeof path !== "string" || path.length === 0) throw internal("invalid_stored_registration");
      return path;
    }, signal ? { signal } : undefined);

  /** The verdict of a preparation, computed while the hold is held. */
  const verdict = async (request: { readonly registrationId: string; readonly worktreePath: string }, signal: AbortSignal | undefined): Promise<boolean> => {
    if (signal?.aborted) throw cancelled();
    let repositoryPath: string | null;
    try { repositoryPath = await repositoryOf(request.registrationId, signal); } catch (error) {
      // A connection-gate refusal keeps its own classification (busy, unavailable) in the runner.
      if (error instanceof OperationError || databaseAdmissionFailure(error)) throw error;
      throw internal("claim_preparation_failed");
    }
    // A removed registration resolves as not found in the admitted phase; its verdict is never reached.
    if (repositoryPath === null) return false;
    if (signal?.aborted) throw cancelled();
    let trees: unknown;
    // Without a request signal the listing still needs one; nothing aborts it.
    try { trees = await git.listTrees(repositoryPath, { signal: signal ?? new AbortController().signal }); } catch {
      if (signal?.aborted) throw cancelled();
      throw new OperationError("unavailable", "worktree_discovery_failed", { retry: "retry" });
    }
    if (signal?.aborted) throw cancelled();
    if (!Array.isArray(trees)) throw internal("invalid_worktree_listing");
    // The exact discovered path of a worktree Git does not report as prunable, as the lifecycle selects one.
    return trees.some(tree => own(tree, "path") === request.worktreePath && own(tree, "prunable") === false);
  };

  const ports: HeldClaimPorts = {
    hold,
    /**
     * Takes the registration's lifecycle hold first (an abort or a closing
     * controller refuses here), then discovers the worktrees under it; any
     * refusal releases the hold. The preparation's lease releases it after
     * the runner's confirmation.
     */
    async prepare(request: { readonly registrationId: string; readonly worktreePath: string }, signal: AbortSignal | undefined): Promise<ClaimPreparation> {
      if (signal?.aborted) throw cancelled();
      const held = await hold(request.registrationId, signal);
      try {
        return preparation(await verdict(request, signal), held);
      } catch (error) {
        held.release();
        throw error;
      }
    },
    projectStatus(projectId: string): "active" | "archived" | null {
      const row: unknown = store.projectDirectoryReader().project(projectId);
      if (row === null || row === undefined) return null;
      const status = own(row, "status");
      if (status !== "active" && status !== "archived") throw internal("invalid_stored_project");
      return status;
    },
    legacyOccupied(registrationId: string, now: number): boolean {
      const state: unknown = slots().readSlot(registrationId, now);
      const occupied = own(state, "legacyOccupied");
      if (typeof occupied !== "boolean") throw internal("invalid_stored_claim_slot");
      return occupied;
    },
    readClaim: (claimId: string, now: number) => slots().readClaim(claimId, now),
    acquire: request => published(request.registrationId, "acquired", acquisition(slots().acquire({
      registrationId: request.registrationId, claimId: request.claimId, worktreePath: request.worktreePath, reason: request.reason,
      holder: request.holder, ttlMs: request.ttlMs, now: request.now,
    }))),
    renew: request => published(request.registrationId, "renewed", renewal(slots().renew({
      registrationId: request.registrationId, claimId: request.claimId, holder: request.holder, ttlMs: request.ttlMs, now: request.now,
    }))),
    release: request => published(request.registrationId, "released", release(slots().release({
      registrationId: request.registrationId, claimId: request.claimId, holder: request.holder, now: request.now, by: claimAuditActor(request.by),
    }), false)),
    forceRelease: request => published(request.registrationId, "released", release(slots().forceRelease({
      registrationId: request.registrationId, claimId: request.claimId, now: request.now, by: claimAuditActor(request.by),
    }), true)),
  };
  return Object.freeze(ports);
}

/**
 * The four claim operations over {@link claimPorts}, as the operations
 * composition registers them.
 */
export function claimOperations(store: SqliteStateStore, options: ClaimPortOptions): ClaimOperations {
  return createClaimOperations(claimPorts(store, options));
}

/**
 * The claim reader of the resolver (`SqliteResourceResolver`'s second
 * argument): the store's claim slot port, taken at each read, and `now`,
 * the runtime clock the runner also reads.
 *
 * Sharing the clock function does not make the times equal. The runner
 * captures its phase time (`scope.now`, which the handler and the store's
 * compare-and-set use) once, while the resolver calls `now` again at each
 * claim lookup, so within one phase the two values can differ by however far
 * the clock moved. At the exact expiry boundary that can turn a clean
 * refusal into `outcome_unknown`/`claim_store_disagreed` (the resolver saw
 * the claim live, the store at the phase time no longer does), or let a
 * refused release collect an elapsed claim. The mounted composition still
 * passes the shared clock function, not the runner's phase `now`; closing
 * that gap remains open.
 */
export function claimSlotResolution(store: SqliteStateStore, now: () => number): ClaimSlotResolution {
  if (typeof now !== "function") throw new TypeError("Claim resolution needs the runtime clock.");
  return Object.freeze({
    reader: Object.freeze({
      readSlot: (registrationId: string, at: number) => store.claimSlots().readSlot(registrationId, at),
      readClaim: (claimId: string, at: number) => store.claimSlots().readClaim(claimId, at),
    }),
    now: () => now(),
  });
}
