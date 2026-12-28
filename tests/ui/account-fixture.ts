import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";

import type { Page, Route } from "@playwright/test";

import type {
  AccountId, DiscoveredWorktree, ProjectId, ProjectListItem, ProjectStatusResult, ProjectWorktreesResult, RegistrationId, RegistrationStatus,
  RegistrationSummary, RegistrationWorktrees, SessionDescription,
} from "../../src/features/projects/project-reads-client";
import {
  parseProjectMutation, projectMutationIds, type ProjectMutationId, type ProjectMutationInput, type ProjectMutationResults,
} from "../../src/shared/contracts/project-mutations";
import { claimOperationIds, parseClaimInput, type ClaimOperationId } from "../../src/shared/contracts/claims";
import { parseRuntimeInput, runtimeMutationIds, type RuntimeMutationId } from "../../src/shared/contracts/runtime-operations";
import {
  configurationMutationIds, isConfigurationOperationId, parseConfigurationInput,
  type ConfigurationInput, type ConfigurationMutationId, type ConfigurationOperationId,
} from "../../src/shared/contracts/configuration-operations";
import { decodeConfigurationResult, type ConfigurationResult } from "../../src/shared/contracts/configuration-results";
import type { TestRunOperationId } from "../../src/shared/contracts/test-run-operations";
import {
  isKnowledgeAttachmentName, isKnowledgeAttachmentWrite, knowledgeAttachmentNames, parseKnowledgeAttachment,
} from "../../src/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachment, KnowledgeAttachmentLimits, KnowledgeAttachmentPolicy, KnowledgeLimitViolation } from "../../src/shared/contracts/knowledge-attachments";
import { isKnowledgeContentWrite, knowledgeContentNames, type KnowledgeContentName } from "../../src/shared/contracts/knowledge-content";
import {
  installationPermissions as contractInstallationPermissions, projectPermissions as contractProjectPermissions, roleDefinitions,
  type InstallationPermission, type ProjectPermission,
} from "../../src/shared/contracts/operations";
import { accountOperationsFixture, answerAccountOperation, publicError, type AccountOperationsFixture } from "./account-operations-fixture";
import { createCoordination, isCoordinationOperation, type CoordinationCredential, type CoordinationFixture } from "./coordination-fixture";
import { answerSubscription, installEventStreams, isEventSubscription, quiet, type FixtureEventSubscriptions } from "./event-fixture";
import { answerSystem, createSystem, isSystemOperation, type FixtureSystem, type RetainedAnswers, type SystemCall, type SystemRegistration, type SystemStore } from "./system-fixture";
import { answerBackups, createBackups, isBackupOperation, type BackupCall, type FixtureBackups } from "./backup-fixture";
import { answerWorkers, createWorkers, isWorkerRegistration, workersOf, type FixtureWorkers, type WorkerCall, type WorkerStore } from "./worker-fixture";
import { answerRequests, createRequests, isRequestOperation, type FixtureRequests, type RequestCall, type RequestStore } from "./remote-request-fixture";
import type { ProjectWorker } from "../../src/shared/contracts/remote-results";
import { answerUserBackups, createUserBackups, isUserBackupOperation, type FixtureUserBackups, type UserBackupCall } from "./user-backup-fixture";
import { answerVault, createVault, isVaultOperation, type FixtureVault, type VaultCall } from "./vault-fixture";
import {
  admitTestRun, decideTestRun, isKeyedTestRunWrite, isTestRunMutation, isTestRunOperation, type FixtureTestQueue, type FixtureTestRun,
} from "./test-run-fixture";
import type { RuntimeResourceMetrics, ServerCapacityStatus } from "../../src/shared/contracts";
import type { GodotWebConfig } from "../../src/shared/contracts/godot-web";
import { UNKNOWN_API_PATH } from "../../src/shared/contracts/unknown-api-path";

/**
 * Static-export fixture for the closed account mode. It stubs the closed
 * `/api/auth/*` routes and `/api/operations/*` in Node and serves the real
 * built export; no listener or controller runs. The session is simulated
 * fixture-side, so the spec asserts what the GUI sends (never a bearer, token
 * or CSRF value) and how it renders each answer. Real cookie semantics are
 * covered by the HTTPS browser test with the controller.
 *
 * The project reads (`session.describe`, `project.list`, `project.status`,
 * `project.worktrees`) answer from `fixture.projects` as the controller
 * releases them to a session holding `project:read`: exact inputs, ascending
 * keys, pages and cursors, the registration and worktree bounds and the public
 * error envelope; an unknown project is `not_found`/`resource_not_found`. Every
 * registration entry carries its `mappingVersion` (null when unstamped).
 * `project.status` pages 16 registrations at a time from the exclusive
 * `afterRegistrationId` anchor, in detail or `compact` summary form, with the
 * project's own `revision`; `project.list` and `project.worktrees` of a project
 * release the first 16, and `project.worktrees` of one registration pages its
 * worktrees. The answers are typed against the contract through the browser
 * client's re-exports, so a drift fails the typecheck, and the real client
 * validates them, so a shape it refuses fails the test. A project read that
 * carries a bearer or product token is refused and recorded in `errors`. No
 * `/api/runtime/*` route is served: the retired read and mutation routes and
 * the deferred test route answer 404 and are recorded in `requests`; the
 * configuration route and the test route's `presets` action, both retired in
 * D3-6, are also recorded in `errors`.
 * `session.describe` lists each project with its `permissions` (the
 * maintainer role when omitted); `project.list`, `project.status` and
 * `project.worktrees` release only the projects whose permissions include
 * `project:read` (another project is `not_found`), as the controller's
 * projector filters them; `fixture.installationPermissions` and
 * `fixture.freshLogin`; `project.status` reports `writable` exactly when the
 * account holds `knowledge:write` there.
 *
 * The six project and registration mutations (D3-3b) run on
 * `/api/operations/<id>` under the cookie alone, recorded in `mutationCalls`
 * as they arrive (a held one included) and decided over `fixture.projects` as
 * the controller decides them: no bearer or product token, an
 * `Idempotency-Key` in the runner's grammar, an input the shared
 * `parseProjectMutation` accepts, the tab's coordination binding, then
 * visibility (an unknown project or registration is `not_found`), the
 * permission (`projects:create` on the installation; `project:manage` on the
 * project, on both for a move), and the declared preconditions (revision,
 * mapping version, archived destination, repository and port, claim and
 * running server). A success changes the store, stamps a new mapping version
 * above every earlier one for a created, attached or moved registration, and
 * is retained under its key: the same key and body replays the retained
 * answer, another body is `conflict`/`idempotency_conflict`. A refusal
 * retains nothing. `mutationOverride` replaces the decision for one call, and
 * can apply the change and then deliver something else, such as a dropped
 * connection (an unknown outcome to the page). A created project is the
 * creator's with the maintainer permissions: only an administrator holds
 * `projects:create`, and the admin role holds maintainer on every project.
 *
 * Knowledge (D3-2b, D3-2c) runs on `/api/operations/knowledge.<name>` under
 * the cookie alone: the 26 content operations, `create_thread` and the five
 * attachment operations, each recorded in `knowledgeCalls` as it arrives (a
 * held one included) and answered by the `knowledge` option after the
 * controller's checks: no bearer or product token, a plain JSON input without
 * `idempotencyKey`, an `Idempotency-Key` header on a write (an upload
 * included) and never on a read, an attachment input the shared contract
 * accepts (`parseKnowledgeAttachment`), and the tab's coordination binding
 * (`fixture.coordination.admit`). Knowledge projects are the `project.list`
 * and `project.status` answers above. `fixtureAttachment`,
 * `fixtureAttachmentPolicy` and `answerAttachmentRead` build the strict
 * attachment answers: the real SHA-256 and size of the bytes, policy totals
 * derived from the stored files, and a download with `disposition:
 * "attachment"`. The legacy `/api/knowledge` route was retired in D3-3b (its
 * last cases are `project.archive`, `project.restore`, `registration.attach`
 * and `registration.move`): every request there is answered as the listener
 * answers a retired path, 404 `not_found` for any method and credential, and
 * recorded in `errors`.
 *
 * Configuration (D3-6) runs on `/api/operations/<id>` for the nineteen
 * configuration, profile and preset operations, recorded in
 * `configurationCalls` as they arrive (a held or refused one included) and
 * decided over each registration's `configuration` (`fixtureConfiguration()`
 * when omitted) as the controller decides them: the cookie alone, an input the
 * shared `parseConfigurationInput` accepts, an `Idempotency-Key` on a write and
 * never on a read, a coordination binding on every write, then visibility,
 * the permission of the operation (`config:read`, `config:write`,
 * `secrets:read`, `secrets:write`, `profiles:select`, `tests:read` for
 * discovery), another session's claim, the worktree and preset of a timeout,
 * the launch preset of TLS, an archived project, a running server for the
 * writes that need a stopped one, the expected revision and mapping version,
 * then the change. Structure and literals are separate: `config.read` and the
 * list reads release names only, the three values reads release literals
 * (a declared but unset variable is absent), a structure save keeps the
 * literal of every retained name, and a values patch over an undeclared name
 * is `unknown_variable`. Every change advances the registration's revision;
 * selecting the current profile or repeating an unchanged timeout keeps it.
 * A success is retained under its key and replayed for the same body; another
 * body is `idempotency_conflict`. `configurationOverride` answers one call
 * instead. Each released answer is checked against the shared result schema,
 * and one the contract refuses is recorded in `errors`. Nothing here starts,
 * stops or restarts a server.
 *
 * Test runs (D3-7) run on `/api/operations/test_run.<name>` under the cookie
 * alone, recorded in `testRunCalls` as they arrive and decided by the shared
 * test-run fixture (`test-run-fixture.ts`) over each registration's
 * `testRuns`, after visibility and the operation's permission (`tests:read`,
 * `logs:read` beside it for the output, `tests:run` for an enqueue or a
 * cancellation, `runtime:administer` for an administrative stop; a comparison
 * needs `tests:read` on both runs). A keyed write the store decided is retained under its key and replayed for
 * the same body; another body is `idempotency_conflict`. `testRunOverride`
 * decides one call instead, with `MutationOutcome`'s meaning: `commit` applies
 * and retains the store's decision, then delivers or drops another answer.
 *
 * System operations (D3-8a) run under the cookie alone, recorded in
 * `system.calls` and decided by the shared `system-fixture.ts` over each
 * registration's `system` state, `serverCapacity` and the account's
 * permissions. `system.override` decides one call instead.
 *
 * The event stream (`events.subscribe`, D3-8b) runs on the cookie alone and is
 * recorded only in `fixture.events.calls`, not in `requests`; `event-fixture.ts`
 * serves its frames.
 *
 * `coordination.*` is answered by `fixture.coordination` for the current
 * cookie session. Each session object is its own credential identity, so a
 * handle opened before a sign-out, an expiry or a new sign-in is refused
 * under the next session. A project read with a handle is admitted only for
 * the session that opened it; a read without one stays unbound.
 */

export interface AccountFixtureOptions {
  /** Initial URL query/hash, including the leading ?; served by the real static export. */
  search?: string;
  email?: string;
  password?: string;
  /** A TOTP enrolment on the account turns password sign-in into a challenge. */
  totpCode?: string;
  /** Start with a valid session, as after a reload with a live cookie. */
  preAuthenticated?: boolean;
  /** Offer passkey routes; a mocked navigator.credentials completes the ceremony. */
  passkey?: boolean;
  /** Report no login surface, as in open/token mode; the dashboard of the installation renders. */
  loginAvailable?: boolean;
  /** Fail the mode probe with a 503 until `fixture.authStatusFails` is cleared. */
  authStatusFails?: boolean;
  /** Replace the mode probe answer: a raw 200 body, or a dropped connection. */
  authStatusAnswer?: "network" | { status?: number; json: unknown };
  /** Fail this many session probes with a 503 before answering. */
  getSessionFailures?: number;
  /** Initial raw `get-session` answer (the first probe runs during navigation); see `fixture.getSessionAnswer`. */
  getSessionAnswer?: FixtureRawAnswer;
  /** Fail this many sign-out requests with a 503 before confirming; the session stays alive meanwhile. */
  signOutFailures?: number;
  /** The projects the signed-in account may read; one project ("Fixture Web") with one registration by default. */
  projects?: FixtureProject[];
  /** Install Playwright's clock before navigation, so a test can pause it and fire the bounded polls on demand. */
  clock?: boolean;
  /** Answers each admitted Knowledge operation; empty pages when omitted. */
  knowledge?: (call: KnowledgeCall) => KnowledgeAnswer;
  /** The session's fresh-login state as `session.describe` reports it; stale when omitted. */
  freshLogin?: SessionDescription["freshLogin"];
  /** The account's installation permissions, as `session.describe` lists them; when omitted all of them with `accountOperations`, whose view needs them, and otherwise none. */
  installationPermissions?: readonly InstallationPermission[];
  /** State of `/api/operations/account.*`; a fresh default store when omitted. */
  accountOperations?: AccountOperationsFixture;
  /** The controller's coordination store; pass another tab's to share sessions between tabs. */
  coordination?: CoordinationFixture;
  /** Start signed in with this session object: another tab's `fixture.session` shares its cookie, and so its coordination identity. */
  session?: AccountFixture["session"];
}

export interface AccountFixture {
  requests: Array<{ path: string; method: string; body: unknown; authorization: string | null }>;
  errors: string[];
  /** Simulated session; set null to model expiry or revocation mid-test. */
  session: null | {
    principal: { id: string; kind: "human" };
    expiresAt: string;
    authentication: { method: "password"; factors: 1 } | { method: "password_totp"; factors: 2 } | { method: "passkey_uv"; factors: 2 };
  };
  /** Remaining sign-out failures; the simulated session survives each one. */
  signOutFailures: number;
  /** While true the mode probe answers 503, as during a provider outage. */
  authStatusFails: boolean;
  /** Remaining session-probe failures. */
  getSessionFailures: number;
  /** While set, `get-session` answers this raw 200 (or a non-JSON page) instead of the contract DTO. */
  getSessionAnswer: FixtureRawAnswer | null;
  /** While set, `sign-out` answers this raw 200 without ending the session (no sign-out proof). */
  signOutAnswer: FixtureRawAnswer | null;
  /** API paths recorded and held unanswered (`/api/operations/knowledge.<name>` included). */
  holds: Set<string>;
  /** Account administration state and every call it received (headers included). */
  accountOperations: AccountOperationsFixture;
  /** Coordination sessions and their lifecycle calls and read presentations, recorded apart from `projectCalls`. */
  coordination: CoordinationFixture;
  /** What the account may read now; a test revokes, remaps or adds projects by changing it. */
  projects: FixtureProject[];
  /** Every project read with the credential headers it carried, recorded as it arrives (a held one included). */
  projectCalls: ProjectReadCall[];
  /** Checked first for every project read; null falls through to the store's answer. */
  projectReadOverride: ((call: ProjectReadCall) => { status: number; json: unknown } | null) | null;
  /** What `session.describe` reports as the fresh-login state; a test changes it as a login ages or is renewed. */
  freshLogin: SessionDescription["freshLogin"];
  /** Every request to `/api/operations/knowledge.*`, recorded as it arrives (a held or refused one included). */
  knowledgeCalls: KnowledgeCall[];
  /** The installation permissions `session.describe` reports and `project.create` requires; a test changes them mid-test. */
  installationPermissions: InstallationPermission[];
  /** Every request of the six project mutations, recorded as it arrives (a held or refused one included). */
  mutationCalls: ProjectMutationCall[];
  /** Checked first for every admitted mutation; null falls through to the store's decision. */
  mutationOverride: ((call: ProjectMutationCall) => MutationOutcome | null | Promise<MutationOutcome | null>) | null;
  /** Keys of the mutations the store committed and retained, with the operation each was committed for. */
  committedMutations: Map<string, ProjectMutationId>;
  /** Every claim and runtime mutation (D3-4/D3-5), recorded as it arrives (a held or refused one included). */
  lifecycleCalls: LifecycleCall[];
  /** Checked first for every admitted claim or runtime mutation; an answer is delivered as given with no effect, null falls through. */
  lifecycleOverride: ((call: LifecycleCall) => { status: number; json: unknown } | null) | null;
  /** Every configuration, profile and preset operation (D3-6), recorded as it arrives (a held or refused one included). */
  configurationCalls: ConfigurationCall[];
  /** Checked first for every admitted configuration operation; an answer is delivered as given with no effect, null falls through. */
  configurationOverride: ((call: ConfigurationCall) => { status: number; json: unknown } | null) | null;
  /** Every test-run operation (D3-7), recorded as it arrives (a held or refused one included). */
  testRunCalls: TestRunCall[];
  /** Checked after the replay of a retained write, for every admitted test-run operation; null falls through to the store. */
  testRunOverride: ((call: TestRunCall) => MutationOutcome | null | Promise<MutationOutcome | null>) | null;
  /** Keys of the enqueues and cancellations the store committed and retained, with their operations. */
  committedTestRuns: Map<string, TestRunOperationId>;
  /** The system operations (D3-8a): every call as it arrived, and a test's controls. */
  system: FixtureSystem;
  /** The DEV Vault (D3-9): what it holds, every call as it arrived, and a test's controls. */
  vault: FixtureVault;
  /** The export schedules (D3-10): what is stored, every call as it arrived, and a test's controls. */
  userBackups: FixtureUserBackups;
  /** The installation backups (D3-11): what is stored, every call as it arrived, and a test's controls. */
  backups: FixtureBackups;
  /** The workers (D3-12): what is registered, every registration as it arrived, and a test's controls. */
  workers: FixtureWorkers;
  /** The remote requests: what is stored, every read and cancellation as it arrived, and a test's controls. */
  requestHistory: FixtureRequests;
  /** The event subscriptions as they arrived, and a test's refusal of the next ones. */
  events: FixtureEventSubscriptions;
  /** The installation's server limit and occupied slots. */
  serverCapacity: ServerCapacityStatus;
  /** The test queue's limit and what runs in it beside the runs of `projects`. */
  testQueue: FixtureTestQueue;
  /** The polls of the running servers' samples, each with its coordination presentation. */
  metricsCalls: Array<string | null>;
  /** Answer (or, without an answer, abort) every held request for a path, or for all paths. Settles once delivered. */
  releaseHeld(path?: string, answer?: { status: number; json: unknown }): Promise<void>;
  establish(): void;
}

/** One request to `/api/operations/knowledge.<name>` as the fixture received it. */
export interface KnowledgeCall {
  /** The operation name without its `knowledge.` prefix. */
  operation: string;
  /** The request body: the operation's raw input. */
  input: Record<string, unknown>;
  /** The `Idempotency-Key` header, or null. */
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  /** The raw `Coordination-Session` header, or null for an unbound call. */
  coordination: string | null;
}

/** An answer of the `knowledge` option: 200 when no status is given. */
export type KnowledgeAnswer = { status?: number; json: unknown };

/** One request of a project or registration mutation as the fixture received it. */
export interface ProjectMutationCall {
  operation: ProjectMutationId;
  /** The request body: the operation's raw input. */
  body: Record<string, unknown>;
  /** The `Idempotency-Key` header, or null. */
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  /** The raw `Coordination-Session` header, or null for an unbound call. */
  coordination: string | null;
}

/**
 * What `mutationOverride` makes of one admitted mutation: an answer delivered exactly as given with no effect,
 * `"abort"` to drop the connection before any effect, or `commit` to apply and retain the store's decision and then
 * deliver `deliver` instead of its answer (`"abort"`: the effect happened, the page never hears of it).
 */
export type MutationOutcome = { status: number; json: unknown } | "abort" | { commit: true; deliver: { status: number; json: unknown } | "abort" };

/** One request of a claim or runtime mutation as the fixture received it. */
export interface LifecycleCall {
  operation: ClaimOperationId | RuntimeMutationId;
  body: Record<string, unknown>;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  /** The raw `Coordination-Session` header, or null for an unbound call. */
  coordination: string | null;
}

/** One request of a configuration, profile or preset operation as the fixture received it. */
export interface ConfigurationCall {
  operation: ConfigurationOperationId;
  body: Record<string, unknown>;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  /** The raw `Coordination-Session` header, or null for an unbound call. */
  coordination: string | null;
}

/** One request of a test-run operation as the fixture received it. */
export interface TestRunCall extends Omit<ConfigurationCall, "operation"> { operation: TestRunOperationId }

/** The six mutations' own IDs. */
export const isProjectMutation = (operation: string): operation is ProjectMutationId => (projectMutationIds as readonly string[]).includes(operation);

/** The Knowledge operations of the operations surface: content and thread creation (D3-2b), attachments (D3-2c). */
const KNOWLEDGE_OPERATIONS: ReadonlySet<string> = new Set<string>([...knowledgeContentNames, "create_thread", ...knowledgeAttachmentNames]);
/** Whether a Knowledge operation of the operations surface is a retained write, which takes an idempotency key. */
export const isKnowledgeWrite = (name: string) => name === "create_thread"
  || (isKnowledgeAttachmentName(name) ? isKnowledgeAttachmentWrite(name) : isKnowledgeContentWrite(name as KnowledgeContentName));
/** The runner's idempotency key grammar. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The project permissions of the given roles, in the contract's order as `session.describe` lists them. */
export type FixtureProjectRole = "reader" | "operator" | "maintainer" | "secrets";
export function rolePermissions(...roles: FixtureProjectRole[]): ProjectPermission[] {
  const held = new Set<string>(roles.flatMap(role => roleDefinitions[role].permissions));
  return contractProjectPermissions.filter(permission => held.has(permission));
}

/** The installation permissions of the admin role, in the contract's order, as `session.describe` lists them for an administrator. */
export const ADMIN_INSTALLATION_PERMISSIONS: readonly InstallationPermission[] = Object.freeze(
  contractInstallationPermissions.filter(permission => (roleDefinitions.admin.permissions as readonly string[]).includes(permission)));

/** The default fresh-login state: a password sign-in older than the fresh-login window. */
export const STALE_LOGIN: SessionDescription["freshLogin"] = Object.freeze({ state: "stale", validUntil: null });

/** A raw answer that bypasses the contract DTO: JSON, or a body with its own content type. */
export type FixtureRawAnswer = { status?: number; json: unknown } | { status?: number; body: string; contentType: string };

function fulfillRaw(route: Route, answer: FixtureRawAnswer) {
  return "json" in answer
    ? route.fulfill({ status: answer.status ?? 200, json: answer.json })
    : route.fulfill({ status: answer.status ?? 200, body: answer.body, contentType: answer.contentType });
}

/** A project identifier that the contract grammar accepts; the default project keeps its UUID. */
export const FIXTURE_PROJECT_ID = "11111111-1111-4111-8111-111111111111";

/** One registration as stored: its status detail and, optionally, what discovery finds for it. */
export interface FixtureRegistration extends Omit<RegistrationStatus, "registrationId"> {
  registrationId: string;
  /** The registered repository; `/fixture/<registrationId>` when omitted. */
  repositoryPath?: string;
  /** What discovery finds for it; `complete` with no worktrees when omitted. */
  discovered?: Omit<RegistrationWorktrees, "registrationId">;
  /** Its stored configuration (D3-6), literals included; `fixtureConfiguration()` when omitted. Never released by a project read. */
  configuration?: FixtureConfiguration;
  /** Its test runs (D3-7), newest first; none when omitted. Never released by a project read. */
  testRuns?: FixtureTestRun[];
  /** The sample of its running server, as `runtime.metrics` releases it; idle when omitted. */
  resources?: RuntimeResourceMetrics;
  /** What the system operations (D3-8a) release for it; nothing measured, no log line and no Godot Web when omitted. */
  system?: FixtureRegistrationSystem;
}

/** A registration's stored measurements, retained log lines and Godot Web preview; `godotWeb` null is not configured. */
export interface FixtureRegistrationSystem {
  storage: SystemRegistration["state"]["storage"];
  webExport?: SystemRegistration["state"]["webExport"];
  logs: string[];
  godotWeb: GodotWebConfig | null;
}

/** One project the signed-in account may read (`project:read`). */
export interface FixtureProject {
  projectId: string;
  name: string;
  status: "active" | "archived";
  /** The project's status revision; 1 when omitted. Archive and restore advance it by one. */
  revision?: number;
  /** Registrations in any order; reads release them sorted by ID, at most 16 per page. */
  registrations: FixtureRegistration[];
  /** The project permissions the account holds here, as `session.describe` lists them; the maintainer role when omitted. */
  permissions?: readonly ProjectPermission[];
}

/** The permissions a project releases to the account, in the contract's order. */
function permissionsOf(project: FixtureProject): ProjectPermission[] {
  if (!project.permissions) return rolePermissions("maintainer");
  return contractProjectPermissions.filter(permission => project.permissions!.includes(permission));
}

/** One project read as the fixture received it. */
export interface ProjectReadCall {
  operation: string;
  body: Record<string, unknown>;
  authorization: string | null;
  productToken: string | null;
}

/** A worktree of the default registration, as discovery releases it. */
export const fixtureWorktree = (path: string, extra: Partial<DiscoveredWorktree> = {}): DiscoveredWorktree => ({
  path, branch: "main", head: "abcdef1234567890abcdef1234567890abcdef12", shortHead: "abcdef1", detached: false, locked: false, prunable: false, dirty: false, ...extra,
});

/** A stopped registration with its own worktree, unclaimed, at mapping version 1. */
export function fixtureRegistration(registrationId: string, extra: Partial<FixtureRegistration> = {}): FixtureRegistration {
  const path = `/fixture/${registrationId}`;
  return {
    registrationId, name: registrationId, port: 3000, phase: "stopped", worktreePath: path, claim: "none", mappingVersion: 1,
    selectedWorktreePath: path, startedAt: null, managedServer: true, failure: null,
    discovered: { discovery: "complete", worktrees: [fixtureWorktree(path)], worktreesTruncated: false },
    ...extra,
  };
}

export function defaultProjects(): FixtureProject[] {
  return [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")] }];
}

/** The controller's bounds for these reads (contract: project reads). */
const MAX_REGISTRATIONS = 16;
const MAX_WORKTREES = 64;
const NO_RESOURCES: RuntimeResourceMetrics = {
  status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [],
};
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

const asProject = (value: string) => value as ProjectId;
const asRegistration = (value: string) => value as RegistrationId;
const exactKeys = (body: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every(key => key in body) && Object.keys(body).every(key => required.includes(key) || optional.includes(key));
const invalid = (reason = "invalid_input") => publicError("invalid_request", 400, reason, "none", null);
const notFound = () => publicError("not_found", 404, "resource_not_found", "none", null);

/** Released registrations: sorted by ID, strictly after `after` when given, and bounded to one page. */
function released(project: FixtureProject, after: string | null = null): { registrations: FixtureRegistration[]; truncated: boolean } {
  const sorted = [...project.registrations].sort((left, right) => (left.registrationId < right.registrationId ? -1 : 1))
    .filter(registration => after === null || registration.registrationId > after);
  return { registrations: sorted.slice(0, MAX_REGISTRATIONS), truncated: sorted.length > MAX_REGISTRATIONS };
}

function summary({ registrationId, name, port, phase, worktreePath, claim, claimWorktreePath, mappingVersion }: FixtureRegistration): RegistrationSummary {
  // The pin is released with any claim, never guessed from the selected or running worktree.
  return {
    registrationId: asRegistration(registrationId), name, port, phase, worktreePath, claim, mappingVersion,
    ...(claim !== "none" && claimWorktreePath !== undefined ? { claimWorktreePath } : {}),
  };
}

/** The detail entry for an account holding `held` on the project: its gated fields follow the permissions, as the controller releases them. */
function detail(registration: FixtureRegistration, held: readonly ProjectPermission[]): RegistrationStatus {
  const { selectedWorktreePath, startedAt, managedServer, launch, claimHolder, ownClaim, forceReleaseClaimId, claim, failure } = registration;
  const manages = held.includes("claims:manage");
  return {
    ...summary(registration), selectedWorktreePath, startedAt, managedServer,
    failure: failure && !held.includes("logs:read") ? { code: failure.code } : failure,
    ...(held.includes("config:read") ? { repositoryPath: repositoryOf(registration) } : {}),
    ...(launch ? { launch } : {}), ...(claimHolder && manages ? { claimHolder } : {}),
    ...(claim === "own" && ownClaim && manages ? { ownClaim } : {}),
    ...(claim === "other" && forceReleaseClaimId !== undefined && held.includes("runtime:administer") ? { forceReleaseClaimId } : {}),
  };
}

/** What discovery reads of a tree beside its status; a test names what it needs on the tree itself. */
const insightsOf = (tree: DiscoveredWorktree) =>
  tree.insights ?? { lastCommitAt: null, merged: false, mergedInto: "main", isDefaultBranch: tree.branch === "main", lastLaunchedAt: null };

/** One registration's trees with their insights, 64 at a time in the fixture's order; a page after a tree that is gone is `resource_changed`. */
function registrationTrees(visible: readonly FixtureProject[], body: Record<string, unknown>): { status: number; json: unknown } {
  const { registrationId, insights, afterWorktreePath: after } = body;
  if (!exactKeys(body, ["registrationId", "insights"], ["afterWorktreePath"]) || typeof registrationId !== "string" || insights !== true) return invalid();
  const project = visible.find(entry => entry.registrations.some(registration => registration.registrationId === registrationId));
  if (!project) return notFound();
  const found = project.registrations.find(registration => registration.registrationId === registrationId)!.discovered
    ?? { discovery: "complete" as const, worktrees: [], worktreesTruncated: false };
  const start = after === undefined ? 0 : found.worktrees.findIndex(tree => tree.path === after) + 1;
  if (after !== undefined && start === 0) return publicError("conflict", 409, "resource_changed", "none", null);
  const worktrees = found.worktrees.slice(start, start + MAX_WORKTREES).map(tree => ({ ...tree, insights: insightsOf(tree) }));
  const json: ProjectWorktreesResult = {
    projectId: asProject(project.projectId),
    registrations: [{
      registrationId: asRegistration(registrationId), discovery: found.discovery, worktrees,
      worktreesTruncated: start + MAX_WORKTREES < found.worktrees.length || found.worktreesTruncated,
    }],
    registrationsTruncated: false,
  };
  return { status: 200, json };
}

/** The resource samples of the registrations the account may read, in ID order. */
function answerMetrics(projects: readonly FixtureProject[], body: unknown): { status: number; json: unknown } {
  let input: { limit: number; cursor: string | null };
  try { input = parseRuntimeInput("runtime.metrics", body); } catch { return invalid(); }
  const readable = projects.filter(project => permissionsOf(project).includes("project:read"));
  if (readable.length === 0) return publicError("forbidden", 403, "permission_denied", "none", null);
  const rest = readable.flatMap(project => project.registrations).filter(({ registrationId }) => input.cursor === null || registrationId > input.cursor)
    .sort((left, right) => (left.registrationId < right.registrationId ? -1 : 1));
  const page = rest.slice(0, input.limit);
  return { status: 200, json: {
    items: page.map(registration => ({ registrationId: registration.registrationId, resources: registration.resources ?? NO_RESOURCES })),
    nextCursor: rest.length > page.length ? page[page.length - 1]!.registrationId : null,
  } };
}

/**
 * The controller's answer to one project read by a session, or null for an
 * operation this store does not serve. Visible projects are sorted by key
 * (`p:<projectId>`); a cursor is the last key of the page before it.
 */
export function answerProjectRead(projects: FixtureProject[], accountId: string, operation: string, body: Record<string, unknown>,
  freshLogin: SessionDescription["freshLogin"] = STALE_LOGIN, installation: readonly InstallationPermission[] = [], workers?: (projectId: string) => ProjectWorker[]): { status: number; json: unknown } | null {
  const described = [...projects].sort((left, right) => (left.projectId < right.projectId ? -1 : 1));
  // The project reads release only projects the account may read; `session.describe` lists every grant, so a
  // project held through `secrets:*` alone is described but never listed or read.
  const visible = described.filter(project => permissionsOf(project).includes("project:read"));
  const find = (id: unknown) => (typeof id === "string" && ID.test(id) ? visible.find(project => project.projectId === id) : undefined);
  switch (operation) {
    case "session.describe": {
      if (!exactKeys(body, [])) return invalid();
      const json: SessionDescription = {
        actor: { kind: "human", accountId: accountId as AccountId }, mode: "better-auth", listener: "api",
        fullAuthority: false, installationPermissions: contractInstallationPermissions.filter(permission => installation.includes(permission)),
        projects: described.slice(0, 500).map(project => ({ projectId: asProject(project.projectId), permissions: permissionsOf(project) })),
        projectsTruncated: described.length > 500, freshLogin: { ...freshLogin },
      };
      return { status: 200, json };
    }
    case "project.list": {
      const { limit, cursor } = body;
      if (!exactKeys(body, ["limit"], ["cursor"]) || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) return invalid();
      if (cursor !== undefined && (typeof cursor !== "string" || cursor.length < 1 || cursor.length > 512)) return invalid();
      const start = cursor === undefined ? 0 : visible.findIndex(project => `p:${project.projectId}` > cursor);
      const rest = start < 0 ? [] : visible.slice(start);
      const page = rest.slice(0, limit);
      const items: ProjectListItem[] = page.map(project => {
        const { registrations, truncated } = released(project);
        return {
          projectId: asProject(project.projectId), name: project.name, status: project.status,
          registrations: registrations.map(summary), registrationsTruncated: truncated,
        };
      });
      const nextCursor = rest.length > limit ? `p:${page[page.length - 1]!.projectId}` : null;
      return { status: 200, json: { items, nextCursor } };
    }
    case "project.status": {
      if (!exactKeys(body, ["projectId"], ["compact", "afterRegistrationId"]) || (body.compact !== undefined && typeof body.compact !== "boolean")) return invalid();
      const after = body.afterRegistrationId;
      if (after !== undefined && after !== null && (typeof after !== "string" || !ID.test(after))) return invalid("invalid_cursor");
      const project = find(body.projectId);
      if (!project) return notFound();
      const compact = body.compact === true;
      // An exclusive keyset: the anchor need not exist, so a registration moved or detached between pages loses no other.
      const { registrations, truncated } = released(project, typeof after === "string" ? after : null);
      const json: ProjectStatusResult = {
        projectId: asProject(project.projectId), name: project.name, status: project.status, revision: project.revision ?? 1,
        writable: permissionsOf(project).includes("knowledge:write"), compact,
        registrations: registrations.map(entry => (compact ? summary(entry) : detail(entry, permissionsOf(project)))), registrationsTruncated: truncated,
        ...(workers && !compact && permissionsOf(project).includes("tests:run") ? { workers: workers(project.projectId) } : {}),
      };
      return { status: 200, json };
    }
    case "project.worktrees": {
      if ("registrationId" in body) return registrationTrees(visible, body);
      if (!exactKeys(body, ["projectId"])) return invalid();
      const project = find(body.projectId);
      if (!project) return notFound();
      const { registrations, truncated } = released(project);
      let budget = MAX_WORKTREES;
      const json: ProjectWorktreesResult = {
        projectId: asProject(project.projectId),
        registrations: registrations.map(registration => {
          const found = registration.discovered ?? { discovery: "complete", worktrees: [], worktreesTruncated: false };
          const worktrees = [...found.worktrees].sort((left, right) => (left.path < right.path ? -1 : 1)).slice(0, budget);
          budget -= worktrees.length;
          return {
            registrationId: asRegistration(registration.registrationId), discovery: found.discovery, worktrees,
            worktreesTruncated: found.worktreesTruncated || worktrees.length < found.worktrees.length,
          };
        }),
        registrationsTruncated: truncated,
      };
      return { status: 200, json };
    }
    default:
      return null;
  }
}

// Claims and runtime lifecycle (D3-4/D3-5) -------------------------------------------------------

export const isClaimOperation = (operation: string): operation is ClaimOperationId => (claimOperationIds as readonly string[]).includes(operation);
export const isRuntimeMutation = (operation: string): operation is RuntimeMutationId => (runtimeMutationIds as readonly string[]).includes(operation);

/** A claim ID of the fixture, numbered, in the controller's grammar. */
export const fixtureClaimId = (n: number) => `0a1b2c3d-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CLAIM_EXPIRES_AT = "2030-01-01T00:15:00.000Z";
const RENEWED_AT = "2030-01-01T00:30:00.000Z";

/**
 * The store's decision on one parsed claim or runtime mutation of the signed-in account: the registration must be
 * visible, the account must hold the permission of the operation on its project (`claims:manage`, `runtime:administer`
 * for a forced release, `runtime:control`), the project must not be archived, then the claim rules and the runtime
 * change. A claim never starts a server, and a start never acquires a claim.
 */
function decideLifecycle(projects: FixtureProject[], clock: { claims: number }, operation: ClaimOperationId | RuntimeMutationId,
  input: { registrationId: string; worktreePath?: string; claimId?: string }): { status: number; json: unknown } {
  const refuse = (category: string, status: number, reason: string) => mutationRefusal(category, status, reason);
  let found: { project: FixtureProject; registration: FixtureRegistration } | null = null;
  for (const project of projects) {
    const registration = project.registrations.find(entry => entry.registrationId === input.registrationId);
    if (registration) found = { project, registration };
  }
  if (!found) return refuse("not_found", 404, "resource_not_found");
  const { project, registration } = found;
  const needed: ProjectPermission = operation === "claim.force_release" || operation === "runtime.force_stop" ? "runtime:administer"
    : operation.startsWith("claim.") ? "claims:manage" : "runtime:control";
  if (!permissionsOf(project).includes(needed)) return refuse("forbidden", 403, "permission_denied");
  // The contract refuses acquire and renew on an archived project; a release stays allowed.
  if (project.status === "archived" && (operation === "claim.acquire" || operation === "claim.renew")) return refuse("conflict", 409, "project_archived");
  const clear = () => {
    registration.claim = "none";
    delete registration.claimWorktreePath;
    delete registration.ownClaim;
    delete registration.forceReleaseClaimId;
    delete registration.claimHolder;
  };
  switch (operation) {
    case "claim.acquire": {
      if (registration.claim !== "none") return refuse("conflict", 409, registration.claim === "own" ? "claim_held" : "claim_held_by_another_session");
      const claimId = fixtureClaimId(++clock.claims);
      registration.claim = "own";
      registration.claimWorktreePath = input.worktreePath!;
      registration.ownClaim = { claimId, worktreePath: input.worktreePath!, expiresAt: CLAIM_EXPIRES_AT };
      registration.claimHolder = { kind: "human", accountId: null };
      return { status: 200, json: { registrationId: input.registrationId, claimId, worktreePath: input.worktreePath, expiresAt: CLAIM_EXPIRES_AT } };
    }
    case "claim.renew": {
      const held = registration.ownClaim;
      if (registration.claim !== "own" || held === undefined || held.claimId !== input.claimId) return refuse("conflict", 409, "resource_not_found");
      registration.ownClaim = { ...held, expiresAt: RENEWED_AT };
      return { status: 200, json: { registrationId: input.registrationId, ...registration.ownClaim } };
    }
    case "claim.release": case "claim.force_release": {
      const own = operation === "claim.release";
      const claimId = own ? registration.ownClaim?.claimId : registration.forceReleaseClaimId;
      if (registration.claim !== (own ? "own" : "other") || claimId !== input.claimId) return refuse("conflict", 409, "resource_not_found");
      clear();
      return { status: 200, json: { registrationId: input.registrationId, claimId: input.claimId, released: true } };
    }
    default: {
      if (operation === "runtime.force_stop") {
        // A human's force stop ends another session's server and leaves its claim held.
        if (registration.phase !== "running") return refuse("conflict", 409, "no_managed_server");
      } else {
        if (registration.claim === "other") return refuse("conflict", 409, "claim_held_by_another_session");
        if (registration.claim === "own" && input.worktreePath !== undefined && registration.claimWorktreePath !== input.worktreePath) {
          // A switch moves the claim's pin to the destination; any other action must stay on the pinned worktree.
          if (operation !== "runtime.switch" || registration.ownClaim === undefined) return refuse("conflict", 409, "claim_worktree_mismatch");
          registration.claimWorktreePath = input.worktreePath;
          registration.ownClaim = { ...registration.ownClaim, worktreePath: input.worktreePath };
        }
      }
      if ((operation === "runtime.stop" || operation === "runtime.restart") && registration.phase !== "running") return refuse("conflict", 409, "no_managed_server");
      if (operation === "runtime.stop" || operation === "runtime.force_stop") {
        registration.phase = "stopped";
        registration.startedAt = null;
      } else {
        registration.phase = "running";
        registration.worktreePath = input.worktreePath ?? registration.worktreePath;
        registration.startedAt = "2030-01-01T00:00:00.000Z";
      }
      return { status: 200, json: {
        registrationId: input.registrationId, action: operation.slice("runtime.".length), outcome: "completed", error: null,
        runtime: { phase: registration.phase, worktreePath: registration.phase === "running" ? registration.worktreePath : null, startedAt: registration.startedAt },
        occupiesCapacity: registration.phase === "running", capacity: { enabled: false, limit: null, used: 0, available: null },
      } };
    }
  }
}

// Configuration, profiles and presets (D3-6) ------------------------------------------------------

/** One stored development profile: each declared name with its literal, `null` when declared but unset. */
export interface FixtureEnvironmentProfile { name: string; environment: Record<string, string | null> }
/** One stored test environment profile. */
export interface FixtureTestProfile extends FixtureEnvironmentProfile {
  nodeEnv: "development" | "production" | "test" | null;
  requiredVariables: string[];
  policy: { mode: "clean"; serverProfile: null } | { mode: "inherit-server-profile"; serverProfile: string };
}
/** A preset as discovery finds it in one worktree. */
export interface FixturePreset { id: string; timeoutMs: number; enqueueable: boolean }

/** One registration's stored configuration, literals included, as the controller keeps it. */
export interface FixtureConfiguration {
  revision: number;
  launchPreset: ConfigurationResult<"config.read">["launchPreset"];
  executable: string;
  args: string[];
  tlsMode: "off" | "generated" | "custom";
  tlsKeyPath: string | null;
  tlsCertPath: string | null;
  tlsCaPath: string | null;
  selectedEnvironmentProfile: string;
  environmentProfiles: FixtureEnvironmentProfile[];
  testEnvironmentProfiles: FixtureTestProfile[];
  testPresetProfiles: Record<string, string>;
  testPresetTimeouts: Record<string, number>;
  /** The presets discovery finds, by worktree path; a discovered worktree without an entry has none. */
  presets: Record<string, FixturePreset[]>;
}

/** A Node registration at revision 1 with an empty `default` profile, HTTP, no test profile and no preset. */
export function fixtureConfiguration(extra: Partial<FixtureConfiguration> = {}): FixtureConfiguration {
  return {
    revision: 1, launchPreset: "node", executable: "pnpm", args: ["dev"],
    tlsMode: "off", tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null,
    selectedEnvironmentProfile: "default", environmentProfiles: [{ name: "default", environment: {} }],
    testEnvironmentProfiles: [], testPresetProfiles: {}, testPresetTimeouts: {}, presets: {},
    ...extra,
  };
}

export const isConfigurationMutation = (operation: string): operation is ConfigurationMutationId =>
  (configurationMutationIds as readonly string[]).includes(operation);

/** The permission each operation requires on the registration's project (operator guide: configure a registration). */
const CONFIGURATION_PERMISSIONS: Readonly<Record<ConfigurationOperationId, ProjectPermission>> = Object.freeze({
  "config.read": "config:read", "profile.list": "config:read", "test_profile.list": "config:read",
  "config.tls_set": "config:write", "config.environment_structure_set": "config:write",
  "profile.structure_save": "config:write", "profile.delete": "config:write",
  "test_profile.structure_save": "config:write", "test_profile.delete": "config:write",
  "test_preset.assign_profile": "config:write", "preset.timeout_set": "config:write",
  "config.environment_values_read": "secrets:read", "profile.values_read": "secrets:read", "test_profile.values_read": "secrets:read",
  "config.environment_values_set": "secrets:write", "profile.values_set": "secrets:write", "test_profile.values_set": "secrets:write",
  "profile.select": "profiles:select",
  "test_preset.list": "tests:read",
});

/** The stored configuration of a registration, created on first use. */
export const configurationOf = (registration: FixtureRegistration): FixtureConfiguration => (registration.configuration ??= fixtureConfiguration());

const declaredNames = (profile: FixtureEnvironmentProfile) => Object.keys(profile.environment);
/** Only strings are literals: a declared but unset variable is not released. */
const literalsOf = (profile: FixtureEnvironmentProfile): Record<string, string> =>
  Object.fromEntries(Object.entries(profile.environment).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
/** A structure save keeps the literal of every retained name; a new name starts unset. */
const reshape = (previous: FixtureEnvironmentProfile | undefined, names: readonly string[]): Record<string, string | null> =>
  Object.fromEntries(names.map(name => [name, previous && Object.prototype.hasOwnProperty.call(previous.environment, name) ? previous.environment[name]! : null]));
const serverActive = (phase: string) => phase === "running" || phase === "starting" || phase === "stopping";

/** The writes that need a stopped server, as the controller decides them. */
function requiresStop(operation: ConfigurationOperationId, input: { name?: unknown }, configuration: FixtureConfiguration): boolean {
  switch (operation) {
    case "config.environment_structure_set": case "config.environment_values_set": case "config.tls_set": case "profile.select":
      return true;
    case "profile.structure_save": case "profile.values_set":
      return input.name === configuration.selectedEnvironmentProfile;
    default:
      return false;
  }
}

/**
 * The store's decision on one parsed configuration operation of the signed-in account: visibility, the permission,
 * then for a write another session's claim, the operation's target (a timeout's worktree and preset, TLS on a Node
 * launch), an archived project, a running server where a stopped one is needed, the expected revision and mapping
 * version, then the change. A read releases literals only from the three values reads.
 */
function decideConfiguration(projects: FixtureProject[], operation: ConfigurationOperationId, parsed: unknown): { status: number; json: unknown } {
  const write = isConfigurationMutation(operation);
  const refuse = (category: string, status: number, reason: string) => publicError(category, status, reason, "none", write ? "not_started" : null);
  const input = parsed as { registrationId: string; expectedMappingVersion?: number; expectedRevision?: number; name?: string | null } & Record<string, unknown>;
  let found: { project: FixtureProject; registration: FixtureRegistration } | null = null;
  for (const project of projects) {
    const registration = project.registrations.find(entry => entry.registrationId === input.registrationId);
    if (registration) found = { project, registration };
  }
  if (!found) return refuse("not_found", 404, "resource_not_found");
  const { project, registration } = found;
  if (!permissionsOf(project).includes(CONFIGURATION_PERMISSIONS[operation])) return refuse("forbidden", 403, "permission_denied");
  const configuration = configurationOf(registration);
  const registrationId = registration.registrationId;
  const development = (name: string) => configuration.environmentProfiles.find(profile => profile.name === name);
  const testing = (name: string) => configuration.testEnvironmentProfiles.find(profile => profile.name === name);
  const structure = (profile: FixtureEnvironmentProfile) => ({ name: profile.name, variableNames: declaredNames(profile) });
  const testStructure = (profile: FixtureTestProfile) => ({
    ...structure(profile), nodeEnv: profile.nodeEnv, requiredVariables: [...profile.requiredVariables], policy: { ...profile.policy },
  });
  const base = () => ({ registrationId, revision: configuration.revision });
  const missingProfile = () => refuse("not_found", 404, "profile_not_found");

  if (!write) {
    switch (operation) {
      case "config.read": {
        const json: ConfigurationResult<"config.read"> = {
          ...base(), launchPreset: configuration.launchPreset, executable: configuration.executable, args: [...configuration.args],
          tlsMode: configuration.tlsMode, tlsKeyPath: configuration.tlsKeyPath, tlsCertPath: configuration.tlsCertPath, tlsCaPath: configuration.tlsCaPath,
          variableNames: declaredNames(development(configuration.selectedEnvironmentProfile) ?? { name: "", environment: {} }),
          selectedEnvironmentProfile: configuration.selectedEnvironmentProfile,
          environmentProfiles: configuration.environmentProfiles.map(structure),
          testEnvironmentProfiles: configuration.testEnvironmentProfiles.map(testStructure),
          testPresetProfiles: { ...configuration.testPresetProfiles }, testPresetTimeouts: { ...configuration.testPresetTimeouts }, vaultEntries: [],
        };
        return { status: 200, json };
      }
      case "profile.list":
        return { status: 200, json: { ...base(), selectedEnvironmentProfile: configuration.selectedEnvironmentProfile, environmentProfiles: configuration.environmentProfiles.map(structure) } };
      case "test_profile.list":
        return { status: 200, json: { ...base(), testEnvironmentProfiles: configuration.testEnvironmentProfiles.map(testStructure), testPresetProfiles: { ...configuration.testPresetProfiles } } };
      case "config.environment_values_read": {
        const selected = development(configuration.selectedEnvironmentProfile);
        return { status: 200, json: { ...base(), values: selected ? literalsOf(selected) : {} } };
      }
      case "profile.values_read": case "test_profile.values_read": {
        const name = input.name as string;
        const profile = operation === "profile.values_read" ? development(name) : testing(name);
        return profile ? { status: 200, json: { ...base(), name, values: literalsOf(profile) } } : missingProfile();
      }
      case "test_preset.list": {
        const trees = [...(registration.discovered?.worktrees ?? [])].sort((left, right) => (left.path < right.path ? -1 : 1)).slice(0, 64);
        const json: ConfigurationResult<"test_preset.list"> = {
          registrationId, worktrees: trees.map(tree => ({ worktreePath: tree.path, presets: (configuration.presets[tree.path] ?? []).map(preset => ({
            ...preset, enqueueable: preset.enqueueable && registration.claim === "none" && project.status !== "archived" && permissionsOf(project).includes("tests:run"),
          })) })),
        };
        return { status: 200, json };
      }
    }
    return refuse("not_found", 404, "operation_not_found");
  }

  if (registration.claim === "other") return refuse("claim_held", 409, "claim_held_by_another_session");
  if (operation === "preset.timeout_set") {
    const path = input.worktreePath as string;
    if (!(registration.discovered?.worktrees ?? []).some(tree => tree.path === path)) return refuse("conflict", 409, "worktree_unavailable");
    if (!(configuration.presets[path] ?? []).some(preset => preset.id === input.presetId)) return refuse("not_found", 404, "preset_not_found");
  }
  if (operation === "config.tls_set") {
    if (configuration.launchPreset === "none") return refuse("conflict", 409, "no_managed_server");
    if (configuration.launchPreset !== "node" && configuration.launchPreset !== "auto") return refuse("conflict", 409, "tls_unsupported");
  }
  if (project.status === "archived") return refuse("conflict", 409, "project_archived");
  if (operation === "preset.timeout_set" && registration.claim === "own" && registration.claimWorktreePath !== input.worktreePath) {
    return refuse("conflict", 409, "claim_worktree_mismatch");
  }
  if (requiresStop(operation, input, configuration) && serverActive(registration.phase)) return refuse("conflict", 409, "runtime_active");
  if (input.expectedRevision !== undefined && input.expectedRevision !== configuration.revision) return refuse("conflict", 409, "revision_conflict");
  if (input.expectedMappingVersion !== undefined && input.expectedMappingVersion !== registration.mappingVersion) return refuse("conflict", 409, "mapping_version_conflict");

  const advance = () => { configuration.revision += 1; };
  const receipt = () => ({ status: 200, json: base() });
  const named = (name: string) => ({ status: 200, json: { ...base(), name } });
  /**
   * A values patch over declared names only: omitted names keep their literal, null unsets one. The receipt names the
   * patched names only, sorted, as the controller's does.
   */
  const patch = (profile: FixtureEnvironmentProfile, values: Record<string, string | null>) => {
    if (Object.keys(values).some(key => !Object.prototype.hasOwnProperty.call(profile.environment, key))) return null;
    Object.assign(profile.environment, values);
    advance();
    return Object.keys(values).sort();
  };
  const upsert = <T extends FixtureEnvironmentProfile>(list: T[], next: T) => {
    const index = list.findIndex(profile => profile.name === next.name);
    if (index < 0) list.push(next); else list[index] = next;
  };

  switch (operation) {
    case "config.tls_set": {
      const tls = input as unknown as ConfigurationInput<"config.tls_set">;
      Object.assign(configuration, { tlsMode: tls.mode, tlsKeyPath: tls.keyPath, tlsCertPath: tls.certPath, tlsCaPath: tls.caPath });
      advance();
      return receipt();
    }
    case "config.environment_structure_set": case "profile.structure_save": {
      const name = operation === "profile.structure_save" ? input.name as string : configuration.selectedEnvironmentProfile;
      upsert(configuration.environmentProfiles, { name, environment: reshape(development(name), input.variableNames as string[]) });
      advance();
      return operation === "profile.structure_save" ? named(name) : receipt();
    }
    case "config.environment_values_set": case "profile.values_set": case "test_profile.values_set": {
      const name = operation === "config.environment_values_set" ? configuration.selectedEnvironmentProfile : input.name as string;
      const profile = operation === "test_profile.values_set" ? testing(name) : development(name);
      if (!profile) return missingProfile();
      const variableNames = patch(profile, input.values as Record<string, string | null>);
      if (variableNames === null) return refuse("invalid_request", 400, "unknown_variable");
      return { status: 200, json: { ...base(), name, variableNames } };
    }
    case "profile.select": {
      const name = input.name as string;
      if (!development(name)) return missingProfile();
      // Selecting the current profile keeps the revision.
      if (name !== configuration.selectedEnvironmentProfile) {
        configuration.selectedEnvironmentProfile = name;
        advance();
      }
      return named(name);
    }
    case "profile.delete": {
      const name = input.name as string;
      if (!development(name)) return missingProfile();
      if (name === "default" || name === configuration.selectedEnvironmentProfile) return refuse("conflict", 409, "protected_profile");
      if (configuration.testEnvironmentProfiles.some(profile => profile.policy.serverProfile === name)) return refuse("conflict", 409, "profile_in_use");
      configuration.environmentProfiles = configuration.environmentProfiles.filter(profile => profile.name !== name);
      advance();
      return named(name);
    }
    case "test_profile.structure_save": {
      const saved = input as unknown as ConfigurationInput<"test_profile.structure_save">;
      if (saved.serverProfile !== null && !development(saved.serverProfile)) return missingProfile();
      const policy = saved.serverProfile === null ? { mode: "clean" as const, serverProfile: null } : { mode: "inherit-server-profile" as const, serverProfile: saved.serverProfile };
      upsert(configuration.testEnvironmentProfiles, {
        name: saved.name, environment: reshape(testing(saved.name), saved.variableNames), nodeEnv: saved.nodeEnv, requiredVariables: [...saved.requiredVariables].sort(), policy,
      });
      advance();
      return named(saved.name);
    }
    case "test_profile.delete": {
      const name = input.name as string;
      if (!testing(name)) return missingProfile();
      if (Object.values(configuration.testPresetProfiles).includes(name)) return refuse("conflict", 409, "profile_in_use");
      configuration.testEnvironmentProfiles = configuration.testEnvironmentProfiles.filter(profile => profile.name !== name);
      advance();
      return named(name);
    }
    case "test_preset.assign_profile": {
      const presetId = input.presetId as string;
      if (input.name === null) delete configuration.testPresetProfiles[presetId];
      else if (!testing(input.name as string)) return missingProfile();
      else configuration.testPresetProfiles[presetId] = input.name as string;
      advance();
      return receipt();
    }
    case "preset.timeout_set": {
      const presetId = input.presetId as string;
      const timeoutMs = input.timeoutMs as number | null;
      // Repeating an unchanged timeout keeps the revision.
      if ((configuration.testPresetTimeouts[presetId] ?? null) === timeoutMs) return receipt();
      if (timeoutMs === null) delete configuration.testPresetTimeouts[presetId];
      else configuration.testPresetTimeouts[presetId] = timeoutMs;
      advance();
      return receipt();
    }
  }
  return refuse("not_found", 404, "operation_not_found");
}

// Project mutations (D3-3b) -----------------------------------------------------------------------

/** A released mutation refusal: before any effect unless another effect is named. */
export const mutationRefusal = (category: string, status: number, reason: string, retry = "none", effect: string | null = "not_started") =>
  publicError(category, status, reason, retry, effect);

/** The mapping version every registration of `projects` has reached, unstamped ones counting as 0. */
const highestMappingVersion = (projects: readonly FixtureProject[]) =>
  Math.max(0, ...projects.flatMap(project => project.registrations.map(registration => registration.mappingVersion ?? 0)));

const repositoryOf = (registration: FixtureRegistration) => registration.repositoryPath ?? `/fixture/${registration.registrationId}`;

/** What the six mutations change: the projects, the mapping clock and the IDs of new rows. */
interface MutationStore {
  projects: FixtureProject[];
  installationPermissions: readonly InstallationPermission[];
  /** The highest mapping version issued or seen stored at a decision; the next stamp is above it and every stored one. */
  clock: number;
  /** New project and registration IDs, in creation order. */
  created: number;
}

/**
 * The store's decision on one parsed mutation, as the controller makes it once the request was admitted:
 * visibility, then the permission, then the declared preconditions, then the change. A success changes `store`.
 */
function decideMutation(store: MutationStore, operation: ProjectMutationId, parsed: unknown): { status: number; json: unknown } {
  const forbidden = () => mutationRefusal("forbidden", 403, "permission_denied");
  const conflict = (reason: string) => mutationRefusal("conflict", 409, reason);
  const missing = () => mutationRefusal("not_found", 404, "resource_not_found");
  const projectOf = (id: string) => store.projects.find(project => project.projectId === id);
  const manages = (project: FixtureProject) => permissionsOf(project).includes("project:manage");
  const locate = (registrationId: string) => {
    for (const project of store.projects) {
      const registration = project.registrations.find(entry => entry.registrationId === registrationId);
      if (registration) return { project, registration };
    }
    return null;
  };
  // The clock sees every stored version before the decision changes anything, so the registration a move takes out of
  // its source (or a detach removes) still bounds the next stamp, as the controller's mapping clock does.
  store.clock = Math.max(store.clock, highestMappingVersion(store.projects));
  const stamp = () => (store.clock = Math.max(store.clock, highestMappingVersion(store.projects)) + 1);
  const all = () => store.projects.flatMap(project => project.registrations);
  /** The repository and port checks of a new registration, then its port: the first free one from 3000 when none is given. */
  const place = (fields: { repositoryPath: string; port?: number }): { port: number } | { status: number; json: unknown } => {
    if (fields.repositoryPath.startsWith("/missing/")) return mutationRefusal("invalid_request", 400, "repository_unavailable");
    if (all().some(registration => repositoryOf(registration) === fields.repositoryPath)) return conflict("repository_registered");
    const used = new Set(all().map(registration => registration.port));
    if (fields.port !== undefined) return used.has(fields.port) ? conflict("port_assigned") : { port: fields.port };
    for (let port = 3000; port <= 3999; port++) if (!used.has(port)) return { port };
    return conflict("no_available_port");
  };
  const newRegistration = (name: string, repositoryPath: string, port: number): FixtureRegistration =>
    fixtureRegistration(`created-registration-${++store.created}`, {
      name, port, mappingVersion: stamp(), repositoryPath, worktreePath: repositoryPath, selectedWorktreePath: repositoryPath,
      discovered: { discovery: "complete", worktrees: [fixtureWorktree(repositoryPath)], worktreesTruncated: false },
    });
  const registrationResult = (registration: FixtureRegistration, projectId: string) => ({
    registrationId: registration.registrationId, projectId, name: registration.name, port: registration.port, mappingVersion: registration.mappingVersion!,
  });
  /** A registration's settlement: a held claim, then a server that has not stopped. */
  const unsettled = (registration: FixtureRegistration) =>
    registration.claim !== "none" ? conflict("registration_claimed")
      : registration.phase === "stopped" || registration.phase === "failed" ? null : conflict("registration_busy");

  switch (operation) {
    case "project.create": {
      const input = parsed as ProjectMutationInput<"project.create">;
      if (!store.installationPermissions.includes("projects:create")) return forbidden();
      const placed = input.registration ? place(input.registration) : null;
      if (placed && !("port" in placed)) return placed;
      const projectId = `created-project-${++store.created}`;
      const registration = input.registration && placed && "port" in placed ? newRegistration(input.name, input.registration.repositoryPath, placed.port) : null;
      store.projects.push({ projectId, name: input.name, status: "active", revision: 1, registrations: registration ? [registration] : [], permissions: rolePermissions("maintainer") });
      const json: ProjectMutationResults["project.create"] = {
        project: { projectId, name: input.name, status: "active", revision: 1 },
        registration: registration ? registrationResult(registration, projectId) : null,
      };
      return { status: 200, json };
    }
    case "project.archive": case "project.restore": {
      const input = parsed as ProjectMutationInput<"project.archive">;
      const project = projectOf(input.projectId);
      if (!project) return missing();
      if (!manages(project)) return forbidden();
      const revision = project.revision ?? 1;
      if (revision !== input.expectedRevision) return conflict("revision_conflict");
      const archive = operation === "project.archive";
      if (archive && project.status === "archived") return conflict("project_already_archived");
      if (!archive && project.status === "active") return conflict("project_already_active");
      project.status = archive ? "archived" : "active";
      project.revision = revision + 1;
      return { status: 200, json: { project: { projectId: project.projectId, name: project.name, status: project.status, revision: project.revision } } };
    }
    case "registration.attach": {
      const input = parsed as ProjectMutationInput<"registration.attach">;
      const project = projectOf(input.projectId);
      if (!project) return missing();
      if (!manages(project)) return forbidden();
      if (project.status === "archived") return conflict("project_archived");
      const placed = place(input);
      if (!("port" in placed)) return placed;
      const registration = newRegistration(input.name, input.repositoryPath, placed.port);
      project.registrations.push(registration);
      return { status: 200, json: { registration: registrationResult(registration, project.projectId) } };
    }
    case "registration.detach": {
      const input = parsed as ProjectMutationInput<"registration.detach">;
      const found = locate(input.registrationId);
      if (!found) return missing();
      if (!manages(found.project)) return forbidden();
      if (found.registration.mappingVersion === null) return conflict("registration_unstamped");
      if (found.registration.mappingVersion !== input.expectedMappingVersion) return conflict("mapping_version_conflict");
      const refused = unsettled(found.registration);
      if (refused) return refused;
      // Only the machine registration goes: the project, its roles and Knowledge remain.
      found.project.registrations = found.project.registrations.filter(entry => entry !== found.registration);
      return { status: 200, json: { registrationId: input.registrationId, projectId: found.project.projectId, detached: true } };
    }
    case "registration.move": {
      const input = parsed as ProjectMutationInput<"registration.move">;
      const found = locate(input.registrationId);
      const destination = projectOf(input.destinationProjectId);
      if (!found || !destination) return missing();
      // `project:manage` on both the source and the destination.
      if (!manages(found.project) || !manages(destination)) return forbidden();
      if (found.registration.mappingVersion === null) return conflict("registration_unstamped");
      if (found.registration.mappingVersion !== input.expectedMappingVersion) return conflict("mapping_version_conflict");
      if (found.project === destination) return mutationRefusal("invalid_request", 400, "same_project");
      if (destination.status === "archived") return conflict("project_archived");
      const refused = unsettled(found.registration);
      if (refused) return refused;
      found.project.registrations = found.project.registrations.filter(entry => entry !== found.registration);
      const moved: FixtureRegistration = { ...found.registration, mappingVersion: stamp() };
      destination.registrations.push(moved);
      return { status: 200, json: { registration: registrationResult(moved, destination.projectId) } };
    }
  }
  return mutationRefusal("not_found", 404, "operation_not_found", "none", null);
}

/** The capacity limits a fixture policy reports unless a test names others; within the controller's supported ceilings. */
export const FIXTURE_ATTACHMENT_LIMITS: Readonly<KnowledgeAttachmentLimits> = Object.freeze({ fileBytes: 1_048_576, projectBytes: 4_194_304, projectFiles: 50 });

/** One stored attachment: its released record and the bytes a download returns. */
export interface FixtureAttachment { attachment: KnowledgeAttachment; bytes: Buffer }

/**
 * A stored attachment of the record `target`: its size and SHA-256 are those of `content` (UTF-8 for a string), so a
 * client that checks the digest accepts its download. A relative path belongs on a memory's file and ends in its name.
 */
export function fixtureAttachment(
  target: Pick<KnowledgeAttachment, "projectId" | "recordKind" | "recordId">,
  file: { id: string; filename: string; mediaType: string; content: string | Uint8Array; relativePath?: string },
): FixtureAttachment {
  const bytes = typeof file.content === "string" ? Buffer.from(file.content, "utf8") : Buffer.from(file.content);
  return {
    bytes,
    attachment: {
      id: file.id, projectId: target.projectId, recordKind: target.recordKind, recordId: target.recordId, filename: file.filename,
      ...(file.relativePath === undefined ? {} : { relativePath: file.relativePath }), mediaType: file.mediaType, size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"), createdBy: "acct-1", createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

/**
 * The project's policy as the controller derives it from the stored `files`: logical usage of every record in the
 * project, the remaining room and the exceeded constraints in the controller's order (project bytes, project
 * records, then a stored file over the single-file limit).
 */
export function fixtureAttachmentPolicy(projectId: string, files: readonly FixtureAttachment[], limits: KnowledgeAttachmentLimits = FIXTURE_ATTACHMENT_LIMITS): KnowledgeAttachmentPolicy {
  const sizes = files.filter(file => file.attachment.projectId === projectId).map(file => file.attachment.size);
  const used = { bytes: sizes.reduce((sum, size) => sum + size, 0), files: sizes.length };
  const largestFileBytes = sizes.length ? Math.max(...sizes) : 0;
  const exceeded: KnowledgeLimitViolation[] = [];
  if (used.bytes > limits.projectBytes) exceeded.push({ constraint: "projectBytes", unit: "bytes", used: used.bytes, limit: limits.projectBytes, incoming: 0, remaining: 0 });
  if (used.files > limits.projectFiles) exceeded.push({ constraint: "projectFiles", unit: "records", used: used.files, limit: limits.projectFiles, incoming: 0, remaining: 0 });
  if (largestFileBytes > limits.fileBytes) exceeded.push({ constraint: "fileBytes", unit: "bytes", used: largestFileBytes, limit: limits.fileBytes, incoming: 0, remaining: 0 });
  return {
    projectId, limits: { ...limits }, used, largestFileBytes,
    remaining: { bytes: Math.max(0, limits.projectBytes - used.bytes), files: Math.max(0, limits.projectFiles - used.files) },
    exceeded, accounting: "logical_attachment_records", physicalDiskUsage: null,
  };
}

/** The download answer of one stored attachment, exactly as the controller releases it. */
export const attachmentDownload = (file: FixtureAttachment) =>
  ({ attachment: { ...file.attachment }, dataBase64: file.bytes.toString("base64"), disposition: "attachment" as const });

/**
 * The controller's answer to an attachment operation over the stored `files`, or null for any other operation. A
 * listing pages the requested record's files (25 by default), a further page only after a full one; a download names
 * a file of the requested project or is `not_found`, as is a file of another project; the policy is
 * `fixtureAttachmentPolicy`. The account views send no manifest check or upload, which are refused before any effect.
 */
export function answerAttachmentRead(files: readonly FixtureAttachment[], call: KnowledgeCall, limits: KnowledgeAttachmentLimits = FIXTURE_ATTACHMENT_LIMITS): KnowledgeAnswer | null {
  const { operation, input } = call;
  switch (operation) {
    case "attachments": {
      const limit = typeof input.limit === "number" ? input.limit : 25;
      const offset = typeof input.offset === "number" ? input.offset : 0;
      const rows = files.filter(({ attachment }) => attachment.projectId === input.projectId && attachment.recordKind === input.recordKind && attachment.recordId === input.recordId);
      return { json: { items: rows.slice(offset, offset + limit).map(file => ({ ...file.attachment })), nextOffset: offset + limit < rows.length ? offset + limit : null } };
    }
    case "attachment_policy":
      return { json: fixtureAttachmentPolicy(String(input.projectId), files, limits) };
    case "attachment": {
      const file = files.find(({ attachment }) => attachment.projectId === input.projectId && attachment.id === input.attachmentId);
      return file ? { json: attachmentDownload(file) } : publicError("not_found", 404, "resource_not_found", "none", null);
    }
    case "check_attachment_batch":
      return publicError("invalid_request", 400, "invalid_input", "none", null);
    case "create_attachment":
      return publicError("invalid_request", 400, "invalid_input", "none", "not_started");
    default:
      return null;
  }
}

/** Empty pages for every read, no stored attachment; a write is refused before any effect. */
function defaultKnowledge(call: KnowledgeCall): KnowledgeAnswer {
  const attachment = answerAttachmentRead([], call);
  if (attachment) return attachment;
  if (isKnowledgeWrite(call.operation)) return publicError("invalid_request", 400, "invalid_input", "none", "not_started");
  return { json: { items: [], nextOffset: null, total: 0, counts: { active: 0, now: 0, next: 0, blocked: 0, done: 0, all: 0 } } };
}

/** The permissions of each test-run operation the account page sends, beside `project:read`. */
const testRunPermissions = (operation: TestRunOperationId): readonly ProjectPermission[] =>
  operation === "test_run.logs" ? ["tests:read", "logs:read"] : operation === "test_run.admin_stop" ? ["runtime:administer"]
    : isTestRunMutation(operation) ? ["tests:run"] : ["tests:read"];

/** Decides one admitted test-run operation: visibility and permission on the run's project, then the shared store. */
function decideAccountTestRun(fixture: Pick<AccountFixture, "projects" | "installationPermissions" | "testQueue">, call: TestRunCall,
  input: Parameters<typeof decideTestRun>[1], clock: { runs: number }): ReturnType<typeof decideTestRun> {
  const { projects } = fixture;
  const effect = isTestRunMutation(call.operation) ? "not_started" : null;
  const registrations = projects.flatMap(project => project.registrations.map(registration => ({ project, registration })));
  const { registrationId, runId, leftRunId, rightRunId } = call.body;
  const holding = (id: unknown) => registrations.find(({ registration }) => registration.testRuns?.some(run => run.runId === id));
  // A comparison addresses two runs, each decided on its own project; every other operation one registration or run.
  // The queue belongs to no project: any readable project shows it, and only the installation's settings change it.
  const ofQueue = call.operation === "test_queue.read" || call.operation === "test_queue.set";
  if (ofQueue && !(call.operation === "test_queue.set" ? fixture.installationPermissions.includes("settings:write")
    : projects.some(project => permissionsOf(project).includes("project:read")))) return publicError("forbidden", 403, "permission_denied", "none", effect);
  const targets = ofQueue ? [] : call.operation === "test_run.compare" ? [holding(leftRunId), holding(rightRunId)]
    : [registrations.find(({ registration }) => registration.registrationId === registrationId) ?? holding(runId)];
  if (targets.some(target => target === undefined)) return publicError("not_found", 404, "resource_not_found", "none", effect);
  for (const target of targets) {
    const held = permissionsOf(target!.project);
    if (!testRunPermissions(call.operation).every(permission => held.includes(permission))) return publicError("forbidden", 403, "permission_denied", "none", effect);
  }
  return decideTestRun(call.operation, input, {
    snapshots: registrations.map(({ registration }) => {
      const { presets } = configurationOf(registration);
      return {
        project: { id: registration.registrationId }, testRuns: (registration.testRuns ??= []),
        testPresets: Object.entries(presets).map(([worktreePath, found]) => ({ worktreePath, presets: found })),
        worktrees: Object.keys(presets).map(path => ({ path, head: "abcdef123456", dirty: false })),
      };
    }),
    queue: fixture.testQueue,
    claim: id => {
      const found = registrations.find(({ registration }) => registration.registrationId === id)?.registration;
      if (found?.ownClaim) return { relation: "own", claimId: found.ownClaim.claimId, worktreePath: found.ownClaim.worktreePath };
      return found?.claim === "other" ? { relation: "other", claimId: "", worktreePath: "" } : undefined;
    },
    unlisted: new Set(), coordination: call.coordination, idempotencyKey: call.idempotencyKey, clock,
  });
}

/** The projects and the installation as the shared system store decides over them. */
function systemStoreOf(fixture: AccountFixture): SystemStore {
  return {
    capacity: fixture.serverCapacity, installationPermissions: new Set(fixture.installationPermissions),
    registrations: fixture.projects.flatMap(project => project.registrations.map((registration): SystemRegistration => {
      const state = (registration.system ??= { storage: [], logs: [], godotWeb: null });
      const active = ["starting", "running", "stopping"].includes(registration.phase);
      const selected = registration.selectedWorktreePath ?? repositoryOf(registration);
      return {
        registrationId: registration.registrationId, permissions: new Set(permissionsOf(project)), mappingVersion: registration.mappingVersion,
        archived: project.status === "archived", phase: registration.phase, runtimeWorktreePath: active ? registration.worktreePath : null,
        selectedWorktreePath: selected, worktreePaths: [selected, ...(registration.discovered?.worktrees ?? []).map(({ path }) => path)],
        claim: registration.claim === "none" ? null
          : { relation: registration.claim, worktreePath: registration.ownClaim?.worktreePath ?? registration.claimWorktreePath ?? null },
        logs: state.logs, configured: state.godotWeb !== null, config: state.godotWeb, configure(config) { state.godotWeb = config; }, state,
      };
    })),
  };
}

/** Each simulated cookie session object is one credential identity for coordination, across tabs. */
const cookieSessions = new WeakMap<object, string>();

/** The operations the project store answers; everything else under `/api/operations/` is account administration. */
/** The workers' view of the fixture: who may register them, and which agent account executes where. */
const workerStoreOf = (fixture: AccountFixture): WorkerStore => ({
  mode: "account", manages: fixture.installationPermissions.includes("workers:manage"), freshLogin: fixture.freshLogin.state === "satisfied",
  status: projectId => fixture.projects.find(project => project.projectId === projectId)?.status ?? null,
  executes(accountId) {
    const account = fixture.accountOperations.accounts.get(accountId);
    return account?.kind === "agent" && account.status === "active" ? account.roles.projects.filter(({ roles }) => (roles as readonly string[]).includes("executor")).map(({ projectId }) => projectId) : null;
  },
});

const requestStoreOf = (fixture: AccountFixture): RequestStore => ({
  principal: fixture.session?.principal.id ?? "", manages: fixture.installationPermissions.includes("workers:manage"),
  runs(projectId) {
    const project = fixture.projects.find(entry => entry.projectId === projectId);
    return project ? permissionsOf(project).includes("tests:run") : null;
  },
  worker: workerId => fixture.workers.stored.find(worker => worker.workerId === workerId) ?? null,
});

const PROJECT_READS = new Set(["session.describe", "project.list", "project.status", "project.worktrees"]);

/** Loads the real static export into Chromium against the closed account API fixture. */
export async function mountAccount(page: Page, options: AccountFixtureOptions = {}): Promise<AccountFixture> {
  const origin = "http://localhost";
  const webRoot = resolve("out");
  if (!existsSync(resolve(webRoot, "index.html"))) throw new Error("Run pnpm build before pnpm test:ui.");
  const email = options.email ?? "user@example.com";
  const password = options.password ?? "fixture-password";
  const held: Array<{ path: string; route: Route }> = [];
  const fixture: AccountFixture = {
    requests: [],
    errors: [],
    session: null,
    signOutFailures: options.signOutFailures ?? 0,
    authStatusFails: options.authStatusFails ?? false,
    getSessionFailures: options.getSessionFailures ?? 0,
    getSessionAnswer: options.getSessionAnswer ?? null,
    signOutAnswer: null,
    holds: new Set(),
    accountOperations: options.accountOperations ?? accountOperationsFixture(),
    coordination: options.coordination ?? createCoordination(),
    projects: options.projects ?? defaultProjects(),
    projectCalls: [],
    projectReadOverride: null,
    freshLogin: options.freshLogin ?? STALE_LOGIN,
    knowledgeCalls: [],
    installationPermissions: [...(options.installationPermissions ?? (options.accountOperations && options.accountOperations.mode !== "denied" ? ADMIN_INSTALLATION_PERMISSIONS : []))],
    mutationCalls: [],
    mutationOverride: null,
    committedMutations: new Map(),
    lifecycleCalls: [],
    lifecycleOverride: null,
    configurationCalls: [],
    configurationOverride: null,
    committedTestRuns: new Map(),
    testRunCalls: [],
    testRunOverride: null,
    system: createSystem(),
    vault: { ...createVault(), actor: { kind: "account", accountId: "acct-1" } },
    userBackups: createUserBackups(),
    backups: createBackups(),
    workers: createWorkers(),
    requestHistory: createRequests(),
    events: { calls: [], refusal: null },
    serverCapacity: { enabled: false, limit: 2, used: 0, available: null, holders: [] },
    testQueue: { limit: 1, running: 0, queued: 0 },
    metricsCalls: [],
    async releaseHeld(path, answer) {
      const matching = held.filter(entry => path === undefined || entry.path === path);
      for (const entry of matching) held.splice(held.indexOf(entry), 1);
      // A request the page already abandoned (reload, abort) cannot be answered; that is expected.
      await Promise.all(matching.map(({ route }) => (answer ? route.fulfill({ status: answer.status, json: answer.json }) : route.abort()).catch(() => undefined)));
    },
    establish() {
      fixture.session = {
        principal: { id: "acct-1", kind: "human" },
        expiresAt: "2030-01-01T00:00:00.000Z",
        authentication: options.totpCode ? { method: "password_totp", factors: 2 } : { method: "password", factors: 1 },
      };
    },
  };
  if (options.preAuthenticated) fixture.establish();
  if (options.session) fixture.session = options.session;
  let totpPending = false;
  const mutationStore: Omit<MutationStore, "projects" | "installationPermissions"> = { clock: 0, created: 0 };
  const lifecycleClock = { claims: 100 };
  const testRunClock = { runs: 100 };
  /** Committed mutations by key: the operation, the body as sent and the retained answer, a snapshot. */
  const retainedMutations = new Map<string, { operation: ProjectMutationId; body: string; answer: { status: number; json: unknown } }>();
  /** Committed enqueues and cancellations by key, as `retainedMutations`. */
  const retainedTestRuns = new Map<string, { operation: TestRunOperationId; body: string; answer: { status: number; json: unknown } }>();
  /** Committed configuration writes by key, as `retainedMutations`. */
  const retainedConfiguration = new Map<string, { operation: ConfigurationMutationId; body: string; answer: { status: number; json: unknown } }>();
  /** Committed system writes by key, as `retainedMutations`. */
  const retainedSystem: RetainedAnswers = new Map();
  const cookieCredential = (): CoordinationCredential => {
    const session = fixture.session;
    if (!session) return { refusal: publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null) };
    if (!cookieSessions.has(session)) cookieSessions.set(session, `cookie:${session.principal.id}:${randomUUID()}`);
    return { identity: cookieSessions.get(session)! };
  };
  page.on("pageerror", error => fixture.errors.push(error.message));
  await installEventStreams(page);

  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      const request = route.request();
      const body = request.method() === "POST" ? request.postDataJSON() : null;
      const operation = url.pathname.startsWith("/api/operations/") ? url.pathname.slice("/api/operations/".length) : null;
      const headers = request.headers();
      if (operation !== null && isEventSubscription(operation)) {
        const call = {
          method: request.method(), body, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null,
          cookie: headers.cookie ?? null, coordination: headers["coordination-session"] ?? null,
        };
        if (call.authorization !== null || call.productToken !== null) fixture.errors.push("Event subscription with a credential beside the cookie");
        const credential = cookieCredential();
        const answer = answerSubscription(fixture.events, call, "refusal" in credential ? credential.refusal : null, fixture.errors);
        return route.fulfill({ status: answer.status, json: answer.json }).catch(() => undefined);
      }
      fixture.requests.push({ path: url.pathname, method: request.method(), body, authorization: headers.authorization ?? null });
      // A project read counts when it is sent, so a test can wait for one it holds.
      const projectCall: ProjectReadCall | null = operation !== null && PROJECT_READS.has(operation)
        ? { operation, body: body ?? {}, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null }
        : null;
      if (projectCall) fixture.projectCalls.push(projectCall);
      const knowledgeCall: KnowledgeCall | null = operation !== null && operation.startsWith("knowledge.") ? {
        operation: operation.slice("knowledge.".length), input: isPlainObject(body) ? body : {}, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (knowledgeCall) fixture.knowledgeCalls.push(knowledgeCall);
      const mutationCall: ProjectMutationCall | null = operation !== null && isProjectMutation(operation) ? {
        operation, body: isPlainObject(body) ? body : {}, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (mutationCall) fixture.mutationCalls.push(mutationCall);
      const lifecycleCall: LifecycleCall | null = operation !== null && (isClaimOperation(operation) || isRuntimeMutation(operation)) ? {
        operation, body: isPlainObject(body) ? body : {}, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (lifecycleCall) fixture.lifecycleCalls.push(lifecycleCall);
      const configurationCall: ConfigurationCall | null = operation !== null && isConfigurationOperationId(operation) ? {
        operation, body: isPlainObject(body) ? body : {}, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (configurationCall) fixture.configurationCalls.push(configurationCall);
      const testRunCall: TestRunCall | null = operation !== null && isTestRunOperation(operation) ? {
        operation, body: isPlainObject(body) ? body : {}, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (testRunCall) fixture.testRunCalls.push(testRunCall);
      const systemCall: SystemCall | null = operation !== null && isSystemOperation(operation) ? {
        operation, body, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (systemCall) fixture.system.calls.push(systemCall);
      const vaultCall: VaultCall | null = operation !== null && isVaultOperation(operation) ? {
        operation, body, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (vaultCall) fixture.vault.calls.push(vaultCall);
      const userBackupCall: UserBackupCall | null = operation !== null && isUserBackupOperation(operation) ? {
        operation, body, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (userBackupCall) fixture.userBackups.calls.push(userBackupCall);
      const backupCall: BackupCall | null = operation !== null && isBackupOperation(operation) ? {
        operation, body, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (backupCall) fixture.backups.calls.push(backupCall);
      const workerCall: WorkerCall | null = operation !== null && isWorkerRegistration(operation) ? {
        body, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (workerCall) fixture.workers.calls.push(workerCall);
      const requestCall: RequestCall | null = operation !== null && isRequestOperation(operation) ? {
        operation, body, idempotencyKey: headers["idempotency-key"] ?? null,
        authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, coordination: headers["coordination-session"] ?? null,
      } : null;
      if (requestCall) fixture.requestHistory.calls.push(requestCall);
      if (fixture.holds.has(url.pathname)) { held.push({ path: url.pathname, route }); return; }
      const fail = (status: number, code: string) => route.fulfill({ status, json: { code, error: `Fixture ${code}` } });
      const requireSession = () => {
        if (fixture.session) return false;
        void fail(401, "invalid_credential");
        return true;
      };
      switch (url.pathname) {
        case "/api/auth/status":
          if (fixture.authStatusFails) return fail(503, "service_unavailable");
          if (options.authStatusAnswer === "network") return route.abort("connectionreset");
          if (options.authStatusAnswer) return route.fulfill({ status: options.authStatusAnswer.status ?? 200, json: options.authStatusAnswer.json });
          return route.fulfill({ json: { mode: options.loginAvailable === false ? "open" : "better-auth", loginAvailable: options.loginAvailable !== false } });
        case "/api/auth/get-session":
          if (fixture.getSessionFailures > 0) { fixture.getSessionFailures -= 1; return fail(503, "service_unavailable"); }
          if (fixture.getSessionAnswer) return fulfillRaw(route, fixture.getSessionAnswer);
          return route.fulfill({ json: fixture.session ? { authenticated: true, ...fixture.session } : { authenticated: false } });
        case "/api/auth/sign-in/email": {
          if (body?.email !== email || body?.password !== password) return fail(401, "invalid_credential");
          if (options.totpCode) { totpPending = true; return route.fulfill({ json: { authenticated: false, outcome: "challenge", method: "totp" } }); }
          fixture.establish();
          return route.fulfill({ json: { authenticated: true } });
        }
        case "/api/auth/two-factor/verify-totp": {
          if (body?.code !== options.totpCode) return fail(401, "authentication_failed");
          if (totpPending) { totpPending = false; fixture.establish(); return route.fulfill({ json: { authenticated: true } }); }
          // Enrollment confirmation selects the method and ends every session.
          fixture.session = null;
          return route.fulfill({ json: { outcome: "enrolled", authorizing: false } });
        }
        case "/api/auth/two-factor/enable":
          if (requireSession()) return;
          if (body?.password !== password) return fail(401, "invalid_credential");
          return route.fulfill({ json: { outcome: "enrollment", totpURI: "otpauth://totp/Worktree%20Control:user?secret=FIXTURESECRET&issuer=Worktree%20Control", authorizing: false } });
        case "/api/auth/change-password":
          if (requireSession()) return;
          if (body?.currentPassword !== password) return fail(401, "invalid_credential");
          return route.fulfill({ json: { changed: true } });
        case "/api/auth/sign-out":
          if (fixture.signOutAnswer) return fulfillRaw(route, fixture.signOutAnswer);
          if (fixture.signOutFailures > 0) {
            // The session stays alive server-side; only the client gave up early.
            fixture.signOutFailures -= 1;
            return fail(503, "service_unavailable");
          }
          fixture.session = null;
          return route.fulfill({ json: { authenticated: false } });
        case "/api/auth/passkey/generate-authenticate-options":
          if (!options.passkey) return fail(401, "authentication_failed");
          return route.fulfill({ json: { outcome: "options", options: { challenge: "Y2hhbGxlbmdl", rpId: "localhost", userVerification: "required" } } });
        case "/api/auth/passkey/verify-authentication":
          if (!options.passkey) return fail(401, "authentication_failed");
          fixture.session = { principal: { id: "acct-1", kind: "human" }, expiresAt: "2030-01-01T00:00:00.000Z", authentication: { method: "passkey_uv", factors: 2 } };
          return route.fulfill({ json: { authenticated: true } });
        case "/api/auth/passkey/generate-register-options":
          if (requireSession()) return;
          if (!options.passkey) return fail(401, "authentication_failed");
          return route.fulfill({ json: { outcome: "options", options: {
            rp: { id: "localhost", name: "Worktree Control" }, user: { id: "YWNjdC0x", name: email, displayName: "Fixture User" },
            challenge: "Y2hhbGxlbmdl", pubKeyCredParams: [{ type: "public-key", alg: -7 }], excludeCredentials: [],
            authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" }, attestation: "none",
          } } });
        case "/api/auth/passkey/verify-registration":
          if (requireSession()) return;
          if (!options.passkey) return fail(401, "authentication_failed");
          return route.fulfill({ json: { outcome: "staged", authorizing: false } });
        case "/api/auth/passkey/generate-confirm-options":
          if (requireSession()) return;
          if (!options.passkey) return fail(401, "authentication_failed");
          return route.fulfill({ json: { outcome: "options", options: { challenge: "Y2hhbGxlbmdl", rpId: "localhost", userVerification: "required" } } });
        case "/api/auth/passkey/verify-confirmation":
          if (!options.passkey) return fail(401, "authentication_failed");
          fixture.session = null;
          return route.fulfill({ json: { outcome: "enrolled", authorizing: false } });
        case "/api/runtime/configuration":
          // Retired in D3-6: configuration is the shared operations below.
          fixture.errors.push(`Retired configuration route used for ${String(body?.operation)}`);
          return fail(404, "invalid_request");
        case "/api/runtime/tests":
          // Retired: presets in D3-6 for `test_preset.list`, runs in D3-7 for the `test_run.*` operations.
          fixture.errors.push(`Retired test route used for ${String(body?.operation)}`);
          return fail(404, "invalid_request");
        case "/api/knowledge":
          // Retired in D3-3b with no alias: the listener refuses the path before any authentication or dispatch.
          fixture.errors.push(`Retired Knowledge route used for ${String(body?.operation)}`);
          return route.fulfill({ status: 404, json: UNKNOWN_API_PATH });
        default: {
          if (operation !== null && isCoordinationOperation(operation)) {
            // The cookie alone authenticates a lifecycle call, exactly as for a project read.
            if (headers.authorization !== undefined || headers["x-worktree-control-token"] !== undefined) {
              fixture.errors.push(`Coordination ${operation} carried a credential header`);
              return fixture.coordination.answer(route, operation, { refusal: publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null) });
            }
            return fixture.coordination.answer(route, operation, cookieCredential());
          }
          if (knowledgeCall) {
            const reply = (answer: KnowledgeAnswer) => route.fulfill({ status: answer.status ?? 200, json: answer.json, headers: { "Cache-Control": "no-store" } });
            const { operation: name } = knowledgeCall;
            if (!KNOWLEDGE_OPERATIONS.has(name)) {
              fixture.errors.push(`Unknown Knowledge operation ${name}`);
              return reply(publicError("not_found", 404, "operation_not_found", "none", null));
            }
            const write = isKnowledgeWrite(name);
            const effect = write ? "not_started" : null;
            // The cookie alone authenticates Knowledge, exactly as a project read.
            if (knowledgeCall.authorization !== null || knowledgeCall.productToken !== null) {
              fixture.errors.push(`Knowledge ${name} carried a credential header`);
              return reply(publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", effect));
            }
            const key = knowledgeCall.idempotencyKey;
            if (request.method() !== "POST" || !isPlainObject(body) || Object.prototype.hasOwnProperty.call(body, "idempotencyKey")
              || (write ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null)) {
              fixture.errors.push(`Knowledge ${name} request outside the contract`);
              return reply(publicError("invalid_request", 400, write ? "invalid_idempotency_key" : "invalid_input", "none", effect));
            }
            // An attachment input is checked by the shared contract, as the controller checks it, before any binding is admitted.
            if (isKnowledgeAttachmentName(name)) {
              try { parseKnowledgeAttachment(name, body); } catch {
                fixture.errors.push(`Knowledge ${name} input outside the attachment contract`);
                return reply(publicError("invalid_request", 400, "invalid_input", "none", effect));
              }
            }
            const refused = fixture.coordination.admit(request, operation!, cookieCredential());
            if (refused) return reply(refused);
            return reply((options.knowledge ?? defaultKnowledge)(knowledgeCall));
          }
          if (operation === "runtime.metrics") {
            const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } });
            fixture.metricsCalls.push(headers["coordination-session"] ?? null);
            if (headers.authorization !== undefined || headers["x-worktree-control-token"] !== undefined) {
              fixture.errors.push("Resource samples read with a credential header");
              return reply(publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null));
            }
            return reply(fixture.coordination.admit(request, operation, cookieCredential()) ?? answerMetrics(fixture.projects, body));
          }
          if (operation !== null) {
            if (projectCall) {
              const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } });
              // A session read carries the cookie only: any bearer or product token is a leak.
              if (projectCall.authorization !== null || projectCall.productToken !== null) {
                fixture.errors.push(`Project read ${operation} carried a credential header`);
                return reply(publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null));
              }
              const refused = fixture.coordination.admit(request, operation, cookieCredential());
              if (refused) return reply(refused);
              const answer = fixture.projectReadOverride?.(projectCall)
                ?? answerProjectRead(fixture.projects, fixture.session!.principal.id, operation, projectCall.body, fixture.freshLogin, fixture.installationPermissions, projectId => workersOf(fixture.workers, projectId, workerStoreOf(fixture)));
              return reply(answer ?? publicError("not_found", 404, "operation_not_found", "none", null));
            }
            if (lifecycleCall) {
              const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } });
              const { operation: name } = lifecycleCall;
              // The cookie alone authenticates it, exactly as a project mutation.
              if (lifecycleCall.authorization !== null || lifecycleCall.productToken !== null) {
                fixture.errors.push(`Operation ${name} carried a credential header`);
                return reply(mutationRefusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
              }
              const key = lifecycleCall.idempotencyKey;
              const keyless = name === "claim.renew";
              const input = (() => {
                try { return name.startsWith("claim.") ? parseClaimInput(name as ClaimOperationId, body) : parseRuntimeInput(name as RuntimeMutationId, body); } catch { return null; }
              })() as { registrationId: string; worktreePath?: string; claimId?: string } | null;
              // A claim operation other than a forced release acts for a coordination session: it is never sent unbound.
              const unbound = name.startsWith("claim.") && name !== "claim.force_release" && lifecycleCall.coordination === null;
              if (request.method() !== "POST" || input === null || (keyless ? key !== null : key === null || !IDEMPOTENCY_KEY.test(key)) || unbound) {
                fixture.errors.push(`Operation ${name} request outside the contract ${JSON.stringify(body).slice(0, 256)}`);
                return reply(mutationRefusal("invalid_request", 400, "invalid_input"));
              }
              const refused = fixture.coordination.admit(request, operation, cookieCredential());
              if (refused) return reply({ status: refused.status, json: { error: { ...(refused.json as { error: object }).error, effect: "not_started" } } });
              const overridden = fixture.lifecycleOverride?.(lifecycleCall) ?? null;
              if (overridden) return reply(overridden);
              return reply(decideLifecycle(fixture.projects, lifecycleClock, name, input));
            }
            if (configurationCall) {
              const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } });
              const { operation: name } = configurationCall;
              const write = isConfigurationMutation(name);
              const effect = write ? "not_started" : null;
              // The cookie alone authenticates it, exactly as a project read or mutation.
              if (configurationCall.authorization !== null || configurationCall.productToken !== null) {
                fixture.errors.push(`Configuration ${name} carried a credential header`);
                return reply(publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", effect));
              }
              const key = configurationCall.idempotencyKey;
              const input = (() => { try { return parseConfigurationInput(name, body); } catch { return null; } })();
              // A write acts for the tab's coordination session (its claim slot is checked against it): it is never sent unbound.
              if (request.method() !== "POST" || !isPlainObject(body) || Object.prototype.hasOwnProperty.call(body, "idempotencyKey") || input === null
                || (write ? key === null || !IDEMPOTENCY_KEY.test(key) || configurationCall.coordination === null : key !== null)) {
                fixture.errors.push(`Configuration ${name} request outside the contract ${JSON.stringify(body).slice(0, 256)}`);
                return reply(publicError("invalid_request", 400, write && key === null ? "idempotency_key_required" : "invalid_input", "none", effect));
              }
              const refused = fixture.coordination.admit(request, operation, cookieCredential());
              if (refused) return reply(write ? { status: refused.status, json: { error: { ...(refused.json as { error: object }).error, effect: "not_started" } } } : refused);
              const fingerprint = JSON.stringify(body);
              if (write) {
                const earlier = retainedConfiguration.get(key!);
                // The runner replays a completed request with the same key and input, and refuses another input.
                if (earlier) return reply(earlier.operation === name && earlier.body === fingerprint ? earlier.answer : mutationRefusal("conflict", 409, "idempotency_conflict"));
              }
              const overridden = fixture.configurationOverride?.(configurationCall) ?? null;
              if (overridden) return reply(overridden);
              const answer = decideConfiguration(fixture.projects, name, input);
              if (answer.status === 200) {
                // The fixture's own answer must be one the controller could release.
                try { decodeConfigurationResult(name, answer.json); } catch { fixture.errors.push(`Configuration ${name} answer outside the result contract`); }
                // A retained answer is a snapshot: later changes of the store never reach a replay.
                if (write) retainedConfiguration.set(key!, { operation: name as ConfigurationMutationId, body: fingerprint, answer: structuredClone(answer) });
              }
              return reply(answer);
            }
            if (testRunCall) {
              const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } });
              const { operation: name } = testRunCall;
              if (testRunCall.authorization !== null || testRunCall.productToken !== null) {
                fixture.errors.push(`Test operation ${name} carried a credential header`);
                return reply(publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", isTestRunMutation(name) ? "not_started" : null));
              }
              const admitted = admitTestRun(name, body, testRunCall.idempotencyKey, testRunCall.coordination);
              if ("refusal" in admitted) { fixture.errors.push(admitted.problem); return reply(admitted.refusal); }
              const refused = fixture.coordination.admit(request, operation, cookieCredential());
              if (refused) return reply(isTestRunMutation(name) ? { status: refused.status, json: { error: { ...(refused.json as { error: object }).error, effect: "not_started" } } } : refused);
              const keyed = isKeyedTestRunWrite(name);
              const key = testRunCall.idempotencyKey;
              const fingerprint = JSON.stringify(body);
              if (keyed) {
                const earlier = retainedTestRuns.get(key!);
                // The runner answers a completed request again for the same key and input, and refuses another input.
                if (earlier) return reply(earlier.operation === name && earlier.body === fingerprint ? earlier.answer : mutationRefusal("conflict", 409, "idempotency_conflict"));
              }
              const decide = () => {
                const { problem, ...answer } = decideAccountTestRun(fixture, testRunCall, admitted.input, testRunClock);
                if (problem) fixture.errors.push(problem);
                if (keyed && answer.status === 200) {
                  // A retained answer is a snapshot: later changes of the store never reach a replay.
                  retainedTestRuns.set(key!, { operation: name, body: fingerprint, answer: structuredClone(answer) });
                  fixture.committedTestRuns.set(key!, name);
                }
                return answer;
              };
              // An override may wait (a test's gate) before it decides; the page sees a pending request meanwhile.
              const outcome = (await fixture.testRunOverride?.(testRunCall)) ?? null;
              if (outcome === null) return reply(decide());
              if (outcome === "abort") return route.abort("connectionreset");
              if ("commit" in outcome) {
                const decided = decide();
                if (outcome.deliver === "abort") return route.abort("connectionreset");
                return reply(isTestRunMutation(name) ? outcome.deliver : decided);
              }
              return reply(outcome);
            }
            if (systemCall) {
              const leaked = systemCall.authorization !== null || systemCall.productToken !== null;
              if (leaked) fixture.errors.push(`System operation ${systemCall.operation} carried a credential header`);
              const refused = leaked ? publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null)
                : fixture.coordination.admit(request, operation, cookieCredential());
              const answer = await answerSystem(fixture.system, systemCall, refused, () => systemStoreOf(fixture), retainedSystem, fixture.errors);
              // A closed section gives up on its read before the answer arrives.
              return (answer === "abort" ? route.abort("connectionreset")
                : route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } })).catch(() => undefined);
            }
            if (userBackupCall) {
              const leaked = userBackupCall.authorization !== null || userBackupCall.productToken !== null;
              if (leaked) fixture.errors.push(`Export operation ${userBackupCall.operation} carried a credential header`);
              const refused = leaked ? publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null)
                : fixture.coordination.admit(request, operation, cookieCredential());
              const store = () => ({
                accountId: fixture.session?.principal.id ?? "", installationPermissions: new Set(fixture.installationPermissions),
                projects: fixture.projects.map(project => ({ projectId: project.projectId, permissions: new Set(permissionsOf(project)) })),
              });
              const answer = await answerUserBackups(fixture.userBackups, userBackupCall, refused, store, retainedSystem, fixture.errors);
              return (answer === "abort" ? route.abort("connectionreset")
                : route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } })).catch(() => undefined);
            }
            if (backupCall) {
              const leaked = backupCall.authorization !== null || backupCall.productToken !== null;
              if (leaked) fixture.errors.push(`Backup operation ${backupCall.operation} carried a credential header`);
              const refused = leaked ? publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null)
                : fixture.coordination.admit(request, operation, cookieCredential());
              const answer = await answerBackups(fixture.backups, backupCall, refused, () => new Set(fixture.installationPermissions), retainedSystem, fixture.errors);
              return (answer === "abort" ? route.abort("connectionreset")
                : route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } })).catch(() => undefined);
            }
            if (workerCall) {
              const leaked = workerCall.authorization !== null || workerCall.productToken !== null;
              if (leaked) fixture.errors.push("A worker registration carried a credential header");
              const refused = leaked ? publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null)
                : fixture.coordination.admit(request, operation, cookieCredential());
              const answer = await answerWorkers(fixture.workers, workerCall, refused, () => workerStoreOf(fixture), retainedSystem, fixture.errors);
              return (answer === "abort" ? route.abort("connectionreset")
                : route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } })).catch(() => undefined);
            }
            if (requestCall) {
              const leaked = requestCall.authorization !== null || requestCall.productToken !== null;
              if (leaked) fixture.errors.push(`Remote request ${requestCall.operation} carried a credential header`);
              const refused = leaked ? publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null)
                : fixture.coordination.admit(request, operation, cookieCredential());
              const answer = await answerRequests(fixture.requestHistory, requestCall, refused, () => requestStoreOf(fixture), retainedSystem, fixture.errors);
              return (answer === "abort" ? route.abort("connectionreset")
                : route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } })).catch(() => undefined);
            }
            if (vaultCall) {
              const leaked = vaultCall.authorization !== null || vaultCall.productToken !== null;
              if (leaked) fixture.errors.push(`Vault operation ${vaultCall.operation} carried a credential header`);
              const refused = leaked ? publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null)
                : fixture.coordination.admit(request, operation, cookieCredential());
              const answer = await answerVault(fixture.vault, vaultCall, refused, () => ({ ...systemStoreOf(fixture), freshLogin: fixture.freshLogin.state === "satisfied" }), retainedSystem, fixture.errors);
              return (answer === "abort" ? route.abort("connectionreset")
                : route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } })).catch(() => undefined);
            }
            if (mutationCall) {
              const reply = (answer: { status: number; json: unknown }) => route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } });
              const { operation: name } = mutationCall;
              // The cookie alone authenticates a mutation, exactly as a project read.
              if (mutationCall.authorization !== null || mutationCall.productToken !== null) {
                fixture.errors.push(`Project mutation ${name} carried a credential header`);
                return reply(mutationRefusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
              }
              const key = mutationCall.idempotencyKey;
              if (request.method() !== "POST" || !isPlainObject(body) || Object.prototype.hasOwnProperty.call(body, "idempotencyKey") || key === null || !IDEMPOTENCY_KEY.test(key)) {
                fixture.errors.push(`Project mutation ${name} request outside the contract`);
                return reply(mutationRefusal("invalid_request", 400, key === null ? "idempotency_key_required" : "invalid_idempotency_key"));
              }
              const parsed = (() => { try { return parseProjectMutation(name, body); } catch { return null; } })();
              if (parsed === null) {
                fixture.errors.push(`Project mutation ${name} input refused by the contract ${JSON.stringify(body).slice(0, 512)}`);
                return reply(mutationRefusal("invalid_request", 400, "invalid_input"));
              }
              const refused = fixture.coordination.admit(request, operation, cookieCredential());
              // A refused presentation of a write is decided before any effect.
              if (refused) return reply({ status: refused.status, json: { error: { ...(refused.json as { error: object }).error, effect: "not_started" } } });
              const fingerprint = JSON.stringify(body);
              const earlier = retainedMutations.get(key);
              // The runner replays a completed request with the same key and input, and refuses another input.
              if (earlier) return reply(earlier.operation === name && earlier.body === fingerprint ? earlier.answer : mutationRefusal("conflict", 409, "idempotency_conflict"));
              const decide = () => {
                const store: MutationStore = { ...mutationStore, projects: fixture.projects, installationPermissions: fixture.installationPermissions };
                const answer = decideMutation(store, name, parsed);
                Object.assign(mutationStore, { clock: store.clock, created: store.created });
                if (answer.status === 200) {
                  // A retained answer is a snapshot: later changes of the store never reach a replay.
                  retainedMutations.set(key, { operation: name, body: fingerprint, answer: structuredClone(answer) });
                  fixture.committedMutations.set(key, name);
                }
                return answer;
              };
              // An override may wait (a test's gate) before it decides; the page sees a pending request meanwhile.
              const outcome = (await fixture.mutationOverride?.(mutationCall)) ?? null;
              if (outcome === null) return reply(decide());
              if (outcome === "abort") return route.abort("connectionreset");
              if ("commit" in outcome) {
                decide();
                return outcome.deliver === "abort" ? route.abort("connectionreset") : reply(outcome.deliver);
              }
              return reply(outcome);
            }
            if (!fixture.session) {
              fixture.accountOperations.calls.push({ operation, body: body ?? {}, key: headers["idempotency-key"] ?? null, authorization: headers.authorization ?? null,
                productToken: headers["x-worktree-control-token"] ?? null, cookie: headers.cookie ?? null });
              const refused = publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null);
              return route.fulfill({ status: refused.status, json: refused.json });
            }
            const answer = answerAccountOperation(fixture.accountOperations, {
              operation, body: body ?? {}, key: headers["idempotency-key"] ?? null, authorization: headers.authorization ?? null,
              productToken: headers["x-worktree-control-token"] ?? null, cookie: headers.cookie ?? null,
            });
            if (answer === "hold") { held.push({ path: url.pathname, route }); return; }
            if (answer === "abort") return route.abort("connectionreset");
            // Disabling one's own account ends its sessions server-side.
            if (operation === "account.disable" && answer.status === 200 && body?.accountId === fixture.session?.principal.id) fixture.session = null;
            return route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store" } });
          }
          return fail(404, "invalid_request");
        }
      }
    }
    const file = resolve(webRoot, "." + (url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname)));
    if (!file.startsWith(webRoot + sep) || !existsSync(file)) return route.fulfill({ status: 404, body: "Missing static asset" });
    return route.fulfill({ path: file });
  });
  if (options.clock) await page.clock.install();
  await page.goto(`${origin}/${options.search ?? ""}`);
  await quiet(page);
  return fixture;
}

/** A minimal platform credential API so passkey flows run without a secure origin or authenticator. */
export async function mockWebAuthn(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const bytes = (value: string) => Uint8Array.from(value, character => character.charCodeAt(0)).buffer;
    const credential = {
      id: "Y3JlZA",
      rawId: bytes("cred"),
      type: "public-key",
      authenticatorAttachment: "platform",
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: bytes("client"),
        attestationObject: bytes("attestation"),
        authenticatorData: bytes("auth"),
        signature: bytes("signature"),
        userHandle: bytes("acct-1"),
        getTransports: () => ["internal"],
        getPublicKey: () => null,
        getPublicKeyAlgorithm: () => -7,
        getAuthenticatorData: () => null,
      },
    };
    Object.defineProperty(window, "isSecureContext", { get: () => true, configurable: true });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: {
        create: () => Promise.resolve(credential),
        get: () => Promise.resolve(credential),
      },
    });
    if (typeof window.PublicKeyCredential !== "function") {
      Object.assign(window, { PublicKeyCredential: function PublicKeyCredential() { /* marker */ } });
    }
  });
}
