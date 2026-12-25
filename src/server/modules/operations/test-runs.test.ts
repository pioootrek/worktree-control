import { describe, expect, it } from "vitest";
import type { ProjectId, PublicOperationError, Role } from "@/shared/contracts/operations";
import type { TestRunInput, TestRunOperationId } from "@/shared/contracts/test-run-operations";
import type { TestRunFullStatus, TestRunResult } from "@/shared/contracts/test-run-results";
import { StatusWaitPool } from "../status";
import { SqliteResourceResolver, type ClaimSlotReader, type ProjectDirectoryReader } from "./adapters/sqlite-resolver";
import type { AuthenticationContext, CoordinationSessionRef } from "./authentication-context";
import { intentOriginDigest } from "./decide";
import { OperationError } from "./errors";
import { OperationRegistry, type Operation, type StreamOperation } from "./operation";
import { createWorld, credentialSession, MemoryIdempotency, P, presented } from "./operations-fixture";
import { sameSession } from "./coordination-binding";
import { OperationRunner, type RunResult } from "./runner";
import type { TestIntentAddress, TestRunIdentity, TestRunInspectionGrants, TestRunOperationPorts } from "./test-run-ports";
import { createTestRunOperations } from "./test-runs";
import { callerBinding } from "./wait-source";

/**
 * D3-7: the fourteen test-run definitions through the real runner, decision
 * and SQLite resolver, over an in-memory directory, claim slots and job
 * owner. The job owner double keeps what the real one keeps: the origin, the
 * stored intent and the dispatch recheck of each run. The adapter over the
 * real store and queue is covered by `bootstrap/test-runs.test.ts`.
 */
const PROJECT_A = P("project-a"), PROJECT_B = P("project-b");
const REG = "reg-a1", SIBLING = "reg-a2", OTHER = "reg-b1";
const TREE = "/repo/a", TREE_TWO = "/repo/a-two";
const PRESET = "node:test";
const CLAIM = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", CLAIM_TWO = "0d5e7a7c-5e8b-4b9e-8f3a-2b7c6d5e4f30";
const AT = "2026-12-20T10:00:00.000Z";
const MINUTE = 60_000;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const enqueueInput = { registrationId: REG, worktreePath: TREE, presetId: PRESET };

interface Claim { claimId: string; worktreePath: string; expiresAt: number; holder: CoordinationSessionRef }
interface StoredRun {
  runId: string; registrationId: string; worktreePath: string; presetId: string; args: readonly string[]; key: string | undefined;
  phase: "queued" | "running" | "passed" | "cancelled"; origin: CoordinationSessionRef | null;
  intent: { origin: NonNullable<TestRunIdentity["origin"]>; mappingVersion: number } | null; identity: TestRunIdentity | null;
}

const queue = { limit: 2, shortRunSlot: false, running: 1, shortRunning: 0, queued: 0, available: 1, admissionAvailable: true };
const nothing = Object.freeze({ holder: false, config: false, logs: false, audit: false });

const durations = <T>(value: T) => ({ queueMs: value, prepareMs: value, processMs: value, cleanupMs: value, finalizationMs: value, totalMs: value });
const populations = <T>(value: T) => ({
  completed_execution: value, cancelled: value, timed_out: value, interrupted: value, in_progress: value, rejected: value, other_incomplete: value,
});
const coverage = {
  records: 0, bytes: 0, evicted: 0, lastPrunedAt: null, oldestQueuedAt: null, newestQueuedAt: null,
  policy: { maxAgeMs: 1, perProjectRecords: 1, perProjectBytes: 1, globalRecords: 1, globalBytes: 1, maxRecordBytes: 1, pruneBatch: 1 },
  maintenancePending: false, historicalCompleteness: "not_guaranteed" as const,
};
const window = { from: AT, to: AT };

function entryOf(runId: string, registrationId: string): TestRunResult<"test_run.summary"> {
  return {
    detailAvailable: true,
    summary: {
      version: 1, runId, registrationId, presetId: PRESET, worktreePath: TREE, commandDigest: "a".repeat(64), profileDigest: "b".repeat(64),
      sourceIdentity: { head: null, statusDigest: null, dirty: null }, queuedAt: AT, startedAt: null, finishedAt: null, phase: "queued",
      processOutcome: null, attribution: "pending", sourceReasonCodes: [], exitCode: null, signal: null,
      telemetry: {
        version: 1,
        resources: {
          version: 1, source: "linux_proc_process_group", cpuNormalization: "one_core_100_percent", coverage: "sampled_members_remaining_in_owned_pgid",
          status: "pending", intervalMs: null, sampleCount: 0, attemptCount: 0, missingSampleCount: 0, partialSampleCount: 0, cpuIntervalCount: 0,
          observedCpuWindowMs: 0, peakSampledRssBytes: null, peakSampledCpuPercent: null, peakSampledProcessCount: null,
          firstSampledAt: null, lastSampledAt: null, reasons: ["not_started"],
        },
        availability: "observed", admittedAt: null, prepareFinishedAt: null, spawnedAt: null, exitedAt: null, stopRequestedAt: null,
        cleanupStartedAt: null, cleanupFinishedAt: null, finalizationStartedAt: null, finalizedAt: null, recoveredAt: null,
        durations: { ...durations(null), runnerWaitMs: null }, termination: "unknown", cleanup: "unknown",
      },
    },
  };
}

function metricsOf(registrationId: string): TestRunResult<"test_run.metrics"> {
  const resource = {
    median: null, p95: null, valid: 0, missing: 0, denominator: 0, sampleCount: 0, cpuIntervalCount: 0,
    statuses: { pending: 0, sampled: 0, partial: 0, unavailable: 0, unsupported: 0, legacy_unknown: 0 },
  };
  return {
    selection: { filter: { registrationId, ...window }, scanned: 0, scanLimit: 1, truncated: false, matched: 0, order: "queuedAt_desc_runId_desc" },
    processOutcomes: { passed: 0, failed: 0, cancelled: 0, timed_out: 0, interrupted: 0, unknown: 0 },
    sourceAttributions: { pending: 0, observed_match: 0, changed: 0, uncertain: 0, legacy_unknown: 0 },
    populations: populations({ count: 0, durations: durations({ medianMs: null, p95Ms: null, valid: 0, missing: 0, denominator: 0 }) }),
    method: {
      median: "sorted_midpoint_mean", p95: "nearest_rank_ceil_0.95_n", missing: "excluded_not_zero", population: "per_run_not_daily_percentiles",
    },
    resources: {
      cpu: { metric: "peak_sampled_cpu_percent", unit: "percent_one_core", populations: populations(resource) },
      rss: { metric: "peak_sampled_summed_rss", unit: "bytes", populations: populations(resource) }, runnerWait: "unavailable",
    },
    coverage,
  };
}

function comparisonOf(left: StoredRun, right: StoredRun): TestRunResult<"test_run.compare"> {
  const sampled = { left: null, right: null, delta: null, interpretation: "descriptive_sampled_peaks_only" as const };
  return {
    left: entryOf(left.runId, left.registrationId), right: entryOf(right.runId, right.registrationId),
    differences: { source: false, command: false, profile: false, preset: false, worktree: false },
    timings: durations({ leftMs: null, rightMs: null, deltaMs: null }), populations: { left: "in_progress", right: "in_progress" },
    caveats: ["Fixed sentence."], resources: { cpu: sampled, rss: sampled, runnerWait: "unavailable" },
  };
}

/** Every gated group, whatever the caller was granted: the operation itself must drop what the caller may not see. */
function inspectionOf(run: StoredRun): TestRunResult<"test_run.admin_inspect"> {
  return {
    runId: run.runId, registrationId: run.registrationId, found: true,
    run: {
      runId: run.runId, worktreePath: run.worktreePath, worktreeHead: null, presetId: run.presetId, presetName: "test", phase: run.phase,
      queuedAt: AT, startedAt: null, finishedAt: null, exitCode: null, signal: null, telemetry: null,
      source: { attribution: "pending", processOutcome: null, reasonCodes: [] },
      requesterKind: "agent", command: { executable: "pnpm", args: ["test"], cwd: run.worktreePath }, error: "free text",
    },
    ownership: {
      processGroup: "not_owned", stopping: false, preparing: false, preparationActive: false, preparationCleanupUnconfirmed: false,
      finalizing: false, queueClosed: false, admissionBlockReason: null,
    },
    durableRecord: { write: "committed", phase: run.phase, cleanup: null, finalizedAt: null },
    resolution: { state: "pending", reason: "queued", nextStep: "Wait.", stopEffect: "cancel" },
    audit: [{ at: AT, event: "test_run.admin_stop_requested", requestId: "request-1", operator: null, reason: "stuck run" }],
  };
}

function fixture(options: { configured?: boolean; pool?: StatusWaitPool } = {}) {
  const world = createWorld();
  const mapping = new Map<string, { projectId: ProjectId | null; version: number }>([
    [REG, { projectId: PROJECT_A, version: 5 }], [SIBLING, { projectId: PROJECT_A, version: 6 }], [OTHER, { projectId: PROJECT_B, version: 7 }],
  ]);
  const directory: ProjectDirectoryReader = {
    registration: id => {
      const row = mapping.get(id);
      return row ? { id, projectId: row.projectId, incarnation: 1, mappingVersion: row.version } : null;
    },
    project: id => id === PROJECT_A || id === PROJECT_B ? { id, status: "active" } : null,
    projects: () => [PROJECT_A, PROJECT_B].map(id => ({ id, status: "active" })),
  };
  const slots = new Map<string, { version: number; claim: Claim | null }>();
  const readSlot: ClaimSlotReader["readSlot"] = (registrationId, now) => {
    const row = slots.get(registrationId);
    if (!row) return null;
    if (!row.claim) return { registrationId, version: row.version, claim: null };
    if (now >= row.claim.expiresAt) return { registrationId, version: row.version + 1, claim: null };
    return { registrationId, version: row.version, claim: { ...row.claim, registrationId, version: row.version } };
  };
  /** The slot rules of the claim store: an acquisition and a release each move the version, a renewal does not. */
  const claims = {
    acquire(holder: CoordinationSessionRef, claimId = CLAIM, worktreePath = TREE) {
      slots.set(REG, { version: (slots.get(REG)?.version ?? 0) + 1, claim: { claimId, worktreePath, holder, expiresAt: world.clock.now + 30 * MINUTE } });
    },
    renew() { slots.get(REG)!.claim!.expiresAt = world.clock.now + 30 * MINUTE; },
    release() { const row = slots.get(REG)!; row.version++; row.claim = null; },
  };

  const runs = new Map<string, StoredRun>();
  const calls: string[] = [];
  const grantsSeen: TestRunInspectionGrants[] = [];
  const hooks: {
    prepare?: () => void; beforeCommit?: () => void; enqueued?: (status: TestRunFullStatus) => TestRunFullStatus;
    stopped?: (value: TestRunResult<"test_run.admin_stop">) => TestRunResult<"test_run.admin_stop">; beforeStopCommit?: () => Promise<void> | void;
    read?: (raw: unknown) => unknown; intent?: (found: ReturnType<TestRunOperationPorts["resolveIntent"]>) => ReturnType<TestRunOperationPorts["resolveIntent"]>;
    lookup?: "unavailable" | "ambiguous";
  } = {};
  const leases = { prepared: 0, released: 0 };
  let next = 0;
  const add = (change: Partial<StoredRun> = {}): StoredRun => {
    const run: StoredRun = {
      runId: uuid(++next), registrationId: REG, worktreePath: TREE, presetId: PRESET, args: [], key: undefined, phase: "queued",
      origin: null, intent: null, identity: null, ...change,
    };
    runs.set(run.runId, run);
    return run;
  };
  const statusBase = (run: StoredRun) => ({
    runId: run.runId, registrationId: run.registrationId, worktreePath: run.worktreePath, presetId: run.presetId, phase: run.phase,
    queuePosition: run.phase === "queued" ? 1 : null, queuedAt: AT, startedAt: null, finishedAt: null, exitCode: null, errorCode: null,
    releaseSafe: run.phase === "passed", cursor: `cursor-${run.runId}-${run.phase}`,
  });
  const full = (run: StoredRun): TestRunFullStatus => ({
    view: "full", ...statusBase(run), signal: null,
    source: {
      queuedHead: null, preflightHead: null, finishHead: null, attribution: "pending", queueComparison: "unknown", executionComparison: "unknown",
      processOutcome: null, reasonCodes: [],
    },
  });
  const compact = (run: StoredRun) => ({ view: "compact" as const, ...statusBase(run), source: { attribution: "pending" as const, processOutcome: null } });
  const known = (runId: string): StoredRun => {
    const run = runs.get(runId);
    if (!run) throw new OperationError("not_found", "resource_not_found");
    return run;
  };
  const resolveIntent = (address: TestIntentAddress) => {
    const run = [...runs.values()].find(row => row.intent && row.registrationId === address.registrationId && row.worktreePath === address.worktreePath
      && row.presetId === address.presetId && row.intent.origin.key === address.originalKey && JSON.stringify(row.args) === JSON.stringify(address.args ?? [])
      && row.intent.origin.credentialId === address.credential.credentialId && row.intent.origin.credentialGeneration === address.credential.generation
      && JSON.stringify(row.intent.origin.principal) === JSON.stringify(address.principal));
    if (!run?.intent) return hooks.intent ? hooks.intent(null) : null;
    const result: TestRunResult<"test_run.lookup_intent"> = hooks.lookup ? { outcome: hooks.lookup, releaseSafe: false } : { outcome: "found", status: full(run) };
    const found = { origin: run.intent.origin, mappingVersion: run.intent.mappingVersion, result };
    return hooks.intent ? hooks.intent(found) : found;
  };
  const ports: TestRunOperationPorts = {
    resolveRun(runId) {
      const run = runs.get(runId);
      return run ? { runId, registrationId: run.registrationId, origin: run.origin } : null;
    },
    resolveIntent,
    async prepare(input) {
      calls.push("prepare");
      leases.prepared++;
      hooks.prepare?.();
      return {
        release() { leases.released++; },
        enqueue(identity, commit) {
          expect(world.admission.admitted).toBe(true);
          hooks.beforeCommit?.();
          commit();
          calls.push("enqueue");
          const run = add({
            registrationId: input.registrationId, worktreePath: input.worktreePath, presetId: input.presetId, args: input.args ?? [],
            key: identity.idempotencyKey, origin: identity.session, identity,
            intent: identity.origin && { origin: identity.origin, mappingVersion: identity.mappingVersion },
          });
          return hooks.enqueued ? hooks.enqueued(full(run)) : full(run);
        },
      };
    },
    cancel({ runId }, session, commit) {
      const run = known(runId);
      if (!run.origin || !sameSession(run.origin, session)) throw new OperationError("forbidden", "not_originating_session");
      if (run.phase !== "queued" && run.phase !== "running") throw new OperationError("conflict", "run_terminal");
      commit();
      calls.push("cancel");
      run.phase = "cancelled";
      return full(run);
    },
    async adminStop({ runId, reason }, actor, requestId, commit, recheck) {
      expect(world.admission.admitted).toBe(false);
      const run = known(runId);
      await hooks.beforeStopCommit?.();
      await commit();
      await world.admission.run(() => { recheck(); calls.push(`stop ${requestId} ${reason} ${JSON.stringify(actor)}`); run.phase = "cancelled"; });
      const value: TestRunResult<"test_run.admin_stop"> = {
        requestId, runId, registrationId: run.registrationId, action: "cancel", outcome: "confirmed", reason: "finalized", nextStep: "Nothing to do.",
        waitedMs: 0, before: { phase: "queued", cleanup: null }, after: { phase: "cancelled", cleanup: "not_required" }, durableRecord: null,
      };
      return hooks.stopped ? hooks.stopped(value) : value;
    },
    setLimit({ limit, shortRunSlot = queue.shortRunSlot }) { calls.push(`limit ${limit} ${shortRunSlot}`); return { ...queue, limit, shortRunSlot }; },
    read(request, grants) {
      calls.push(request.operation);
      grantsSeen.push(grants);
      const answer = (): unknown => {
        switch (request.operation) {
          case "test_queue.read": return queue;
          case "test_run.read": return request.input.compact ? compact(known(request.input.runId)) : full(known(request.input.runId));
          case "test_run.logs": return { lines: ["one", "two", "three"].slice(-request.input.limit), truncated: request.input.limit < 3 };
          case "test_run.summary": return entryOf(request.input.runId, known(request.input.runId).registrationId);
          case "test_run.metrics": return metricsOf(request.input.registrationId);
          case "test_run.compare": return comparisonOf(known(request.input.leftRunId), known(request.input.rightRunId));
          case "test_run.admin_inspect": return inspectionOf(known(request.input.runId));
          case "test_run.history_list": return {
            items: [...runs.values()].filter(run => run.registrationId === request.input.registrationId).slice(0, request.input.limit)
              .map(run => entryOf(run.runId, run.registrationId)),
            nextCursor: null, order: "queuedAt_desc_runId_desc",
            selection: { filter: { registrationId: request.input.registrationId, ...window }, scanned: 0, scanLimit: 1, scanLimitReached: false,
              consistency: "live_keyset_not_snapshot" },
            coverage,
          };
        }
      };
      return hooks.read ? hooks.read(answer()) : answer();
    },
  };

  const configured = options.configured === false ? undefined : ports;
  const pool = options.pool ?? new StatusWaitPool();
  const resolver = new SqliteResourceResolver(directory, { reader: { readSlot, readClaim: () => null }, now: () => world.clock.now }, configured ?? null);
  const definitions = createTestRunOperations(configured, pool);
  const registry = new OperationRegistry();
  for (const definition of Object.values(definitions)) registry.register(definition as unknown as Operation<unknown, unknown, object>);
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner({ ...world.runtime({ idempotency }), resolver });

  const grant = (accountId: ReturnType<typeof world.agent>["id"], role: Role, projectId = PROJECT_A) => {
    world.grants.grant({ accountId, role, scope: role === "admin" ? { kind: "installation" } : { kind: "project", projectId } });
  };
  const agent = (name: string, role: Role | null = "operator") => {
    const created = world.agent(name);
    if (role) grant(created.id, role);
    return created;
  };
  const human = (name: string, role: Role | null) => {
    const created = world.human(name);
    if (role) grant(created.id, role);
    return created;
  };
  /** The agent's next request: the credential and its session as the verifier holds them now. */
  const mint = (name: string) => world.boundary("better-auth", "mcp").mint(presented({ bearers: [{ class: "agent_token", secret: `token-${name}` }] }));
  const call = <N extends TestRunOperationId>(id: N, context: AuthenticationContext, input: object, key?: string) =>
    runner.run(definitions[id] as unknown as Operation<unknown, unknown, object>, context, input, { idempotencyKey: key }) as unknown as Promise<RunResult<TestRunResult<N>>>;
  const wait = async (context: AuthenticationContext, input: object, signal?: AbortSignal) =>
    runner.stream(definitions["test_run.wait"] as unknown as StreamOperation<unknown, unknown, TestRunResult<"test_run.wait">>, context, input, { signal });
  /** The run an enqueue stored, with its dispatch recheck as the queue calls it: synchronous, inside an admission of its own. */
  const accept = async (context: AuthenticationContext, input: object = enqueueInput, key?: string) => {
    const result = await call("test_run.enqueue", context, input, key);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const run = runs.get(result.value.runId)!;
    const dispatch = () => world.admission.run(() => {
      try { return run.identity!.recheck(); } catch (error) {
        return error instanceof OperationError ? { category: error.category, reason: error.reason } : { error };
      }
    });
    return { run, dispatch };
  };
  return { world, mapping, slots, claims, runs, calls, grantsSeen, hooks, leases, add, full, definitions, registry, idempotency, runner, pool, grant, agent, human,
    mint, call, wait, accept };
}
type Fixture = ReturnType<typeof fixture>;

const refusal = (category: string, reason: string, effect: PublicOperationError["effect"] = "not_started") =>
  ({ ok: false, error: { category, reason, effect } });
const closeSession = (f: Fixture, credentialId: string) =>
  f.world.verifier.update("agent_token", credentialId, current => ({ ...current, coordinationSession: null }));

describe("test_run.enqueue", () => {
  it("binds the run to the caller's principal, credential, session, mapping and slot, once, inside the lease", async () => {
    const f = fixture(), alice = f.agent("alice");
    const result = await f.call("test_run.enqueue", alice.context, { ...enqueueInput, args: ["--bail"] }, "key-1");
    expect(result).toMatchObject({ ok: true, value: { view: "full", phase: "queued", registrationId: REG, worktreePath: TREE, presetId: PRESET } });
    const [run] = f.runs.values();
    const bound = {
      principal: { kind: "account" as const, accountId: alice.id }, credentialId: alice.credentialId, credentialGeneration: 1, projectId: PROJECT_A,
      worktree: TREE, preset: PRESET, key: "key-1",
    };
    expect(run.identity).toMatchObject({
      principal: bound.principal, credential: { credentialId: alice.credentialId, generation: 1 }, session: alice.session, projectId: PROJECT_A,
      now: f.world.clock.now, mappingVersion: 5, slotVersion: 0, fullAuthority: false, idempotencyKey: "key-1",
      origin: { ...bound, digestVersion: 1, digest: intentOriginDigest(1, bound) },
    });
    expect(f.leases).toEqual({ prepared: 1, released: 1 });
    // A retry answers the retained receipt and enqueues nothing.
    expect(await f.call("test_run.enqueue", f.mint("alice"), { ...enqueueInput, args: ["--bail"] }, "key-1")).toMatchObject({ ok: true, replayed: true });
    expect(f.calls.filter(call => call === "enqueue")).toHaveLength(1);
  });

  it("stores no intent origin for an unkeyed enqueue", async () => {
    const f = fixture(), alice = f.agent("alice");
    const { run } = await f.accept(alice.context);
    expect(run.identity).toMatchObject({ origin: null, idempotencyKey: undefined, session: alice.session });
  });

  it("requires tests:run on a visible registration and a live session, before any preparation", async () => {
    const f = fixture();
    const reader = f.agent("reader", "reader"), stranger = f.agent("stranger", null), alice = f.agent("alice");
    expect(await f.call("test_run.enqueue", reader.context, enqueueInput)).toMatchObject(refusal("forbidden", "permission_denied"));
    expect(await f.call("test_run.enqueue", stranger.context, enqueueInput)).toMatchObject(refusal("not_found", "resource_not_found"));
    expect(await f.call("test_run.enqueue", alice.context, { ...enqueueInput, registrationId: OTHER })).toMatchObject(refusal("not_found", "resource_not_found"));
    // The operator has every permission and no session.
    const sessionless = await f.call("test_run.enqueue", f.world.operator(), enqueueInput);
    expect(sessionless).toMatchObject({ ok: false, error: { category: "unauthenticated", effect: "not_started" } });
    expect(f.calls).toEqual([]);
    expect(f.runs.size).toBe(0);
  });

  it("lets only the holder enqueue on a claimed registration", async () => {
    const f = fixture(), alice = f.agent("alice"), bob = f.agent("bob");
    f.claims.acquire(alice.session);
    expect(await f.call("test_run.enqueue", bob.context, enqueueInput)).toMatchObject(refusal("claim_held", "claim_held_by_another_session"));
    // Full authority is not exempt.
    expect(await f.call("test_run.enqueue", f.world.installation().context, enqueueInput)).toMatchObject(refusal("claim_held", "claim_held_by_another_session"));
    expect(f.calls).toEqual([]);
    expect(await f.call("test_run.enqueue", alice.context, { ...enqueueInput, reservationId: CLAIM })).toMatchObject({ ok: true });
    expect([...f.runs.values()][0].identity).toMatchObject({ slotVersion: 1 });
  });

  it("refuses a claim that appears during preparation before the commit", async () => {
    const f = fixture(), alice = f.agent("alice"), bob = f.agent("bob");
    f.hooks.prepare = () => f.claims.acquire(bob.session);
    expect(await f.call("test_run.enqueue", alice.context, enqueueInput, "key-1")).toMatchObject(refusal("claim_held", "claim_held_by_another_session"));
    expect(f.runs.size).toBe(0);
    expect(f.leases).toEqual({ prepared: 1, released: 1 });
    expect(f.idempotency.entries.size).toBe(0);
  });

  it("compares the slot version strictly up to the commit: a claim that came and went during preparation refuses", async () => {
    const f = fixture(), alice = f.agent("alice"), bob = f.agent("bob");
    f.hooks.prepare = () => { f.claims.acquire(bob.session); f.claims.release(); };
    expect(await f.call("test_run.enqueue", alice.context, enqueueInput)).toMatchObject(refusal("conflict", "resource_changed"));
    expect(f.runs.size).toBe(0);
  });

  it("refuses a stale expectedMappingVersion before the commit and accepts the current one", async () => {
    const f = fixture(), alice = f.agent("alice");
    expect(await f.call("test_run.enqueue", alice.context, { ...enqueueInput, expectedMappingVersion: 4 })).toMatchObject(refusal("conflict", "mapping_version_conflict"));
    expect(f.runs.size).toBe(0);
    expect(await f.call("test_run.enqueue", alice.context, { ...enqueueInput, expectedMappingVersion: 5 })).toMatchObject({ ok: true });
  });

  it("answers an adapter's refusal before its commit as not_started, without a record, and releases the lease", async () => {
    const f = fixture(), alice = f.agent("alice");
    f.hooks.beforeCommit = () => { throw new OperationError("busy", "queue_full"); };
    expect(await f.call("test_run.enqueue", alice.context, enqueueInput, "key-1")).toMatchObject(refusal("busy", "queue_full"));
    expect(f.idempotency.entries.size).toBe(0);
    expect(f.leases.released).toBe(1);
  });

  it("never releases a status of another registration, worktree or preset", async () => {
    for (const change of [{ registrationId: SIBLING }, { worktreePath: TREE_TWO }, { presetId: "node:other" }]) {
      const f = fixture(), alice = f.agent("alice");
      f.hooks.enqueued = status => ({ ...status, ...change });
      const result = await f.call("test_run.enqueue", alice.context, enqueueInput);
      // The run was committed, so the caller is told to inspect rather than to retry.
      expect(result, JSON.stringify(change)).toMatchObject({ ok: false, error: { retry: "inspect_first" } });
      expect(JSON.stringify(result), JSON.stringify(change)).not.toContain(Object.values(change)[0]);
    }
  });
});

describe("dispatch of an accepted run", () => {
  const loseRole = (f: Fixture, id: ReturnType<Fixture["agent"]>["id"]) => { f.world.grants.revokeAll(id); f.grant(id, "reader"); };
  const passes = (f: Fixture) => ({ now: f.world.clock.now });
  const held = { category: "claim_held", reason: "claim_held_by_another_session" };
  const changed = { category: "conflict", reason: "resource_changed" };

  describe("accepted without a claim", () => {
    async function unclaimed() {
      const f = fixture(), alice = f.agent("alice"), bob = f.agent("bob");
      const accepted = await f.accept(alice.context, enqueueInput, "key-1");
      expect(await accepted.dispatch()).toEqual(passes(f));
      return { f, alice, bob, ...accepted };
    }

    it("dispatches after its coordination session closed", async () => {
      const { f, alice, dispatch } = await unclaimed();
      closeSession(f, alice.credentialId);
      // The closed session itself no longer authorizes a request.
      expect(await f.call("test_run.enqueue", alice.context, enqueueInput)).toMatchObject({ ok: false, error: { category: "unauthenticated" } });
      f.world.clock.now += 5 * MINUTE;
      expect(await dispatch()).toEqual(passes(f));
    });

    it("dispatches after another session acquired and released the claim in between", async () => {
      const { f, bob, dispatch } = await unclaimed();
      f.claims.acquire(bob.session);
      expect(await dispatch()).toEqual(held);
      f.claims.release();
      expect(f.slots.get(REG)).toEqual({ version: 2, claim: null });
      expect(await dispatch()).toEqual(passes(f));
    });

    it("dispatches after another session's claim expired in between", async () => {
      const { f, bob, dispatch } = await unclaimed();
      f.claims.acquire(bob.session);
      f.world.clock.now += 30 * MINUTE;
      expect(await dispatch()).toEqual(passes(f));
    });

    it("refuses while another session holds a live claim", async () => {
      const { f, bob, dispatch } = await unclaimed();
      f.claims.acquire(bob.session);
      expect(await dispatch()).toEqual(held);
    });

    it("refuses while the originating session itself holds a claim it acquired later", async () => {
      const { f, alice, dispatch } = await unclaimed();
      f.claims.acquire(alice.session);
      expect(await dispatch()).toEqual(held);
    });

    it("refuses after the registration's mapping moved, within the same project too", async () => {
      const { f, alice, dispatch } = await unclaimed();
      f.mapping.set(REG, { projectId: PROJECT_A, version: 8 });
      expect(await dispatch()).toEqual(changed);
      f.grant(alice.id, "operator", PROJECT_B);
      f.mapping.set(REG, { projectId: PROJECT_B, version: 9 });
      expect(await dispatch()).toEqual(changed);
    });

    it("refuses after tests:run was lost and after the credential was revoked or rotated", async () => {
      const lost = await unclaimed();
      loseRole(lost.f, lost.alice.id);
      expect(await lost.dispatch()).toEqual({ category: "forbidden", reason: "permission_denied" });
      const revoked = await unclaimed();
      revoked.f.world.verifier.revoke("agent_token", revoked.alice.credentialId);
      expect(await revoked.dispatch()).toEqual({ category: "unauthenticated", reason: "credential_no_longer_valid" });
      const rotated = await unclaimed();
      rotated.f.world.verifier.update("agent_token", rotated.alice.credentialId, current => ({ ...current, identity: { ...current.identity, generation: 2 } }));
      expect(await rotated.dispatch()).toEqual({ category: "unauthenticated", reason: "credential_no_longer_valid" });
    });

    it("refuses after the listener that accepted it closed", async () => {
      const { f, dispatch } = await unclaimed();
      f.world.listenerOpen.value = false;
      expect(await dispatch()).toMatchObject({ reason: "listener_closed" });
    });

    it("does not depend on the request that enqueued it: an abort after the answer changes nothing", async () => {
      const f = fixture(), alice = f.agent("alice"), abort = new AbortController();
      const operation = f.definitions["test_run.enqueue"];
      expect(await f.runner.run(operation, alice.context, enqueueInput, { signal: abort.signal })).toMatchObject({ ok: true });
      abort.abort();
      const [run] = f.runs.values();
      expect(await f.world.admission.run(() => run.identity!.recheck())).toEqual(passes(f));
    });
  });

  describe("accepted under a claim", () => {
    async function claimed() {
      const f = fixture(), alice = f.agent("alice"), bob = f.agent("bob");
      f.claims.acquire(alice.session);
      const accepted = await f.accept(alice.context, { ...enqueueInput, reservationId: CLAIM }, "key-1");
      expect(await accepted.dispatch()).toEqual(passes(f));
      return { f, alice, bob, ...accepted };
    }

    it("dispatches under the renewed claim, past the original expiry", async () => {
      const { f, dispatch } = await claimed();
      f.world.clock.now += 20 * MINUTE;
      f.claims.renew();
      f.world.clock.now += 20 * MINUTE;
      expect(await dispatch()).toEqual(passes(f));
    });

    it("refuses after its coordination session closed", async () => {
      const { f, alice, dispatch } = await claimed();
      closeSession(f, alice.credentialId);
      expect(await dispatch()).toEqual({ category: "unauthenticated", reason: "coordination_session_changed" });
    });

    it("refuses after the claim was released, expired, or released and acquired again by the same session", async () => {
      const released = await claimed();
      released.f.claims.release();
      expect(await released.dispatch()).toEqual(changed);
      released.f.claims.acquire(released.alice.session, CLAIM_TWO);
      expect(await released.dispatch()).toEqual(changed);
      const expired = await claimed();
      expired.f.world.clock.now += 30 * MINUTE;
      expect(await expired.dispatch()).toEqual(changed);
    });

    it("refuses once another session holds the claim", async () => {
      const { f, bob, dispatch } = await claimed();
      f.claims.release();
      f.claims.acquire(bob.session, CLAIM_TWO);
      expect(await dispatch()).toEqual(held);
    });

    it("refuses after tests:run was lost and after the credential was revoked", async () => {
      const lost = await claimed();
      loseRole(lost.f, lost.alice.id);
      expect(await lost.dispatch()).toEqual({ category: "forbidden", reason: "permission_denied" });
      const revoked = await claimed();
      revoked.f.world.verifier.revoke("agent_token", revoked.alice.credentialId);
      expect(await revoked.dispatch()).toEqual({ category: "unauthenticated", reason: "credential_no_longer_valid" });
    });
  });
});

describe("test_run.cancel", () => {
  it("cancels from the originating session and replays its retained answer", async () => {
    const f = fixture(), alice = f.agent("alice");
    const { run } = await f.accept(alice.context);
    expect(await f.call("test_run.cancel", alice.context, { runId: run.runId }, "cancel-1")).toMatchObject({ ok: true, replayed: false, value: { phase: "cancelled" } });
    expect(await f.call("test_run.cancel", alice.context, { runId: run.runId }, "cancel-1")).toMatchObject({ ok: true, replayed: true, value: { phase: "cancelled" } });
    expect(f.calls.filter(call => call === "cancel")).toHaveLength(1);
  });

  it("refuses a new session on the same credential", async () => {
    const f = fixture(), alice = f.agent("alice");
    const { run } = await f.accept(alice.context);
    f.world.verifier.update("agent_token", alice.credentialId, current =>
      ({ ...current, coordinationSession: credentialSession("session-new", "agent_token", alice.credentialId) }));
    expect(await f.call("test_run.cancel", f.mint("alice"), { runId: run.runId })).toMatchObject(refusal("forbidden", "not_originating_session"));
    expect(run.phase).toBe("queued");
  });

  it("refuses the rotated credential, in the old context and in a new one with the same session ID", async () => {
    const f = fixture(), alice = f.agent("alice");
    const { run } = await f.accept(alice.context);
    f.world.verifier.update("agent_token", alice.credentialId, current => ({
      ...current, identity: { ...current.identity, generation: 2 },
      coordinationSession: credentialSession(alice.session.id, "agent_token", alice.credentialId, { credentialGeneration: 2 }),
    }));
    expect(await f.call("test_run.cancel", alice.context, { runId: run.runId })).toMatchObject(refusal("unauthenticated", "credential_no_longer_valid"));
    expect(await f.call("test_run.cancel", f.mint("alice"), { runId: run.runId })).toMatchObject(refusal("forbidden", "not_originating_session"));
    expect(run.phase).toBe("queued");
  });

  it("refuses another account, full authority and a run without a stored session", async () => {
    const f = fixture(), alice = f.agent("alice"), bob = f.agent("bob");
    const { run } = await f.accept(alice.context);
    const legacy = f.add();
    const denied = refusal("forbidden", "not_originating_session");
    expect(await f.call("test_run.cancel", bob.context, { runId: run.runId })).toMatchObject(denied);
    expect(await f.call("test_run.cancel", f.world.installation().context, { runId: run.runId })).toMatchObject(denied);
    expect(await f.call("test_run.cancel", alice.context, { runId: legacy.runId })).toMatchObject(denied);
    expect(f.calls).not.toContain("cancel");
  });

  it("refuses a terminal run before its commit and keeps no record of the attempt", async () => {
    const f = fixture(), alice = f.agent("alice");
    const { run } = await f.accept(alice.context);
    run.phase = "passed";
    expect(await f.call("test_run.cancel", alice.context, { runId: run.runId }, "cancel-1")).toMatchObject(refusal("conflict", "run_terminal"));
    expect(f.idempotency.entries.size).toBe(0);
    expect(run.phase).toBe("passed");
  });

  it("masks an unknown run and one of an invisible project alike", async () => {
    const f = fixture(), alice = f.agent("alice");
    const hidden = f.add({ registrationId: OTHER, origin: alice.session });
    for (const runId of [hidden.runId, uuid(999)]) {
      expect(await f.call("test_run.cancel", alice.context, { runId })).toMatchObject(refusal("not_found", "resource_not_found"));
    }
  });
});

describe("test_run.admin_stop", () => {
  const reason = "stuck run";

  it("requires runtime:administer, which the originating operator does not hold", async () => {
    const f = fixture(), alice = f.agent("alice"), maintainer = f.human("maintainer", "maintainer");
    const { run } = await f.accept(alice.context);
    expect(await f.call("test_run.admin_stop", alice.context, { runId: run.runId, reason })).toMatchObject(refusal("forbidden", "permission_denied"));
    expect(run.phase).toBe("queued");
    expect(await f.call("test_run.admin_stop", maintainer.context, { runId: run.runId, reason }))
      .toMatchObject({ ok: true, value: { runId: run.runId, registrationId: REG, action: "cancel", outcome: "confirmed" } });
    expect(f.calls.at(-1)).toContain(JSON.stringify({ kind: "account", accountId: maintainer.id }));
  });

  it("uses the idempotency key as the request ID and stops once for it", async () => {
    const f = fixture(), run = f.add(), maintainer = f.human("maintainer", "maintainer");
    const first = await f.call("test_run.admin_stop", maintainer.context, { runId: run.runId, reason }, "takeover-1");
    expect(first).toMatchObject({ ok: true, replayed: false, value: { requestId: "takeover-1" } });
    expect(await f.call("test_run.admin_stop", maintainer.context, { runId: run.runId, reason }, "takeover-1")).toEqual({ ...first, replayed: true });
    expect(await f.call("test_run.admin_stop", maintainer.context, { runId: run.runId, reason: "another reason" }, "takeover-1"))
      .toMatchObject(refusal("conflict", "idempotency_conflict"));
    expect(f.calls.filter(call => call.startsWith("stop "))).toHaveLength(1);
  });

  it("generates a distinct request ID for an unkeyed stop", async () => {
    const f = fixture(), operator = f.world.operator();
    const ids = [];
    for (const run of [f.add(), f.add()]) {
      const result = await f.call("test_run.admin_stop", operator, { runId: run.runId, reason });
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      ids.push(result.value.requestId);
    }
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses an answer for another run or request", async () => {
    for (const change of [{ runId: uuid(500) }, { requestId: "another-request" }]) {
      const f = fixture(), run = f.add();
      f.hooks.stopped = value => ({ ...value, ...change });
      const result = await f.call("test_run.admin_stop", f.world.operator(), { runId: run.runId, reason }, "takeover-1");
      expect(result, JSON.stringify(change)).toMatchObject({ ok: false, error: { retry: "inspect_first" } });
      expect(JSON.stringify(result), JSON.stringify(change)).not.toContain(Object.values(change)[0]);
    }
  });

  it("stops nothing when the permission is lost before the commit", async () => {
    const f = fixture(), run = f.add(), maintainer = f.human("maintainer", "maintainer");
    f.hooks.beforeStopCommit = () => { f.world.grants.revokeAll(maintainer.id); f.grant(maintainer.id, "reader"); };
    expect(await f.call("test_run.admin_stop", maintainer.context, { runId: run.runId, reason }, "takeover-1")).toMatchObject(refusal("forbidden", "permission_denied"));
    expect(run.phase).toBe("queued");
    expect(f.idempotency.entries.size).toBe(0);
  });

  it("bounds the reason and the wait", async () => {
    const f = fixture(), run = f.add(), operator = f.world.operator();
    for (const input of [{ reason: "ab" }, { reason: "x".repeat(201) }, { reason, waitMs: 120_001 }, { reason, waitMs: -1 }]) {
      expect(await f.call("test_run.admin_stop", operator, { runId: run.runId, ...input }), JSON.stringify(input)).toMatchObject(refusal("invalid_request", "invalid_test_run_input"));
    }
    expect(run.phase).toBe("queued");
  });
});

describe("test_run.lookup_intent", () => {
  const lookup = { ...enqueueInput, originalKey: "key-1", args: ["--bail"] };
  const missing = refusal("not_found", "resource_not_found", null);
  async function enqueued() {
    const f = fixture(), alice = f.agent("alice");
    const { run } = await f.accept(alice.context, { ...enqueueInput, args: ["--bail"] }, "key-1");
    return { f, alice, run };
  }

  it("finds the run for the exact request, also from a later session of the same credential", async () => {
    const { f, alice, run } = await enqueued();
    expect(await f.call("test_run.lookup_intent", alice.context, lookup)).toMatchObject({ ok: true, value: { outcome: "found", status: { runId: run.runId } } });
    f.world.verifier.update("agent_token", alice.credentialId, current =>
      ({ ...current, coordinationSession: credentialSession("session-later", "agent_token", alice.credentialId) }));
    expect(await f.call("test_run.lookup_intent", f.mint("alice"), lookup)).toMatchObject({ ok: true, value: { outcome: "found" } });
  });

  it("answers not_found when any part of the request differs", async () => {
    const { f, alice } = await enqueued();
    for (const change of [{ registrationId: SIBLING }, { worktreePath: TREE_TWO }, { presetId: "node:other" }, { originalKey: "key-2" }, { args: ["--other"] }, { args: undefined }]) {
      const input = { ...lookup, ...change };
      if (input.args === undefined) delete (input as Partial<typeof lookup>).args;
      expect(await f.call("test_run.lookup_intent", alice.context, input), JSON.stringify(change)).toMatchObject(missing);
    }
  });

  it("hides it from another principal, full authority and the rotated credential", async () => {
    const { f, alice } = await enqueued();
    const bob = f.agent("bob");
    expect(await f.call("test_run.lookup_intent", bob.context, lookup)).toMatchObject(missing);
    expect(await f.call("test_run.lookup_intent", f.world.installation().context, lookup)).toMatchObject(missing);
    expect(await f.call("test_run.lookup_intent", f.world.operator(), lookup)).toMatchObject(missing);
    f.world.verifier.update("agent_token", alice.credentialId, current => ({ ...current, identity: { ...current.identity, generation: 2 }, coordinationSession: null }));
    expect(await f.call("test_run.lookup_intent", f.mint("alice"), lookup)).toMatchObject(missing);
  });

  it("masks a proof the adapter returned for another principal or credential, and refuses a forged digest", async () => {
    const { f, alice } = await enqueued();
    f.hooks.intent = found => found && { ...found, origin: { ...found.origin, credentialId: "agent-other" } };
    expect(await f.call("test_run.lookup_intent", alice.context, lookup)).toMatchObject(missing);
    f.hooks.intent = found => found && { ...found, origin: { ...found.origin, principal: { kind: "installation" } } };
    expect(await f.call("test_run.lookup_intent", alice.context, lookup)).toMatchObject(missing);
    f.hooks.intent = found => found && { ...found, origin: { ...found.origin, digest: "0".repeat(64) } };
    expect(await f.call("test_run.lookup_intent", alice.context, lookup)).toMatchObject(refusal("forbidden", "intent_digest_mismatch", null));
  });

  it("answers ambiguous and unavailable with releaseSafe false and no run", async () => {
    const { f, alice, run } = await enqueued();
    for (const outcome of ["ambiguous", "unavailable"] as const) {
      f.hooks.lookup = outcome;
      const result = await f.call("test_run.lookup_intent", alice.context, lookup);
      expect(result).toEqual({ ok: true, replayed: false, value: { outcome, releaseSafe: false } });
      expect(JSON.stringify(result)).not.toContain(run.runId);
    }
  });

  it("answers not_found after the registration's mapping changed", async () => {
    const { f, alice } = await enqueued();
    f.mapping.set(REG, { projectId: PROJECT_A, version: 8 });
    expect(await f.call("test_run.lookup_intent", alice.context, lookup)).toMatchObject(missing);
  });

  it("requires tests:run, not only tests:read", async () => {
    const { f, alice } = await enqueued();
    f.world.grants.revokeAll(alice.id); f.grant(alice.id, "reader");
    expect(await f.call("test_run.lookup_intent", alice.context, lookup)).toMatchObject(refusal("forbidden", "permission_denied", null));
  });

  it("refuses a found status of another worktree or preset", async () => {
    for (const change of [{ registrationId: SIBLING }, { worktreePath: TREE_TWO }, { presetId: "node:other" }]) {
      const { f, alice, run } = await enqueued();
      f.hooks.intent = found => found && { ...found, result: { outcome: "found", status: { ...f.full(run), ...change } } };
      expect(await f.call("test_run.lookup_intent", alice.context, lookup), JSON.stringify(change)).toMatchObject(refusal("internal", "invalid_test_run_result", null));
    }
  });
});

describe("test_run.wait", () => {
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const cursorOf = (run: StoredRun) => `cursor-${run.runId}-${run.phase}`;
  /** The pool wakes a waiter once a second; a wait on a stale cursor answers from its first read. */
  async function opened(f: Fixture, context: AuthenticationContext, input: object, signal?: AbortSignal) {
    const result = await f.wait(context, input, signal);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.events;
  }
  function delivery() {
    const writes: { kind: "commit" | "refuse"; value: unknown }[] = [];
    return { writes, options: {
      eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER,
      commit: (value: object) => { writes.push({ kind: "commit", value }); }, refuse: (value: object) => { writes.push({ kind: "refuse", value }); },
    } };
  }

  it("answers a stale cursor at once with one compact event, then ends and frees its slot", async () => {
    const f = fixture(), run = f.add(), reader = f.agent("reader", "reader");
    const events = await opened(f, reader.context, { runId: run.runId, cursor: "never-issued" });
    expect(await events.next()).toEqual({ done: false, value: { event: { changed: true, status: expect.objectContaining({ view: "compact", runId: run.runId, cursor: cursorOf(run) }) } } });
    run.phase = "passed";
    expect(await events.next()).toEqual({ done: true, value: undefined });
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 0 });
  });

  it("wakes on a cursor change, not before it", async () => {
    const f = fixture(), run = f.add(), reader = f.agent("reader", "reader");
    const events = await opened(f, reader.context, { runId: run.runId, cursor: cursorOf(run) });
    let settled = false;
    const pending = events.next().finally(() => { settled = true; });
    for (let turn = 0; turn < 5; turn++) await settle();
    expect(settled).toBe(false);
    run.phase = "passed";
    expect(await pending).toMatchObject({ done: false, value: { event: { changed: true, status: { phase: "passed" } } } });
  });

  it("answers an unchanged run at its timeout with changed false", async () => {
    const f = fixture(), run = f.add(), reader = f.agent("reader", "reader"), d = delivery();
    const operation = f.definitions["test_run.wait"] as unknown as Operation<unknown, unknown, object>;
    expect(await f.runner.waitRelease(operation, reader.context, { runId: run.runId, cursor: cursorOf(run), timeoutMs: 30 }, d.options)).toEqual({ status: "committed" });
    expect(d.writes).toEqual([{ kind: "commit", value: { changed: false, status: expect.objectContaining({ runId: run.runId, phase: "queued" }) } }]);
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 0 });
  });

  it("decides again at delivery: a lost permission or a moved registration ends the wait without a status", async () => {
    const cases: [string, (f: Fixture, id: ReturnType<Fixture["agent"]>["id"]) => void][] = [
      ["resource_not_found", (f, id) => { f.world.grants.revokeAll(id); }],
      ["resource_changed", f => { f.mapping.set(REG, { projectId: PROJECT_A, version: 8 }); }],
    ];
    for (const [reason, change] of cases) {
      const f = fixture(), run = f.add(), reader = f.agent("reader", "reader");
      const events = await opened(f, reader.context, { runId: run.runId, cursor: "never-issued" });
      change(f, reader.id);
      const item = await events.next();
      expect(item, reason).toMatchObject({ done: false, value: { error: { reason } } });
      expect(JSON.stringify(item), reason).not.toContain("cursor");
      expect(await events.next()).toEqual({ done: true, value: undefined });
      expect(f.pool.diagnostics()).toMatchObject({ waiters: 0 });
    }
  });

  it("shares the four waits of one session with project waits, and frees them on abort", async () => {
    const f = fixture(), run = f.add(), reader = f.agent("reader", "reader"), abort = new AbortController();
    // Two project waits of the same caller, under the key `project.wait` uses.
    const binding = callerBinding({ actor: { kind: "agent", accountId: reader.id }, mode: "better-auth", listener: "mcp", evidence: null, coordinationSession: reader.session });
    const projects = [f.pool.openProject(PROJECT_A, binding), f.pool.openProject(PROJECT_B, binding)];
    for (const project of projects) expect(typeof project).toBe("object");
    const input = { runId: run.runId, cursor: cursorOf(run) };
    await opened(f, reader.context, input, abort.signal);
    await opened(f, reader.context, input, abort.signal);
    const busy = { ok: false, error: { category: "busy", reason: "too_many_waiters", retry: "retry" } };
    expect(await f.wait(reader.context, input)).toMatchObject(busy);
    // Another session is not affected, and a run never counts as a project of the same name.
    const other = f.agent("other", "reader");
    await (await opened(f, other.context, input)).return!();
    abort.abort();
    for (let turn = 0; turn < 5; turn++) await settle();
    expect(f.pool.diagnostics(binding)).toMatchObject({ waiters: 2 });
    await (await opened(f, reader.context, input)).return!();
    f.pool.close();
  });

  it("opens at most sixteen waits for the controller", async () => {
    const f = fixture(), run = f.add();
    const input = { runId: run.runId, cursor: cursorOf(run) };
    const streams = [];
    for (let index = 0; index < 16; index++) streams.push(await opened(f, f.agent(`reader-${index}`, "reader").context, input));
    expect(await f.wait(f.agent("late", "reader").context, input)).toMatchObject({ ok: false, error: { category: "busy", reason: "too_many_waiters" } });
    for (const stream of streams) await stream.return!();
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 0 });
    await (await opened(f, f.agent("later", "reader").context, input)).return!();
  });

  it("bounds the timeout and requires tests:read", async () => {
    const f = fixture(), run = f.add(), stranger = f.agent("stranger", null), secrets = f.agent("secrets", "secrets");
    const input = { runId: run.runId, cursor: "c" };
    expect(await f.wait(secrets.context, { ...input, timeoutMs: 20_001 })).toMatchObject({ ok: false, error: { reason: "invalid_test_run_input" } });
    expect(await f.wait(secrets.context, input)).toMatchObject({ ok: false, error: { category: "forbidden", reason: "permission_denied" } });
    expect(await f.wait(stranger.context, input)).toMatchObject({ ok: false, error: { category: "not_found" } });
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 0 });
  });
});

describe("reads", () => {
  const inputs = (run: string, second: string): [TestRunOperationId, object][] => [
    ["test_run.read", { runId: run }], ["test_run.logs", { runId: run }], ["test_run.summary", { runId: run }],
    ["test_run.history_list", { registrationId: REG, ...window }], ["test_run.metrics", { registrationId: REG, ...window }],
    ["test_run.compare", { leftRunId: run, rightRunId: second }], ["test_run.admin_inspect", { runId: run }],
  ];

  it("serves every read to a reader, and denies a member without tests:read and a stranger before the adapter", async () => {
    const f = fixture(), first = f.add(), second = f.add();
    const reader = f.agent("reader", "reader"), secrets = f.agent("secrets", "secrets"), stranger = f.agent("stranger", null);
    for (const [id, input] of inputs(first.runId, second.runId)) {
      expect(await f.call(id, reader.context, input), id).toMatchObject({ ok: true });
      const before = f.calls.length;
      expect(await f.call(id, secrets.context, input), id).toMatchObject(refusal("forbidden", "permission_denied", null));
      expect(await f.call(id, stranger.context, input), id).toMatchObject(refusal("not_found", "resource_not_found", null));
      expect(f.calls.length, id).toBe(before);
    }
  });

  it("declares logs:read for logs beside tests:read, and tests:read on both compared runs", () => {
    const { definitions } = fixture();
    const permission = (value: string, resource: string) => ({ kind: "project", permission: value, resource });
    expect(definitions["test_run.logs"].requirement.require).toMatchObject({ kind: "all", of: [permission("tests:read", "run"), permission("logs:read", "run")] });
    expect(definitions["test_run.compare"].requirement.require).toMatchObject({ kind: "all", of: [permission("tests:read", "left"), permission("tests:read", "right")] });
    for (const id of ["test_run.read", "test_run.summary", "test_run.admin_inspect"] as const) {
      expect(definitions[id].requirement.require, id).toMatchObject(permission("tests:read", "run"));
    }
    for (const id of ["test_run.history_list", "test_run.metrics"] as const) {
      expect(definitions[id].requirement.require, id).toMatchObject(permission("tests:read", "registration"));
    }
  });

  it("compares two runs only when the caller may read both", async () => {
    const f = fixture(), mine = f.add(), theirs = f.add({ registrationId: OTHER }), reader = f.agent("reader", "reader");
    const compare = (leftRunId: string, rightRunId: string) => f.call("test_run.compare", reader.context, { leftRunId, rightRunId });
    expect(await compare(mine.runId, theirs.runId)).toMatchObject(refusal("not_found", "resource_not_found", null));
    expect(await compare(theirs.runId, mine.runId)).toMatchObject(refusal("not_found", "resource_not_found", null));
    f.grant(reader.id, "reader", PROJECT_B);
    expect(await compare(mine.runId, theirs.runId)).toMatchObject({ ok: true, value: { left: { summary: { runId: mine.runId } }, right: { summary: { runId: theirs.runId } } } });
  });

  it("reads the view that was asked for and refuses the other one", async () => {
    const f = fixture(), run = f.add(), reader = f.agent("reader", "reader");
    expect(await f.call("test_run.read", reader.context, { runId: run.runId, compact: true })).toMatchObject({ ok: true, value: { view: "compact" } });
    f.hooks.read = () => f.full(run);
    expect(await f.call("test_run.read", reader.context, { runId: run.runId, compact: true })).toMatchObject(refusal("internal", "invalid_test_run_result", null));
  });

  it("releases no command, arguments, directory, environment or output on a status read", async () => {
    const f = fixture(), run = f.add(), reader = f.agent("reader", "reader");
    f.hooks.read = raw => ({ ...raw as object, command: "pnpm test", logs: ["secret"] });
    const result = await f.call("test_run.read", reader.context, { runId: run.runId });
    expect(result).toMatchObject(refusal("internal", "invalid_test_run_result", null));
    expect(JSON.stringify(result)).not.toMatch(/pnpm|secret/);
  });

  it("refuses an answer for another run or registration, and more rows than were asked for", async () => {
    const f = fixture(), run = f.add(), second = f.add(), foreign = f.add({ registrationId: SIBLING });
    const operator = f.world.operator(), invalid = refusal("internal", "invalid_test_run_result", null);
    const cases: [TestRunOperationId, object, unknown][] = [
      ["test_run.read", { runId: run.runId }, f.full(second)],
      ["test_run.summary", { runId: run.runId }, entryOf(second.runId, REG)],
      ["test_run.metrics", { registrationId: REG, ...window }, metricsOf(SIBLING)],
      ["test_run.compare", { leftRunId: run.runId, rightRunId: second.runId }, comparisonOf(second, run)],
      ["test_run.admin_inspect", { runId: run.runId }, inspectionOf(second)],
      ["test_run.admin_inspect", { runId: run.runId }, { ...inspectionOf(run), run: inspectionOf(second).run }],
      ["test_run.logs", { runId: run.runId, limit: 1 }, { lines: ["one", "two"], truncated: false }],
    ];
    for (const [id, input, raw] of cases) {
      f.hooks.read = () => raw;
      expect(await f.call(id, operator, input), id).toMatchObject(invalid);
    }
    const history = (items: unknown[]) => (raw: unknown) => ({ ...raw as object, items });
    f.hooks.read = history([entryOf(foreign.runId, SIBLING)]);
    expect(await f.call("test_run.history_list", operator, { registrationId: REG, ...window })).toMatchObject(invalid);
    f.hooks.read = history([entryOf(run.runId, REG), entryOf(second.runId, REG)]);
    expect(await f.call("test_run.history_list", operator, { registrationId: REG, ...window, limit: 1 })).toMatchObject(invalid);
  });
});

describe("test_run.admin_inspect", () => {
  /** The caller's grants as the adapter saw them, and the gated fields the caller received. */
  async function inspected(f: Fixture, context: AuthenticationContext, run: StoredRun) {
    const result = await f.call("test_run.admin_inspect", context, { runId: run.runId });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const { value } = result;
    return { grants: f.grantsSeen.at(-1), fields: [...["requesterKind", "command", "error"].filter(key => key in value.run!), ...("audit" in value ? ["audit"] : [])] };
  }

  it("gates holder, config, logs and audit fields by the caller's own permissions, whatever the adapter returned", async () => {
    const f = fixture(), run = f.add();
    // Reader: config:read and logs:read. Operator: also claims:manage. Maintainer: also runtime:administer.
    expect(await inspected(f, f.agent("reader", "reader").context, run)).toEqual({ grants: { ...nothing, config: true, logs: true }, fields: ["command", "error"] });
    expect(await inspected(f, f.agent("operator", "operator").context, run))
      .toEqual({ grants: { holder: true, config: true, logs: true, audit: false }, fields: ["requesterKind", "command", "error"] });
    const all = { grants: { holder: true, config: true, logs: true, audit: true }, fields: ["requesterKind", "command", "error", "audit"] };
    expect(await inspected(f, f.human("maintainer", "maintainer").context, run)).toEqual(all);
    expect(await inspected(f, f.world.operator(), run)).toEqual(all);
  });

  it("takes the grants of the run's own project, not of another one", async () => {
    const f = fixture(), run = f.add(), maintainer = f.human("maintainer", "maintainer");
    f.world.grants.revokeAll(maintainer.id);
    f.grant(maintainer.id, "maintainer", PROJECT_B); f.grant(maintainer.id, "reader", PROJECT_A);
    expect((await inspected(f, maintainer.context, run)).fields).toEqual(["command", "error"]);
  });

  it("passes no inspection grant to any other read", async () => {
    const f = fixture(), run = f.add();
    await f.call("test_run.read", f.world.operator(), { runId: run.runId });
    expect(f.grantsSeen).toEqual([nothing]);
  });
});

describe("the test queue", () => {
  it("shows counts to every member of a project and to nobody else", async () => {
    const f = fixture();
    expect(await f.call("test_queue.read", f.agent("reader", "reader").context, {})).toEqual({ ok: true, replayed: false, value: queue });
    expect(await f.call("test_queue.read", f.agent("stranger", null).context, {})).toMatchObject(refusal("forbidden", "permission_denied", null));
    expect(await f.call("test_queue.read", f.world.installation().context, {})).toMatchObject({ ok: true });
  });

  it("requires settings:write on the installation to set the limit, and accepts no idempotency key", async () => {
    const f = fixture(), maintainer = f.human("maintainer", "maintainer"), admin = f.human("admin", "admin");
    expect(await f.call("test_queue.set", maintainer.context, { limit: 4 })).toMatchObject(refusal("forbidden", "permission_denied"));
    expect(await f.call("test_queue.set", admin.context, { limit: 4 }, "key-1")).toMatchObject({ ok: false, error: { category: "invalid_request", effect: "not_started" } });
    for (const limit of [0, 17, 1.5]) expect(await f.call("test_queue.set", admin.context, { limit })).toMatchObject(refusal("invalid_request", "invalid_test_run_input"));
    expect(f.calls).toEqual([]);
    expect(await f.call("test_queue.set", admin.context, { limit: 4 })).toMatchObject({ ok: true, value: { limit: 4 } });
    expect(await f.call("test_queue.set", admin.context, { limit: 4, shortRunSlot: true })).toMatchObject({ ok: true, value: { limit: 4, shortRunSlot: true } });
    expect(f.calls).toEqual(["limit 4 false", "limit 4 true"]);
  });
});

describe("composition of the definitions", () => {
  it("excludes the worker and offline listeners from all fourteen", async () => {
    const f = fixture();
    expect(f.registry.ids()).toHaveLength(14);
    for (const id of f.registry.ids()) {
      expect(f.registry.get(id)?.excludedListeners, id).toEqual(["worker", "offline"]);
    }
    expect(await f.call("test_queue.read", f.world.installation("worker").context, {})).toMatchObject(refusal("not_found", "operation_not_registered", null));
  });

  it("refuses every operation as unavailable, with nothing started, when no queue is configured", async () => {
    const f = fixture({ configured: false }), session = f.world.installation().context;
    const runId = uuid(1), reg = { registrationId: REG };
    const inputs: Record<TestRunOperationId, object> = {
      "test_run.enqueue": enqueueInput, "test_run.read": { runId }, "test_run.logs": { runId }, "test_run.cancel": { runId },
      "test_run.wait": { runId, cursor: "c" }, "test_run.history_list": { ...reg, ...window }, "test_run.summary": { runId },
      "test_run.metrics": { ...reg, ...window }, "test_run.compare": { leftRunId: runId, rightRunId: uuid(2) },
      "test_run.lookup_intent": { ...enqueueInput, originalKey: "key-1" }, "test_run.admin_inspect": { runId },
      "test_run.admin_stop": { runId, reason: "stuck run" }, "test_queue.read": {}, "test_queue.set": { limit: 2 },
    };
    for (const [id, input] of Object.entries(inputs) as [TestRunOperationId, TestRunInput<TestRunOperationId>][]) {
      const mutation = f.registry.get(id)?.kind === "mutation";
      const result = id === "test_run.wait" ? await f.wait(session, input) : await f.call(id, session, input);
      expect(result, id).toMatchObject(refusal("unavailable", "test_runs_unavailable", mutation ? "not_started" : null));
    }
  });
});
