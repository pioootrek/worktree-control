import type { TranslationKey } from "@/i18n/messages";
import { writeFailureText } from "@/features/configuration/configuration-model";
import type { FailureKind, ReadFailure } from "@/features/projects/project-management-model";

/**
 * Fixed text of the test-run refusals (D3-7). Only these released reasons are explained; any other reason falls back
 * to the shared registration and configuration explanations, then to the failure kind alone. Never the controller's
 * text, a command or output.
 */
const TEST_REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  queue_full: "tests.reason.queueFull",
  test_queue_blocked: "tests.reason.queueUnavailable",
  worktree_busy: "system.reason.worktreeBusy",
  test_runs_unavailable: "tests.reason.queueUnavailable",
  test_environment_forbidden: "tests.reason.environmentDenied",
  test_environment_unavailable: "tests.reason.environmentDenied",
  run_terminal: "tests.reason.runTerminal",
  not_originating_session: "tests.reason.notOriginatingSession",
  reservation_mismatch: "tests.reason.reservationMismatch",
  coordination_required: "tests.reason.coordinationRequired",
  coordination_session_required: "tests.reason.coordinationRequired",
  coordination_capacity: "tests.reason.coordinationRequired",
});

export function testWriteFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, t: (key: TranslationKey) => string): string {
  if (reason !== null && Object.prototype.hasOwnProperty.call(TEST_REASON_KEYS, reason)) {
    return `${writeFailureText(kind, null, t)} ${t(TEST_REASON_KEYS[reason]!)}`;
  }
  return writeFailureText(kind, reason, t);
}

const READ_KEYS: Readonly<Record<ReadFailure, TranslationKey>> = Object.freeze({
  access: "tests.read.access",
  busy: "tests.read.busy",
  unavailable: "tests.read.unavailable",
  failed: "tests.read.failed",
});

/** What a failed test-run read says, in fixed text. */
export const testReadFailureText = (failure: ReadFailure, t: (key: TranslationKey) => string): string => t(READ_KEYS[failure]);

/** What a failed `test_preset.list` says: discovery runs on its own triggers, so the configuration-read text would mislead. */
const DISCOVERY_KEYS: Readonly<Record<ReadFailure, TranslationKey>> = Object.freeze({
  access: "tests.discovery.access",
  busy: "tests.discovery.busy",
  unavailable: "tests.discovery.unavailable",
  failed: "tests.discovery.failed",
});

export const discoveryFailureText = (failure: ReadFailure, t: (key: TranslationKey) => string): string => t(DISCOVERY_KEYS[failure]);

/**
 * The fixed text of an administrative stop's answer, by its outcome alone: `confirmed` with no stop effect is a run
 * that had already ended. The controller's `nextStep` is never shown.
 */
export function adminStopText(result: { outcome: "pending" | "confirmed" | "unresolved"; action: string }): TranslationKey {
  if (result.outcome === "confirmed") return result.action === "none" ? "tests.adminStop.outcome.ended" : "tests.adminStop.outcome.confirmed";
  return result.outcome === "pending" ? "tests.adminStop.outcome.pending" : "tests.adminStop.outcome.unresolved";
}
