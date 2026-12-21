import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

import type { Page, Request } from "@playwright/test";
import type { ControllerDashboardResponse, ProjectSnapshot, TestRun } from "../../src/shared/contracts";
import { installationPermissions, projectPermissions } from "../../src/shared/contracts/operations";
import {
  COORDINATION_HEADER, createCoordination, installationIdentity, isCoordinationOperation,
  type CoordinationCredential, type CoordinationFixture, type OperationAnswer,
} from "./coordination-fixture";

const worktreePath = "/fixture/web";
const now = "2026-01-01T12:00:00.000Z";

/** The default installation bearer of the fixture, in the controller's exact 105-character grammar. */
export const FIXTURE_INSTALLATION_TOKEN = `wsi_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`;

/** A Knowledge project of the fixture registry; registrations of no project are parentless items. */
export interface FixtureRegistryProject {
  projectId: string;
  name: string;
  status?: "active" | "archived";
  /** Snapshot (registration) IDs of the project; an empty list is a project without registrations. */
  registrationIds: string[];
}

/** How the fixture registry (`project.list`, `project.status`) relates to the aggregate snapshots. */
export interface FixtureRegistry {
  projects?: FixtureRegistryProject[];
  /** Registration names the registry releases instead of the snapshot's name. */
  names?: Record<string, string>;
  /** Registration ports the registry releases instead of the snapshot's port. */
  ports?: Record<string, number>;
  /** Snapshots the registry does not list (the aggregate still returns them). */
  unlisted?: string[];
  /** Listed registrations the aggregate does not return. */
  withoutSnapshot?: string[];
  /** A `project.list` page larger than this is refused as `payload_too_large` / `response_too_large`. */
  maxPageItems?: number;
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
const operationError = (category: string, status: number, reason: string, retry: string) => ({ status, json: { error: { category, status, reason, retry, effect: null } } });
const unauthenticated = (reason: string) => operationError("unauthenticated", 401, reason, "reauthenticate");
const invalidRequest = () => operationError("invalid_request", 400, "invalid_input", "none");
const exactKeys = (value: unknown, keys: string[]) => typeof value === "object" && value !== null && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function registrationSummary(snapshot: ProjectSnapshot, registry: FixtureRegistry) {
  const id = snapshot.project.id;
  const live = ["starting", "running", "stopping"].includes(snapshot.runtime.phase);
  return {
    registrationId: id, name: registry.names?.[id] ?? snapshot.project.name, port: registry.ports?.[id] ?? snapshot.project.port,
    phase: snapshot.runtime.phase, worktreePath: live ? snapshot.runtime.worktreePath ?? snapshot.project.selectedWorktreePath : snapshot.project.selectedWorktreePath,
    claim: snapshot.reservation ? "other" : "none",
  };
}

/** Every `project.list` item in the controller's key order (`p:<project>` before `r:<registration>`). */
function registryItems(data: ControllerDashboardResponse, registry: FixtureRegistry) {
  const unlisted = new Set(registry.unlisted ?? []);
  const snapshots = data.projects.filter(snapshot => !unlisted.has(snapshot.project.id));
  const parented = new Set((registry.projects ?? []).flatMap(project => project.registrationIds));
  const byId = (a: { registrationId: string }, b: { registrationId: string }) => a.registrationId < b.registrationId ? -1 : 1;
  const items = [
    ...(registry.projects ?? []).map(project => {
      const registrations = snapshots.filter(snapshot => project.registrationIds.includes(snapshot.project.id)).map(snapshot => registrationSummary(snapshot, registry)).sort(byId);
      return { key: `p:${project.projectId}`, project, item: {
        projectId: project.projectId, name: project.name, status: project.status ?? "active",
        registrations: registrations.slice(0, MAX_PROJECT_REGISTRATIONS), registrationsTruncated: registrations.length > MAX_PROJECT_REGISTRATIONS,
      } };
    }),
    ...snapshots.filter(snapshot => !parented.has(snapshot.project.id)).map(snapshot => {
      const registration = registrationSummary(snapshot, registry);
      return { key: `r:${registration.registrationId}`, project: null, item: { projectId: null, name: registration.name, status: null, registrations: [registration], registrationsTruncated: false } };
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
 * The installation answer of `/api/operations/{session.describe,project.list,project.status}`
 * once `installationCredential` accepted the request. Exported for a test that answers a mode the
 * mounted fixture does not serve, such as a switch to open mode under an open page.
 */
export function fixtureRegistryAnswer(request: Request, operation: string, data: ControllerDashboardResponse, registry: FixtureRegistry, openMode: boolean): OperationAnswer {
  const headers = request.headers();
  if (!/^application\/json\b/i.test(headers["content-type"] ?? "")) return invalidRequest();
  let body: unknown;
  try { body = request.postDataJSON(); } catch { return invalidRequest(); }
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
  if (operation === "project.status") {
    const input = body as { projectId?: unknown; compact?: unknown };
    if (!exactKeys(body, ["projectId", "compact"]) || typeof input.projectId !== "string" || input.compact !== false) return invalidRequest();
    const entry = items.find(candidate => candidate.project?.projectId === input.projectId);
    if (!entry?.project) return operationError("not_found", 404, "project_not_found", "none");
    const registrations = entry.item.registrations.map(registration => {
      const snapshot = data.projects.find(candidate => candidate.project.id === registration.registrationId)!;
      return {
        ...registration, selectedWorktreePath: snapshot.project.selectedWorktreePath, startedAt: snapshot.runtime.startedAt,
        managedServer: snapshot.project.launchPreset !== "none", launch: { executable: snapshot.project.executable, args: [...snapshot.project.args] },
        ...(snapshot.reservation ? { claimHolder: { kind: snapshot.reservation.kind === "agent" ? "agent" : "human", accountId: null } } : {}),
      };
    });
    return { status: 200, json: {
      projectId: entry.project.projectId, name: entry.project.name, status: entry.project.status ?? "active", revision: 1, writable: true,
      compact: false, registrations, registrationsTruncated: entry.item.registrationsTruncated,
    } };
  }
  return operationError("not_found", 404, "unknown_operation", "none");
}

export function dashboardFixture(): ControllerDashboardResponse {
  return {
    capacity: { enabled: false, limit: 2, used: 0, available: null, holders: [] },
    testQueue: { limit: 1, running: 0, queued: 0 },
    mcp: { phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 },
    projects: [{
      project: {
        id: "web", name: "Fixture Web", repositoryPath: worktreePath, port: 3000,
        launchPreset: "node", tlsMode: "off", tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null,
        executable: "pnpm", args: ["run", "dev"], environment: {},
        environmentProfiles: [{ name: "default", environment: {} }], selectedEnvironmentProfile: "default",
        testEnvironmentProfiles: [{ name: "unit", policy: { mode: "clean", serverProfile: null }, variableNames: [], nodeEnv: "test", requiredVariables: [] }],
        testPresetProfiles: {}, testPresetTimeouts: {}, godotWeb: null, healthcheckPath: "/", startupTimeoutMs: 30_000,
        selectedWorktreePath: worktreePath, createdAt: now, updatedAt: now,
      },
      runtime: {
        phase: "stopped", pid: null, worktreePath: null, startedAt: null, error: null, failure: null, logs: ["fixture ready"],
        resources: { status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [] },
      },
      reservation: null,
      worktrees: [{ path: worktreePath, head: "abcdef123456", shortHead: "abcdef1", branch: "main", detached: false, locked: false, prunable: false, dirty: false }],
      storage: [],
      testPresets: [{ worktreePath, presets: [{ id: "node:test", name: "test", adapter: "node", profile: "unit", timeoutMs: 30_000 }], error: null }],
      testRuns: [],
      metadata: { status: "fresh", lastSuccessfulAt: now, lastAttemptAt: now, retryAt: null, error: null },
    }],
  };
}

/** Optional extra GET routes, such as verification history; return null for the default 404. */
export type FixtureReadApi = (url: URL) => Promise<{ status?: number; json: unknown } | null> | { status?: number; json: unknown } | null;

/**
 * Loads the real static export into Chromium; no HTTP listener or controller is started.
 * Routes a test registers afterwards take precedence; `route.fallback()` reaches this fixture.
 */
export async function mountDashboard(
  page: Page,
  data = dashboardFixture(),
  options: {
    failDashboardRefreshAfterProjectRemoval?: boolean; metadataRefreshFailures?: number; accessToken?: string; openWithToken?: boolean; openMode?: boolean;
    readApi?: FixtureReadApi; origin?: string;
    /** Installation bearers the fixture accepts in token mode; the access token alone by default. */
    acceptedTokens?: string[];
    registry?: FixtureRegistry;
    /** The controller's coordination store; pass another tab's to share sessions between tabs. */
    coordination?: CoordinationFixture;
    /** Answers admitted operations before the registry answer, such as the Knowledge family (`knowledge-operations-fixture`). */
    operationApi?: FixtureOperationApi;
    /** Runs once the fixture's routes are installed and before the first navigation, e.g. to add a route of its own. */
    beforeGoto?: () => Promise<void>;
  } = {},
) {
  const accessToken = options.accessToken ?? FIXTURE_INSTALLATION_TOKEN;
  const acceptedTokens = options.acceptedTokens ?? [accessToken];
  const registry = options.registry ?? {};
  const openMode = options.openMode ?? false;
  const operations: FixtureOperationCall[] = [];
  const coordination = options.coordination ?? createCoordination();
  // A loopback origin is a secure context, which Web Crypto requires; requests are still intercepted.
  const origin = options.origin ?? "http://switcher.test";
  const webRoot = resolve("out");
  if (!existsSync(resolve(webRoot, "index.html"))) throw new Error("Run pnpm build before pnpm test:ui.");
  const requests: Array<{ path: string; method: string; body: unknown }> = [];
  let metadataRefreshFailures = options.metadataRefreshFailures ?? 0;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(({ acceptedTokens, openMode }) => {
    // The fixture owns event delivery; count subscriptions to catch accidental duplication.
    const nativeFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const streams = new Set<{ send(frame: string): void; disconnect(): void }>();
    const events = {
      active: 0,
      opened: 0,
      lastKnowledgeToken: "",
      version: { epoch: "fixture", revision: 0 },
      lastUrl: "",
      lastToken: "",
      emit(type: string, data: unknown = {}) {
        const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const stream of streams) stream.send(frame);
      },
      disconnect() { for (const stream of [...streams]) stream.disconnect(); },
    };
    Object.assign(window, { fixtureEvents: events });
    window.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.href);
      if (url.pathname !== "/api/events") return nativeFetch(input, init);
      events.lastUrl = `${url.pathname}${url.search}`;
      events.lastToken = new Headers(init?.headers).get("X-Worktree-Control-Token") ?? "";
      events.lastKnowledgeToken = new Headers(init?.headers).get("Authorization") ?? "";
      if (!openMode && !acceptedTokens.includes(events.lastToken)) return new Response("Unauthorized", { status: 401 });
      let streamController: ReadableStreamDefaultController<Uint8Array>;
      let connected = true;
      const cleanup = () => {
        if (!connected) return;
        connected = false;
        streams.delete(connection);
        events.active -= 1;
      };
      const connection = {
        send(frame: string) { if (connected) streamController.enqueue(encoder.encode(frame)); },
        disconnect() {
          if (!connected) return;
          streamController.close();
          cleanup();
        },
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          streams.add(connection);
          events.active += 1;
          events.opened += 1;
          queueMicrotask(() => connection.send(`event: ready\ndata: ${JSON.stringify(events.version)}\n\n`));
        },
        cancel: cleanup,
      });
      init?.signal?.addEventListener("abort", () => {
        if (!connected) return;
        streamController.error(init.signal?.reason);
        cleanup();
      }, { once: true });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
  }, { acceptedTokens, openMode });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      const request = route.request();
      // The public mode probe mirrors the real open/token server answer: legacy only on a definitive 200.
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
        operations.push({
          operation, method: request.method(), body, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null,
          cookie: headers.cookie ?? null, contentType: headers["content-type"] ?? null, accept: headers.accept ?? null,
          idempotencyKey: headers["idempotency-key"] ?? null, coordination: headers[COORDINATION_HEADER] ?? null,
        });
        const refused = coordination.admit(request, operation, credential);
        const custom = refused ? null : await options.operationApi?.(request, operation) ?? null;
        // The browser may abort a superseded read before the fixture answers.
        if (custom === "abort") return route.abort("failed").catch(() => undefined);
        const answer = refused ?? custom ?? fixtureRegistryAnswer(request, operation, data, registry, openMode);
        return route.fulfill({ status: answer.status, json: answer.json, ...(answer.headers ? { headers: answer.headers } : {}) }).catch(() => undefined);
      }
      if (!openMode && !acceptedTokens.includes(request.headers()["x-worktree-control-token"] ?? "")) {
        return route.fulfill({ status: 401, json: { error: "Missing fixture session" } });
      }
      if (request.method() === "GET") {
        if (url.pathname === "/api/dashboard") {
          if (options.failDashboardRefreshAfterProjectRemoval && !data.projects.some(({ project }) => project.id === "web")) {
            return route.fulfill({ status: 503, json: { error: "Fixture dashboard refresh failed" } });
          }
          const withoutSnapshot = new Set(registry.withoutSnapshot ?? []);
          return route.fulfill({ json: { ...data, projects: data.projects.filter(({ project }) => !withoutSnapshot.has(project.id)) } });
        }
        if (url.pathname === "/api/dashboard/live") {
          const sections = new Set(url.searchParams.getAll("section"));
          const snapshot = data.projects[0];
          return route.fulfill({ json: {
            projects: [{
              projectId: snapshot.project.id,
              ...(sections.has("runtime") ? { runtime: snapshot.runtime } : {}),
              ...(sections.has("reservation") ? { reservation: snapshot.reservation } : {}),
              ...(sections.has("tests") ? { testRuns: snapshot.testRuns } : {}),
              ...(sections.has("storage") ? { storage: snapshot.storage } : {}),
            }],
            ...(sections.has("controller") ? { capacity: data.capacity, testQueue: data.testQueue } : {}),
          } });
        }
        if (url.pathname === "/api/metrics") return route.fulfill({ json: { projects: [] } });
        const read = await options.readApi?.(url);
        // The browser may abort a superseded read before a delayed fixture answers.
        if (read) return route.fulfill({ status: read.status ?? 200, json: read.json }).catch(() => undefined);
        return route.fulfill({ status: 404, json: { error: "Unconfigured fixture read" } });
      }
      const body = request.postDataJSON();
      requests.push({ path: url.pathname, method: request.method(), body });
      const snapshot = data.projects[0];
      switch (url.pathname) {
        case "/api/projects/web":
          if (request.method() !== "DELETE") return route.fulfill({ status: 405, json: { error: "Method not allowed" } });
          data.projects = data.projects.filter(({ project }) => project.id !== "web");
          break;
        case "/api/projects/web/metadata/refresh":
          if (metadataRefreshFailures > 0) {
            metadataRefreshFailures -= 1;
            return route.fulfill({ status: 503, json: { error: "Fixture Git refresh failed" } });
          }
          snapshot.metadata = { status: "fresh", lastSuccessfulAt: now, lastAttemptAt: now, retryAt: null, error: null };
          break;
        case "/api/settings/capacity": Object.assign(data.capacity, body); break;
        case "/api/settings/test-queue": Object.assign(data.testQueue, body); break;
        case "/api/projects/web/tls": snapshot.project.tlsMode = body.mode; break;
        case "/api/projects/web/environment-profiles":
          snapshot.project.environmentProfiles = [{ name: body.name, environment: body.environment }];
          snapshot.project.environment = body.environment;
          break;
        case "/api/projects/web/operation":
          snapshot.runtime.phase = body.operation === "stop" ? "stopped" : "running";
          snapshot.runtime.worktreePath = body.worktreePath;
          break;
        case "/api/projects/web/tests": {
          const preset = snapshot.testPresets.find(p => p.worktreePath === body.worktreePath)?.presets.find(p => p.id === body.presetId);
          const run: TestRun = {
            id: "run-1", projectId: "web", worktreePath, worktreeHead: "abcdef123456", worktreeBranch: "main", worktreeDirty: false,
            presetId: preset?.id ?? "node:test", presetName: preset?.name ?? "test", adapter: preset?.adapter ?? "node", actor: "local-user", phase: "queued", queuePosition: 1,
            executable: preset?.adapter === "godot" ? "bash" : "pnpm", args: preset?.adapter === "godot" ? ["scripts/project.sh", preset.name] : ["run", "test"], cwd: worktreePath, queuedAt: now, startedAt: null, finishedAt: null,
            exitCode: null, signal: null, error: null, logs: ["fixture test output"], environmentMode: "clean", environmentProfile: "unit",
            inheritedServerProfile: null, environmentVariableNames: ["NODE_ENV"],
            source: { version: 1, scope: "git-observations", enqueue: null, preflight: null, finish: null, queueComparison: "unknown", executionComparison: "unknown", attribution: "legacy_unknown", reasonCodes: ["legacy_evidence_unavailable"], processOutcome: null },
          };
          snapshot.testRuns = [run];
          break;
        }
        case "/api/test-runs/run-1/cancel": snapshot.testRuns[0].phase = "cancelled"; break;
        case "/api/projects/web/godot-web":
          snapshot.project.launchPreset = body.config ? "godot-web" : "none";
          snapshot.project.godotWeb = body.config;
          break;
        case "/api/projects/web/godot-web/rebuild":
          if (snapshot.webExport) snapshot.webExport = { ...snapshot.webExport, state: "queued", activeRunId: "export-2" };
          break;
        default: return route.fulfill({ status: 400, json: { error: "Unconfigured fixture mutation" } });
      }
      return route.fulfill({ json: {} });
    }
    const file = resolve(webRoot, "." + (url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname)));
    if (!file.startsWith(webRoot + sep) || !existsSync(file)) return route.fulfill({ status: 404, body: "Missing static asset" });
    return route.fulfill({ path: file });
  });
  await options.beforeGoto?.();
  await page.goto(options.openWithToken === false ? `${origin}/` : `${origin}/#token=${accessToken}`);
  return { requests, errors, operations, coordination };
}

export function testRunFixture(overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: "result-1", projectId: "web", worktreePath, worktreeHead: "abcdef123456", worktreeBranch: "main", worktreeDirty: false,
    presetId: "node:test", presetName: "test", adapter: "node", actor: "local-user", phase: "passed", queuePosition: null,
    executable: "pnpm", args: ["run", "test"], cwd: worktreePath, queuedAt: now, startedAt: now, finishedAt: "2026-01-01T12:00:10.000Z",
    exitCode: 0, signal: null, error: null, logs: ["fixture result output"], environmentMode: "clean", environmentProfile: "unit",
    inheritedServerProfile: null, environmentVariableNames: ["NODE_ENV"],
    source: { version: 1, scope: "git-observations", enqueue: null, preflight: null, finish: null, queueComparison: "unknown", executionComparison: "unknown", attribution: "uncertain", reasonCodes: ["dirty_source"], processOutcome: "passed" },
    ...overrides,
  };
}
