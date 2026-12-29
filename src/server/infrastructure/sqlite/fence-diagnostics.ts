import { diagnosticCode } from "../../diagnostic-code";
import { maintenanceBackupCategory } from "../../maintenance-backup-failure";
import type { FenceRefusal } from "./security-fence-classification";

/**
 * The bounded vocabulary of the security fence's diagnostics and the only
 * place that turns a failure into it. Everything returned here is a member of
 * a closed list, a code of the finite allowlist of `diagnostic-code.ts`, or
 * null: never a message, path, statement or other value of the failure.
 * Nothing here throws, whatever it is given.
 */

export type SecurityFenceCode = "security_fence_owner_running" | "security_fence_establishment_required" | "security_fence_recovery_required" | "security_fence_pending" | "security_fence_preflight_changed"
  | "security_fence_backup_failed" | "security_fence_rehearsal_failed" | "security_fence_operator_collision";
/**
 * Where a fence failure arose. `admission`: the ordinary opening's check;
 * `announce`, `prepare`, `commit`, `rollback` and `confirm`: the phases of one
 * owned outer transaction; `recovery`: startup confirmation of a prepared E1.
 */
export type FenceFailurePhase = "admission" | "announce" | "prepare" | "commit" | "rollback" | "confirm" | "recovery";
/**
 * Why, as a bounded category: a classification refusal of the witness, or
 * `publication` (a durable witness write failed), `witness_changed` (the
 * witness, file or binding is no longer what this owner published or
 * observed), `tuple` (the checkpoint, policy or owner does not match what the
 * phase requires), `unreadable` (a fact could not be read), `durability`,
 * `unobserved_end` and `commit_unknown` (the transaction ended without a
 * proof of its outcome), `rollback_failed`, `schema` (startup recovery needs
 * the complete current schema), `unrecovered` (a prepared E1 that only startup
 * recovery under both ownership locks may confirm) and `changed` (a fact
 * changed between observation and the write).
 */
export type FenceFailureReason = FenceRefusal | "publication" | "witness_changed" | "tuple" | "unreadable" | "durability" | "unobserved_end" | "commit_unknown"
  | "rollback_failed" | "schema" | "unrecovered" | "changed" | "unsafe";
/** What is known about the outer COMMIT: it committed, it did not, neither is proved, or no transaction was involved. */
export type FenceCommitKnowledge = "committed" | "not_committed" | "unknown" | "none";

// Records, not arrays: the compiler refuses a list that misses a member of its type.
const CODES: Readonly<Record<SecurityFenceCode, true>> = { security_fence_owner_running: true, security_fence_establishment_required: true, security_fence_recovery_required: true, security_fence_pending: true,
  security_fence_preflight_changed: true, security_fence_backup_failed: true, security_fence_rehearsal_failed: true, security_fence_operator_collision: true };
const PHASES: Readonly<Record<FenceFailurePhase, true>> = { admission: true, announce: true, prepare: true, commit: true, rollback: true, confirm: true, recovery: true };
const REASONS: Readonly<Record<FenceFailureReason, true>> = {
  observation: true, maintenance_pending: true, upgrade_pending: true, restore_pending: true, missing: true, oversized: true, malformed: true, checksum: true, pending: true, unconfirmed_base: true,
  reused_epoch: true, unprepared: true, old_epoch: true, digest: true, binding: true, file: true, installation: true, restore: true, epoch: true, policy: true, owner: true,
  publication: true, witness_changed: true, tuple: true, unreadable: true, durability: true, unobserved_end: true, commit_unknown: true, rollback_failed: true, schema: true, unrecovered: true, changed: true, unsafe: true,
};
const COMMITS: Readonly<Record<FenceCommitKnowledge, true>> = { committed: true, not_committed: true, unknown: true, none: true };
const member = <T extends string>(list: Readonly<Record<T, true>>, value: unknown): T | null => typeof value === "string" && Object.hasOwn(list, value) ? value as T : null;

/** An own data property of `value`; undefined for an accessor, an inherited property and anything that refuses to say. */
export function ownData(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
}
/** The part of a latch report that describes its first failure. */
export interface FenceFault {
  /** Null when what latched the fence was no fence refusal. */
  readonly code: SecurityFenceCode | null;
  /** Null, like `reason` and `commit`, when the failure that latched carried no diagnostic. */
  readonly phase: FenceFailurePhase | null;
  readonly reason: FenceFailureReason | null;
  readonly commit: FenceCommitKnowledge | null;
  /** The system, SQLite or fence code of the first cause, from a finite allowlist; null for any other cause. */
  readonly causeCode: string | null;
}
/** Describes the failure that latched: `refusal` is the fence's own error, if it has one, and `cause` what led to it. */
export function fenceFault(refusal: unknown, cause: unknown): FenceFault {
  const diagnostic = ownData(refusal, "diagnostic");
  return { code: member(CODES, ownData(refusal, "code")), phase: member(PHASES, ownData(diagnostic, "phase")), reason: member(REASONS, ownData(diagnostic, "reason")),
    commit: member(COMMITS, ownData(diagnostic, "commit")), causeCode: diagnosticCode(cause) };
}

/**
 * What a maintenance run (establish or resume) was doing when it failed, from
 * the publication of its own pending witness on: `publication` (writing its
 * witness: pending, migrated or confirmed), `transaction` (the schema steps
 * with the quarantine, from the reopening for writing to the COMMIT),
 * `validation` (the durability and database checks after it), `handoff` (the
 * acknowledgement of a restored backup) and `unknown` (what follows the
 * confirmed witness).
 */
export type MaintenanceStage = "publication" | "transaction" | "validation" | "handoff" | "unknown";
/**
 * The category an operator is shown: the stage, or `capacity` or `io` when the
 * host is the cause. No space outranks every stage, since only space helps.
 * `io` replaces the stages that would otherwise read as a verdict about the
 * database (and `unknown`); `publication` and `handoff` are themselves file
 * writes and keep their name, which says how far the run came.
 */
export type MaintenanceCategory = MaintenanceStage | "capacity" | "io";
export function maintenanceCategory(stage: MaintenanceStage, cause: unknown): MaintenanceCategory {
  // The one list of host codes decides; no backup stage was recorded for these failures, so its other answers say nothing here.
  const host = maintenanceBackupCategory(cause);
  if (host === "capacity") return "capacity";
  return host === "io" && stage !== "publication" && stage !== "handoff" ? "io" : stage;
}
