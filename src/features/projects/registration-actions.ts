import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { TranslationKey } from "@/i18n/messages";
import type { OperationCredential } from "@/features/operations/operation-client";
import { claimOperation, runtimeOperation } from "@/features/projects/project-reads-client";
import type { ClaimHeldResult, ClaimReleasedResult } from "@/shared/contracts/claims";
import type { RuntimeMutationId } from "@/shared/contracts/runtime-operations";
import {
  FAILURE_KEYS, classifyMutationFailure, reasonKey, type IntentKeys, type MutationFailure,
} from "@/features/projects/project-management-model";
import { claimedByOther, ownedClaim, type RegistrationView } from "@/features/projects/registry-claims";

/**
 * The write actions of one registration's claim and managed server, as the dashboards present them (D3-4/D3-5):
 * a claim is acquired, renewed or released by the session that holds it, a human breaks another session's claim,
 * and the server is started, stopped, restarted or switched. Every action is one shared operation
 * (`claim.*`, `runtime.*`), sent once with one idempotency key per user intent, under the tab's coordination
 * session. Nothing here acquires a claim implicitly, starts a server because a claim exists or reads a legacy route.
 */

export type ReserveAction = "acquire" | "renew" | "release" | "force-release";
/** `force-stop` is `runtime.force_stop`: a human stops the server another session's claim protects; it never releases the claim. */
export type RuntimeAction = "start" | "stop" | "restart" | "switch" | "force-stop";

/** What an action needs to be sent: the session's credential and the tab's coordination handle. */
export interface ActionSession { credential: OperationCredential; tab: TabCoordination }

/** Why an action was not sent: the registry view does not hold what the action needs. Nothing was requested. */
export type Unavailable = "claim_exists" | "claim_unknown" | "claim_not_own" | "claim_not_other" | "worktree_required" | "archived"
  /** The claim the human confirmed is no longer the registry's: nothing was sent. */
  | "claim_changed"
  /** The session the action was prepared under ended: nothing was sent. */
  | "session_changed";

export class ActionUnavailable extends Error {
  readonly reason: Unavailable;
  constructor(reason: Unavailable) {
    super(`Registration action unavailable (${reason}).`);
    this.name = "ActionUnavailable";
    this.reason = reason;
  }
}

/** A failed attempt, classified for the user; carries the classification and never the controller's text. */
export class ActionFailure extends Error {
  readonly failure: MutationFailure;
  constructor(failure: MutationFailure) {
    super(`Registration action failed (${failure.kind}).`);
    this.name = "ActionFailure";
    this.failure = failure;
  }
}

/**
 * The controller completed the request but the server did not reach the state it asked for: a verified launch failure
 * or an unconfirmed cleanup. The receipt carries a safe code only; the dashboard's runtime panel explains the cause.
 */
export class RuntimeFailed extends Error {
  readonly code: string | null;
  constructor(code: string | null) {
    super(`Runtime operation did not finish (${code ?? "unknown"}).`);
    this.name = "RuntimeFailed";
    this.code = code;
  }
}

const CLAIM_OPERATIONS = {
  acquire: "claim.acquire", renew: "claim.renew", release: "claim.release", "force-release": "claim.force_release",
} as const;

/** The request of a claim action for the registry's view of the registration, or the reason it cannot be made. */
export function claimRequest(view: RegistrationView, action: ReserveAction, worktreePath: string):
  { operation: (typeof CLAIM_OPERATIONS)[ReserveAction]; input: Record<string, unknown> } {
  const operation = CLAIM_OPERATIONS[action];
  // The contract refuses acquire and renew on an archived project; release and forced release stay allowed.
  if ((action === "acquire" || action === "renew") && view.archived) throw new ActionUnavailable("archived");
  if (action === "acquire") {
    if (view.relation !== "none") throw new ActionUnavailable("claim_exists");
    if (!worktreePath) throw new ActionUnavailable("worktree_required");
    return {
      operation,
      input: { registrationId: view.registrationId, worktreePath, ...(view.mappingVersion === null ? {} : { expectedMappingVersion: view.mappingVersion }) },
    };
  }
  if (action === "force-release") {
    // The exact claim the human saw: a claim acquired since is another claim, and the controller answers `not_found`.
    if (!claimedByOther(view)) throw new ActionUnavailable("claim_not_other");
    if (view.forceClaimId === null) throw new ActionUnavailable("claim_unknown");
    return { operation, input: { registrationId: view.registrationId, claimId: view.forceClaimId } };
  }
  if (view.relation !== "own") throw new ActionUnavailable("claim_not_own");
  const own = ownedClaim(view);
  if (own === null) throw new ActionUnavailable("claim_unknown");
  return { operation, input: { registrationId: view.registrationId, claimId: own.claimId } };
}

/** The request of a runtime action: start and switch name the worktree, restart and stop act on the running one. */
export function runtimeRequest(view: RegistrationView, action: RuntimeAction, worktreePath: string):
  { operation: RuntimeMutationId; input: Record<string, unknown> } {
  const operation: RuntimeMutationId = action === "force-stop" ? "runtime.force_stop" : `runtime.${action}`;
  const mapping = view.mappingVersion === null ? {} : { expectedMappingVersion: view.mappingVersion };
  if (action === "start" || action === "switch") {
    if (!worktreePath) throw new ActionUnavailable("worktree_required");
    return { operation, input: { registrationId: view.registrationId, worktreePath, ...mapping } };
  }
  return { operation, input: { registrationId: view.registrationId, ...mapping } };
}

/**
 * Sends one claim action. Acquire, release and force release carry one key per intent, kept while an earlier
 * attempt's effect is open; renewal is repeatable by nature and carries none. Resolves when the controller's
 * checked receipt arrived; rejects with `ActionUnavailable` (nothing sent) or `ActionFailure`.
 */
export async function reserveRegistration(session: ActionSession, keys: IntentKeys, view: RegistrationView, action: ReserveAction,
  worktreePath: string, signal?: AbortSignal): Promise<ClaimHeldResult | ClaimReleasedResult> {
  const { operation, input } = claimRequest(view, action, worktreePath);
  const key = operation === "claim.renew" ? undefined : keys.keyFor(operation, input);
  try {
    const result = await claimOperation(session.credential, operation, input, {
      ...(key === undefined ? {} : { idempotencyKey: key }), ...(signal === undefined ? {} : { signal }), tab: session.tab,
    });
    if (key !== undefined) keys.forget(operation, input);
    return result;
  } catch (error) {
    throw failed(keys, key !== undefined, operation, input, error);
  }
}

/** Sends one runtime action, with the same key rules as an acquisition. */
export async function operateRegistration(session: ActionSession, keys: IntentKeys, view: RegistrationView, action: RuntimeAction,
  worktreePath: string, signal?: AbortSignal): Promise<void> {
  const { operation, input } = runtimeRequest(view, action, worktreePath);
  const key = keys.keyFor(operation, input);
  try {
    const receipt = await runtimeOperation(session.credential, operation, input, {
      idempotencyKey: key, ...(signal === undefined ? {} : { signal }), tab: session.tab,
    });
    keys.forget(operation, input);
    if (receipt.outcome === "failed") throw new RuntimeFailed(receipt.error?.code ?? null);
  } catch (error) {
    if (error instanceof RuntimeFailed) throw error;
    throw failed(keys, true, operation, input, error);
  }
}

function failed(keys: IntentKeys, keyed: boolean, operation: string, input: object, error: unknown): ActionFailure {
  const failure = classifyMutationFailure(error);
  return new ActionFailure(keyed ? keys.failed(operation, input, failure) : failure);
}

// Messages -----------------------------------------------------------------------

const UNAVAILABLE_KEYS: Readonly<Record<Unavailable, TranslationKey>> = Object.freeze({
  claim_exists: "registration.unavailable.claimExists",
  claim_unknown: "registration.unavailable.claimUnknown",
  claim_not_own: "registration.unavailable.claimNotOwn",
  claim_not_other: "registration.unavailable.claimNotOther",
  worktree_required: "registration.unavailable.worktree",
  archived: "registration.unavailable.archived",
  claim_changed: "registration.unavailable.claimChanged",
  session_changed: "registration.unavailable.sessionChanged",
});

/** Explanations of the reasons the claim and runtime operations release; any other reason shows only its kind. */
const REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  claim_held: "registration.reason.claimHeld",
  claim_held_by_another_session: "registration.reason.claimHeld",
  claim_worktree_mismatch: "registration.reason.claimPinsOther",
  worktree_unavailable: "registration.reason.worktreeUnavailable",
  worktree_discovery_failed: "registration.reason.worktreeDiscovery",
  resource_not_found: "registration.reason.claimGone",
  resource_changed: "registration.reason.claimChanged",
  project_archived: "projectManage.reason.projectArchived",
  mapping_version_conflict: "projectManage.reason.mappingConflict",
  no_managed_server: "registration.reason.noManagedServer",
  runtime_busy: "registration.reason.runtimeBusy",
  worktree_busy: "system.reason.worktreeBusy",
  port_in_use: "registration.reason.portInUse",
  capacity_exhausted: "registration.reason.capacity",
  cleanup_unconfirmed: "registration.reason.cleanupUnconfirmed",
  launch_failed: "registration.reason.launchFailed",
  coordination_required: "projectManage.reason.coordination",
});

/**
 * What a failed action says to the user, in fixed localized text: the kind, then the reason when it is known.
 * Null for a lost login, which the caller reports as a lost session instead.
 */
export function failureMessage(error: unknown, t: (key: TranslationKey) => string): string | null {
  if (error instanceof ActionUnavailable) return t(UNAVAILABLE_KEYS[error.reason]);
  if (error instanceof RuntimeFailed) {
    const reason = error.code !== null && Object.prototype.hasOwnProperty.call(REASON_KEYS, error.code) ? REASON_KEYS[error.code]! : null;
    return reason === null ? t("registration.runtimeFailed") : `${t("registration.runtimeFailed")} ${t(reason)}`;
  }
  const failure = error instanceof ActionFailure ? error.failure : classifyMutationFailure(error);
  if (failure.kind === "session") return null;
  const reason = failure.reason !== null && Object.prototype.hasOwnProperty.call(REASON_KEYS, failure.reason) ? REASON_KEYS[failure.reason]! : reasonKey(failure.reason);
  const base = t(FAILURE_KEYS[failure.kind]);
  return reason === null ? base : `${base} ${t(reason)}`;
}

/** Whether the failure leaves the registry stale: the caller reads it again before the user decides. */
export function failureNeedsRefresh(error: unknown): boolean {
  return error instanceof RuntimeFailed || (error instanceof ActionFailure && error.failure.refresh);
}

/** Whether the failure is a lost login: the whole session ends. */
export function failureEndsSession(error: unknown): boolean {
  return error instanceof ActionFailure && error.failure.kind === "session";
}

/**
 * Whether a failed renewal ends the automatic renewal of that claim: the login or the permission is gone, the claim
 * changed or ended, or the request cannot be made. A busy, unreachable or unconfirmed one may be tried again later.
 */
export function failureStopsRenewal(error: unknown): boolean {
  // A session that was replaced is not a reason against the claim: the renewal goes on under the new one.
  if (error instanceof ActionUnavailable) return error.reason !== "session_changed";
  if (!(error instanceof ActionFailure)) return false;
  return error.failure.kind === "session" || error.failure.kind === "access" || error.failure.kind === "freshLogin"
    || error.failure.kind === "conflict" || error.failure.kind === "invalid";
}
