import type { Page } from "@playwright/test";
import { pilotSummary } from "../../src/features/telemetry/telemetry-fixtures.test-support";
import type { RuntimeResourceMetrics, WorktreeStorageSnapshot } from "../../src/shared/contracts";
import type { KnowledgeHistoryEntry, KnowledgeMemoryHistorySnapshot, KnowledgeTask, KnowledgeThread } from "../../src/shared/contracts/knowledge";
import type { KnowledgeMemory, KnowledgeSearchHit } from "../../src/shared/contracts/knowledge-memory";
import type { DiscoveredWorktree, RegistrationFailure, RegistrationPhase, WorktreeInsights } from "../../src/shared/contracts/operations";
import { ADMIN_INSTALLATION_PERMISSIONS, answerAttachmentRead, fixtureConfiguration, fixtureRegistration, mountAccount, type FixtureEnvironmentProfile, type FixtureProject, type FixtureTestProfile } from "./account-fixture";
import { accountOperationsFixture, publicError, SELF_ID, setProjectRoles } from "./account-operations-fixture";
import { dashboardFixture, fixtureClaimId, fixtureRunId, mountDashboard, testRunFixture, type FixtureClaim, type FixtureSnapshot, type FixtureTestRun } from "./dashboard-fixture";
import { createKnowledgeOperations } from "./knowledge-operations-fixture";
import { mcpDiagnosticsFixture } from "./mcp-sessions-fixture";
import type { InstallationPermission } from "../../src/shared/contracts/operations";
import { backupCopy, backupJob, remoteOf, remoteTransfer, type FixtureBackups } from "./backup-fixture";
import { executionId, exportResult, exportSchedule, type FixtureUserBackups } from "./user-backup-fixture";
import { vaultEntry, type FixtureVault } from "./vault-fixture";
import { storedWorker, type FixtureWorkers } from "./worker-fixture";

/**
 * One invented installation for the screenshots, mounted for the installation and for a maintainer's account alike:
 * several projects, every state of a server, long names, test runs of a few days, sizes and Knowledge.
 */

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const GIB = 1024 ** 3, MIB = 1024 ** 2;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const hex = (seed: number, length: number) => Array.from({ length }, (_, index) => ((seed * 7 + index * index + index * seed) % 16).toString(16)).join("");

export const STOREFRONT = "11111111-1111-4111-8111-111111111111";
const MOBILE = "22222222-2222-4222-8222-222222222222";
const PLATFORM = "33333333-3333-4333-8333-333333333333";
const NOTES = "44444444-4444-4444-8444-444444444444";
export const WEB = "storefront-web";
/** The failed run of the selected worktree, whose output is worth a look. */
export const FAILED_RUN = fixtureRunId(4);

interface Place {
  id: string; name: string; projectId: string; port: number; root: string;
  phase: RegistrationPhase;
  trees: DiscoveredWorktree[];
  /** The worktree of the server, or the one selected for the next start. */
  selected: string;
  failure?: RegistrationFailure;
  claim?: FixtureClaim;
  resources?: RuntimeResourceMetrics;
  logs: string[];
  storage: WorktreeStorageSnapshot[];
  runs: FixtureTestRun[];
}

let trees = 0;
function tree(path: string, branch: string | null, extra: Partial<Omit<DiscoveredWorktree, "insights">> = {}, insights: Partial<WorktreeInsights> = {}): DiscoveredWorktree {
  const head = hex(++trees, 40);
  return {
    path, branch, head, shortHead: head.slice(0, 7), detached: branch === null, locked: false, prunable: false, dirty: false, ...extra,
    insights: { lastCommitAt: ago(trees * 5 * HOUR), merged: false, mergedInto: "main", isDefaultBranch: branch === "main", lastLaunchedAt: null, ...insights },
  };
}

function storage(worktreePath: string, gib: number, nextGib: number): WorktreeStorageSnapshot {
  const at = (step: number) => ({
    measuredAt: ago((6 - step) * DAY), totalBytes: Math.round(gib * (0.7 + step * 0.05) * GIB), nextBytes: Math.round(nextGib * (0.3 + step * 0.7 / 6) * GIB),
    nextCacheBytes: Math.round(nextGib * 0.6 * GIB), nodeModulesBytes: Math.round(gib * 0.4 * GIB),
  });
  const history = Array.from({ length: 7 }, (_, step) => at(step));
  const { totalBytes, nextBytes, nextCacheBytes, nodeModulesBytes, measuredAt } = history.at(-1)!;
  return {
    worktreePath, status: "available", measuredAt, error: null, totalBytes, nextBytes, nextCacheBytes, nodeModulesBytes, otherBytes: totalBytes - nextBytes - nodeModulesBytes, history,
    topDirectories: [{ name: "node_modules", bytes: nodeModulesBytes }, { name: ".next", bytes: nextBytes }, { name: "test-results", bytes: 214 * MIB }, { name: "public", bytes: 96 * MIB }, { name: "src", bytes: 18 * MIB }],
  };
}

function resources(peakMib: number, cpuPercent: number): RuntimeResourceMetrics {
  const rss = (step: number) => Math.round(peakMib * (0.72 + 0.28 * Math.abs(Math.sin(step / 2.4))) * MIB);
  const history = Array.from({ length: 20 }, (_, step) => ({ sampledAt: ago((19 - step) * 30_000), rssBytes: rss(step) }));
  return {
    status: "available", currentRssBytes: history.at(-1)!.rssBytes, peakRssBytes: peakMib * MIB, cpuPercent, processCount: 7,
    sampledAt: history.at(-1)!.sampledAt, sampleAgeSeconds: 2, warningThresholdBytes: 4 * GIB, history,
  };
}

type Outcome = "queued" | "running" | "passed" | "failed" | "timed_out" | "cancelled";
const FAILED_OUTPUT = [
  "> storefront-web@4.18.0 test /srv/worktrees/storefront-web", "> vitest run", "",
  " ✓ src/cart/totals.test.ts (42 tests) 318ms", " ✓ src/catalog/search.test.ts (18 tests) 204ms",
  " ❯ src/checkout/payment-methods.test.ts (11 tests | 2 failed) 1284ms",
  "   × keeps the saved card when the customer returns from the bank's confirmation page 512ms",
  "     → expected 'card_1' to be 'card_2' // Object.is equality",
  "", " Test Files  1 failed | 126 passed (127)", "      Tests  2 failed | 1406 passed (1408)", "   Duration  38.21s", " ELIFECYCLE  Test failed. See above for more details.",
];
let runs = 0;
function run(registrationId: string, at: DiscoveredWorktree, preset: string, minutes: number, seconds: number, phase: Outcome, extra: Partial<FixtureTestRun> = {}): FixtureTestRun {
  const active = phase === "queued" || phase === "running";
  const { telemetry } = pilotSummary();
  const queued = minutes * MINUTE;
  const dirty = at.dirty ?? false;
  return testRunFixture({
    runId: fixtureRunId(++runs), registrationId, presetId: `node:${preset}`, worktreePath: at.path, sourceIdentity: { head: at.head, statusDigest: hex(9, 64), dirty },
    commandDigest: hex(preset.length, 64), queuedAt: ago(queued), startedAt: phase === "queued" ? null : ago(queued - 3_000), finishedAt: active ? null : ago(queued - 3_000 - seconds * 1_000),
    phase, processOutcome: active ? null : phase, attribution: active ? "pending" : dirty ? "changed" : "observed_match", sourceReasonCodes: dirty && !active ? ["source_changed_during_execution"] : [],
    exitCode: phase === "passed" ? 0 : phase === "failed" ? 1 : null, signal: phase === "cancelled" || phase === "timed_out" ? "SIGTERM" : null,
    queuePosition: phase === "queued" ? 1 : null, logs: phase === "failed" ? FAILED_OUTPUT : ["> vitest run", " Test Files  127 passed (127)", "      Tests  1408 passed (1408)", `   Duration  ${seconds}s`],
    telemetry: {
      ...telemetry, durations: { ...telemetry.durations, processMs: seconds * 1_000, totalMs: seconds * 1_000 + 3_528 },
      resources: { ...telemetry.resources, peakSampledRssBytes: Math.round((0.6 + seconds / 60) * GIB), peakSampledCpuPercent: 120 + seconds * 2.5 },
    },
    ...extra,
  });
}

function places(): Place[] {
  trees = 0; runs = 0;
  const root = "/srv/worktrees/storefront-web";
  const beside = (name: string) => `/srv/worktrees/.worktrees/storefront-web/${name}`;
  const main = tree(root, "main", {}, { lastLaunchedAt: ago(3 * HOUR), lastCommitAt: ago(2 * HOUR) });
  const checkout = tree(beside("checkout-redesign"), "feature/checkout-redesign-with-saved-payment-methods", { dirty: true }, { lastLaunchedAt: ago(20 * MINUTE), lastCommitAt: ago(35 * MINUTE) });
  const rounding = tree(beside("cart-rounding"), "fix/cart-rounding", {}, { merged: true, lastCommitAt: ago(4 * DAY) });
  const agent = tree(beside("inventory-sync"), "agent/inventory-sync", { locked: true }, { lastCommitAt: ago(9 * HOUR) });
  const old = tree(beside("winter-campaign-2025"), "campaign/winter-2025", {}, { lastCommitAt: ago(74 * DAY), lastLaunchedAt: ago(71 * DAY) });
  const detached = tree(beside("bisect"), null, {}, { lastCommitAt: ago(12 * DAY) });
  const web: Place = {
    id: WEB, name: "storefront-web", projectId: STOREFRONT, port: 3000, root, phase: "running", trees: [main, checkout, rounding, agent, old, detached], selected: checkout.path,
    claim: { relation: "own", claimId: fixtureClaimId(1), worktreePath: checkout.path, expiresAt: new Date(Date.now() + 14 * MINUTE).toISOString() },
    resources: resources(1840, 38.4),
    logs: [
      "▲ Next.js 16.1.0 (Turbopack)", "- Local:         http://localhost:3000", "✓ Ready in 1284ms", "○ Compiling /checkout ...", "✓ Compiled /checkout in 2.1s",
      " GET /checkout 200 in 2318ms (compile: 2.1s, render: 214ms)", " GET /api/cart 200 in 48ms", " POST /api/payment-methods 201 in 132ms",
      "⚠ Fast Refresh had to perform a full reload. Read more: https://nextjs.org/docs/messages/fast-refresh-reload",
      "⨯ Error: Payment provider answered 502 for merchant 4471 while confirming the saved card", "    at confirm (src/checkout/provider.ts:88:11)", " POST /api/checkout 500 in 611ms",
      " GET /checkout 200 in 74ms", " POST /api/checkout 201 in 388ms", " GET /orders/A-20418 200 in 91ms",
    ],
    storage: [storage(main.path, 2.4, 0.8), storage(checkout.path, 4.6, 2.7), storage(rounding.path, 1.9, 0.3), storage(agent.path, 2.1, 0.5), storage(old.path, 3.3, 1.6)],
    runs: [
      run(WEB, agent, "test:e2e", 1, 0, "queued"), run(WEB, checkout, "test", 2, 0, "running"),
      run(WEB, checkout, "typecheck", 12, 21, "passed"), run(WEB, checkout, "test", 18, 38, "failed"), run(WEB, checkout, "lint", 24, 12, "passed"),
      run(WEB, main, "test", 95, 34, "passed"), run(WEB, main, "typecheck", 96, 33, "passed"), run(WEB, main, "build", 100, 71, "passed"),
      run(WEB, agent, "test", 340, 36, "passed"), run(WEB, agent, "test:e2e", 350, 600, "timed_out"),
      run(WEB, rounding, "test", 3 * 1440, 41, "passed"), run(WEB, rounding, "lint", 3 * 1440 + 4, 11, "cancelled"), run(WEB, main, "test", 5 * 1440, 47, "passed"),
    ],
  };

  const apiRoot = "/srv/worktrees/storefront-api";
  const apiMain = tree(apiRoot, "main", {}, { lastLaunchedAt: ago(26 * HOUR) });
  const apiAgent = tree("/srv/worktrees/.worktrees/storefront-api/order-events", "agent/order-events", { dirty: null }, { lastLaunchedAt: ago(HOUR) });
  const api: Place = {
    id: "storefront-api", name: "storefront-api", projectId: STOREFRONT, port: 3001, root: apiRoot, phase: "running", trees: [apiMain, apiAgent], selected: apiAgent.path,
    claim: { relation: "other", claimId: fixtureClaimId(2), worktreePath: apiAgent.path, expiresAt: new Date(Date.now() + 9 * MINUTE).toISOString(), holder: "agent" },
    resources: resources(640, 6.2), logs: ["Server listening at http://0.0.0.0:3001"], storage: [storage(apiMain.path, 0.8, 0)],
    runs: [run("storefront-api", apiMain, "test", 200, 19, "passed")],
  };

  const gameRoot = "/srv/worktrees/lantern-game";
  const gameMain = tree(gameRoot, "main");
  const game: Place = {
    id: "lantern-game", name: "lantern-game", projectId: MOBILE, port: 3010, root: gameRoot, phase: "failed", trees: [gameMain, tree("/srv/worktrees/.worktrees/lantern-game/shop", "feature/shop", { dirty: true })], selected: gameRoot,
    failure: { code: "port_in_use", details: "Error: listen EADDRINUSE: address already in use 0.0.0.0:3010" },
    logs: ["Error: listen EADDRINUSE: address already in use 0.0.0.0:3010"], storage: [], runs: [run("lantern-game", gameMain, "test", 400, 28, "failed")],
  };

  const platformRoot = "/srv/worktrees/customer-integration-platform-for-regional-partners";
  const platform: Place = {
    id: "integration-platform", name: "Customer integration platform for regional partners", projectId: PLATFORM, port: 3020, root: platformRoot, phase: "stopped",
    trees: [tree(platformRoot, "main"), tree(`${platformRoot}-billing`, "feature/billing-export-for-partners-with-several-legal-entities")], selected: platformRoot,
    logs: [], storage: [], runs: [],
  };
  return [web, api, game, platform];
}

const PROJECTS = [
  { projectId: STOREFRONT, name: "Storefront" }, { projectId: MOBILE, name: "Lantern (game)" },
  { projectId: PLATFORM, name: "Customer integration platform for regional partners" }, { projectId: NOTES, name: "Team notes" },
];
const PRESETS = [["test", 900_000], ["test:e2e", 1_800_000], ["lint", 300_000], ["typecheck", 300_000], ["build", 900_000]] as const;
const PROFILES: FixtureEnvironmentProfile[] = [
  { name: "default", environment: { DATABASE_URL: "postgres://localhost:5432/storefront", PAYMENT_API_URL: "https://sandbox.example.test", PAYMENT_API_KEY: "invented-key", FEATURE_SAVED_CARDS: "1" } },
  { name: "staging-with-production-like-catalogue", environment: { DATABASE_URL: "postgres://staging.example.test/storefront", CATALOGUE_SNAPSHOT: null } },
];
const TEST_PROFILES: FixtureTestProfile[] = [{ name: "browser", policy: { mode: "clean", serverProfile: null }, environment: { TZ: "UTC", E2E_BASE_URL: null }, nodeEnv: "test", requiredVariables: ["E2E_BASE_URL"] }];

// Knowledge --------------------------------------------------------------------------------------

const person = "acct-1";
const task = (id: string, title: string, status: KnowledgeTask["status"], priority: KnowledgeTask["priority"], hours: number): KnowledgeTask => ({
  id, projectId: STOREFRONT, title, status, priority, revision: 3, createdBy: person, createdAt: ago(9 * DAY), updatedAt: ago(hours * HOUR),
  description: "## Goal\nA returning customer pays with a saved card in one step.\n\n## Done when\n- the saved card survives the bank's confirmation page\n- the order total stays the same after a currency change\n- `pnpm test:e2e` passes on the branch\n\n```ts\nconst card = await cards.current(customer);\n```",
});
export const TASK = "task-saved-cards";
const TASKS = [
  task(TASK, "Pay with a saved card after the bank's confirmation page", "in_progress", "now", 1), task("task-rounding", "Round cart totals once, in the order's currency", "done", "now", 60),
  task("task-inventory", "Sync the inventory every five minutes without locking the catalogue", "blocked", "next", 7), task("task-search", "Search the catalogue by a part of the product code", "open", "next", 22),
  task("task-export", "Export partner invoices for customers with several legal entities, including corrections of closed periods", "open", "later", 90),
];
const thread = (id: string, title: string, replyCount: number, hours: number): KnowledgeThread => ({
  id, projectId: STOREFRONT, title, body: "The sandbox answers 502 for about one confirmation in forty. Retry with the same key or show the order as pending?", revision: 1, createdBy: person, createdAt: ago(6 * DAY), updatedAt: ago(hours * HOUR),
  presentation: { displayTitle: title, preview: "The sandbox answers 502 for about one confirmation in forty.", imported: false, replyCount },
});
const THREADS = [thread("thread-retry", "What happens to an order when the payment provider answers 502?", 4, 3), thread("thread-cache", "Which pages may be served from the cache?", 11, 40)];
export const MEMORY = "memory-retry";
const SNAPSHOT: KnowledgeMemoryHistorySnapshot = {
  title: "Retry a payment with the same key", category: "decision", status: "active", tags: ["checkout", "payments"], legacyId: null, sources: [], approval: null, supersededBy: null,
  body: "A payment the provider did not confirm is retried with the same key.\nThe order stays pending meanwhile.\nAfter three attempts a person decides.",
};
const EARLIER: KnowledgeMemoryHistorySnapshot = { ...SNAPSHOT, title: "Retry a failed payment", tags: ["checkout"], body: "A payment the provider did not confirm is retried with a new key.\nThe order stays pending meanwhile." };
const memory: KnowledgeMemory = { id: MEMORY, projectId: STOREFRONT, ...SNAPSHOT, revision: 2, createdBy: person, createdAt: ago(5 * DAY), updatedAt: ago(4 * HOUR) };
const hit = (id: string, kind: KnowledgeSearchHit["kind"], title: string, excerpt: string, status: string): KnowledgeSearchHit =>
  ({ id, projectId: STOREFRONT, kind, title, excerpt, revision: 2, status, updatedAt: ago(4 * HOUR), threadId: kind === "thread" ? id : null });
const HITS = [
  hit(MEMORY, "memory", SNAPSHOT.title, SNAPSHOT.body.split("\n")[0]!, "active"), hit("memory-cache", "memory", "Product pages are cached for five minutes", "Prices are read on every request; the rest of the page may be five minutes old.", "active"),
  hit(TASK, "task", TASKS[0]!.title, "A returning customer pays with a saved card in one step.", "in_progress"), hit("thread-retry", "thread", THREADS[0]!.title, "The sandbox answers 502 for about one confirmation in forty.", "open"),
];

/** The answer of one Knowledge read, the same for both kinds of session. */
function knowledge(name: string, input: Record<string, unknown>): unknown {
  const own = input.projectId === STOREFRONT;
  const page = (items: unknown[]) => ({ items: own ? items : [], nextOffset: null });
  switch (name) {
    case "tasks": {
      const shown = TASKS.filter(({ status }) => own && (!input.activeOnly || status !== "done"));
      return { items: shown.map(({ description: _description, ...summary }) => summary), nextOffset: null, total: shown.length, counts: own ? { active: 4, now: 1, next: 2, blocked: 1, done: 1, all: 5 } : { active: 0, now: 0, next: 0, blocked: 0, done: 0, all: 0 } };
    }
    case "task": return TASKS.find(({ id }) => id === input.taskId);
    case "threads": return page(THREADS.map(({ body: _body, ...summary }) => summary));
    case "thread": return THREADS.find(({ id }) => id === input.threadId);
    case "replies": return { ...page([]), offset: 0 };
    case "relations": return page([]);
    case "search": return page(HITS.filter(({ kind }) => !input.kind || kind === input.kind));
    case "memory": return memory;
    case "history": {
      const entry = (id: number, operation: KnowledgeHistoryEntry["operation"], before: KnowledgeMemoryHistorySnapshot | null, after: KnowledgeMemoryHistorySnapshot): KnowledgeHistoryEntry => ({
        id, projectId: STOREFRONT, recordKind: "memory", recordId: MEMORY, operation, previousJson: before && JSON.stringify(before), principalId: person, authenticationMethod: "provider_session",
        revision: id, createdAt: ago((3 - id) * DAY), comparison: { before, after },
      });
      return page([entry(2, "updated", EARLIER, SNAPSHOT), entry(1, "created", null, EARLIER)]);
    }
    case "task_state": return {
      task: TASKS.find(({ id }) => id === input.taskId), state: null, stateUnreadable: false, replyThreadIds: [],
      assessment: { freshness: "missing", changes: { taskRevisions: 0, statusChanged: false, descriptionChanged: false, memoriesChanged: 0, attachmentsAdded: 0, repliesAdded: 0, staleSources: 0, inactiveSources: 0 }, changeCount: 0, findings: [], ownerConsent: "unknown", approvalMethod: null, evidence: null },
      systemFacts: { approvedDecisions: 1, proposals: 0, openQuestions: 2, attachments: 0 },
    };
    default: return answerAttachmentRead([], { operation: name, input, idempotencyKey: null, authorization: null, productToken: null, coordination: null })?.json;
  }
}

// The two sessions -------------------------------------------------------------------------------

/** `manager`: the maintainer who also holds `backups:manage`. */
export type SessionName = "installation" | "open" | "maintainer" | "manager" | "administrator";
const CAPACITY = { enabled: true, limit: 4, used: 2, available: 2, holders: [{ projectId: WEB, projectName: "storefront-web", phase: "running" as const }, { projectId: "storefront-api", projectName: "storefront-api", phase: "running" as const }] };

/** A daily schedule and three copies, one of them never verified. */
/** Two weeks of copies every six hours with a day missing, a manual one, one from before an upgrade, and transfers of which one failed. */
export function backupsWorld(): Partial<FixtureBackups> {
  const scheduled = Array.from({ length: 48 }, (_, index) => index).filter(index => index < 17 || index > 20)
    .map(index => backupCopy(index + 1, { createdAt: ago((2 + index * 6) * HOUR), sizeBytes: (190 - index) * MIB, protected: index === 0 }));
  const upgrade = backupCopy(70, { id: "pre-upgrade-v61-00000000-0000-4000-8000-000000000070", createdAt: ago(5 * DAY + 3 * HOUR), sizeBytes: 171 * MIB, verification: "unverified" });
  const damaged = backupCopy(71, { createdAt: ago(3 * DAY + 5 * HOUR), sizeBytes: 12 * MIB, compatibility: "unsupported", verification: "failed" });
  const copies = [...scheduled, upgrade, damaged].sort((a, b) => (a.createdAt! < b.createdAt! ? 1 : -1));
  const jobs = scheduled.slice(0, 9).map((copy, index) => backupJob(index + 1, {
    backupId: copy.id, createdAt: copy.createdAt!, finishedAt: new Date(Date.parse(copy.createdAt!) + (42 + index) * 1_000).toISOString(),
    ...(index === 4 ? { state: "failed", error: "backup_limit", limit: { reason: "filesystem_space", current: 0, required: 184 * MIB, maximum: 96 * MIB } } as const : {}),
  }));
  const transfers = scheduled.slice(0, 6).map((copy, index) => remoteTransfer(index + 1, {
    backupId: copy.id, dataAt: copy.createdAt!, sizeBytes: copy.sizeBytes!, confirmedAt: new Date(Date.parse(copy.createdAt!) + 4 * MINUTE).toISOString(),
    ...(index === 2 ? { state: "failed", attempts: 3, error: "remote_failed", confirmedAt: null, snapshotId: null } as const : {}),
  }));
  return {
    policy: { destinations: [{ id: "default" }], intervalSeconds: 21_600, retainCount: 60, retainDays: 30, maxBytes: 20 * GIB, timeoutSeconds: 300, queueLimit: 4, networkActions: ["create", "restore"] },
    schedule: { nextAt: ago(-4 * HOUR), lastOperation: jobs[0]!, error: null, retention: "succeeded" },
    copies, jobs, restores: [], remote: remoteOf(transfers, { archives: [{ destinationId: "a".repeat(64), receipts: 12, pinned: 0, lastConfirmed: null }] }),
  };
}

function snapshotOf(place: Place): FixtureSnapshot {
  const live = place.phase === "running";
  const base = dashboardFixture().projects[0]!;
  return {
    project: {
      ...base.project, id: place.id, name: place.name, repositoryPath: place.root, port: place.port, selectedWorktreePath: place.selected,
      environmentProfiles: PROFILES, testEnvironmentProfiles: TEST_PROFILES, testPresetProfiles: { "node:test:e2e": "browser" }, testPresetTimeouts: { "node:test": 1_200_000 },
    },
    runtime: {
      phase: place.phase, worktreePath: live ? place.selected : null, startedAt: live ? ago(20 * MINUTE) : null, failure: place.failure ?? null, logs: place.logs,
      resources: place.resources ?? base.runtime.resources,
    },
    worktrees: place.trees.map(({ insights, ...found }) => ({ ...found, lastCommitAt: insights!.lastCommitAt, merged: insights!.merged, mergedInto: insights!.mergedInto, isDefaultBranch: insights!.isDefaultBranch })),
    lastLaunchedAt: Object.fromEntries(place.trees.flatMap(({ path, insights }) => (insights!.lastLaunchedAt ? [[path, insights!.lastLaunchedAt]] : []))),
    storage: place.storage, testRuns: place.runs,
    testPresets: place.trees.map(({ path }) => ({ worktreePath: path, error: null, presets: PRESETS.map(([name, timeoutMs]) => ({ id: `node:${name}`, name, adapter: "node" as const, profile: "unit", timeoutMs })) })),
  };
}

/** The Vault of the storefront: every value is invented. */
const vaultWorld = (): Pick<FixtureVault, "entries" | "events"> => ({
  entries: { [WEB]: [
    vaultEntry("vault-local", "local", {
      ANALYTICS_WRITE_KEY: "FAKE_analytics_2f61", DATABASE_URL: "FAKE_postgres://localhost:5432/storefront", OAUTH_CLIENT_ID: "FAKE_client_storefront",
      OAUTH_CLIENT_SECRET: "FAKE_client_secret_with_a_length_that_wraps_on_a_narrow_screen_0123456789abcdef", REDIS_URL: "FAKE_redis://localhost:6379/0",
      SESSION_SECRET: "FAKE_session_9b1c", SMTP_URL: "FAKE_smtp://localhost:1025",
    }, { revision: 7, createdAt: ago(40 * DAY), updatedAt: ago(3 * HOUR) }),
    vaultEntry("vault-ci", "ci", {
      DATABASE_URL: "FAKE_postgres://localhost:5433/storefront_ci", OAUTH_CLIENT_ID: "FAKE_client_storefront", PLAYWRIGHT_TOKEN: "FAKE_playwright", SESSION_SECRET: "FAKE_session_ci",
    }, { revision: 2, createdAt: ago(30 * DAY), updatedAt: ago(26 * HOUR) }),
    vaultEntry("vault-payments", "payments-sandbox", { PAYMENTS_API_KEY: "FAKE_payments", PAYMENTS_WEBHOOK_SECRET: "FAKE_webhook" }, { createdAt: ago(9 * DAY), updatedAt: ago(9 * DAY) }),
  ] },
  events: { [WEB]: [
    { at: ago(3 * HOUR), operation: "vault.update", actor: { kind: "account", accountId: SELF_ID }, entryId: "vault-local" },
    { at: ago(26 * HOUR), operation: "vault.update", actor: { kind: "account", accountId: "agent-ci" }, entryId: "vault-ci" },
    { at: ago(5 * DAY), operation: "vault.recover_key", actor: { kind: "operator" }, entryId: null },
    { at: ago(9 * DAY), operation: "vault.import", actor: { kind: "account", accountId: SELF_ID }, entryId: "vault-payments" },
    { at: ago(40 * DAY), operation: "approve", actor: { kind: "account", accountId: SELF_ID }, entryId: "vault-local" },
  ] },
});

/** Export schedules in every state, with a history and one export worth reading. */
function exportsWorld(): Partial<FixtureUserBackups> {
  const self = { kind: "account", accountId: SELF_ID } as const;
  const daily = exportSchedule(1, { projectId: STOREFRONT, owner: self, version: 3, nextAt: ago(-5 * HOUR) });
  const weekly = exportSchedule(2, { projectId: PLATFORM, owner: { kind: "account", accountId: "agent-ci" }, targetId: "archive", intervalSeconds: 604_800, retainCount: 8, retainDays: 90, nextAt: ago(-3 * DAY) });
  const suspended = exportSchedule(3, { projectId: MOBILE, owner: self, version: 2, nextAt: null, suspended: "upgraded", reason: "upgraded" });
  const off = exportSchedule(4, { projectId: NOTES, owner: { kind: "installation" }, enabled: false, intervalSeconds: 21_600, nextAt: null });
  const results = [
    ...Array.from({ length: 9 }, (_, index) => exportResult(index + 1, daily, { dueAt: ago(19 * HOUR + index * DAY), ...(index === 2 ? { state: "failed", reason: "limit" } as const : {}), ...(index > 6 ? { available: false } : {}) })),
    exportResult(20, weekly, { dueAt: ago(4 * DAY), state: "failed", reason: "failed" }), exportResult(21, weekly, { dueAt: ago(11 * DAY) }),
    exportResult(30, suspended, { dueAt: ago(6 * DAY), state: "denied", reason: "upgraded" }),
  ].sort((a, b) => (a.dueAt < b.dueAt ? 1 : -1));
  daily.lastResult = results.find(({ executionId: id }) => id === executionId(1))!;
  weekly.lastResult = results.find(({ executionId: id }) => id === executionId(20))!;
  suspended.lastResult = results.find(({ executionId: id }) => id === executionId(30))!;
  const said = (id: string, body: string, hours: number) => ({ id, body, revision: 1, createdAt: ago(hours * HOUR), updatedAt: ago(hours * HOUR) });
  return {
    projects: PROJECTS.map(({ projectId, name }) => ({ projectId, name })), targets: ["local", "archive"], schedules: [daily, weekly, suspended, off], results,
    contents: { [executionId(1)]: {
      project: { id: STOREFRONT, name: PROJECTS.find(({ projectId }) => projectId === STOREFRONT)!.name },
      threads: [
        { ...said("t1", "The payment provider retires the old checkout in March. We move the storefront first, because it takes the most orders, and keep the old path behind a switch for two weeks.\n\nOpen: who watches the first evening?", 50), title: "Move the checkout to the new payment provider" },
        { ...said("t2", "Search answers in 900 ms at noon. Most of it is one query without an index.", 90), title: "Search is slow at noon" },
        { ...said("t3", "", 200), title: "Names of the seasonal collections" },
      ],
      replies: [
        { ...said("r1", "The sandbox accepts our cards. The webhook still needs a retry.", 46), threadId: "t1" }, { ...said("r2", "I take the first evening. Rolling back the checkout is one switch.", 44), threadId: "t1" },
        { ...said("r3", "With the index it answers in 60 ms.", 80), threadId: "t2" },
      ],
    } },
    files: [
      { executionId: executionId(40), state: "interrupted", recoveryState: "publication", dueAt: ago(33 * DAY), finishedAt: null, bytes: null, staging: true },
      { executionId: executionId(41), state: "succeeded", recoveryState: "pending", dueAt: ago(21 * DAY), finishedAt: ago(21 * DAY), bytes: 1_843_200 },
      { executionId: executionId(1), state: "succeeded", recoveryState: "pending", dueAt: ago(19 * HOUR), finishedAt: ago(19 * HOUR), bytes: 412_880 },
    ],
  };
}

/** Workers in every state: one at work, one silent, one that has never reported and two that cannot work. */
const workersWorld = (accounts: boolean): FixtureWorkers["stored"] => {
  const of = (accountId: string) => ({ accountId: accounts ? accountId : null });
  return [
    storedWorker("office-rack", STOREFRONT, { name: "Office rack", lastContactAt: ago(-HOUR), projects: { [STOREFRONT]: ["node:test", "node:test:e2e", "node:lint", "node:typecheck"] }, ...of("agent-ci") }),
    storedWorker("studio-mac-mini", STOREFRONT, { name: "Mac mini in the studio, second shelf", lastContactAt: ago(3 * HOUR), projects: { [STOREFRONT]: ["node:test:e2e"] }, ...of("agent-ci") }),
    storedWorker("night-runner", STOREFRONT, { name: "Night runner", lastContactAt: null, ...of("agent-ci") }),
    storedWorker("old-laptop", STOREFRONT, { name: "Old laptop", lastContactAt: ago(9 * DAY), accountId: accounts ? null : "agent-ci" }),
    ...(accounts ? [storedWorker("trial", STOREFRONT, { name: "Trial machine", lastContactAt: ago(-HOUR), accountId: "agent-trial" })] : []),
    storedWorker("render-farm", PLATFORM, { name: "Render farm", lastContactAt: ago(-HOUR), ...of("agent-ci") }),
  ];
};

/** What a picture may change afterwards, and what the fixture found wrong with the page's requests. */
interface World { errors: string[]; vault: FixtureVault; userBackups: FixtureUserBackups; backups: FixtureBackups; workers: FixtureWorkers; archive: (projectId: string) => void }

async function mountInstallation(page: Page, openMode = false): Promise<World> {
  const all = places();
  const operations = createKnowledgeOperations();
  operations.handle(({ name, input }) => {
    if (name.includes(".")) return undefined;
    const result = knowledge(name, input);
    return result === undefined ? undefined : { result };
  });
  const projects = PROJECTS.map(project => ({ ...project, registrationIds: all.filter(({ projectId }) => projectId === project.projectId).map(({ id }) => id), status: "active" as "active" | "archived" }));
  const fixture = await mountDashboard(page, { ...dashboardFixture(), projects: all.map(snapshotOf), capacity: CAPACITY, testQueue: { limit: 1, running: 1, queued: 1 } }, {
    ...(openMode ? { openMode, openWithToken: false } : {}),
    registry: {
      projects,
      claims: Object.fromEntries(all.flatMap(({ id, claim }) => (claim ? [[id, claim]] : []))),
    },
    // Accounts are not enabled in token and open mode.
    operationApi: (request, operation) => (operation === "account.list" ? publicError("unavailable", 503, "accounts_not_enabled", "none", null) : operations.serve(request, operation)),
  });
  fixture.system.diagnostics = mcpDiagnosticsFixture;
  Object.assign(fixture.vault, vaultWorld());
  Object.assign(fixture.userBackups, exportsWorld());
  Object.assign(fixture.backups, backupsWorld());
  fixture.workers.stored = workersWorld(false);
  operations.report(fixture.errors);
  return { ...fixture, archive: projectId => { projects.find(project => project.projectId === projectId)!.status = "archived"; } };
}

async function mountMaintainer(page: Page, installationPermissions: readonly InstallationPermission[] = [], administrator = false): Promise<World> {
  const all = places();
  const projects = PROJECTS.map(({ projectId, name }): FixtureProject => ({
    projectId, name, status: "active",
    registrations: all.filter(place => place.projectId === projectId).map(place => fixtureRegistration(place.id, {
      name: place.name, port: place.port, phase: place.phase, repositoryPath: place.root, worktreePath: place.selected, selectedWorktreePath: place.selected,
      startedAt: place.phase === "running" ? ago(20 * MINUTE) : null, failure: place.failure ?? null, launch: { executable: "pnpm", args: ["run", "dev"] },
      ...(place.claim ? {
        claim: place.claim.relation, claimWorktreePath: place.claim.worktreePath, claimHolder: { kind: place.claim.relation === "own" ? "human" as const : "agent" as const, accountId: null },
        ...(place.claim.relation === "own" ? { ownClaim: { claimId: place.claim.claimId, worktreePath: place.claim.worktreePath, expiresAt: place.claim.expiresAt } } : {}),
      } : {}),
      discovered: { discovery: place.trees.some(({ dirty }) => dirty === null) ? "partial" : "complete", worktrees: place.trees, worktreesTruncated: false },
      configuration: fixtureConfiguration({
        environmentProfiles: PROFILES, testEnvironmentProfiles: TEST_PROFILES, testPresetProfiles: { "node:test:e2e": "browser" }, testPresetTimeouts: { "node:test": 1_200_000 },
        presets: Object.fromEntries(place.trees.map(({ path }) => [path, PRESETS.map(([name, timeoutMs]) => ({ id: `node:${name}`, timeoutMs, enqueueable: true }))])),
      }),
      testRuns: place.runs, system: { storage: place.storage, logs: place.logs, godotWeb: null }, ...(place.resources ? { resources: place.resources } : {}),
    })),
  }));
  // The roles of a project are read under its own ID; the account maintains it and administers nothing.
  const accountOperations = accountOperationsFixture();
  const self = accountOperations.accounts.get(SELF_ID)!;
  if (administrator) {
    accountOperations.accounts.set("agent-trial", { ...accountOperations.accounts.get("agent-ci")!, accountId: "agent-trial" as never, tokens: [], tokensTruncated: false, roles: { installation: [], projects: [] } });
  } else {
    accountOperations.mode = "denied";
    accountOperations.accounts.set(SELF_ID, { ...self, roles: { installation: [], projects: [] } });
  }
  setProjectRoles(accountOperations, SELF_ID, STOREFRONT, ["maintainer"]);
  setProjectRoles(accountOperations, "agent-ci", STOREFRONT, ["operator", "executor"]);
  setProjectRoles(accountOperations, "user-02", STOREFRONT, ["reader", "secrets"]);
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects, accountOperations, installationPermissions: [...installationPermissions], ...(administrator ? { freshLogin: { state: "satisfied", validUntil: ago(-HOUR) } as const } : {}),
    knowledge: ({ operation, input }) => {
      const json = knowledge(operation, input);
      return json === undefined ? publicError("not_found", 404, "resource_not_found", "none", null) : { json };
    },
  });
  fixture.serverCapacity = CAPACITY;
  fixture.system.diagnostics = mcpDiagnosticsFixture;
  Object.assign(fixture.vault, vaultWorld());
  Object.assign(fixture.userBackups, exportsWorld());
  Object.assign(fixture.backups, backupsWorld());
  fixture.workers.stored = workersWorld(true);
  return { ...fixture, archive: projectId => { fixture.projects.find(project => project.projectId === projectId)!.status = "archived"; } };
}

/** Mounts the invented installation for one session. */
export const mountWorld = (page: Page, session: SessionName): Promise<World> => (session === "installation" || session === "open" ? mountInstallation(page, session === "open") : session === "administrator" ? mountMaintainer(page, ADMIN_INSTALLATION_PERMISSIONS, true) : mountMaintainer(page, session === "manager" ? ["backups:manage"] : []));
