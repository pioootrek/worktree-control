import { FAILURE_KEYS, reasonKey, type FailureKind } from "@/features/projects/project-management-model";
import type { Translate, TranslationKey } from "@/i18n/messages";
import { INSTALLATION_MAX_WORKERS, PROJECT_MAX_WORKERS, WORKER_MAX_PRESETS, WORKER_MAX_PROJECTS } from "@/shared/contracts/remote-operations";
import type { Standing, WorkerMode, WorkerProblem } from "./worker-model";

const REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  worker_executor_differs: "workers.reason.executorDiffers",
  installation_worker_limit: "workers.reason.limit",
  project_worker_limit: "workers.reason.projectLimit",
  worker_project_limit: "workers.reason.workerLimit",
  worker_account_unavailable: "workers.reason.account",
  worker_account_required: "workers.reason.mode",
  worker_account_not_supported: "workers.reason.mode",
  worker_unavailable: "workers.reason.gone",
  project_archived: "workers.reason.archived",
  permission_denied: "workers.reason.denied",
  idempotency_conflict: "workers.reason.keyUsed",
  invalid_remote_input: "workers.reason.invalid",
});
const LIMITS: Readonly<Record<string, number>> = Object.freeze({ installation_worker_limit: INSTALLATION_MAX_WORKERS, project_worker_limit: PROJECT_MAX_WORKERS, worker_project_limit: WORKER_MAX_PROJECTS });

/** What a refused registration says: its own reason where there is one, otherwise its kind and reason. */
export function registrationFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, t: Translate): string {
  if (kind === "committed" || kind === "unknown") return t("workers.open");
  if (kind === "freshLogin") return t("accountAdmin.error.loginStale");
  if (reason !== null && Object.hasOwn(REASON_KEYS, reason)) return t(REASON_KEYS[reason]!, { most: LIMITS[reason] ?? 0 });
  const other = reasonKey(reason);
  return other === null ? t(FAILURE_KEYS[kind]) : `${t(FAILURE_KEYS[kind])} ${t(other)}`;
}

/** What a refused cancellation of a test says. While its outcome is open, nothing here claims that nothing changed. */
export function cancellationFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, t: Translate): string {
  if (kind === "committed" || kind === "unknown") return t("workers.requests.cancelOpen");
  if (kind === "access") return t("workers.requests.cancelDenied");
  const other = reasonKey(reason);
  return other === null ? t(FAILURE_KEYS[kind]) : `${t(FAILURE_KEYS[kind])} ${t(other)}`;
}

export const PROBLEM_KEYS = Object.freeze({
  name: "workers.problem.name", nameLong: "workers.problem.nameLong", nameControl: "workers.problem.nameControl",
  id: "workers.problem.id", idTaken: "workers.problem.idTaken", presets: "workers.problem.presets", presetsMany: "workers.problem.presetsMany", account: "workers.problem.account",
} as const satisfies Record<WorkerProblem, TranslationKey>);
export const problemText = (problem: WorkerProblem, t: Translate): string => t(PROBLEM_KEYS[problem], { most: WORKER_MAX_PRESETS });

/** Why a worker cannot take work, and what changes that; null for one that can. */
export function hindranceText(standing: Standing, accountId: string | null | undefined, mode: WorkerMode, t: Translate): string | null {
  if (standing === "role") return t("workers.why.role", { account: accountId ?? "" });
  if (standing === "register") return t(mode === "better-auth" ? "workers.why.registerAccount" : "workers.why.registerInstallation");
  // An archived project is named once, above its workers.
  return standing === "blocked" ? t("workers.why.blocked") : null;
}
