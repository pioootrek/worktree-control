import type { InstallationPermission, ProjectPermission } from "../../src/shared/contracts/operations";
import {
  isUserBackupOperationId, parseUserBackupInput, USER_BACKUP_SCOPE, userBackupMutationIds, type UserBackupInput, type UserBackupOperationId,
} from "../../src/shared/contracts/user-backup-operations";
import { decodeUserBackupResult, type UserBackupResult, type UserExportResultDto, type UserScheduleDto } from "../../src/shared/contracts/user-backup-results";
import { systemRefusal, type RetainedAnswers, type SystemAnswer, type SystemOutcome } from "./system-fixture";

/**
 * The fixture's export schedules (D3-10), one decision for both dashboards' fixtures, made as the runner does
 * (`operations/user-backups.ts`): the two writes carry an idempotency key and the reads none; an account is given only
 * its own schedules, results and files on projects where it may export; a schedule of somebody else answers like a
 * missing one; the recovery names no owner, project or path. Every answer passes the shared result decoder. Nothing
 * runs by itself: a test puts the results it needs. Every text here is synthetic.
 */

export interface UserBackupCall {
  operation: UserBackupOperationId;
  body: unknown;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  coordination: string | null;
}

type Overview = UserBackupResult<"user_backup.overview">;
type Content = UserBackupResult<"user_backup.artifact">["data"];
export type FixtureSchedule = Omit<UserScheduleDto, "own">;
export type FixtureExportFile = UserBackupResult<"user_export.recovery_list">["items"][number] & { staging?: boolean };

/** What the schedules need to know of the session and its projects. */
export interface UserBackupStore {
  /** The account of the session; null with full authority. */
  accountId: string | null;
  projects: { projectId: string; permissions: ReadonlySet<ProjectPermission> }[];
  installationPermissions: ReadonlySet<InstallationPermission>;
}

export interface FixtureUserBackups {
  calls: UserBackupCall[];
  policy: Overview["policy"];
  /** Projects the operator allows, with the names the overview gives. */
  projects: Overview["projects"];
  targets: string[];
  busy: boolean;
  /** `reason` is what the last try left behind; the overview answers with the policy of the moment first, as the controller does. */
  schedules: FixtureSchedule[];
  /** Newest first. */
  results: UserExportResultDto[];
  /** What the file of an execution holds. */
  contents: Record<string, Content>;
  /** Where the file of an execution lies, if its schedule names another place now. */
  places: Record<string, string>;
  /** Files the recovery finds, oldest first. */
  files: FixtureExportFile[];
  /** The moment every answer is given at; the test's own clock when it has one. */
  now: () => number;
  /** Replaces the decision for one admitted call; null leaves it to the store. It may wait first. */
  override: ((call: UserBackupCall) => SystemOutcome | null | Promise<SystemOutcome | null>) | null;
}

export const createUserBackups = (): FixtureUserBackups => ({
  calls: [],
  policy: { enabled: true, minIntervalSeconds: 3_600, maxSchedules: 4, maxBytes: 64 * 1024 ** 2, timeoutSeconds: 60, queueLimit: 8, retainCount: 100, retainDays: 365 },
  projects: [], targets: ["local"], busy: false, schedules: [], results: [], contents: {}, places: {}, files: [], now: () => Date.now(), override: null,
});

const padded = (n: number) => String(n).padStart(12, "0");
export const scheduleId = (n: number) => `5c4ed01e-0000-4000-8000-${padded(n)}`;
export const executionId = (n: number) => `e8ec0000-0000-4000-8000-${padded(n)}`;

const AT = "2026-01-01T12:00:00.000Z";
export const exportSchedule = (n: number, change: Partial<FixtureSchedule> = {}): FixtureSchedule => ({
  scheduleId: scheduleId(n), projectId: "project-web", scope: USER_BACKUP_SCOPE, targetId: "local", enabled: true, intervalSeconds: 86_400, retainCount: 10, retainDays: 30,
  version: 1, owner: { kind: "installation" }, nextAt: AT, suspended: null, reason: null, retention: "idle", lastResult: null, ...change,
});
/** A result of `schedule`; a success has its file unless told otherwise. */
export const exportResult = (n: number, { scheduleId: id, projectId, version }: FixtureSchedule, change: Partial<UserExportResultDto> = {}): UserExportResultDto => ({
  executionId: executionId(n), scheduleId: id, projectId, version, dueAt: AT, finishedAt: change.dueAt ?? AT, state: "succeeded", reason: null,
  available: (change.state ?? "succeeded") === "succeeded", ...change,
});

export const isUserBackupOperation = (operation: string): operation is UserBackupOperationId => isUserBackupOperationId(operation);
const isWrite = (operation: UserBackupOperationId) => (userBackupMutationIds as readonly string[]).includes(operation);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export async function answerUserBackups(state: FixtureUserBackups, call: UserBackupCall, refused: SystemAnswer | null, store: () => UserBackupStore,
  retained: RetainedAnswers, errors: string[]): Promise<SystemAnswer | "abort"> {
  const { operation, body, idempotencyKey: key } = call;
  const write = isWrite(operation);
  if (refused) {
    const error = (refused.json as { error?: object }).error;
    return !write || refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } };
  }
  let input: UserBackupInput<UserBackupOperationId>;
  try {
    if (write ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null) throw new Error("key");
    input = parseUserBackupInput(operation, body);
  } catch {
    errors.push(`Export operation ${operation} request outside the contract ${JSON.stringify(body).slice(0, 512)}`);
    return systemRefusal("invalid_request", 400, "invalid_user_backup_input", write ? "not_started" : null);
  }
  const fingerprint = JSON.stringify(body);
  const earlier = write ? retained.get(key!) : undefined;
  if (earlier) return earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : systemRefusal("conflict", 409, "idempotency_conflict");
  const decide = (): SystemAnswer => {
    const answer = decideUserBackups(state, operation, input, store());
    if (answer.status !== 200) return answer;
    try { decodeUserBackupResult(operation, answer.json); } catch {
      errors.push(`Fixture answer of ${operation} refused by the result decoder`);
      return systemRefusal("unavailable", 503, "invalid_fixture_answer", null);
    }
    const copy = structuredClone(answer);
    if (write) retained.set(key!, { operation, body: fingerprint, answer: copy });
    return copy;
  };
  const outcome = (await state.override?.(call)) ?? null;
  if (outcome === null) return decide();
  if (outcome === "abort" || !("commit" in outcome)) return outcome;
  decide();
  return outcome.deliver;
}

function pageAfter<T extends { executionId: string }>(items: readonly T[], { limit, cursor }: { limit: number; cursor?: string }) {
  const start = cursor === undefined ? 0 : items.findIndex(item => item.executionId === cursor) + 1;
  if (cursor !== undefined && start === 0) return null;
  const page = items.slice(start, start + limit);
  return { page, nextCursor: items.length > start + limit ? page.at(-1)!.executionId : null };
}

const sameOwner = (a: FixtureSchedule["owner"], b: FixtureSchedule["owner"]) => JSON.stringify(a) === JSON.stringify(b);

/** The reason the overview gives, as `UserScheduleManager.attention` decides it. */
function attention({ policy, projects, targets, schedules }: FixtureUserBackups, schedule: FixtureSchedule): FixtureSchedule["reason"] {
  if (!schedule.enabled || schedule.suspended !== null) return null;
  const within = policy.enabled && projects.some(({ projectId }) => projectId === schedule.projectId) && targets.includes(schedule.targetId)
    && schedule.intervalSeconds >= policy.minIntervalSeconds && schedule.retainCount <= policy.retainCount && schedule.retainDays <= policy.retainDays
    && schedules.filter(other => other.enabled && other !== schedule && sameOwner(other.owner, schedule.owner)).length < policy.maxSchedules;
  return within ? schedule.reason : "policy";
}

function decideUserBackups(state: FixtureUserBackups, operation: UserBackupOperationId, input: UserBackupInput<UserBackupOperationId>, store: UserBackupStore): SystemAnswer {
  const effect = isWrite(operation) ? "not_started" : null;
  const ok = (json: UserBackupResult<UserBackupOperationId>): SystemAnswer => ({ status: 200, json });
  const refuse = (category: string, status: number, reason: string) => systemRefusal(category, status, reason, effect);
  const missing = () => refuse("not_found", 404, "resource_not_found");
  const { accountId } = store;
  if (operation === "user_export.recovery_list" || operation === "user_export.recovery_preview" || operation === "user_export.recovery_cleanup") {
    if (!store.installationPermissions.has("backups:manage")) return refuse("forbidden", 403, "permission_denied");
    return decideRecovery(state, operation, input, ok, refuse);
  }

  const may = (projectId: string) => accountId === null
    || store.projects.some(project => project.projectId === projectId && project.permissions.has("knowledge:export") && project.permissions.has("attachments:read"));
  if (accountId !== null && !store.projects.some(({ projectId }) => may(projectId))) return refuse("forbidden", 403, "permission_denied");
  const isOwn = ({ owner }: FixtureSchedule) => (accountId === null ? owner.kind === "installation" : owner.kind === "account" && owner.accountId === accountId);
  const sees = (schedule: FixtureSchedule) => may(schedule.projectId) && (accountId === null || isOwn(schedule));
  /** An account keeps the results of its schedule on projects where it may export, also after the schedule left them. */
  const seesResult = (result: UserExportResultDto) => may(result.projectId) && state.schedules.some(schedule => schedule.scheduleId === result.scheduleId && (accountId === null || isOwn(schedule)));
  const scheduleOf = (id: string) => state.schedules.find(schedule => schedule.scheduleId === id && sees(schedule));
  const remaining = Math.max(0, state.policy.maxSchedules - state.schedules.filter(isOwn).length);
  switch (operation) {
    case "user_backup.overview": {
      const projects = state.policy.enabled ? state.projects.filter(({ projectId }) => may(projectId)) : [];
      return ok({
        policy: state.policy, projects, targets: projects.length > 0 ? state.targets : [], remainingSchedules: remaining, busy: state.busy,
        schedules: state.schedules.filter(sees)
          .map(schedule => ({ ...schedule, reason: attention(state, schedule), own: isOwn(schedule), lastResult: schedule.lastResult && may(schedule.lastResult.projectId) ? schedule.lastResult : null })),
      });
    }
    case "user_backup.status": {
      const { scheduleId: only, ...asked } = input as UserBackupInput<"user_backup.status">;
      const found = pageAfter(state.results.filter(result => seesResult(result) && (only === undefined || result.scheduleId === only)), asked);
      return found === null ? refuse("invalid_request", 400, "invalid_cursor") : ok({ results: found.page, nextCursor: found.nextCursor });
    }
    case "user_backup.artifact": {
      const result = state.results.find(entry => entry.executionId === (input as UserBackupInput<"user_backup.artifact">).executionId);
      if (!result || !seesResult(result)) return missing();
      const data = state.contents[result.executionId];
      if (!result.available || !data) return refuse("not_found", 404, "user_export_not_found");
      const place = state.places[result.executionId] ?? state.schedules.find(schedule => schedule.scheduleId === result.scheduleId)!.targetId;
      if (!state.policy.enabled || !state.projects.some(({ projectId }) => projectId === result.projectId) || !state.targets.includes(place)) return refuse("conflict", 409, "user_backup_policy");
      const { executionId: id, scheduleId: schedule, projectId, version, dueAt } = result;
      return ok({ executionId: id, scheduleId: schedule, projectId, scope: USER_BACKUP_SCOPE, version, dueAt, data });
    }
  }
  const { scheduleId: id, expectedVersion, ...settings } = input as UserBackupInput<"user_backup.save">;
  const { policy } = state;
  if (!may(settings.projectId)) return missing();
  const stored = id === undefined ? null : scheduleOf(id);
  if (stored === undefined) return missing();
  if (stored !== null && stored.version !== expectedVersion) return refuse("conflict", 409, "user_backup_changed");
  if (state.busy) return refuse("busy", 503, "user_backups_busy");
  const stops = stored !== null && !settings.enabled && settings.projectId === stored.projectId && settings.targetId === stored.targetId;
  if (!stops && (!policy.enabled || !state.projects.some(({ projectId }) => projectId === settings.projectId) || !state.targets.includes(settings.targetId)
    || settings.intervalSeconds < policy.minIntervalSeconds || settings.retainCount > policy.retainCount || settings.retainDays > policy.retainDays)) return refuse("conflict", 409, "user_backup_policy");
  if (stored === null && remaining === 0) return refuse("conflict", 409, "user_backup_limit");
  const nextAt = settings.enabled ? new Date(state.now() + settings.intervalSeconds * 1_000).toISOString() : null;
  if (stored !== null) {
    Object.assign(stored, settings, { version: stored.version + 1, nextAt, suspended: null, reason: null });
    return ok({ scheduleId: stored.scheduleId, projectId: stored.projectId, version: stored.version });
  }
  const created = exportSchedule(100 + state.schedules.length, { ...settings, nextAt, owner: accountId === null ? { kind: "installation" } : { kind: "account", accountId } });
  state.schedules.push(created);
  return ok({ scheduleId: created.scheduleId, projectId: created.projectId, version: 1 });
}

/** One confirmation per execution, in the grammar of the contract. */
const confirmationOf = (id: string) => id.replaceAll("-", "").padEnd(64, "0");

function decideRecovery(state: FixtureUserBackups, operation: UserBackupOperationId, input: UserBackupInput<UserBackupOperationId>,
  ok: (json: UserBackupResult<UserBackupOperationId>) => SystemAnswer, refuse: (category: string, status: number, reason: string) => SystemAnswer): SystemAnswer {
  if (operation === "user_export.recovery_list") {
    const found = pageAfter(state.files, input as UserBackupInput<"user_export.recovery_list">);
    return found === null ? refuse("invalid_request", 400, "invalid_cursor") : ok({ items: found.page.map(({ staging: _staging, ...file }) => file), nextCursor: found.nextCursor });
  }
  const { executionId: id, confirmation } = input as UserBackupInput<"user_export.recovery_cleanup">;
  const file = state.files.find(entry => entry.executionId === id);
  if (!file) return refuse("not_found", 404, "user_export_not_found");
  const { staging = false, ...facts } = file;
  // The list may not know a size; the preview measures the file.
  const bytes = facts.bytes ?? 48 * 1024;
  if (operation === "user_export.recovery_preview") return ok({ ...facts, bytes, staging, eligible: facts.recoveryState !== "completed", confirmation: confirmationOf(id) });
  if (confirmation !== confirmationOf(id)) return refuse("conflict", 409, "user_backup_changed");
  state.files = state.files.filter(entry => entry !== file);
  for (const result of state.results) if (result.executionId === id) result.available = false;
  return ok({ executionId: id, bytes });
}
