import type { ServerCapacityStatus, WorktreeStorageSnapshot } from "../../src/shared/contracts";
import type { GodotWebConfig, WebExportStatus } from "../../src/shared/contracts/godot-web";
import type { InstallationPermission, ProjectPermission } from "../../src/shared/contracts/operations";
import {
  isSystemOperationId, parseSystemInput, RUNTIME_LOGS_MAX_LIMIT, systemMutationIds, type SystemInput, type SystemOperationId,
} from "../../src/shared/contracts/system-operations";
import { decodeSystemResult, type McpDiagnosticsDto, type SystemResult } from "../../src/shared/contracts/system-results";

/**
 * The fixture's system operations (D3-8a), one decision for both dashboards' fixtures: storage, server limit, runtime
 * logs, MCP diagnostics, directories and Godot Web, decided as the runner does (`bootstrap/system.ts`):
 *
 * - the four retained writes carry an idempotency key; the server limit and every read carry none;
 * - a registration the caller cannot see is `not_found`; a missing permission is `forbidden`;
 * - fields behind a second permission (slot holders, the text of a failed export, the Godot Web configuration) are
 *   absent without it;
 * - `storage.refresh` queues a scan (`pending`), or finds the pending one. Nothing finishes it: a test sets the
 *   measurement when the scan should end. No operation measures on its own.
 *
 * Every answer is checked with the shared result decoder before delivery. Everything is synthetic.
 */

export interface SystemAnswer { status: number; json: unknown }
/** As `MutationOutcome`: an answer with no effect, a dropped connection, or the store's decision with another answer. */
export type SystemOutcome = SystemAnswer | "abort" | { commit: true; deliver: SystemAnswer | "abort" };

/** One request as the fixture received it. */
export interface SystemCall {
  operation: SystemOperationId;
  body: unknown;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  coordination: string | null;
}

/** One registration as the system operations see it. `state` is the fixture's own object, which a write changes. */
export interface SystemRegistration {
  registrationId: string;
  permissions: ReadonlySet<ProjectPermission>;
  mappingVersion: number | null;
  archived: boolean;
  phase: string;
  /** The worktree of the running server, null without one. */
  runtimeWorktreePath: string | null;
  selectedWorktreePath: string;
  worktreePaths: string[];
  claim: { relation: "own" | "other"; worktreePath: string | null } | null;
  logs: readonly string[];
  configured: boolean;
  config: GodotWebConfig | null;
  configure(config: GodotWebConfig | null): void;
  state: { storage: WorktreeStorageSnapshot[]; webExport?: WebExportStatus | null };
}

export interface SystemStore {
  registrations: SystemRegistration[];
  capacity: ServerCapacityStatus;
  installationPermissions: ReadonlySet<InstallationPermission>;
}

/** The system operations of one mount: every call as it arrived and a test's controls. */
export interface FixtureSystem {
  calls: SystemCall[];
  /** Replaces the store's decision for one admitted call; null leaves it to the store. It may wait first. */
  override: ((call: SystemCall) => SystemOutcome | null | Promise<SystemOutcome | null>) | null;
  /** Keys of the writes the store committed and retained, with their operations. */
  committed: Map<string, SystemOperationId>;
  diagnostics: () => McpDiagnosticsDto;
  browse: (input: SystemInput<"directory.browse">) => SystemResult<"directory.browse">;
}

export const createSystem = (): FixtureSystem => ({
  calls: [], override: null, committed: new Map(), diagnostics: disabledDiagnostics, browse: ({ path }) => directoryListing(path ?? "/fixture", path ? [] : ["app"]),
});

/** What an earlier success of a key answered, in the runner's one key space. */
export type RetainedAnswers = Map<string, { operation: string; body: string; answer: SystemAnswer }>;

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const NOW = "2026-01-01T12:00:00.000Z";

export const isSystemOperation = (operation: string): operation is SystemOperationId => isSystemOperationId(operation);
const isWrite = (operation: SystemOperationId) => (systemMutationIds as readonly string[]).includes(operation);

export const systemRefusal = (category: string, status: number, reason: string, effect: string | null = "not_started", retry = "none"): SystemAnswer =>
  ({ status, json: { error: { category, status, reason, retry, effect } } });

export function directoryListing(current: string, names: string[] = [], files: string[] = []): SystemResult<"directory.browse"> {
  const entry = (name: string) => ({ name, path: `${current}/${name}` });
  return { root: "/fixture", current, parent: current === "/fixture" ? null : "/fixture", directories: names.map(entry), files: files.map(entry), truncated: false };
}

export const disabledDiagnostics = (): McpDiagnosticsDto => ({
  server: { phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 },
  listen: "127.0.0.1:47831", status: "disabled", mcp: null, statusWaits: { waiters: 0, waiterTimers: 0 },
});

/** A finished measurement of one worktree; `unmeasured` when no size is given. */
export function storageMeasurement(worktreePath: string, nextBytes?: number): WorktreeStorageSnapshot {
  const measured = nextBytes !== undefined;
  const size = (value: number) => (measured ? value : null);
  return {
    worktreePath, status: measured ? "available" : "unmeasured", measuredAt: measured ? NOW : null, error: null,
    totalBytes: size(1024 ** 3), nextBytes: size(nextBytes ?? 0), nextCacheBytes: size(0), nodeModulesBytes: size(0), otherBytes: size(0),
    history: measured ? [{ measuredAt: NOW, totalBytes: 1024 ** 3, nextBytes, nextCacheBytes: 0, nodeModulesBytes: 0 }] : [],
    topDirectories: measured ? [{ name: "src", bytes: 1024 ** 2 }] : [],
  };
}

/**
 * Answers one system request once its credential and binding were decided (`refused` is their refusal). A request
 * outside the contract is recorded in `errors` and refused; then come the replay of a retained write, the override
 * and the store.
 */
export async function answerSystem(system: FixtureSystem, call: SystemCall, refused: SystemAnswer | null, store: () => SystemStore,
  retained: RetainedAnswers, errors: string[]): Promise<SystemAnswer | "abort"> {
  const { operation, body, idempotencyKey: key } = call;
  const write = isWrite(operation);
  const keyed = write && operation !== "capacity.set";
  if (refused) {
    const error = (refused.json as { error?: object }).error;
    return !write || refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } };
  }
  let input: SystemInput<SystemOperationId>;
  try {
    if (keyed ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null) throw new Error("key");
    input = parseSystemInput(operation, body);
  } catch {
    errors.push(`System operation ${operation} request outside the contract ${JSON.stringify(body).slice(0, 256)}`);
    return systemRefusal("invalid_request", 400, "invalid_input", write ? "not_started" : null);
  }
  const fingerprint = JSON.stringify(body);
  const earlier = keyed ? retained.get(key!) : undefined;
  if (earlier) return earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : systemRefusal("conflict", 409, "idempotency_conflict");
  const decide = (): SystemAnswer => {
    let answer = decideSystem(system, operation, input, store());
    if (answer.status !== 200) return answer;
    try { answer = { status: 200, json: decodeSystemResult(operation, answer.json) }; } catch {
      errors.push(`Fixture answer of ${operation} refused by the result decoder ${JSON.stringify(answer.json).slice(0, 512)}`);
      return systemRefusal("unavailable", 503, "invalid_fixture_answer", null);
    }
    if (keyed) {
      retained.set(key!, { operation, body: fingerprint, answer: structuredClone(answer) });
      system.committed.set(key!, operation);
    }
    return answer;
  };
  const outcome = (await system.override?.(call)) ?? null;
  if (outcome === null) return decide();
  if (outcome === "abort" || !("commit" in outcome)) return outcome;
  const decided = decide();
  return outcome.deliver === "abort" || write ? outcome.deliver : decided;
}

const PROJECT_PERMISSIONS: Partial<Record<SystemOperationId, ProjectPermission>> = {
  "storage.read": "storage:read", "storage.refresh": "storage:manage", "storage.cache_delete": "storage:manage", "runtime_logs.read": "logs:read",
  "godot_web.status": "project:read", "godot_web.configure": "config:write", "godot_web.rebuild": "runtime:control",
};
const INSTALLATION_PERMISSIONS: Partial<Record<SystemOperationId, InstallationPermission>> = {
  "capacity.detail_read": "capacity:read", "capacity.set": "capacity:write", "diagnostics.mcp": "diagnostics:read", "directory.browse": "projects:create",
};

function decideSystem(system: FixtureSystem, operation: SystemOperationId, parsed: SystemInput<SystemOperationId>, store: SystemStore): SystemAnswer {
  const effect = isWrite(operation) ? "not_started" : null;
  const ok = (json: unknown): SystemAnswer => ({ status: 200, json });
  const conflict = (reason: string) => systemRefusal("conflict", 409, reason);
  const denied = () => systemRefusal("forbidden", 403, "permission_denied", effect);
  const { capacity } = store;
  const settings = () => ({ enabled: capacity.enabled, limit: capacity.limit, used: capacity.used, available: capacity.available });
  const holders = (shown: (registrationId: string) => boolean) => capacity.holders.filter(holder => shown(holder.projectId))
    .map(holder => ({ registrationId: holder.projectId, registrationName: holder.projectName, phase: holder.phase }));

  const installation = INSTALLATION_PERMISSIONS[operation];
  if (installation && !store.installationPermissions.has(installation)) return denied();
  switch (operation) {
    case "capacity.read": {
      if (!store.registrations.some(entry => entry.permissions.has("project:read"))) return denied();
      return ok({ ...settings(), holders: holders(id => store.registrations.some(entry => entry.registrationId === id && entry.permissions.has("claims:manage"))) });
    }
    case "capacity.detail_read": return ok({ ...settings(), holders: holders(() => true), holdersTruncated: false });
    case "capacity.set": {
      const { enabled, limit } = parsed as SystemInput<"capacity.set">;
      Object.assign(capacity, { enabled, limit, available: enabled ? Math.max(0, limit - capacity.used) : null });
      return ok(settings());
    }
    case "diagnostics.mcp": return ok(system.diagnostics());
    case "directory.browse": return ok(system.browse(parsed as SystemInput<"directory.browse">));
  }

  const input = parsed as { registrationId: string; expectedMappingVersion?: number; worktreePath?: string };
  const { registrationId } = input;
  const target = store.registrations.find(entry => entry.registrationId === registrationId);
  if (!target?.permissions.has("project:read")) return systemRefusal("not_found", 404, "resource_not_found", effect);
  if (!target.permissions.has(PROJECT_PERMISSIONS[operation]!)) return denied();
  if (effect !== null) {
    if (target.archived) return conflict("project_archived");
    if (input.expectedMappingVersion !== undefined && input.expectedMappingVersion !== target.mappingVersion) return conflict("mapping_version_conflict");
    if (input.worktreePath !== undefined && !target.worktreePaths.includes(input.worktreePath)) return conflict("worktree_unavailable");
  }
  const { state } = target;
  const measurement = (path: string) => state.storage.find(entry => entry.worktreePath === path) ?? storageMeasurement(path);
  const scanning = (path: string) => ["pending", "scanning"].includes(measurement(path).status);
  const active = ["starting", "running", "stopping"].includes(target.phase);
  switch (operation) {
    case "storage.read": {
      const paths = (parsed as SystemInput<"storage.read">).worktreePaths ?? [target.selectedWorktreePath];
      const [only] = paths.map(measurement);
      return ok({
        registrationId,
        snapshots: paths.map(measurement).map(({ history: _history, topDirectories: _top, error, ...snapshot }) => ({ ...snapshot, scanFailed: error !== null })),
        ...(paths.length === 1 ? { detail: { worktreePath: only!.worktreePath, history: only!.history, topDirectories: only!.topDirectories } } : {}),
      });
    }
    case "storage.refresh": {
      const worktreePath = input.worktreePath!;
      if (scanning(worktreePath)) return ok({ registrationId, worktreePath, outcome: "already_pending" });
      const pending: WorktreeStorageSnapshot = { ...measurement(worktreePath), status: "pending", error: null };
      state.storage = [...state.storage.filter(entry => entry.worktreePath !== worktreePath), pending];
      return ok({ registrationId, worktreePath, outcome: "queued" });
    }
    case "storage.cache_delete": {
      const worktreePath = input.worktreePath!;
      if (active && target.runtimeWorktreePath === worktreePath) return conflict("server_active");
      if (target.claim?.worktreePath === worktreePath) return conflict("worktree_claimed");
      if (scanning(worktreePath)) return conflict("storage_scan_active");
      const before = measurement(worktreePath);
      state.storage = [...state.storage.filter(entry => entry.worktreePath !== worktreePath),
        ...(before.measuredAt === null ? [] : [{ ...before, nextBytes: 0, nextCacheBytes: 0 }])];
      return ok({ registrationId, worktreePath, cache: "next", removed: before.nextBytes !== 0 });
    }
    case "runtime_logs.read": {
      const { limit } = parsed as SystemInput<"runtime_logs.read">;
      return ok({ registrationId, lines: target.logs.slice(-limit), truncated: target.logs.length > limit || target.logs.length >= RUNTIME_LOGS_MAX_LIMIT, observedAt: new Date().toISOString() });
    }
    case "godot_web.status": {
      const status = state.webExport ?? null;
      const failure = status?.lastFailure ?? null;
      return ok({
        registrationId, configured: target.configured,
        export: status && { ...status, lastFailure: failure && { code: failure.code, runId: failure.runId, at: failure.at, ...(target.permissions.has("logs:read") ? { message: failure.message } : {}) } },
        ...(target.permissions.has("config:read") ? { config: target.config } : {}),
      });
    }
  }
  // Both Godot Web writes act under the caller's claim, when the registration has one.
  if (target.claim?.relation === "other") return systemRefusal("claim_held", 409, "claim_held_by_another_session");
  if (operation === "godot_web.configure") {
    if (active) return conflict("runtime_active");
    const { config } = parsed as SystemInput<"godot_web.configure">;
    target.configure(config);
    return ok({ registrationId, configured: config !== null });
  }
  if (!target.configured) return conflict("not_godot_web");
  if (target.phase !== "running" || !state.webExport) return conflict("preview_not_running");
  const outcome = ["queued", "building"].includes(state.webExport.state) ? "coalesced" : "requested";
  state.webExport = { ...state.webExport, state: "queued" };
  return ok({ registrationId, outcome });
}
