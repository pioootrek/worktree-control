import { isClaimId, isClaimInstant, isClaimWorktreePath } from "@/shared/contracts/claims";
import {
  accountId, projectId, registrationId,
  type ClaimHolder, type DiscoveredWorktree, type ProjectId, type ProjectListItem, type ProjectListResult, type ProjectStatusResult,
  type ProjectWorktreesResult, type RegistrationClaimActions, type RegistrationFailure, type RegistrationId, type RegistrationPhase, type RegistrationPlacementDetail,
  type RegistrationPlacementFacts, type RegistrationStatus, type RegistrationSummary, type RegistrationWorktrees, type WorktreeInsights,
} from "@/shared/contracts/operations";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { RUNTIME_LOGS_MAX_BYTES } from "@/shared/contracts/system-results";
import { boundedLogs } from "../status";
import { copySession, type CoordinationSessionRef } from "./coordination-binding";
import { OperationError, portFailure } from "./errors";
import type { QueryOperation, ReadOperation } from "./operation";
import type { PhaseScope } from "./operation";
import { pick, type ReleaseContext } from "./release";
import type { RemoteOperationPorts } from "./remote-ports";
import { collection, onProject } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * The first project read family (D2a): `project.list`, `project.status` and
 * `project.worktrees` (dispositions, section 3.2; rows 1.1 to 1.4).
 *
 * A project is a Knowledge project row; its registrations
 * (`projects` rows whose parent it is) carry the runtime placement. A project
 * may have no registration or several. A registration without a parent is a
 * parentless resource: only full authority sees it, as its own `project.list`
 * item with `projectId: null` and the detail fields it has no page for, and by
 * its registration ID in `project.worktrees`. No project-addressed read reaches it.
 * Archived projects are read like active ones; their status is released.
 *
 * The definitions are built once by bootstrap over three ports: the store's
 * catalog, the runtime's in-memory placement and a bounded,
 * coalescing worktree discovery. No port is called outside an admitted phase
 * except discovery, which runs as the query's work.
 */

/**
 * Registrations listed per project; more set `registrationsTruncated`. `project.status`
 * reaches the rest by `afterRegistrationId`, an exclusive keyset on registration IDs.
 */
export const MAX_PROJECT_REGISTRATIONS = 16;
/** Worktrees released by one `project.worktrees` call, across its registrations. */
export const MAX_PROJECT_WORKTREES = 64;
/** Default and maximum page size of `project.list`. */
export const PROJECT_LIST_DEFAULT_LIMIT = 50;
/** Bound of one `project.worktrees` discovery: below the 10 s transport deadline, so a slow Git answers `query_timed_out`. */
export const PROJECT_WORKTREES_TIMEOUT_MS = 8_000;
const MAX_CURSOR_LENGTH = 512;

/** Admitted storage facts (the store's `projectCatalogReader()`), validated here. */
export interface ProjectCatalogReader {
  projects(): ReadonlyArray<unknown>;
  project(id: string): unknown;
  /** Every registration, or only the children of `projectId`, with active claims evaluated at `now` (ISO). */
  registrations(now: string, projectId?: string): ReadonlyArray<unknown>;
}

/** Admitted: the controller's last recorded launch of a registration from each worktree path, as ISO instants. */
export interface WorktreeLaunchReader {
  launches(registrationId: string): Readonly<Record<string, unknown>>;
}

/** In-memory runtime placement of a registration (the process manager). Synchronous. */
export interface RegistrationPlacementReader {
  /**
   * `ownsProcess` (the process group or its cleanup is still held) may be absent, which reads as false.
   * `failureCode` and `failureDetails` tell why a `failed` phase was reached; an absent or unlisted code is `unknown`.
   */
  statusSummary(registrationId: string): {
    phase: unknown; worktreePath: unknown; startedAt: unknown; ownsProcess?: unknown; failureCode?: unknown; failureDetails?: unknown;
  };
}

/** One discovered worktree, before the allowlist. */
export type WorktreeFact = Readonly<Record<string, unknown>>;
/**
 * What discovery found for one repository. `partial`: Git listed the trees but
 * could not read the status of at least one, released with `dirty: null`.
 * `truncated`: trees were left out by the call's budget.
 */
export type RepositoryDiscovery =
  | { state: "unavailable" }
  | { state: "complete" | "partial"; worktrees: readonly WorktreeFact[]; truncated: boolean };
export interface WorktreeDiscoveryOptions {
  /** Give every tree an `insights` field: the facts of its branch, or null when Git could not answer them. */
  insights?: boolean;
  /** Only with one repository: start after this tree. A listing without it is `conflict`/`resource_changed`. */
  after?: string;
}
/**
 * Bounded, coalesced worktree discovery of one project's repositories, in the
 * given order, with one budget of status reads across all of them. Answers one
 * entry per path; rejects with `busy` on capacity and on abort.
 */
export interface WorktreeDiscoveryPort {
  discover(repositoryPaths: readonly string[], budget: number, signal: AbortSignal, options?: WorktreeDiscoveryOptions): Promise<readonly RepositoryDiscovery[]>;
}

export interface ProjectReadPorts {
  catalog: ProjectCatalogReader & WorktreeLaunchReader;
  placement: RegistrationPlacementReader;
  discovery: WorktreeDiscoveryPort;
  /** The project's workers (D3-12). Absent: `project.status` never names any. */
  workers?: RemoteOperationPorts["workers"];
}

interface CatalogProject { id: ProjectId; name: string; status: "active" | "archived"; revision: number }
/** Server-only. The session is compared at release and never projected. */
interface CatalogClaim extends ClaimHolder {
  holder: CoordinationSessionRef;
  claimId: string;
  worktreePath: string;
  expiresAt: number;
}
interface CatalogRegistration {
  id: RegistrationId;
  /** `undefined`: a stored parent the contract cannot name. */
  projectId: ProjectId | null | undefined;
  mappingVersion: number;
  name: string;
  repositoryPath: string;
  port: number;
  managedServer: boolean;
  executable: string;
  args: string[];
  selectedWorktreePath: string | null;
  claim: CatalogClaim | null;
}
interface Placed extends CatalogRegistration {
  phase: RegistrationPhase; worktreePath: string | null; startedAt: string | null;
  failure: { code: RegistrationFailure["code"]; details: string | null } | null;
}

const PHASES: readonly unknown[] = Object.freeze(["stopped", "starting", "running", "stopping", "failed"]);
const FAILURE_CODES: readonly unknown[] = Object.freeze([
  "port_in_use", "missing_dev_script", "missing_dependency", "invalid_arguments", "missing_executable", "resource_limit", "startup_timeout", "process_exit",
] satisfies RegistrationFailure["code"][]);
const corrupt = (reason = "invalid_stored_project") => new OperationError("internal", reason);
const isText = (value: unknown): value is string => typeof value === "string";
const optionalText = (value: unknown): value is string | null => value === null || typeof value === "string";
const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};
const tryId = <T>(make: (value: unknown) => T, value: unknown): T | undefined => { try { return make(value); } catch { return undefined; } };

/** A synchronous port answer; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

function projectRow(row: unknown): CatalogProject | null {
  const id = own(row, "id"), name = own(row, "name"), status = own(row, "status"), revision = own(row, "revision");
  if (!isText(id) || !isText(name) || (status !== "active" && status !== "archived") || !Number.isSafeInteger(revision) || (revision as number) < 1) throw corrupt();
  // An ID outside the contract grammar cannot be named by any operation; it is left out, as the resolver's listing does.
  const typed = tryId(projectId, id);
  return typed === undefined ? null : { id: typed, name, status, revision: revision as number };
}

function claimRow(row: unknown, now: number): CatalogClaim | null {
  if (row === null) return null;
  const kind = own(row, "kind"), principal = own(row, "principalId"), holder = copySession(own(row, "holder"));
  const claimId = own(row, "claimId"), worktreePath = own(row, "worktreePath"), expiresAt = own(row, "expiresAt");
  if (!holder || !optionalText(principal) || !isClaimId(claimId) || !isClaimWorktreePath(worktreePath)
    || !isClaimInstant(expiresAt) || expiresAt <= now) throw corrupt("invalid_stored_registration");
  const binding = holder.binding;
  const expected = binding.kind === "local_operator" ? "operator" : binding.path === "agent_token" ? "agent"
    : binding.path === "provider_session" ? "human" : "installation";
  if (kind !== expected || ((kind === "operator" || kind === "installation") && principal !== null)) throw corrupt("invalid_stored_registration");
  return { kind: expected, accountId: principal === null ? null : (tryId(accountId, principal) ?? null), holder, claimId, worktreePath, expiresAt };
}

function registrationRow(row: unknown, now: number): CatalogRegistration | null {
  const id = own(row, "id"), parent = own(row, "projectId"), version = own(row, "mappingVersion"), name = own(row, "name");
  const repositoryPath = own(row, "repositoryPath"), port = own(row, "port"), preset = own(row, "launchPreset"), executable = own(row, "executable");
  const argsJson = own(row, "argsJson"), selected = own(row, "selectedWorktreePath");
  if (!isText(id) || !optionalText(parent) || !Number.isSafeInteger(version) || (version as number) < 0 || !isText(name) || !isText(repositoryPath)
    || !Number.isSafeInteger(port) || !isText(preset) || !isText(executable) || !isText(argsJson) || !optionalText(selected)) {
    throw corrupt("invalid_stored_registration");
  }
  let args: unknown;
  try { args = JSON.parse(argsJson); } catch { throw corrupt("invalid_stored_registration"); }
  if (!Array.isArray(args) || !args.every(isText)) throw corrupt("invalid_stored_registration");
  const typed = tryId(registrationId, id);
  // A registration ID the contract cannot carry cannot be named; it is left out like a non-conforming project.
  if (typed === undefined) return null;
  return {
    id: typed, projectId: parent === null ? null : tryId(projectId, parent), mappingVersion: version as number, name, repositoryPath,
    port: port as number, managedServer: preset !== "none", executable, args: [...args], selectedWorktreePath: selected, claim: claimRow(own(row, "claim"), now),
  };
}

function placed(placement: RegistrationPlacementReader, registration: CatalogRegistration): Placed {
  const current = port(() => placement.statusSummary(registration.id), "placement_unavailable");
  const phase = own(current, "phase"), worktreePath = own(current, "worktreePath"), startedAt = own(current, "startedAt"), owns = own(current, "ownsProcess");
  const code = own(current, "failureCode"), details = own(current, "failureDetails");
  if (!PHASES.includes(phase) || !optionalText(worktreePath) || !optionalText(startedAt) || !(owns === undefined || typeof owns === "boolean")) {
    throw corrupt("placement_unavailable");
  }
  // The runtime's path names its worktree while a runtime is live or still owns its process group (a failed stop keeps the
  // group, which may still run there). A stopped runtime, or a failed one that owns nothing, keeps its last path, but the
  // next default start resolves the selected worktree, so that is the one reported.
  const live = phase === "starting" || phase === "running" || phase === "stopping" || owns === true;
  return { ...registration, phase: phase as RegistrationPhase, worktreePath: live ? worktreePath ?? registration.selectedWorktreePath : registration.selectedWorktreePath, startedAt,
    failure: phase !== "failed" ? null
      : { code: FAILURE_CODES.includes(code) ? code as RegistrationFailure["code"] : "unknown", details: isText(details) && details ? details : null } };
}

function registrations(catalog: ProjectCatalogReader, now: number, project?: ProjectId): CatalogRegistration[] {
  const rows = port(() => catalog.registrations(new Date(now).toISOString(), project), "registration_read_failed");
  if (!Array.isArray(rows)) throw corrupt("invalid_stored_registration");
  return rows.map(row => registrationRow(row, now)).filter((row): row is CatalogRegistration => row !== null)
    // Only the children the read asked for: a reader answering more is corrupt.
    .map(row => { if (project !== undefined && row.projectId !== project) throw corrupt("invalid_stored_registration"); return row; })
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** A stored 0 is an unstamped row: no mutation can name its mapping, so none is released. */
const observedMappingVersion = (version: number): number | null => (version === 0 ? null : version);

function summary(registration: Placed, release: ReleaseContext): RegistrationSummary {
  const { claim } = registration;
  return {
    registrationId: registration.id, name: registration.name, port: registration.port, phase: registration.phase,
    worktreePath: registration.worktreePath, mappingVersion: observedMappingVersion(registration.mappingVersion),
    claim: !claim ? "none" : release.ownsSession(claim.holder) ? "own" : "other",
    ...(claim ? { claimWorktreePath: claim.worktreePath } : {}),
  };
}

/** Only details and the parentless list exception may carry an instance ID. */
function claimActions(claim: CatalogClaim | null, relation: RegistrationSummary["claim"], project: ProjectId | null, release: ReleaseContext): RegistrationClaimActions {
  if (!claim) return {};
  if (relation === "own" && release.can("claims:manage", project)) {
    return { ownClaim: { claimId: claim.claimId, worktreePath: claim.worktreePath, expiresAt: new Date(claim.expiresAt).toISOString() } };
  }
  if (relation === "other" && release.actorKind !== "agent" && (release.listener === "api" || release.listener === "unix")
    && release.can("runtime:administer", project)) return { forceReleaseClaimId: claim.claimId };
  return {};
}

/** Why and from where a registration runs. Failure output needs `logs:read`, the repository path `config:read`. */
function placementDetail(registration: Placed, project: ProjectId | null, release: ReleaseContext): RegistrationPlacementDetail & RegistrationPlacementFacts {
  const { failure } = registration;
  return {
    selectedWorktreePath: registration.selectedWorktreePath, startedAt: registration.startedAt, managedServer: registration.managedServer,
    failure: failure && {
      code: failure.code,
      // The redaction and line bound of `runtime_logs.read`; a cut can split a surrogate pair.
      ...(failure.details !== null && release.can("logs:read", project)
        ? { details: Buffer.from(boundedLogs([failure.details], 1, false, RUNTIME_LOGS_MAX_BYTES).lines.join("\n"), "utf8").toString("utf8") } : {}),
    },
    ...(release.can("config:read", project) ? { repositoryPath: registration.repositoryPath } : {}),
  };
}

function bounded<T>(items: readonly T[]): { items: T[]; truncated: boolean } {
  return { items: items.slice(0, MAX_PROJECT_REGISTRATIONS), truncated: items.length > MAX_PROJECT_REGISTRATIONS };
}

function plainInput(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new OperationError("invalid_request", "invalid_input");
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) throw new OperationError("invalid_request", "invalid_input");
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || !allowed.includes(key)) throw new OperationError("invalid_request", "unexpected_input");
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !("value" in descriptor)) throw new OperationError("invalid_request", "invalid_input");
  }
  return raw as Record<string, unknown>;
}

function projectInput(raw: unknown, allowed: readonly string[]): { input: Record<string, unknown>; projectId: ProjectId } {
  const input = plainInput(raw, allowed);
  const id = tryId(projectId, input.projectId);
  if (id === undefined) throw new OperationError("invalid_request", "invalid_project_id");
  return { input, projectId: id };
}

// project.list ------------------------------------------------------------

interface ListInput { limit: number; cursor: string | null }
interface ListEntry { key: string; projectId: ProjectId | null; name: string; status: "active" | "archived" | null; registrations: CatalogRegistration[] }
interface ListInternal { input: ListInput; entries: ListEntry[] }

const listKeys = Object.freeze(["items", "nextCursor"] as const);

function listOperation(ports: ProjectReadPorts): ReadOperation<ListInput, ListInternal, ProjectListResult> {
  return {
    id: "project.list",
    kind: "read",
    // HTTP (API and unix), MCP and CLI only: H is the API on TCP and the unix socket, never the worker listener.
    excludedListeners: Object.freeze(["worker"] as const),
    requirement: Object.freeze({ require: collection("project:read") }),
    parse(raw) {
      const input = plainInput(raw, ["limit", "cursor"]);
      const limit = input.limit === undefined ? PROJECT_LIST_DEFAULT_LIMIT : input.limit;
      if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new OperationError("invalid_request", "invalid_limit");
      const cursor = input.cursor === undefined || input.cursor === null ? null : input.cursor;
      if (cursor !== null && (!isText(cursor) || cursor.length < 1 || cursor.length > MAX_CURSOR_LENGTH)) throw new OperationError("invalid_request", "invalid_cursor");
      return { limit: limit as number, cursor };
    },
    resources: () => ({}),
    read(input, scope) {
      const rows = port(() => ports.catalog.projects(), "project_list_read_failed");
      if (!Array.isArray(rows)) throw corrupt();
      const projects = rows.map(projectRow).filter((row): row is CatalogProject => row !== null);
      if (new Set(projects.map(project => project.id)).size !== projects.length) throw corrupt();
      const children = new Map<ProjectId, CatalogRegistration[]>(projects.map(project => [project.id, []]));
      const entries: ListEntry[] = [];
      for (const registration of registrations(ports.catalog, scope.now)) {
        // A parent the contract cannot name, or that is not a listed project, belongs to no item.
        if (registration.projectId === undefined) continue;
        if (registration.projectId === null) {
          entries.push({ key: `r:${registration.id}`, projectId: null, name: registration.name, status: null, registrations: [registration] });
          continue;
        }
        children.get(registration.projectId)?.push(registration);
      }
      for (const project of projects) {
        entries.push({ key: `p:${project.id}`, projectId: project.id, name: project.name, status: project.status, registrations: children.get(project.id)! });
      }
      return { input, entries };
    },
    publicKeys: listKeys,
    project({ input, entries }, release) {
      // Filtered per item by visibility and project:read before pagination; parentless items reach full authority only.
      const page = release.page(entries, { projectOf: entry => entry.projectId, keyOf: entry => entry.key, permission: "project:read", limit: input.limit, cursor: input.cursor });
      const items: ProjectListItem[] = page.items.map(entry => {
        const listed = bounded(entry.registrations);
        const registrations = listed.items.map(item => {
          const registration = placed(ports.placement, item), compact = summary(registration, release);
          return entry.projectId === null && release.fullAuthority
            ? { ...compact, ...claimActions(item.claim, compact.claim, null, release), ...placementDetail(registration, null, release) } : compact;
        });
        return { projectId: entry.projectId, name: entry.name, status: entry.status, registrations, registrationsTruncated: listed.truncated };
      });
      return pick({ items, nextCursor: page.nextCursor }, listKeys);
    },
  };
}

// project.status ----------------------------------------------------------

interface StatusInput { projectId: ProjectId; compact: boolean; afterRegistrationId: RegistrationId | null }
interface StatusInternal { input: StatusInput; project: CatalogProject; registrations: Placed[]; truncated: boolean; workers: StatusWorker[] | null }
type StatusWorker = ReturnType<RemoteOperationPorts["workers"]>[number] & { ready: boolean };

const LAUNCH_KEYS = Object.freeze(["executable", "args"] as const);
const WORKER_KEYS = Object.freeze(["workerId", "name", "presetIds", "lastContactAt", "connected", "ready"] as const);
const WORKER_READY = Object.freeze({ require: onProject("worker:execute", "project") });
const CLAIM_HOLDER_KEYS = Object.freeze(["kind", "accountId"] as const);
const compactStatusKeys = Object.freeze(["projectId", "name", "status", "revision", "writable", "compact", "registrations", "registrationsTruncated"] as const);
const statusKeys = Object.freeze([...compactStatusKeys, "workers"] as const);

function statusDetail(registration: Placed, projectId: ProjectId, release: ReleaseContext): RegistrationStatus {
  const compact = summary(registration, release);
  const detail: RegistrationStatus = {
    ...compact, ...claimActions(registration.claim, compact.claim, projectId, release), ...placementDetail(registration, projectId, release),
  };
  // Gated categories (section 4.9): the raw command only with config:read, holder identity only with claims:manage.
  if (release.can("config:read", projectId)) detail.launch = pick({ executable: registration.executable, args: [...registration.args] }, LAUNCH_KEYS);
  if (registration.claim && release.can("claims:manage", projectId)) {
    // The identity allowlist: who holds the claim, nothing about why or until when.
    detail.claimHolder = pick({ kind: registration.claim.kind, accountId: registration.claim.accountId }, CLAIM_HOLDER_KEYS);
  }
  return detail;
}

/** The project's workers, each with whether its own executor may take work of the project now; `null` without `tests:run`. */
function statusWorkers(ports: ProjectReadPorts, project: CatalogProject, scope: PhaseScope): StatusWorker[] | null {
  if (!ports.workers || !scope.release.can("tests:run", project.id)) return null;
  const accounts = scope.authority.mode === "better-auth";
  return port(() => ports.workers!(project.id), "worker_read_failed").map(worker => ({
    ...worker,
    // An account executes in account mode alone, but its grants outlive a mode change, so the mode is asked here. A stored
    // installation needs no such question: `authorizePrincipal` gives it nothing in account mode.
    ready: project.status === "active" && (worker.accountId === null || accounts) && scope.authorizePrincipal(
      worker.accountId === null ? { kind: "installation" } : { kind: "account", accountId: worker.accountId }, WORKER_READY).allowed,
  }));
}

function releasedWorker({ accountId, ...worker }: StatusWorker, release: ReleaseContext): ProjectWorker {
  const released = pick(worker, WORKER_KEYS);
  return release.canInstallation("workers:manage") ? { ...released, accountId } : released;
}

function statusOperation(ports: ProjectReadPorts): ReadOperation<StatusInput, StatusInternal, ProjectStatusResult> {
  return {
    id: "project.status",
    kind: "read",
    excludedListeners: Object.freeze(["worker"] as const),
    requirement: Object.freeze({ require: onProject("project:read", "project") }),
    parse(raw) {
      const { input, projectId } = projectInput(raw, ["projectId", "compact", "afterRegistrationId"]);
      if (input.compact !== undefined && typeof input.compact !== "boolean") throw new OperationError("invalid_request", "invalid_input");
      const after = input.afterRegistrationId === undefined || input.afterRegistrationId === null ? null : tryId(registrationId, input.afterRegistrationId);
      if (after === undefined) throw new OperationError("invalid_request", "invalid_cursor");
      return { projectId, compact: input.compact === true, afterRegistrationId: after };
    },
    resources: input => ({ project: { kind: "project", id: input.projectId } }),
    read(input, scope) {
      // Resolved and visible in this same admitted phase, so the row exists.
      const project = projectRow(port(() => ports.catalog.project(input.projectId), "project_read_failed"));
      if (!project || project.id !== input.projectId) throw corrupt();
      // An exclusive keyset on the sorted IDs: the anchor need not exist, so a registration moved or detached between pages loses no other.
      const after = input.afterRegistrationId;
      const listed = bounded(registrations(ports.catalog, scope.now, project.id).filter(registration => after === null || registration.id > after));
      return { input, project, registrations: listed.items.map(registration => placed(ports.placement, registration)), truncated: listed.truncated,
        workers: input.compact ? null : statusWorkers(ports, project, scope) };
    },
    publicKeys: statusKeys,
    project({ input, project, registrations: items, truncated, workers }, release) {
      return pick({
        projectId: project.id, name: project.name, status: project.status, revision: project.revision,
        writable: release.can("knowledge:write", project.id), compact: input.compact,
        registrations: items.map(item => input.compact ? summary(item, release) : statusDetail(item, project.id, release)),
        registrationsTruncated: truncated,
        ...(workers && release.can("tests:run", project.id) ? { workers: workers.map(worker => releasedWorker(worker, release)) } : {}),
      }, statusKeys);
    },
  };
}

// project.wait (D3-3c) ----------------------------------------------------

/**
 * The compact state `project.wait` observes: the project and a summary of
 * every registration, sorted by ID, beyond the first page included. Read in
 * an admitted phase with the same validation as `project.status`. Exported
 * for `project-wait.ts` only; the module index does not re-export it.
 */
export interface CompactProjectState {
  project: { id: ProjectId; name: string; status: "active" | "archived"; revision: number };
  registrations: RegistrationSummary[];
}

export function compactProjectState(ports: { catalog: ProjectCatalogReader; placement: RegistrationPlacementReader }, id: ProjectId, now: number, release: ReleaseContext): CompactProjectState {
  const project = projectRow(port(() => ports.catalog.project(id), "project_read_failed"));
  if (!project || project.id !== id) throw corrupt();
  return { project, registrations: registrations(ports.catalog, now, project.id).map(registration => summary(placed(ports.placement, registration), release)) };
}

/** The first compact `project.status` page of a state, exactly as that read releases it for the same `writable`. */
export function compactStatusPage(state: CompactProjectState, writable: boolean): ProjectStatusResult & { compact: true; registrations: RegistrationSummary[] } {
  const listed = bounded(state.registrations);
  const { project } = state;
  return pick({
    projectId: project.id, name: project.name, status: project.status, revision: project.revision, writable, compact: true as const,
    registrations: listed.items, registrationsTruncated: listed.truncated,
  }, compactStatusKeys);
}

// project.worktrees -------------------------------------------------------

type WorktreesInput = { insights: boolean } & ({ projectId: ProjectId } | { registrationId: RegistrationId; after: string | undefined });
interface PlannedRegistration { id: RegistrationId; mappingVersion: number; repositoryPath: string }
interface WorktreesPlan { input: WorktreesInput; projectId: ProjectId | null; registrations: PlannedRegistration[]; truncated: boolean }
type BranchInsights = Omit<WorktreeInsights, "lastLaunchedAt">;
interface WorktreesResult {
  id: RegistrationId; discovery: RegistrationWorktrees["discovery"]; truncated: boolean;
  worktrees: Array<{ tree: DiscoveredWorktree; insights: BranchInsights }>;
}
interface WorktreesInternal { plan: WorktreesPlan; results: WorktreesResult[] }

const worktreesKeys = Object.freeze(["projectId", "registrations", "registrationsTruncated"] as const);
const WORKTREE_KEYS = Object.freeze(["path", "branch", "head", "shortHead", "detached", "locked", "prunable", "dirty"] as const);
const UNKNOWN_INSIGHTS: BranchInsights = Object.freeze({ lastCommitAt: null, merged: null, mergedInto: null, isDefaultBranch: null });
const optionalFlag = (value: unknown): value is boolean | null => value === null || typeof value === "boolean";

/** Copies only the allowlisted fields; a malformed tree fails that registration's discovery, never the call. */
function worktreeFact(fact: WorktreeFact): DiscoveredWorktree {
  const path = own(fact, "path"), branch = own(fact, "branch"), head = own(fact, "head"), shortHead = own(fact, "shortHead");
  const detached = own(fact, "detached"), locked = own(fact, "locked"), prunable = own(fact, "prunable"), dirty = own(fact, "dirty");
  if (!isText(path) || !optionalText(branch) || !isText(head) || !isText(shortHead) || typeof detached !== "boolean" || typeof locked !== "boolean"
    || typeof prunable !== "boolean" || !optionalFlag(dirty)) throw new Error("Malformed worktree.");
  return pick({ path, branch, head, shortHead, detached, locked, prunable, dirty }, WORKTREE_KEYS);
}

/** An unknown fact stays null: it is never released as `false`. */
function branchInsights(fact: unknown): BranchInsights {
  if (fact === null || fact === undefined) return UNKNOWN_INSIGHTS;
  const lastCommitAt = own(fact, "lastCommitAt"), merged = own(fact, "merged"), mergedInto = own(fact, "mergedInto"), isDefaultBranch = own(fact, "isDefaultBranch");
  if (!optionalText(lastCommitAt) || !optionalFlag(merged) || !optionalText(mergedInto) || !optionalFlag(isDefaultBranch)) throw new Error("Malformed branch facts.");
  return { lastCommitAt, merged, mergedInto, isDefaultBranch };
}

/** The registrations a call discovers: those of `project`, or the one named by the input, whose current project is `project`. */
function plannedRegistrations(catalog: ProjectCatalogReader, now: number, input: WorktreesInput, project: ProjectId | null): Omit<WorktreesPlan, "input" | "projectId"> {
  const rows = registrations(catalog, now, project ?? undefined);
  const listed = bounded("registrationId" in input ? rows.filter(row => row.id === input.registrationId) : rows);
  return { registrations: listed.items.map(({ id, mappingVersion, repositoryPath }) => ({ id, mappingVersion, repositoryPath })), truncated: listed.truncated };
}

function worktreesInput(raw: unknown): WorktreesInput {
  const { projectId: project, registrationId: registration, insights = false, afterWorktreePath: after } =
    plainInput(raw, ["projectId", "registrationId", "insights", "afterWorktreePath"]);
  if (typeof insights !== "boolean") throw new OperationError("invalid_request", "invalid_input");
  if (registration === undefined) {
    const id = tryId(projectId, project);
    if (id === undefined) throw new OperationError("invalid_request", "invalid_project_id");
    // One listing continues; a project's registrations have one each.
    if (after !== undefined) throw new OperationError("invalid_request", "unexpected_input");
    return { projectId: id, insights };
  }
  if (project !== undefined) throw new OperationError("invalid_request", "unexpected_input");
  const id = tryId(registrationId, registration);
  if (id === undefined) throw new OperationError("invalid_request", "invalid_registration_id");
  if (after !== undefined && !isClaimWorktreePath(after)) throw new OperationError("invalid_request", "invalid_cursor");
  return { registrationId: id, insights, after };
}

function worktreesOperation(ports: ProjectReadPorts): QueryOperation<WorktreesInput, WorktreesInternal, ProjectWorktreesResult, WorktreesPlan> {
  return {
    id: "project.worktrees",
    kind: "query",
    excludedListeners: Object.freeze(["worker"] as const),
    requirement: Object.freeze({ require: onProject("project:read", "target") }),
    timeoutMs: PROJECT_WORKTREES_TIMEOUT_MS,
    parse: worktreesInput,
    resources: input => ({ target: "registrationId" in input ? { kind: "registration", id: input.registrationId } : { kind: "project", id: input.projectId } }),
    plan(input, scope) {
      const { projectId } = scope.resources.target, planned = plannedRegistrations(ports.catalog, scope.now, input, projectId);
      // Resolved in this same admitted phase, so its row exists.
      if ("registrationId" in input && planned.registrations.length !== 1) throw corrupt("invalid_stored_registration");
      return { input, projectId, ...planned };
    },
    async work(plan, signal) {
      // Every call discovers (no refresh operation). One discovery for the whole project, so the
      // budget of MAX_PROJECT_WORKTREES status reads covers all its registrations, not each one.
      const { input } = plan;
      let found: unknown;
      try {
        found = await ports.discovery.discover(plan.registrations.map(registration => registration.repositoryPath), MAX_PROJECT_WORKTREES, signal,
          { insights: input.insights, ...("registrationId" in input && input.after !== undefined ? { after: input.after } : {}) });
      } catch (error) {
        // Cancellation, capacity and a lost continuation keep their public answer; anything else says nothing about its cause.
        if (signal.aborted || error instanceof OperationError) throw error;
        throw new OperationError("unavailable", "discovery_failed", { retry: "retry" });
      }
      if (!Array.isArray(found) || found.length !== plan.registrations.length) throw corrupt("discovery_failed");
      let remaining = MAX_PROJECT_WORKTREES;
      const results = plan.registrations.map((registration, index): WorktreesResult => {
        const unavailable: WorktreesResult = { id: registration.id, discovery: "unavailable", worktrees: [], truncated: false };
        const entry: unknown = found[index], state = own(entry, "state"), facts = own(entry, "worktrees"), truncated = own(entry, "truncated");
        if (state !== "complete" && state !== "partial") return unavailable;
        if (!Array.isArray(facts) || typeof truncated !== "boolean") return unavailable;
        // A malformed tree fails that registration's discovery, never the call.
        let worktrees: WorktreesResult["worktrees"];
        try { worktrees = facts.map(fact => ({ tree: worktreeFact(fact), insights: branchInsights(own(fact, "insights")) })); } catch { return unavailable; }
        // The port answers within its budget; the cut here keeps the bound whatever it answers.
        const kept = worktrees.slice(0, remaining);
        remaining -= kept.length;
        return { id: registration.id, discovery: state, worktrees: kept, truncated: truncated || kept.length < worktrees.length };
      });
      return { plan, results };
    },
    publicKeys: worktreesKeys,
    project({ plan, results }, release) {
      // The project resolution cannot see a registration moving or changing its repository during discovery.
      // Release only what was discovered for the registrations the project still has, unchanged.
      const current = plannedRegistrations(ports.catalog, release.now, plan.input, plan.projectId);
      const same = current.truncated === plan.truncated && current.registrations.length === plan.registrations.length
        && current.registrations.every((registration, index) => {
          const planned = plan.registrations[index];
          return registration.id === planned.id && registration.mappingVersion === planned.mappingVersion && registration.repositoryPath === planned.repositoryPath;
        });
      if (!same) throw new OperationError("conflict", "resource_changed");
      const entries = results.map((result): RegistrationWorktrees => {
        const launches = plan.input.insights ? port(() => ports.catalog.launches(result.id), "launch_read_failed") : null;
        const worktrees = result.worktrees.map(({ tree, insights }): DiscoveredWorktree => {
          if (!launches) return tree;
          const lastLaunchedAt = own(launches, tree.path) ?? null;
          if (!optionalText(lastLaunchedAt)) throw corrupt("launch_read_failed");
          return { ...tree, insights: { ...insights, lastLaunchedAt } };
        });
        return { registrationId: result.id, discovery: result.discovery, worktrees, worktreesTruncated: result.truncated };
      });
      return pick({ projectId: plan.projectId, registrations: entries, registrationsTruncated: plan.truncated }, worktreesKeys);
    },
  };
}

/** The three frozen definitions over bootstrap's ports. */
export function createProjectReads(ports: ProjectReadPorts) {
  if (typeof ports?.catalog?.projects !== "function" || typeof ports.catalog.project !== "function" || typeof ports.catalog.registrations !== "function"
    || typeof ports.catalog.launches !== "function" || typeof ports.placement?.statusSummary !== "function" || typeof ports.discovery?.discover !== "function") {
    throw new TypeError("Invalid project read ports.");
  }
  return Object.freeze({
    list: Object.freeze(listOperation(ports)),
    status: Object.freeze(statusOperation(ports)),
    worktrees: Object.freeze(worktreesOperation(ports)),
  });
}
