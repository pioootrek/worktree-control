import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

import type { Page, Request, Route } from "@playwright/test";
import { storageKey } from "../../src/lib/browser-storage";
import { installationPermissions, projectPermissions } from "../../src/shared/contracts/operations";
import { claimOperationIds, parseClaimInput, type ClaimOperationId } from "../../src/shared/contracts/claims";
import { parseRuntimeInput, runtimeMutationIds, type RuntimeMutationId } from "../../src/shared/contracts/runtime-operations";
import {
  parseProjectMutation, projectMutationIds, type ProjectMutationId, type ProjectMutationInput, type ProjectMutationResults,
} from "../../src/shared/contracts/project-mutations";
import { parseConfigurationInput, type ConfigurationMutationId, type ConfigurationOperationId } from "../../src/shared/contracts/configuration-operations";
import {
  decideConfiguration, discoveredWorktrees, isConfigurationMutation, isConfigurationOperation,
  type ConfigurationContext, type FixtureDashboard, type FixtureSnapshot,
} from "./configuration-fixture";
import { admitTestRun, decideTestRun, isKeyedTestRunWrite, isTestRunOperation, type TestRunContext } from "./test-run-fixture";
import type { TestRunOperationId } from "../../src/shared/contracts/test-run-operations";
import { answerSubscription, installEventStreams, isEventSubscription, quiet, type FixtureEventSubscriptions } from "./event-fixture";
import { answerSystem, createSystem, disabledDiagnostics, isSystemOperation, type FixtureSystem, type SystemStore } from "./system-fixture";
import { answerBackups, createBackups, isBackupOperation } from "./backup-fixture";
import { answerWorkers, createWorkers, isWorkerRegistration, workersOf, type WorkerStore } from "./worker-fixture";
import { answerRequests, createRequests, isRequestOperation, type RequestStore } from "./remote-request-fixture";
import type { ProjectWorker } from "../../src/shared/contracts/remote-results";
import { answerUserBackups, createUserBackups, isUserBackupOperation } from "./user-backup-fixture";
import { answerVault, createVault, isVaultOperation, type FixtureVault } from "./vault-fixture";
import {
  COORDINATION_HEADER, createCoordination, installationIdentity, isCoordinationOperation,
  type CoordinationCredential, type CoordinationFixture, type OperationAnswer,
} from "./coordination-fixture";

export {
  CONTROLLER_LEAD_MS, entryOf, fixtureCoverage, fixtureRunId, fixtureRunTime, historyPage, metricsFor, statusOf, summaryOf, testRunFixture,
  type FixtureTestQueue, type FixtureTestRun,
} from "./test-run-fixture";
export {
  browserSnapshot, configurationValueReads, configurationValueWrites, isConfigurationMutation, isConfigurationOperation, storedLiterals,
  type FixtureDashboard, type FixtureEnvironment, type FixtureEnvironmentProfile, type FixtureProject, type FixtureSnapshot, type FixtureTestProfile,
} from "./configuration-fixture";
export { emitChange, emitEvent, emitKnowledgeChange, endStreams, openedStreams, openStreams, quiet } from "./event-fixture";

const worktreePath = "/fixture/web";
const now = "2026-01-01T12:00:00.000Z";

/** The default installation bearer of the fixture, in the controller's exact 105-character grammar. */
export const FIXTURE_INSTALLATION_TOKEN = `wsi_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`;

/** A page of the fixture's origin without the dashboard, where a tab gets the token it keeps. */
const SEED_PAGE = "/fixture-tab";

/** A Knowledge project of the fixture registry; registrations of no project are parentless items. */
export interface FixtureRegistryProject {
  projectId: string;
  name: string;
  status?: "active" | "archived";
  /** The project's status revision; 1 when omitted. Archive and restore advance it by one. */
  revision?: number;
  /** Snapshot (registration) IDs of the project; an empty list is a project without registrations. */
  registrationIds: string[];
}

/**
 * An active claim of the fixture registry (D3-4): `own` is held by the page's coordination session, `other` by
 * another session. Claims live here, never on a snapshot.
 */
export interface FixtureClaim {
  relation: "own" | "other";
  /** A claim ID in the controller's grammar (a version 4 UUID). */
  claimId: string;
  worktreePath: string;
  expiresAt: string;
  /** Who holds it, as a detail `project.status` names it; `agent` for another session when omitted. */
  holder?: "human" | "agent" | "installation" | "operator";
}

/** A claim ID of the fixture, numbered. */
export const fixtureClaimId = (n: number) => `0a1b2c3d-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** What the fixture registry (`project.list`, `project.status`) says of the stored snapshots. */
export interface FixtureRegistry {
  /** Active claims by registration ID. Claim operations change it; a fixture may start with some. */
  claims?: Record<string, FixtureClaim>;
  projects?: FixtureRegistryProject[];
  /** Registration names the registry releases instead of the snapshot's name. */
  names?: Record<string, string>;
  /** Registration ports the registry releases instead of the snapshot's port. */
  ports?: Record<string, number>;
  /** Snapshots the registry does not list: every operation on them is refused as absent. */
  unlisted?: string[];
  /** A `project.list` page larger than this is refused as `payload_too_large` / `response_too_large`. */
  maxPageItems?: number;
  /** Mapping versions by registration ID: 1 when omitted, null for a row not stamped yet. Mutations keep them. */
  mappingVersions?: Record<string, number | null>;
}

/** One request to `/api/operations/*`, as the fixture received it. */
export interface FixtureOperationCall {
  operation: string;
  method: string;
  body: unknown;
  authorization: string | null;
  productToken: string | null;
  cookie: string | null;
  contentType: string | null;
  accept: string | null;
  /** The `Idempotency-Key` header, or null when absent. */
  idempotencyKey: string | null;
  /** The `Coordination-Session` header, or null for an unbound request. */
  coordination: string | null;
}

/**
 * Answers one `/api/operations/*` request after the fixture's credential rules and its coordination
 * admission, so it never sees a refused credential or presentation (lifecycle calls never reach it).
 * `null` leaves the request to the fixture's own registry answer; `"abort"` drops the connection.
 */
export type FixtureOperationApi = (request: Request, operation: string) =>
  Promise<OperationAnswer | "abort" | null> | OperationAnswer | "abort" | null;

const MAX_PROJECT_REGISTRATIONS = 16;
const MAX_PROJECT_WORKTREES = 64;
/** The registration configuration suffixes retired by D3-6. */
const RETIRED_CONFIGURATION_ROUTE = /^\/api\/projects\/[^/]+\/(tls|environment|environment-profiles|environment-profile-selection|test-environment-profiles|test-preset-profiles|test-preset-timeouts)(\/|$)/;
/** The routes retired by D3-8a: storage, server limit, MCP diagnostics, directories and Godot Web are system operations. */
const RETIRED_SYSTEM_ROUTE = /^\/api\/(mcp\/diagnostics|directories|settings\/capacity|projects\/[^/]+\/(godot-web|godot-web\/rebuild|storage\/refresh|storage\/cache))$/;
/** The routes retired by D3-8b: the dashboard snapshot, its live sections, the event feed and the metadata refresh. */
const RETIRED_DASHBOARD_ROUTE = /^\/api\/(dashboard(\/live)?|events|projects\/[^/]+\/metadata\/refresh)$/;
/** The contract's project and registration ID grammar. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const operationError = (category: string, status: number, reason: string, retry: string) => ({ status, json: { error: { category, status, reason, retry, effect: null } } });
const unauthenticated = (reason: string) => operationError("unauthenticated", 401, reason, "reauthenticate");
const invalidRequest = () => operationError("invalid_request", 400, "invalid_input", "none");
const exactKeys = (value: unknown, keys: string[]) => typeof value === "object" && value !== null && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** A registration's mapping version in the registry: 1 unless the registry names another, null for an unstamped row. */
function mappingVersionOf(id: string, registry: FixtureRegistry): number | null {
  const versions = registry.mappingVersions;
  return versions && Object.hasOwn(versions, id) ? versions[id]! : 1;
}

function registrationSummary(snapshot: FixtureSnapshot, registry: FixtureRegistry) {
  const id = snapshot.project.id;
  const live = ["starting", "running", "stopping"].includes(snapshot.runtime.phase);
  const claim = registry.claims?.[id];
  return {
    registrationId: id, name: registry.names?.[id] ?? snapshot.project.name, port: registry.ports?.[id] ?? snapshot.project.port,
    phase: snapshot.runtime.phase, worktreePath: live ? snapshot.runtime.worktreePath ?? snapshot.project.selectedWorktreePath : snapshot.project.selectedWorktreePath,
    claim: claim?.relation ?? "none", mappingVersion: mappingVersionOf(id, registry),
    ...(claim ? { claimWorktreePath: claim.worktreePath } : {}),
  };
}

/** Where and since when a registration runs, and why it failed, as a detail entry and a parentless list entry carry it. */
const placement = ({ project, runtime }: FixtureSnapshot) => ({
  selectedWorktreePath: project.selectedWorktreePath, startedAt: runtime.startedAt, managedServer: project.launchPreset !== "none",
  failure: runtime.phase === "failed" ? runtime.failure ?? { code: "unknown" } : null, repositoryPath: project.repositoryPath,
});

/** The claim fields of a detail entry and of a parentless list entry: the own claim or the force target, by relation. */
function claimFields(claim: FixtureClaim | undefined) {
  if (!claim) return {};
  return claim.relation === "own"
    ? { ownClaim: { claimId: claim.claimId, worktreePath: claim.worktreePath, expiresAt: claim.expiresAt } }
    : { forceReleaseClaimId: claim.claimId };
}

/** The claim fields and the holder of a detail entry. */
function claimDetail(registry: FixtureRegistry, id: string) {
  const claim = registry.claims?.[id];
  if (!claim) return {};
  return { ...claimFields(claim), claimHolder: { kind: claim.holder ?? (claim.relation === "own" ? "human" : "agent"), accountId: null } };
}

/**
 * Every `project.list` item in the controller's key order (`p:<project>` before `r:<registration>`), with every
 * registration of a project in `all` (the list releases the first 16).
 */
function registryItems(data: FixtureDashboard, registry: FixtureRegistry) {
  const unlisted = new Set(registry.unlisted ?? []);
  const snapshots = data.projects.filter(snapshot => !unlisted.has(snapshot.project.id));
  const parented = new Set((registry.projects ?? []).flatMap(project => project.registrationIds));
  const byId = (a: { registrationId: string }, b: { registrationId: string }) => a.registrationId < b.registrationId ? -1 : 1;
  const items = [
    ...(registry.projects ?? []).map(project => {
      const registrations = snapshots.filter(snapshot => project.registrationIds.includes(snapshot.project.id)).map(snapshot => registrationSummary(snapshot, registry)).sort(byId);
      return { key: `p:${project.projectId}`, project, all: registrations, item: {
        projectId: project.projectId, name: project.name, status: project.status ?? "active",
        registrations: registrations.slice(0, MAX_PROJECT_REGISTRATIONS), registrationsTruncated: registrations.length > MAX_PROJECT_REGISTRATIONS,
      } };
    }),
    ...snapshots.filter(snapshot => !parented.has(snapshot.project.id)).map(snapshot => {
      // A parentless registration has no status, so its list entry carries the detail.
      const registration = { ...registrationSummary(snapshot, registry), ...placement(snapshot), ...claimFields(registry.claims?.[snapshot.project.id]) };
      return { key: `r:${registration.registrationId}`, project: null, all: [registration], item: { projectId: null, name: registration.name, status: null, registrations: [registration], registrationsTruncated: false } };
    }),
  ];
  return items.sort((a, b) => a.key < b.key ? -1 : 1);
}

/**
 * The `session.describe` success answer of a full-authority installation session: every installation
 * permission and, for each listed Knowledge project in the given order, every project permission.
 */
export function installationSessionDescription(mode: "open" | "token", projectIds: readonly string[]) {
  return {
    actor: { kind: "installation", accountId: null }, mode, listener: "api", fullAuthority: true,
    installationPermissions: [...installationPermissions],
    projects: projectIds.map(projectId => ({ projectId, permissions: [...projectPermissions] })),
    projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null },
  };
}

/**
 * The credential rules of the acceptance table for every `/api/operations/*` request: open mode
 * takes no credential, token mode exactly one accepted installation bearer, and a product header
 * or cookie is never accepted. The identity binds coordination sessions (see `coordination-fixture`).
 */
function installationCredential(request: Request, openMode: boolean, accepted: readonly string[]): CoordinationCredential {
  const headers = request.headers();
  if (request.method() !== "POST") return { refusal: operationError("invalid_request", 405, "method_not_allowed", "none") };
  if (headers["x-worktree-control-token"] !== undefined) return { refusal: unauthenticated("legacy_credential") };
  if (headers.cookie !== undefined) return { refusal: unauthenticated(openMode ? "credential_in_open_mode" : "credential_not_accepted_here") };
  const authorization = headers.authorization;
  if (openMode && authorization !== undefined) return { refusal: unauthenticated("credential_in_open_mode") };
  if (!openMode && authorization === undefined) return { refusal: unauthenticated("credential_required") };
  if (!openMode && !accepted.some(token => authorization === `Bearer ${token}`)) return { refusal: unauthenticated("invalid_credential") };
  return { identity: installationIdentity(authorization) };
}

/**
 * The installation answer of `/api/operations/{session.describe,project.list,project.status,project.worktrees}`
 * once `installationCredential` accepted the request. Exported for a test that answers a mode the
 * mounted fixture does not serve, such as a switch to open mode under an open page.
 *
 * `project.status` pages a project's registrations 16 at a time in ID order, strictly after the
 * optional `afterRegistrationId` (an exclusive keyset: the anchor need not exist), in detail or
 * `compact` summary form, with the project's own `revision`.
 *
 * `project.worktrees` answers one registration with its insights, 64 trees at a time in the fixture's order; a page
 * after a tree that is gone is `resource_changed`.
 */
export function fixtureRegistryAnswer(request: Request, operation: string, data: FixtureDashboard, registry: FixtureRegistry, openMode: boolean, workers?: (projectId: string) => ProjectWorker[]): OperationAnswer {
  const headers = request.headers();
  if (!/^application\/json\b/i.test(headers["content-type"] ?? "")) return invalidRequest();
  let body: unknown;
  try { body = request.postDataJSON(); } catch { return invalidRequest(); }
  // Accounts and their roles exist in account mode alone.
  if (/^(account|role)\./.test(operation)) return operationError("unavailable", 503, "accounts_not_enabled", "none");
  const items = registryItems(data, registry);
  if (operation === "session.describe") {
    if (!exactKeys(body, [])) return invalidRequest();
    return { status: 200, json: installationSessionDescription(openMode ? "open" : "token", items.flatMap(entry => entry.project ? [entry.project.projectId] : [])) };
  }
  if (operation === "project.list") {
    const input = body as { limit?: unknown; cursor?: unknown };
    if (!(exactKeys(body, ["limit"]) || exactKeys(body, ["limit", "cursor"])) || typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) return invalidRequest();
    if (registry.maxPageItems !== undefined && input.limit > registry.maxPageItems) return operationError("payload_too_large", 413, "response_too_large", "none");
    let start = 0;
    if (input.cursor !== undefined) {
      if (typeof input.cursor !== "string" || !input.cursor.startsWith("after:")) return operationError("invalid_request", 400, "invalid_cursor", "none");
      const after = input.cursor.slice("after:".length);
      start = items.findIndex(entry => entry.key > after);
      if (start < 0) start = items.length;
    }
    const page = items.slice(start, start + input.limit);
    const more = start + input.limit < items.length;
    return { status: 200, json: { items: page.map(entry => entry.item), nextCursor: more ? `after:${page.at(-1)!.key}` : null } };
  }
  if (operation === "runtime.metrics") {
    let parsed: { limit: number; cursor: string | null };
    try { parsed = parseRuntimeInput("runtime.metrics", body); } catch { return invalidRequest(); }
    const listed = items.flatMap(entry => entry.all.map(registration => registration.registrationId)).sort();
    const start = parsed.cursor === null ? 0 : listed.findIndex(id => id > parsed.cursor!);
    const page = start < 0 ? [] : listed.slice(start, start + parsed.limit);
    const more = start >= 0 && start + parsed.limit < listed.length;
    return { status: 200, json: {
      items: page.map(registrationId => ({ registrationId, resources: data.projects.find(snapshot => snapshot.project.id === registrationId)!.runtime.resources })),
      nextCursor: more ? page.at(-1)! : null,
    } };
  }
  if (operation === "project.status") {
    const input = body as { projectId?: unknown; compact?: unknown; afterRegistrationId?: unknown };
    if (!(exactKeys(body, ["projectId", "compact"]) || exactKeys(body, ["projectId", "compact", "afterRegistrationId"]))
      || typeof input.projectId !== "string" || typeof input.compact !== "boolean") return invalidRequest();
    const after = input.afterRegistrationId;
    if (after !== undefined && (typeof after !== "string" || !ID.test(after))) return operationError("invalid_request", 400, "invalid_cursor", "none");
    const entry = items.find(candidate => candidate.project?.projectId === input.projectId);
    if (!entry?.project) return operationError("not_found", 404, "project_not_found", "none");
    const rest = entry.all.filter(registration => after === undefined || registration.registrationId > after);
    const page = rest.slice(0, MAX_PROJECT_REGISTRATIONS);
    const registrations = input.compact ? page : page.map(registration => {
      const snapshot = data.projects.find(candidate => candidate.project.id === registration.registrationId)!;
      return {
        ...registration, ...placement(snapshot), launch: { executable: snapshot.project.executable, args: [...snapshot.project.args] },
        ...claimDetail(registry, registration.registrationId),
      };
    });
    return { status: 200, json: {
      projectId: entry.project.projectId, name: entry.project.name, status: entry.project.status ?? "active", revision: entry.project.revision ?? 1, writable: true,
      compact: input.compact, registrations, registrationsTruncated: rest.length > MAX_PROJECT_REGISTRATIONS, ...(input.compact || !workers ? {} : { workers: workers(entry.project.projectId) }),
    } };
  }
  if (operation === "project.worktrees") {
    const input = body as { registrationId?: unknown; insights?: unknown; afterWorktreePath?: unknown };
    if (!(exactKeys(body, ["registrationId", "insights"]) || exactKeys(body, ["registrationId", "insights", "afterWorktreePath"]))
      || typeof input.registrationId !== "string" || input.insights !== true) return invalidRequest();
    const { registrationId, afterWorktreePath: after } = input;
    const entry = items.find(candidate => candidate.all.some(registration => registration.registrationId === registrationId));
    if (!entry) return operationError("not_found", 404, "resource_not_found", "none");
    const snapshot = data.projects.find(candidate => candidate.project.id === registrationId)!;
    const answer = (discovery: string, worktrees: object[], worktreesTruncated: boolean) => ({ status: 200, json: {
      projectId: entry.project?.projectId ?? null, registrations: [{ registrationId, discovery, worktrees, worktreesTruncated }], registrationsTruncated: false,
    } });
    if (snapshot.discoveryFails) return answer("unavailable", [], false);
    const trees = discoveredWorktrees(snapshot);
    const start = after === undefined ? 0 : trees.findIndex(tree => tree.path === after) + 1;
    if (after !== undefined && start === 0) return operationError("conflict", 409, "resource_changed", "none");
    const page = trees.slice(start, start + MAX_PROJECT_WORKTREES);
    return answer(page.some(tree => tree.dirty === null) ? "partial" : "complete", page, start + MAX_PROJECT_WORKTREES < trees.length);
  }
  return operationError("not_found", 404, "unknown_operation", "none");
}

// Claims and runtime lifecycle (D3-4/D3-5) -------------------------------------------------------

export const isClaimOperation = (operation: string): operation is ClaimOperationId => (claimOperationIds as readonly string[]).includes(operation);
export const isRuntimeMutation = (operation: string): operation is RuntimeMutationId => (runtimeMutationIds as readonly string[]).includes(operation);
/** The claim operations that need the page's coordination session; a forced release may go unbound. */
const sessionBound = (operation: string) => operation !== "claim.force_release";

/** The fixture's claim and runtime counters: claims numbered after the ones a fixture starts with. */
export interface LifecycleClock { claims: number }
// Far ahead of any real clock: a claim of the fixture is never low, so the user's own clicks never renew it unasked.
const CLAIM_EXPIRES_AT = "2099-01-01T12:15:00.000Z";
const RENEWED_AT = "2099-01-01T12:30:00.000Z";
const NO_CAPACITY = { enabled: false, limit: null, used: 0, available: null };

/**
 * The store's decision on one parsed claim or runtime mutation for full installation authority: the registration
 * must be listed, then the claim rules (one claim per registration, an exact claim ID, the holder's relation), then
 * the runtime change. A claim never starts a server, and a start never acquires a claim.
 */
function decideLifecycle(data: FixtureDashboard, registry: FixtureRegistry, clock: LifecycleClock,
  operation: ClaimOperationId | RuntimeMutationId, input: { registrationId: string; worktreePath?: string; claimId?: string }): { status: number; json: unknown } {
  const refusal = (category: string, status: number, reason: string) => mutationRefusal(category, status, reason);
  const unlisted = new Set(registry.unlisted ?? []);
  const snapshot = unlisted.has(input.registrationId) ? undefined : data.projects.find(candidate => candidate.project.id === input.registrationId);
  if (!snapshot) return refusal("not_found", 404, "resource_not_found");
  const claims = registry.claims ??= {};
  const claim = claims[input.registrationId];
  // The contract refuses acquire and renew on an archived project; release stays allowed.
  const archived = (registry.projects ?? []).some(project => project.status === "archived" && project.registrationIds.includes(input.registrationId));
  if (archived && (operation === "claim.acquire" || operation === "claim.renew")) return refusal("conflict", 409, "project_archived");
  switch (operation) {
    case "claim.acquire": {
      if (claim) return refusal("conflict", 409, claim.relation === "own" ? "claim_held" : "claim_held_by_another_session");
      const held: FixtureClaim = { relation: "own", claimId: fixtureClaimId(++clock.claims), worktreePath: input.worktreePath!, expiresAt: CLAIM_EXPIRES_AT };
      claims[input.registrationId] = held;
      return { status: 200, json: { registrationId: input.registrationId, claimId: held.claimId, worktreePath: held.worktreePath, expiresAt: held.expiresAt } };
    }
    case "claim.renew": {
      if (!claim || claim.relation !== "own" || claim.claimId !== input.claimId) return refusal("conflict", 409, "resource_not_found");
      claim.expiresAt = RENEWED_AT;
      return { status: 200, json: { registrationId: input.registrationId, claimId: claim.claimId, worktreePath: claim.worktreePath, expiresAt: claim.expiresAt } };
    }
    case "claim.release": case "claim.force_release": {
      const wanted = operation === "claim.release" ? "own" : "other";
      if (!claim || claim.relation !== wanted || claim.claimId !== input.claimId) return refusal("conflict", 409, "resource_not_found");
      delete claims[input.registrationId];
      return { status: 200, json: { registrationId: input.registrationId, claimId: input.claimId, released: true } };
    }
    default: {
      if (operation === "runtime.force_stop") {
        // A human's force stop ends another session's server and leaves its claim held.
        if (snapshot.runtime.phase !== "running") return refusal("conflict", 409, "no_managed_server");
      } else {
        if (claim?.relation === "other") return refusal("conflict", 409, "claim_held_by_another_session");
        if (operation === "runtime.switch" && claim?.relation === "own" && input.worktreePath !== undefined) claim.worktreePath = input.worktreePath;
        else if (claim && input.worktreePath !== undefined && claim.worktreePath !== input.worktreePath) return refusal("conflict", 409, "claim_worktree_mismatch");
      }
      if (operation === "runtime.stop" || operation === "runtime.restart") {
        if (snapshot.runtime.phase !== "running") return refusal("conflict", 409, "no_managed_server");
      }
      const action = operation.slice("runtime.".length);
      if (operation === "runtime.stop" || operation === "runtime.force_stop") {
        snapshot.runtime.phase = "stopped";
        snapshot.runtime.worktreePath = null;
        snapshot.runtime.startedAt = null;
      } else {
        snapshot.runtime.phase = "running";
        snapshot.runtime.worktreePath = input.worktreePath ?? snapshot.runtime.worktreePath ?? snapshot.project.selectedWorktreePath;
        snapshot.runtime.startedAt = now;
      }
      return { status: 200, json: {
        registrationId: input.registrationId, action, outcome: "completed", error: null,
        runtime: { phase: snapshot.runtime.phase, worktreePath: snapshot.runtime.worktreePath, startedAt: snapshot.runtime.startedAt },
        occupiesCapacity: snapshot.runtime.phase === "running", capacity: NO_CAPACITY,
      } };
    }
  }
}

// Project mutations (D3-3b) ----------------------------------------------------------------------

/** The six project and registration mutations' own IDs. */
export const isProjectMutation = (operation: string): operation is ProjectMutationId => (projectMutationIds as readonly string[]).includes(operation);
/** The runner's idempotency key grammar. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** A released mutation refusal: before any effect unless another effect is named. */
export const mutationRefusal = (category: string, status: number, reason: string, retry = "none", effect: string | null = "not_started") =>
  ({ status, json: { error: { category, status, reason, retry, effect } } });

/**
 * What `mutations.override` makes of one admitted mutation: an answer delivered exactly as given with no effect,
 * `"abort"` to drop the connection before any effect, or `commit` to apply and retain the store's decision and then
 * deliver `deliver` instead of its answer (`"abort"`: the effect happened, the page never hears of it). `null` lets
 * the store decide; an override may wait first, so the page sees a pending request.
 */
export type MutationOutcome = { status: number; json: unknown } | "abort" | { commit: true; deliver: { status: number; json: unknown } | "abort" };

/** The fixture's mutation controls: a per-call override and the keys the store committed, with their operations. */
export interface FixtureMutations {
  override: ((call: FixtureOperationCall) => MutationOutcome | null | Promise<MutationOutcome | null>) | null;
  committed: Map<string, ProjectMutationId>;
}

/**
 * The fixture's configuration surface (D3-6): the nineteen configuration, profile and preset operations, recorded in
 * `calls` apart from `operations` (so the exact read sequences of other tests stay as they were) and decided over
 * the fixture's snapshots by `decideConfiguration`. Like a project mutation, a write needs an `Idempotency-Key` in
 * the runner's grammar and replays its retained answer for the same key and body; a read must carry no key.
 */
export interface FixtureConfiguration {
  /** Every configuration request as it arrived, a refused or held one included. */
  calls: FixtureOperationCall[];
  /** The calls whose answer the fixture delivered, in delivery order (an aborted one is not). */
  answered: FixtureOperationCall[];
  /**
   * Replaces the decision for one admitted call, with `MutationOutcome`'s meaning (a read's `commit` only delays the
   * store's answer); `null` lets the store decide. It may wait first, so the page sees a pending request.
   */
  override: ((call: FixtureOperationCall) => MutationOutcome | null | Promise<MutationOutcome | null>) | null;
  /** Keys of committed writes, with their operations. */
  committed: Map<string, ConfigurationMutationId>;
  /** The most requests of one operation the fixture held unanswered at once. */
  peak: Map<string, number>;
  /** The registration's current configuration revision (1 unless a write changed it). */
  revision(registrationId: string): number;
  /** Another client's write the page never sees: the registration's revision advances by one. */
  touch(registrationId: string): void;
  /**
   * Answers one configuration request a test's own route has admitted (its credential and coordination decided),
   * from the same store, recording it in `calls`.
   */
  answer(route: Route, operation: ConfigurationOperationId): Promise<void>;
}

/** A stopped, unclaimed registration snapshot of a new repository, from the default fixture's template. */
function registrationSnapshot(id: string, name: string, repositoryPath: string, port: number): FixtureSnapshot {
  const snapshot = dashboardFixture().projects[0]!;
  snapshot.project = { ...snapshot.project, id, name, repositoryPath, port, selectedWorktreePath: repositoryPath };
  snapshot.worktrees = snapshot.worktrees.map(worktree => ({ ...worktree, path: repositoryPath }));
  snapshot.testPresets = snapshot.testPresets.map(presets => ({ ...presets, worktreePath: repositoryPath }));
  return snapshot;
}

/**
 * The store's decision on one parsed mutation, as the controller makes it for full installation authority
 * once the request was admitted: visibility (a registration the registry does not list is `not_found`), then
 * the declared preconditions (revision, mapping version, archived project, repository and port, claim and
 * running server), then the change. A success changes `data` (the snapshots, keyed by
 * registration ID) and `registry` (projects, membership, revisions and mapping versions) in place, so both
 * the dashboard's next reads and the dialog's own show it. A created, attached or moved registration is stamped
 * with a mapping version above every earlier one; a detach removes only the machine registration.
 */
function decideMutation(data: FixtureDashboard, registry: FixtureRegistry, clock: { stamp: number; created: number },
  operation: ProjectMutationId, parsed: unknown): { status: number; json: unknown } {
  const conflict = (reason: string) => mutationRefusal("conflict", 409, reason);
  const missing = () => mutationRefusal("not_found", 404, "resource_not_found");
  const projects = registry.projects ??= [];
  const unlisted = new Set(registry.unlisted ?? []);
  const projectOf = (id: string) => projects.find(project => project.projectId === id);
  const snapshotOf = (id: string) => (unlisted.has(id) ? undefined : data.projects.find(snapshot => snapshot.project.id === id));
  const parentOf = (id: string) => projects.find(project => project.registrationIds.includes(id)) ?? null;
  const stamp = () => {
    const highest = Math.max(0, ...data.projects.map(snapshot => mappingVersionOf(snapshot.project.id, registry) ?? 0));
    clock.stamp = Math.max(clock.stamp, highest) + 1;
    registry.mappingVersions ??= {};
    return clock.stamp;
  };
  /** The repository and port checks of a new registration, then its port: the first free one from 3000 when none is given. */
  const place = (fields: { repositoryPath: string; port?: number }): { port: number } | { status: number; json: unknown } => {
    if (fields.repositoryPath.startsWith("/missing/")) return mutationRefusal("invalid_request", 400, "repository_unavailable");
    if (data.projects.some(snapshot => snapshot.project.repositoryPath === fields.repositoryPath)) return conflict("repository_registered");
    const used = new Set(data.projects.map(snapshot => registry.ports?.[snapshot.project.id] ?? snapshot.project.port));
    if (fields.port !== undefined) return used.has(fields.port) ? conflict("port_assigned") : { port: fields.port };
    for (let port = 3000; port <= 3999; port++) if (!used.has(port)) return { port };
    return conflict("no_available_port");
  };
  const register = (name: string, repositoryPath: string, port: number, project: FixtureRegistryProject) => {
    const registrationId = `created-registration-${++clock.created}`;
    data.projects.push(registrationSnapshot(registrationId, name, repositoryPath, port));
    project.registrationIds.push(registrationId);
    const mappingVersion = stamp();
    registry.mappingVersions![registrationId] = mappingVersion;
    return { registrationId, projectId: project.projectId, name, port, mappingVersion };
  };
  /** A registration's settlement: a held claim, then a server that has not stopped. */
  const unsettled = (snapshot: FixtureSnapshot) => registry.claims?.[snapshot.project.id] ? conflict("registration_claimed")
    : snapshot.runtime.phase === "stopped" || snapshot.runtime.phase === "failed" ? null : conflict("registration_busy");
  /** The registration's mapping checks: present, stamped and at the expected version. */
  const mapped = (input: { registrationId: string; expectedMappingVersion: number }) => {
    const snapshot = snapshotOf(input.registrationId);
    if (!snapshot) return missing();
    const version = mappingVersionOf(input.registrationId, registry);
    if (version === null) return conflict("registration_unstamped");
    return version === input.expectedMappingVersion ? snapshot : conflict("mapping_version_conflict");
  };

  switch (operation) {
    case "project.create": {
      const input = parsed as ProjectMutationInput<"project.create">;
      const placed = input.registration ? place(input.registration) : null;
      if (placed && !("port" in placed)) return placed;
      const project: FixtureRegistryProject = { projectId: `created-project-${++clock.created}`, name: input.name, status: "active", revision: 1, registrationIds: [] };
      projects.push(project);
      const registration = input.registration && placed && "port" in placed ? register(input.name, input.registration.repositoryPath, placed.port, project) : null;
      const json: ProjectMutationResults["project.create"] = { project: { projectId: project.projectId, name: project.name, status: "active", revision: 1 }, registration };
      return { status: 200, json };
    }
    case "project.archive": case "project.restore": {
      const input = parsed as ProjectMutationInput<"project.archive">;
      const project = projectOf(input.projectId);
      if (!project) return missing();
      const revision = project.revision ?? 1;
      if (revision !== input.expectedRevision) return conflict("revision_conflict");
      const archive = operation === "project.archive";
      const status = project.status ?? "active";
      if (archive && status === "archived") return conflict("project_already_archived");
      if (!archive && status === "active") return conflict("project_already_active");
      project.status = archive ? "archived" : "active";
      project.revision = revision + 1;
      return { status: 200, json: { project: { projectId: project.projectId, name: project.name, status: project.status, revision: project.revision } } };
    }
    case "registration.attach": {
      const input = parsed as ProjectMutationInput<"registration.attach">;
      const project = projectOf(input.projectId);
      if (!project) return missing();
      if (project.status === "archived") return conflict("project_archived");
      const placed = place(input);
      if (!("port" in placed)) return placed;
      return { status: 200, json: { registration: register(input.name, input.repositoryPath, placed.port, project) } };
    }
    case "registration.detach": {
      const input = parsed as ProjectMutationInput<"registration.detach">;
      const snapshot = mapped(input);
      if (!("project" in snapshot)) return snapshot;
      const refused = unsettled(snapshot);
      if (refused) return refused;
      // Only the machine registration goes: its former project, the project's history and grants remain.
      const parent = parentOf(input.registrationId);
      data.projects = data.projects.filter(candidate => candidate !== snapshot);
      if (parent) parent.registrationIds = parent.registrationIds.filter(id => id !== input.registrationId);
      if (registry.mappingVersions) delete registry.mappingVersions[input.registrationId];
      return { status: 200, json: { registrationId: input.registrationId, projectId: parent?.projectId ?? null, detached: true } };
    }
    case "registration.move": {
      const input = parsed as ProjectMutationInput<"registration.move">;
      const destination = projectOf(input.destinationProjectId);
      const snapshot = mapped(input);
      if (!destination) return missing();
      if (!("project" in snapshot)) return snapshot;
      const parent = parentOf(input.registrationId);
      if (parent === destination) return mutationRefusal("invalid_request", 400, "same_project");
      if (destination.status === "archived") return conflict("project_archived");
      const refused = unsettled(snapshot);
      if (refused) return refused;
      if (parent) parent.registrationIds = parent.registrationIds.filter(id => id !== input.registrationId);
      destination.registrationIds.push(input.registrationId);
      const mappingVersion = stamp();
      registry.mappingVersions![input.registrationId] = mappingVersion;
      const summary = registrationSummary(snapshot, registry);
      return { status: 200, json: { registration: { registrationId: input.registrationId, projectId: destination.projectId, name: summary.name, port: summary.port, mappingVersion } } };
    }
  }
  return mutationRefusal("not_found", 404, "operation_not_found", "none", null);
}

/**
 * The default fixture: one parentless, stopped `web` registration with one worktree. Its stored configuration (launch
 * preset, TLS, profiles with their literals, test profiles, assignments and timeouts) and its discovered presets live
 * on the fixture's own snapshot type; each operation releases its own part.
 */
export function dashboardFixture(): FixtureDashboard {
  return {
    capacity: { enabled: false, limit: 2, used: 0, available: null, holders: [] },
    testQueue: { limit: 1, running: 0, queued: 0 },
    mcp: { phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer" },
    listen: "127.0.0.1:47831",
    projects: [{
      project: {
        id: "web", name: "Fixture Web", repositoryPath: worktreePath, port: 3000,
        launchPreset: "node", tlsMode: "off", tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null,
        executable: "pnpm", args: ["run", "dev"],
        environmentProfiles: [{ name: "default", environment: {} }], selectedEnvironmentProfile: "default",
        testEnvironmentProfiles: [{ name: "unit", policy: { mode: "clean", serverProfile: null }, environment: {}, nodeEnv: "test", requiredVariables: [] }],
        testPresetProfiles: {}, testPresetTimeouts: {}, godotWeb: null, healthcheckPath: "/", startupTimeoutMs: 30_000,
        selectedWorktreePath: worktreePath, createdAt: now, updatedAt: now,
      },
      runtime: {
        phase: "stopped", worktreePath: null, startedAt: null, failure: null, logs: ["fixture ready"],
        resources: { status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [] },
      },
      worktrees: [{ path: worktreePath, head: "abcdef123456", shortHead: "abcdef1", branch: "main", detached: false, locked: false, prunable: false, dirty: false }],
      storage: [],
      testPresets: [{ worktreePath, presets: [{ id: "node:test", name: "test", adapter: "node", profile: "unit", timeoutMs: 30_000 }], error: null }],
      testRuns: [],
    }],
  };
}

/**
 * What `tests.override` makes of one admitted test-run call, with `MutationOutcome`'s meaning: an answer delivered as
 * given with no effect, `"abort"` to drop the connection before any effect, or `commit` to apply (and, for a keyed
 * write, retain) the store's decision and then deliver `deliver` instead of a write's answer (`"abort"`: the effect
 * happened, the page never hears of it). For a read, `commit` only delays the store's answer.
 */
export type TestRunOutcome = OperationAnswer | "abort" | { commit: true; deliver: OperationAnswer | "abort" };

/**
 * The test-run operations (D3-7) of one mount: every call as it arrived, recorded apart from `operations` like the
 * configuration family, and the calls that were answered. `override` replaces the store's decision for one admitted
 * call, or `null` for the store. An enqueue and a cancellation the store decided are retained under their key, in the
 * runner's one key space: the same key and body replays the retained answer and changes nothing, another body is
 * `conflict`/`idempotency_conflict`; a refusal retains nothing.
 */
export interface FixtureTestRuns {
  calls: FixtureOperationCall[];
  answered: FixtureOperationCall[];
  override: ((call: FixtureOperationCall) => Promise<TestRunOutcome | null> | TestRunOutcome | null) | null;
  /** Keys of the enqueues and cancellations the store committed and retained, with their operations. */
  committed: Map<string, TestRunOperationId>;
}

/** Optional extra GET routes; return null for the default 404. */
export type FixtureReadApi = (url: URL) => Promise<{ status?: number; json: unknown } | null> | { status?: number; json: unknown } | null;

/**
 * Loads the real static export into Chromium; no HTTP listener or controller is started.
 * Routes a test registers afterwards take precedence; `route.fallback()` reaches this fixture.
 *
 * The six project and registration mutations (D3-3b) run on `/api/operations/<id>` under the
 * operations credential rules, recorded in `operations` as they arrive (a held one included) and
 * decided over `data` and `registry` by `decideMutation`: an `Idempotency-Key` in the runner's
 * grammar, an input the shared `parseProjectMutation` accepts, the tab's coordination admission,
 * then the store. A success is retained under its key: the same key and body replays the retained
 * answer, another body is `conflict`/`idempotency_conflict`; a refusal retains nothing.
 * `mutations.override` replaces the decision for one call. The system operations (D3-8a) are recorded in
 * `system.calls`, apart from `operations`, and decided by `system-fixture`; `project.worktrees`, a Git scan, in
 * `scans`; event subscriptions in `events.calls`. A retired route answers 404 and is reported in `errors`.
 */
export async function mountDashboard(
  page: Page,
  data = dashboardFixture(),
  options: {
    /** The token the tab keeps before the page opens, unless `openWithToken` is false: the page continues its session. */
    accessToken?: string; openWithToken?: boolean; openMode?: boolean;
    /** The first address after the origin's "/", such as "#token=…"; empty by default. */
    address?: string;
    readApi?: FixtureReadApi; origin?: string;
    /** Installation bearers the fixture accepts in token mode; the access token alone by default. */
    acceptedTokens?: string[];
    registry?: FixtureRegistry;
    /** The controller's coordination store; pass another tab's to share sessions between tabs. */
    coordination?: CoordinationFixture;
    /**
     * Answers admitted operations before the registry answer, such as the Knowledge family (`knowledge-operations-fixture`).
     * A configuration operation reaches it after the fixture's contract checks and before the configuration store.
     */
    operationApi?: FixtureOperationApi;
    /** `system.override` from the first read on. */
    systemOverride?: FixtureSystem["override"];
    /** The DEV Vault from the first read on; a test may also change `vault` later. */
    vault?: Partial<FixtureVault>;
    /** Configuration revisions by registration ID; 1 when omitted. */
    configurationRevisions?: Record<string, number>;
    /** Runs once the fixture's routes are installed and before the first navigation, e.g. to add a route of its own. */
    beforeGoto?: () => Promise<void>;
    /**
     * Holds the answer of an admitted claim or runtime call after the store applied it and before the page hears of it:
     * the effect happened and was recorded when the request arrived, only its response is late. Resolves once the
     * answer may be delivered; it is never called for a refused presentation or an input outside the contract.
     */
    holdLifecycleAnswer?: (call: FixtureOperationCall, decided: { status: number; json: unknown }) => Promise<void> | void;
  } = {},
) {
  const accessToken = options.accessToken ?? FIXTURE_INSTALLATION_TOKEN;
  const acceptedTokens = options.acceptedTokens ?? [accessToken];
  const registry = options.registry ?? {};
  let openMode = options.openMode ?? false;
  const operations: FixtureOperationCall[] = [];
  /** The `runtime.metrics` polls, which `operations` leaves out. */
  const metricsCalls: FixtureOperationCall[] = [];
  /** The Git scans (`project.worktrees`), so `operations` keeps the registry reads' exact sequence. */
  const scans: FixtureOperationCall[] = [];
  const events: FixtureEventSubscriptions = { calls: [], refusal: null };
  const mutations: FixtureMutations = { override: null, committed: new Map() };
  const mutationClock = { stamp: 0, created: 0 };
  /** Committed mutations by key (the runner's one key space): the operation, the body as sent and the retained answer, a snapshot. */
  const retained = new Map<string, { operation: string; body: string; answer: { status: number; json: unknown } }>();
  const revisions = new Map(Object.entries(options.configurationRevisions ?? {}));
  const inFlight = new Map<string, number>();
  const coordination = options.coordination ?? createCoordination();
  const tests: FixtureTestRuns = { calls: [], answered: [], override: null, committed: new Map() };
  const testClock = { runs: 100 };
  const system = createSystem();
  system.override = options.systemOverride ?? null;
  system.diagnostics = () => ({ ...disabledDiagnostics(), server: data.mcp, listen: data.listen });
  const vault = Object.assign(createVault(), options.vault);
  const userBackups = createUserBackups();
  const backups = createBackups();
  const workers = createWorkers();
  const workerStore = (): WorkerStore => ({
    mode: openMode ? "open" : "token", manages: true, freshLogin: true, executes: () => null,
    status: projectId => { const project = registry.projects?.find(entry => entry.projectId === projectId); return project ? project.status ?? "active" : null; },
  });
  const requestHistory = createRequests();
  const requestStore = (): RequestStore => ({
    principal: null, manages: true, runs: projectId => (registry.projects?.some(entry => entry.projectId === projectId) ? true : null),
    worker: workerId => workers.stored.find(worker => worker.workerId === workerId) ?? null,
  });
  const systemStore = (): SystemStore => ({
    capacity: data.capacity, installationPermissions: new Set(installationPermissions),
    registrations: data.projects.filter(({ project }) => !registry.unlisted?.includes(project.id)).map(snapshot => {
      const { project, runtime } = snapshot;
      const claim = registry.claims?.[project.id];
      return {
        registrationId: project.id, permissions: new Set(projectPermissions), mappingVersion: mappingVersionOf(project.id, registry),
        archived: (registry.projects ?? []).some(entry => entry.status === "archived" && entry.registrationIds.includes(project.id)),
        phase: runtime.phase, runtimeWorktreePath: runtime.worktreePath, selectedWorktreePath: project.selectedWorktreePath ?? project.repositoryPath,
        worktreePaths: snapshot.worktrees.map(({ path }) => path), claim: claim ? { relation: claim.relation, worktreePath: claim.worktreePath } : null,
        logs: runtime.logs, configured: project.launchPreset === "godot-web", config: project.godotWeb,
        configure(config) {
          project.launchPreset = config ? "godot-web" : "none";
          project.godotWeb = config;
        },
        state: snapshot,
      };
    }),
  });
  // A loopback origin is a secure context, which Web Crypto requires; requests are still intercepted.
  const origin = options.origin ?? "http://switcher.test";
  const webRoot = resolve("out");
  if (!existsSync(resolve(webRoot, "index.html"))) throw new Error("Run pnpm build before pnpm test:ui.");
  const requests: Array<{ path: string; method: string; body: unknown }> = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await installEventStreams(page);
  const lifecycleClock: LifecycleClock = { claims: Object.keys(registry.claims ?? {}).length + 100 };
  /**
   * One claim or runtime mutation. Outside the contract (no key where one is required, a session-bound claim
   * operation sent unbound, an input the shared parser refuses) it is recorded as an error and refused.
   */
  async function answerLifecycle(route: Route, operation: ClaimOperationId | RuntimeMutationId, call: FixtureOperationCall, refused: OperationAnswer | null) {
    const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json }).catch(() => undefined);
    if (refused) return reply(refused);
    const key = call.idempotencyKey;
    const keyless = operation === "claim.renew";
    const input = (() => {
      try { return operation.startsWith("claim.") ? parseClaimInput(operation as ClaimOperationId, call.body) : parseRuntimeInput(operation as RuntimeMutationId, call.body); } catch { return null; }
    })() as { registrationId: string; worktreePath?: string; claimId?: string } | null;
    if (input === null || (keyless ? key !== null : key === null || !IDEMPOTENCY_KEY.test(key)) || (sessionBound(operation) && operation.startsWith("claim.") && call.coordination === null)) {
      errors.push(`Operation ${operation} request outside the contract ${JSON.stringify(call.body).slice(0, 256)}`);
      return reply(mutationRefusal("invalid_request", 400, "invalid_input"));
    }
    const decided = decideLifecycle(data, registry, lifecycleClock, operation, input);
    await options.holdLifecycleAnswer?.(call, decided);
    return reply(decided);
  }
  /** One admitted or refused mutation: see the function comment. Refusals before the store retain nothing. */
  async function answerMutation(route: Route, operation: ProjectMutationId, call: FixtureOperationCall, refused: OperationAnswer | null) {
    const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json }).catch(() => undefined);
    // A refused credential is decided before anything else; a refused presentation of a write before any effect.
    if (refused) {
      const error = (refused.json as { error?: object }).error;
      return reply(refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } });
    }
    const key = call.idempotencyKey;
    const body = call.body;
    if (!/^application\/json\b/i.test(call.contentType ?? "") || typeof body !== "object" || body === null || Array.isArray(body) || Object.hasOwn(body, "idempotencyKey") || key === null || !IDEMPOTENCY_KEY.test(key)) {
      errors.push(`Project mutation ${operation} request outside the contract`);
      const reason = key === null ? "idempotency_key_required" : IDEMPOTENCY_KEY.test(key) ? "invalid_input" : "invalid_idempotency_key";
      return reply(mutationRefusal("invalid_request", 400, reason));
    }
    const parsed = (() => { try { return parseProjectMutation(operation, body); } catch { return null; } })();
    if (parsed === null) {
      errors.push(`Project mutation ${operation} input refused by the contract ${JSON.stringify(body).slice(0, 512)}`);
      return reply(mutationRefusal("invalid_request", 400, "invalid_input"));
    }
    const fingerprint = JSON.stringify(body);
    const earlier = retained.get(key);
    // The runner replays a completed request with the same key and input, and refuses another input.
    if (earlier) return reply(earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : mutationRefusal("conflict", 409, "idempotency_conflict"));
    const decide = () => {
      const answer = decideMutation(data, registry, mutationClock, operation, parsed);
      if (answer.status === 200) {
        retained.set(key!, { operation, body: fingerprint, answer: structuredClone(answer) });
        mutations.committed.set(key!, operation);
      }
      return answer;
    };
    const outcome = (await mutations.override?.(call)) ?? null;
    if (outcome === null) return reply(decide());
    if (outcome === "abort") return route.abort("connectionreset").catch(() => undefined);
    if ("commit" in outcome) {
      decide();
      return outcome.deliver === "abort" ? route.abort("connectionreset").catch(() => undefined) : reply(outcome.deliver);
    }
    return reply(outcome);
  }

  /** The registry's view of one registration for the configuration store. */
  const configurationContext = (registrationId: string): ConfigurationContext => {
    const unlisted = new Set(registry.unlisted ?? []);
    const claim = registry.claims?.[registrationId];
    return {
      snapshot: unlisted.has(registrationId) ? undefined : data.projects.find(snapshot => snapshot.project.id === registrationId),
      revision: revisions.get(registrationId) ?? 1,
      mappingVersion: mappingVersionOf(registrationId, registry),
      claim: claim ? { relation: claim.relation, worktreePath: claim.worktreePath } : undefined,
      archived: (registry.projects ?? []).some(project => project.status === "archived" && project.registrationIds.includes(registrationId)),
    };
  };
  const callOf = (request: Request, operation: string, body: unknown): FixtureOperationCall => {
    const headers = request.headers();
    return {
      operation, method: request.method(), body, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null,
      cookie: headers.cookie ?? null, contentType: headers["content-type"] ?? null, accept: headers.accept ?? null,
      idempotencyKey: headers["idempotency-key"] ?? null, coordination: headers[COORDINATION_HEADER] ?? null,
    };
  };
  const configuration: FixtureConfiguration = {
    calls: [], answered: [], override: null, committed: new Map(), peak: new Map(),
    revision: registrationId => revisions.get(registrationId) ?? 1,
    touch: registrationId => { revisions.set(registrationId, (revisions.get(registrationId) ?? 1) + 1); },
    async answer(route, operation) {
      const request = route.request();
      let body: unknown = null;
      try { body = request.postDataJSON(); } catch { body = request.postData(); }
      const call = callOf(request, operation, body);
      configuration.calls.push(call);
      await answerConfiguration(route, operation, call, null);
    },
  };
  /**
   * One configuration operation (D3-6), after the credential rules and the tab's coordination admission. Outside the
   * contract (not JSON, a key on a read, no key or a malformed one on a write, an input the shared parser refuses) it
   * is recorded as an error and refused. Then a test's `operationApi`, the replay of a retained write, the override
   * and the store, in that order.
   */
  async function answerConfiguration(route: Route, operation: ConfigurationOperationId, call: FixtureOperationCall, refused: OperationAnswer | null) {
    const mutation = isConfigurationMutation(operation);
    const send = async (answer: OperationAnswer) => {
      const delivered = await route.fulfill({ status: answer.status, json: answer.json, ...(answer.headers ? { headers: answer.headers } : {}) }).then(() => true, () => false);
      if (delivered) configuration.answered.push(call);
    };
    const abort = async () => { await route.abort("connectionreset").catch(() => undefined); };
    const held = (inFlight.get(operation) ?? 0) + 1;
    inFlight.set(operation, held);
    configuration.peak.set(operation, Math.max(configuration.peak.get(operation) ?? 0, held));
    try {
      if (refused) {
        const error = (refused.json as { error?: object }).error;
        return await send(!mutation || refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } });
      }
      const key = call.idempotencyKey;
      const body = call.body;
      const keyFault = mutation ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null;
      if (!/^application\/json\b/i.test(call.contentType ?? "") || typeof body !== "object" || body === null || Array.isArray(body) || Object.hasOwn(body, "idempotencyKey") || keyFault) {
        errors.push(`Configuration operation ${operation} request outside the contract${!mutation && key !== null ? " (a read with an Idempotency-Key)" : ""}`);
        const reason = mutation && key === null ? "idempotency_key_required" : mutation && key !== null && !IDEMPOTENCY_KEY.test(key) ? "invalid_idempotency_key" : "invalid_input";
        return await send(mutationRefusal("invalid_request", 400, reason, "none", mutation ? "not_started" : null));
      }
      let input: ReturnType<typeof parseConfigurationInput>;
      try { input = parseConfigurationInput(operation, body); } catch {
        errors.push(`Configuration operation ${operation} input refused by the contract ${JSON.stringify(body).slice(0, 512)}`);
        return await send(mutationRefusal("invalid_request", 400, "invalid_input", "none", mutation ? "not_started" : null));
      }
      const custom = await options.operationApi?.(route.request(), operation) ?? null;
      if (custom === "abort") return await abort();
      if (custom) return await send(custom);
      const fingerprint = JSON.stringify(body);
      if (mutation) {
        const earlier = retained.get(key!);
        if (earlier) return await send(earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : mutationRefusal("conflict", 409, "idempotency_conflict"));
      }
      const decide = () => {
        const registrationId = (input as { registrationId: string }).registrationId;
        const decided = decideConfiguration(operation, input, configurationContext(registrationId));
        if (decided.problem) errors.push(decided.problem);
        if (decided.changed) revisions.set(registrationId, (revisions.get(registrationId) ?? 1) + 1);
        const answer = { status: decided.status, json: decided.json };
        if (mutation && decided.status === 200) {
          retained.set(key!, { operation, body: fingerprint, answer: structuredClone(answer) });
          configuration.committed.set(key!, operation as ConfigurationMutationId);
        }
        return answer;
      };
      const outcome = (await configuration.override?.(call)) ?? null;
      if (outcome === null) return await send(decide());
      if (outcome === "abort") return await abort();
      if ("commit" in outcome) {
        const decided = decide();
        return await (outcome.deliver === "abort" ? abort() : send(mutation ? outcome.deliver : decided));
      }
      return await send(outcome);
    } finally {
      inFlight.set(operation, (inFlight.get(operation) ?? 1) - 1);
    }
  }

  /**
   * One test-run operation (D3-7), after the credential rules and the tab's coordination admission. Outside the
   * contract (not JSON, a key where none belongs or none where one does, a keyed write without the tab's handle, an
   * input the shared parser refuses) it is recorded as an error and refused. Then a test's `operationApi`, the
   * replay of a retained write, the override and the store, in that order. A write's refusal of the presentation
   * reports no effect.
   */
  async function answerTestRun(route: Route, operation: TestRunOperationId, call: FixtureOperationCall, refused: OperationAnswer | null) {
    const send = async (answer: OperationAnswer) => {
      const delivered = await route.fulfill({ status: answer.status, json: answer.json, ...(answer.headers ? { headers: answer.headers } : {}) }).then(() => true, () => false);
      if (delivered) tests.answered.push(call);
    };
    const abort = async () => { await route.abort("connectionreset").catch(() => undefined); };
    const mutation = operation === "test_run.enqueue" || operation === "test_run.cancel" || operation === "test_run.admin_stop" || operation === "test_queue.set";
    if (refused) {
      const error = (refused.json as { error?: object }).error;
      return send(!mutation || refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } });
    }
    if (!/^application\/json\b/i.test(call.contentType ?? "")) {
      errors.push(`Test operation ${operation} request outside the contract (not JSON)`);
      return send(mutationRefusal("invalid_request", 400, "invalid_input", "none", mutation ? "not_started" : null));
    }
    const admitted = admitTestRun(operation, call.body, call.idempotencyKey, call.coordination);
    if ("refusal" in admitted) {
      errors.push(admitted.problem);
      return send(admitted.refusal);
    }
    const custom = await options.operationApi?.(route.request(), operation) ?? null;
    if (custom === "abort") return abort();
    if (custom) return send(custom);
    const keyed = isKeyedTestRunWrite(operation);
    const key = call.idempotencyKey;
    const fingerprint = JSON.stringify(call.body);
    if (keyed) {
      const earlier = retained.get(key!);
      // The runner answers a completed request again for the same key and input, and refuses another input.
      if (earlier) return send(earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : mutationRefusal("conflict", 409, "idempotency_conflict"));
    }
    const decide = () => {
      const claims = registry.claims ?? {};
      const context: TestRunContext = {
        snapshots: data.projects, queue: data.testQueue, claim: registrationId => claims[registrationId],
        unlisted: new Set(registry.unlisted ?? []), coordination: call.coordination, idempotencyKey: key, clock: testClock,
      };
      const decided = decideTestRun(operation, admitted.input, context);
      if (decided.problem) errors.push(decided.problem);
      const answer = { status: decided.status, json: decided.json };
      if (keyed && decided.status === 200) {
        // A retained answer is a snapshot: later changes of the store never reach a replay.
        retained.set(key!, { operation, body: fingerprint, answer: structuredClone(answer) });
        tests.committed.set(key!, operation);
      }
      return answer;
    };
    const outcome = (await tests.override?.(call)) ?? null;
    if (outcome === null) return send(decide());
    if (outcome === "abort") return abort();
    if ("commit" in outcome) {
      const decided = decide();
      return outcome.deliver === "abort" ? abort() : send(mutation ? outcome.deliver : decided);
    }
    return send(outcome);
  }

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      const request = route.request();
      // The public mode probe answers as the server does in open and token mode.
      if (url.pathname === "/api/auth/status") {
        return route.fulfill({ json: { mode: openMode ? "open" : "token", loginAvailable: false } });
      }
      // The shared operations surface has its own credential rules and never reads the product header.
      if (url.pathname.startsWith("/api/operations/")) {
        const headers = request.headers();
        const operation = url.pathname.slice("/api/operations/".length);
        const credential = installationCredential(request, openMode, acceptedTokens);
        // Coordination lifecycle calls are recorded by the store alone, so `operations` keeps the reads' exact sequence.
        if (isCoordinationOperation(operation)) return coordination.answer(route, operation, credential);
        let body: unknown = null;
        try { body = request.postDataJSON(); } catch { body = request.postData(); }
        // The resource sample is polled every few seconds by the dashboard: like the lifecycle it is recorded apart, so
        // `operations` keeps the reads' exact sequence, and it is answered after the credential rules alone.
        if (operation === "runtime.metrics") {
          metricsCalls.push({
            operation, method: request.method(), body, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null,
            cookie: headers.cookie ?? null, contentType: headers["content-type"] ?? null, accept: headers.accept ?? null,
            idempotencyKey: null, coordination: headers[COORDINATION_HEADER] ?? null,
          });
          const answer = "refusal" in credential ? credential.refusal : await options.operationApi?.(request, operation) ?? fixtureRegistryAnswer(request, operation, data, registry, openMode);
          if (answer === "abort") return route.abort("failed").catch(() => undefined);
          return route.fulfill({ status: answer.status, json: answer.json, ...(answer.headers ? { headers: answer.headers } : {}) }).catch(() => undefined);
        }
        // Configuration (D3-6) is recorded apart as well, and admitted like every other operation.
        if (isEventSubscription(operation)) {
          const answer = answerSubscription(events, callOf(request, operation, body), "refusal" in credential ? credential.refusal : null, errors);
          return route.fulfill({ status: answer.status, json: answer.json }).catch(() => undefined);
        }
        if (isConfigurationOperation(operation)) {
          const call = callOf(request, operation, body);
          configuration.calls.push(call);
          return answerConfiguration(route, operation, call, coordination.admit(request, operation, credential));
        }
        // Test runs (D3-7) are recorded apart as well, and admitted like every other operation.
        if (isTestRunOperation(operation)) {
          const call = callOf(request, operation, body);
          tests.calls.push(call);
          return answerTestRun(route, operation, call, coordination.admit(request, operation, credential));
        }
        // System operations (D3-8a) are recorded apart as well, and admitted like every other operation.
        if (isSystemOperation(operation)) {
          const call = { ...callOf(request, operation, body), operation };
          system.calls.push(call);
          const answer = await answerSystem(system, call, coordination.admit(request, operation, credential), systemStore, retained, errors);
          // The page may have given up on the request meanwhile.
          return (answer === "abort" ? route.abort("connectionreset") : route.fulfill({ status: answer.status, json: answer.json })).catch(() => undefined);
        }
        // The DEV Vault (D3-9), recorded apart as well.
        if (isVaultOperation(operation)) {
          const call = { ...callOf(request, operation, body), operation };
          vault.calls.push(call);
          const answer = await answerVault(vault, call, coordination.admit(request, operation, credential), () => ({ ...systemStore(), freshLogin: true }), retained, errors);
          return (answer === "abort" ? route.abort("connectionreset") : route.fulfill({ status: answer.status, json: answer.json })).catch(() => undefined);
        }
        // Export schedules (D3-10), recorded apart as well.
        if (isUserBackupOperation(operation)) {
          const call = { ...callOf(request, operation, body), operation };
          userBackups.calls.push(call);
          const store = () => ({ accountId: null, projects: [], installationPermissions: new Set(installationPermissions) });
          const answer = await answerUserBackups(userBackups, call, coordination.admit(request, operation, credential), store, retained, errors);
          return (answer === "abort" ? route.abort("connectionreset") : route.fulfill({ status: answer.status, json: answer.json })).catch(() => undefined);
        }
        // The registration of a worker (D3-12), recorded apart as well; `project.status` names the workers.
        if (isWorkerRegistration(operation)) {
          const call = callOf(request, operation, body);
          workers.calls.push(call);
          const answer = await answerWorkers(workers, call, coordination.admit(request, operation, credential), workerStore, retained, errors);
          return (answer === "abort" ? route.abort("connectionreset") : route.fulfill({ status: answer.status, json: answer.json })).catch(() => undefined);
        }
        // The remote requests of a project and their cancellation, recorded apart as well.
        if (isRequestOperation(operation)) {
          const call = { ...callOf(request, operation, body), operation };
          requestHistory.calls.push(call);
          const answer = await answerRequests(requestHistory, call, coordination.admit(request, operation, credential), requestStore, retained, errors);
          return (answer === "abort" ? route.abort("connectionreset") : route.fulfill({ status: answer.status, json: answer.json })).catch(() => undefined);
        }
        // Installation backups (D3-11), recorded apart as well.
        if (isBackupOperation(operation)) {
          const call = { ...callOf(request, operation, body), operation };
          backups.calls.push(call);
          const answer = await answerBackups(backups, call, coordination.admit(request, operation, credential), () => new Set(installationPermissions), retained, errors);
          return (answer === "abort" ? route.abort("connectionreset") : route.fulfill({ status: answer.status, json: answer.json })).catch(() => undefined);
        }
        (operation === "project.worktrees" ? scans : operations).push(callOf(request, operation, body));
        const refused = coordination.admit(request, operation, credential);
        if (isProjectMutation(operation)) return answerMutation(route, operation, operations.at(-1)!, refused);
        if (isClaimOperation(operation) || isRuntimeMutation(operation)) return answerLifecycle(route, operation, operations.at(-1)!, refused);
        const custom = refused ? null : await options.operationApi?.(request, operation) ?? null;
        // The browser may abort a superseded read before the fixture answers.
        if (custom === "abort") return route.abort("failed").catch(() => undefined);
        const answer = refused ?? custom ?? fixtureRegistryAnswer(request, operation, data, registry, openMode, projectId => workersOf(workers, projectId, workerStore()));
        return route.fulfill({ status: answer.status, json: answer.json, ...(answer.headers ? { headers: answer.headers } : {}) }).catch(() => undefined);
      }
      // The registration configuration routes and the cookie configuration route are retired (D3-6): configuration uses the operations.
      if (RETIRED_CONFIGURATION_ROUTE.test(url.pathname) || url.pathname.startsWith("/api/runtime/configuration")) {
        errors.push(`Retired configuration route ${request.method()} ${url.pathname}`);
        return route.fulfill({ status: 404, json: { error: "Not found" } });
      }
      if (RETIRED_SYSTEM_ROUTE.test(url.pathname)) {
        errors.push(`Retired system route ${request.method()} ${url.pathname}`);
        return route.fulfill({ status: 404, json: { error: "Not found" } });
      }
      if (RETIRED_DASHBOARD_ROUTE.test(url.pathname)) {
        errors.push(`Retired dashboard route ${request.method()} ${url.pathname}`);
        return route.fulfill({ status: 404, json: { error: "Not found" } });
      }
      if (url.pathname === "/api/backups") {
        errors.push(`Retired backup route ${request.method()} ${url.pathname}`);
        return route.fulfill({ status: 404, json: { error: "Not found" } });
      }
      if (!openMode && !acceptedTokens.includes(request.headers()["x-worktree-control-token"] ?? "")) {
        return route.fulfill({ status: 401, json: { error: "Missing fixture session" } });
      }
      if (request.method() === "GET") {
        const read = await options.readApi?.(url);
        // The browser may abort a superseded read before a delayed fixture answers.
        if (read) return route.fulfill({ status: read.status ?? 200, json: read.json }).catch(() => undefined);
        return route.fulfill({ status: 404, json: { error: "Unconfigured fixture read" } });
      }
      const body = request.postDataJSON();
      requests.push({ path: url.pathname, method: request.method(), body });
      // The legacy add and remove routes are retired: project management uses the six mutations.
      if ((url.pathname === "/api/projects" && request.method() === "POST") || (request.method() === "DELETE" && /^\/api\/projects\/[^/]+$/.test(url.pathname))) {
        errors.push(`Retired project route ${request.method()} ${url.pathname}`);
        return route.fulfill({ status: 404, json: { error: "Not found" } });
      }
      // The legacy test admission, cancellation and queue limit are retired (D3-7): they are the `test_run.*` and `test_queue.*` operations.
      if (url.pathname === "/api/settings/test-queue" || /^\/api\/projects\/[^/]+\/tests$/.test(url.pathname) || url.pathname.startsWith("/api/test-runs/")) {
        errors.push(`Retired test route ${request.method()} ${url.pathname}`);
        return route.fulfill({ status: 404, json: { error: "Not found" } });
      }
      return route.fulfill({ status: 400, json: { error: "Unconfigured fixture mutation" } });
    }
    if (url.pathname === SEED_PAGE) return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Fixture tab</title>" });
    const file = resolve(webRoot, "." + (url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname)));
    if (!file.startsWith(webRoot + sep) || !existsSync(file)) return route.fulfill({ status: 404, body: "Missing static asset" });
    return route.fulfill({ path: file });
  });
  if (options.openWithToken !== false) {
    // Once, on a page without the dashboard: an init script would bring the token back on every reload.
    await page.goto(`${origin}${SEED_PAGE}`);
    await page.evaluate(([key, token]) => sessionStorage.setItem(key!, token!), [storageKey("token"), accessToken]);
  }
  await options.beforeGoto?.();
  await page.goto(`${origin}/${options.address ?? ""}`);
  await quiet(page);
  return {
    requests, errors, operations, scans, metricsCalls, coordination, mutations, configuration, tests, system, vault, userBackups, backups, workers, requestHistory, events,
    /** The installation runs in open mode from now on: a request with a credential is refused as such. */
    openInstallation: () => { openMode = true; },
  };
}
