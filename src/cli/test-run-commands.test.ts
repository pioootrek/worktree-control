import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adminSocket from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { OperationError, publicError } from "../server/modules/operations";
import { resolveAppPaths } from "../server/paths";
import { testRunMutationIds, testRunOperationIds, type TestRunMutationId, type TestRunOperationId } from "../shared/contracts/test-run-operations";
import { decodeTestRunResult } from "../shared/contracts/test-run-results";
import { OPERATOR_SESSION_FILE_NAME, saveOperatorSession } from "./coordination-file";
import { parseTestRunCommand, parseTestRunWait, runTestRunCommand, runTestRunWait, TEST_RUN_WAIT_USAGE, testRunWrite } from "./test-run-commands";

const RUN = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21", OTHER_RUN = "8b1c7d50-8c1d-4a7e-9a55-0c9f0e6f7a11";
const KEY = "retry-1", CURSOR = "t1.first";
const SESSION_ID = "11111111-2222-4333-8444-555555555555", SECRET_HEX = "0123456789abcdef".repeat(4);
const SESSION = Object.freeze({ sessionId: SESSION_ID, secret: `wcs_${SESSION_ID}_${SECRET_HEX}`, installationId: "c".repeat(64), mode: "token" as const, policyGeneration: 3 });
const FROM = "2026-12-20T00:00:00.000Z", TO = "2026-12-21T00:00:00.000Z", QUEUED = "2026-12-20T10:00:00.000Z";

const base = { runId: RUN, registrationId: "reg", worktreePath: "/tree", presetId: "node:test", phase: "queued", queuePosition: 1, queuedAt: QUEUED,
  startedAt: null, finishedAt: null, exitCode: null, errorCode: null, releaseSafe: false, cursor: "t1.second" };
const full = { view: "full", ...base, signal: null, source: { queuedHead: "abcdef1", preflightHead: null, finishHead: null, attribution: "pending",
  queueComparison: "unknown", executionComparison: "unknown", processOutcome: null, reasonCodes: [] } };
const compact = { view: "compact", ...base, source: { attribution: "pending", processOutcome: null } };
const queue = { limit: 2, shortRunSlot: false, running: 1, shortRunning: 0, queued: 0, available: 1, admissionAvailable: true };
const each = <T>(keys: readonly string[], value: T) => Object.fromEntries(keys.map(key => [key, value]));
const durations = ["queueMs", "prepareMs", "processMs", "cleanupMs", "finalizationMs", "totalMs"];
const populations = ["completed_execution", "cancelled", "timed_out", "interrupted", "in_progress", "rejected", "other_incomplete"];
const resourceStates = ["pending", "sampled", "partial", "unavailable", "unsupported", "legacy_unknown"];
const entry = (runId: string, registrationId = "reg") => ({ detailAvailable: true, summary: {
  version: 1, runId, registrationId, presetId: "node:test", worktreePath: "/tree", commandDigest: "a".repeat(64), profileDigest: "b".repeat(64),
  sourceIdentity: { head: "abcdef1", statusDigest: "empty", dirty: false }, queuedAt: QUEUED, startedAt: null, finishedAt: null, phase: "queued",
  processOutcome: null, attribution: "pending", sourceReasonCodes: [], exitCode: null, signal: null,
  telemetry: { version: 1, availability: "observed", admittedAt: null, prepareFinishedAt: null, spawnedAt: null, exitedAt: null, stopRequestedAt: null,
    cleanupStartedAt: null, cleanupFinishedAt: null, finalizationStartedAt: null, finalizedAt: null, recoveredAt: null,
    durations: { ...each(durations, null), runnerWaitMs: null }, termination: "unknown", cleanup: "unknown",
    resources: { version: 1, source: "linux_proc_process_group", cpuNormalization: "one_core_100_percent", coverage: "sampled_members_remaining_in_owned_pgid",
      status: "pending", intervalMs: null, sampleCount: 0, attemptCount: 0, missingSampleCount: 0, partialSampleCount: 0, cpuIntervalCount: 0,
      observedCpuWindowMs: 0, peakSampledRssBytes: null, peakSampledCpuPercent: null, peakSampledProcessCount: null, firstSampledAt: null, lastSampledAt: null, reasons: [] } },
} });
const coverage = { records: 1, bytes: 1, evicted: 0, lastPrunedAt: null, oldestQueuedAt: QUEUED, newestQueuedAt: QUEUED, maintenancePending: false,
  historicalCompleteness: "not_guaranteed", policy: each(["maxAgeMs", "perProjectRecords", "perProjectBytes", "globalRecords", "globalBytes", "maxRecordBytes", "pruneBatch"], 1) };
const history = (registrationId = "reg", from = FROM) => ({ items: [entry(RUN, registrationId)], nextCursor: null, order: "queuedAt_desc_runId_desc", coverage,
  selection: { filter: { registrationId, from, to: TO }, scanned: 1, scanLimit: 100, scanLimitReached: false, consistency: "live_keyset_not_snapshot" } });
const statistic = { medianMs: null, p95Ms: null, valid: 0, missing: 1, denominator: 1 };
const peaks = each(populations, { median: null, p95: null, valid: 0, missing: 1, denominator: 1, statuses: each(resourceStates, 0), sampleCount: 0, cpuIntervalCount: 0 });
const metrics = (registrationId = "reg") => ({
  selection: { filter: { registrationId, from: FROM, to: TO }, scanned: 1, scanLimit: 100, truncated: false, matched: 1, order: "queuedAt_desc_runId_desc" },
  processOutcomes: each(["passed", "failed", "cancelled", "timed_out", "interrupted", "unknown"], 0),
  sourceAttributions: each(["pending", "observed_match", "changed", "uncertain", "legacy_unknown"], 0),
  populations: each(populations, { count: 0, durations: each(durations, statistic) }), coverage,
  method: { median: "sorted_midpoint_mean", p95: "nearest_rank_ceil_0.95_n", missing: "excluded_not_zero", population: "per_run_not_daily_percentiles" },
  resources: { cpu: { metric: "peak_sampled_cpu_percent", unit: "percent_one_core", populations: peaks },
    rss: { metric: "peak_sampled_summed_rss", unit: "bytes", populations: peaks }, runnerWait: "unavailable" },
});
const delta = { left: null, right: null, delta: null, interpretation: "descriptive_sampled_peaks_only" };
const compare = (left: string, right: string) => ({ left: entry(left), right: entry(right), caveats: [],
  differences: each(["source", "command", "profile", "preset", "worktree"], false), timings: each(durations, { leftMs: null, rightMs: null, deltaMs: null }),
  populations: { left: "in_progress", right: "in_progress" }, resources: { cpu: delta, rss: delta, runnerWait: "unavailable" } });
const inspect = (runId = RUN) => ({ runId, registrationId: "reg", found: false, run: null, ownership: null, durableRecord: null,
  resolution: { state: "unresolved", reason: "run_not_found", nextStep: "None.", stopEffect: "none" } });
const stopped = (requestId = KEY, runId = RUN) => ({ requestId, runId, registrationId: "reg", action: "cancel", outcome: "confirmed", reason: "finalized",
  nextStep: "None.", waitedMs: 5, before: { phase: "running", cleanup: null }, after: { phase: "cancelled", cleanup: "confirmed" }, durableRecord: null });

const enqueue = { registrationId: "reg", worktreePath: "/tree", presetId: "node:test" };
const window = { registrationId: "reg", from: FROM, to: TO };
interface Case { input: Record<string, unknown>; answer: object; wrong: Array<[string, object]> }
/** Per operation: a request, its answer, and valid answers of the same operation to some other request. */
const cases: Record<TestRunOperationId, Case> = {
  "test_run.enqueue": { input: { ...enqueue, args: ["--shard=1/2"], reservationId: OTHER_RUN }, answer: full, wrong: [["another registration", { ...full, registrationId: "other" }],
    ["another worktree", { ...full, worktreePath: "/other" }], ["another preset", { ...full, presetId: "node:lint" }]] },
  "test_run.read": { input: { runId: RUN }, answer: full, wrong: [["another run", { ...full, runId: OTHER_RUN }], ["the other view", compact]] },
  "test_run.logs": { input: { runId: RUN, limit: 1 }, answer: { lines: ["one"], truncated: true }, wrong: [["more lines than asked", { lines: ["one", "two"], truncated: false }]] },
  "test_run.cancel": { input: { runId: RUN }, answer: full, wrong: [["another run", { ...full, runId: OTHER_RUN }]] },
  "test_run.wait": { input: { runId: RUN, cursor: CURSOR }, answer: { changed: true, status: compact }, wrong: [["another run", { changed: true, status: { ...compact, runId: OTHER_RUN } }],
    ["a change with the sent cursor", { changed: true, status: { ...compact, cursor: CURSOR } }], ["no change with a new cursor", { changed: false, status: compact }]] },
  "test_run.history_list": { input: window, answer: history(), wrong: [["another registration", history("other")], ["another window", history("reg", "2026-12-19T00:00:00.000Z")],
    ["a run of another registration", { ...history(), items: [entry(RUN, "other")] }]] },
  "test_run.summary": { input: { runId: RUN }, answer: entry(RUN), wrong: [["another run", entry(OTHER_RUN)]] },
  "test_run.metrics": { input: window, answer: metrics(), wrong: [["another registration", metrics("other")]] },
  "test_run.compare": { input: { leftRunId: RUN, rightRunId: OTHER_RUN }, answer: compare(RUN, OTHER_RUN), wrong: [["swapped sides", compare(OTHER_RUN, RUN)]] },
  "test_run.lookup_intent": { input: { ...enqueue, originalKey: KEY }, answer: { outcome: "found", status: full },
    wrong: [["another preset's run", { outcome: "found", status: { ...full, presetId: "node:lint" } }]] },
  "test_run.admin_inspect": { input: { runId: RUN }, answer: inspect(), wrong: [["another run", inspect(OTHER_RUN)]] },
  "test_run.admin_stop": { input: { runId: RUN, reason: "stuck run" }, answer: stopped(), wrong: [["another run", stopped(KEY, OTHER_RUN)], ["another request", stopped("retry-2")]] },
  "test_queue.read": { input: {}, answer: queue, wrong: [["an unknown field", { ...queue, owner: "x" }]] },
  "test_queue.set": { input: { limit: 2, shortRunSlot: false }, answer: queue, wrong: [["another limit", { ...queue, limit: 3 }], ["another short-run slot", { ...queue, shortRunSlot: true }]] },
};
const ids = testRunOperationIds;
const keyed = testRunMutationIds.filter(id => id !== "test_queue.set");
const sessionRequired: readonly TestRunOperationId[] = ["test_run.enqueue", "test_run.cancel"];
const unbound: readonly TestRunOperationId[] = ["test_run.admin_inspect", "test_run.admin_stop"];

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

const stdin = (input: unknown) => (async function* () { yield typeof input === "string" ? input : JSON.stringify(input); })();
function fixture(online = true) {
  const root = mkdtempSync(join(tmpdir(), "cli-test-run-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  if (online) {
    const lock = acquireControllerLock(paths.controllerLockPath);
    cleanup.push(() => lock.release());
    mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  }
  const lines: string[] = [], errors: string[] = [];
  const output = { write(line: string) { lines.push(line); }, reportError(line: string) { errors.push(line); } };
  const run = (operation: string, input: unknown, ...flags: string[]) => runTestRunCommand([operation, "--input-stdin", ...flags,
    "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], output, stdin(input));
  return { root, paths, lines, errors, output, run };
}
type Fixture = ReturnType<typeof fixture>;
interface Seen { path: string; headers: Record<string, string | string[] | undefined>; body: unknown }
/** A fake controller on the private socket. `null` drops the connection after the request was received. */
async function controller(f: Fixture, reply: (seen: Seen) => { status?: number; body: unknown } | null) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    request.on("end", () => {
      const entry = { path: request.url!, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
      seen.push(entry);
      const answer = reply(entry);
      if (!answer) { request.socket.destroy(); return; }
      response.writeHead(answer.status ?? 200, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
  chmodSync(f.paths.adminSocketPath, 0o600);
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return seen;
}
const answerAll = (f: Fixture) => controller(f, ({ path }) => ({ body: cases[path.slice("/api/operations/".length) as TestRunOperationId].answer }));
/** The refusal, checked to carry no part of the session secret. */
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error("expected a refusal"); }, (cause: unknown) => cause as Error & { error?: unknown });
  expect(`${JSON.stringify(error.error)}${error.message}${error.stack}`).not.toContain(SECRET_HEX);
  return error.error;
}

describe("test-run arguments and bounded input", () => {
  it("takes exactly the fourteen operation IDs and has no inspect, stop or bare alias", async () => {
    expect(Object.keys(cases).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const parsed = await parseTestRunCommand([id, "--input-stdin"], stdin(cases[id].input));
      // The input is sent as given, so the controller's defaults and its key fingerprint stay the only ones.
      expect(parsed, id).toMatchObject({ operation: id, key: undefined });
      expect(parsed.input, id).toEqual(cases[id].input);
      expect(decodeTestRunResult(id, cases[id].answer), id).toEqual(cases[id].answer);
    }
    const f = fixture(false);
    for (const args of [[], ["inspect", RUN], ["stop", RUN, "--reason", "stuck run"], ["inspect", "--input-stdin"], ["stop", "--input-stdin"], ["enqueue", "--input-stdin"],
      ["test_run.stop", "--input-stdin"], ["test_preset.list", "--input-stdin"], ["__proto__", "--input-stdin"]]) {
      expect(await refusal(runTestRunCommand(args, f.output, stdin({ runId: RUN }))), args.join(" ")).toMatchObject({ category: "invalid_request", reason: "invalid_test_run_input", effect: null });
    }
    expect(existsSync(f.paths.dataDirectory)).toBe(false);
  });

  it("accepts a key only for enqueue, cancel and administrative stop, in the controller's grammar", async () => {
    for (const id of ids) {
      const parse = (key: string) => parseTestRunCommand([id, "--input-stdin", "--idempotency-key", key], stdin(cases[id].input));
      if (keyed.some(name => name === id)) {
        for (const key of ["k", "A._:-9", "x".repeat(128)]) expect((await parse(key)).key, id).toBe(key);
        for (const key of ["", "x".repeat(129), "with space", "clé", "--data-dir"]) expect(await refusal(parse(key)), `${id} ${key}`).toMatchObject({ reason: "invalid_test_run_input", effect: "not_started" });
      } else {
        expect(await refusal(parse(KEY)), id).toMatchObject({ category: "invalid_request", reason: "invalid_test_run_input", effect: testRunWrite(id) ? "not_started" : null });
      }
    }
  });

  it("refuses unknown or repeated flags, literal JSON, a terminal, malformed JSON and foreign fields before any lock or socket", async () => {
    const f = fixture(), seen = await answerAll(f), request = vi.spyOn(adminSocket, "requestAdminSocket");
    const id = "test_run.cancel", input = JSON.stringify({ runId: RUN });
    const invalid = { category: "invalid_request", reason: "invalid_test_run_input", effect: "not_started" };
    for (const args of [[id], [id, "--input-stdin", "--input-stdin"], [id, "--input-stdin", "--json", input], [id, "--input-stdin", RUN], [id, "--input-stdin", "--data-dir"],
      [id, "--input-stdin", "--data-dir", "--state-dir"], [id, "--input-stdin", "--idempotency-key", KEY, "--idempotency-key", KEY]]) {
      expect(await refusal(runTestRunCommand(args, f.output, stdin(input))), args.join(" ")).toMatchObject(invalid);
    }
    expect(await refusal(runTestRunCommand([id, "--input-stdin"], f.output, Object.assign(stdin(input), { isTTY: true })))).toMatchObject(invalid);
    for (const text of ["", "{", "[]", "null", `{"runId":"${OTHER_RUN}","runId":"${RUN}"}`, `${input}${input}`, JSON.stringify({ runId: "run-1" }),
      ...["registrationId", "sessionId", "owner", "token", "idempotencyKey"].map(name => JSON.stringify({ runId: RUN, [name]: "x" }))]) {
      expect(await refusal(f.run(id, text)), text).toMatchObject(invalid);
    }
    expect(seen).toEqual([]); expect(request).not.toHaveBeenCalled(); expect(f.lines).toEqual([]);
  });

  it("bounds standard input at 64 KiB for preset arguments and 16 KiB otherwise, and stops reading there", async () => {
    // The largest arguments the contract admits: 32 of 256 units, two bytes each in UTF-8.
    const args = Array.from({ length: 32 }, () => "é".repeat(256));
    expect(Buffer.byteLength(JSON.stringify(args))).toBeGreaterThan(16 * 1024);
    for (const id of ["test_run.enqueue", "test_run.lookup_intent"] as const) {
      expect((await parseTestRunCommand([id, "--input-stdin"], stdin({ ...cases[id].input, args }))).input).toMatchObject({ args });
    }
    for (const id of ids) {
      const limit = id === "test_run.enqueue" || id === "test_run.lookup_intent" ? 64 * 1024 : 16 * 1024;
      let chunks = 0;
      const destroy = vi.fn();
      const endless = Object.assign((async function* () { for (;;) { chunks++; yield Buffer.alloc(1024, 0x20); } })(), { destroy });
      expect(await refusal(parseTestRunCommand([id, "--input-stdin"], endless)), id)
        .toMatchObject({ category: "payload_too_large", reason: "request_too_large", effect: testRunWrite(id) ? "not_started" : null });
      expect(chunks, id).toBe(limit / 1024 + 1); expect(destroy).toHaveBeenCalledOnce();
    }
  });
});

describe("test-run on the private operator socket", () => {
  it("sends every operation once to its own path with the exact input, the key and the saved session, and prints the DTO", async () => {
    const f = fixture(), seen = await answerAll(f);
    saveOperatorSession(f.paths.stateDirectory, SESSION);
    for (const id of ids) {
      const hasKey = keyed.some(name => name === id), bound = !unbound.includes(id);
      await f.run(id, cases[id].input, ...(hasKey ? ["--idempotency-key", KEY] : []));
      const { path, body, headers } = seen.at(-1)!;
      expect({ path, body }, id).toEqual({ path: `/api/operations/${id}`, body: cases[id].input });
      expect(headers["idempotency-key"], id).toBe(hasKey ? KEY : undefined);
      expect(headers["coordination-session"], id).toBe(bound ? SESSION.secret : undefined);
      expect(headers["coordination-operator"], id).toBe(bound ? `${SESSION.installationId}.token.3` : undefined);
      expect(headers.authorization, id).toBeUndefined();
      expect(JSON.parse(f.lines.at(-1)!), id).toEqual(cases[id].answer);
    }
    expect(seen).toHaveLength(14); expect(f.lines).toHaveLength(14); expect(f.errors).toEqual([]);
    expect(f.lines.join()).not.toContain(SECRET_HEX);
  });

  it("requires the saved session for enqueue and cancel only", async () => {
    const f = fixture(), seen = await answerAll(f);
    for (const id of ids) {
      if (sessionRequired.includes(id)) {
        expect(await refusal(f.run(id, cases[id].input)), id).toMatchObject({ category: "not_found", reason: "operator_session_missing", effect: "not_started" });
        continue;
      }
      // Without a key the controller names the administrative stop, so any request ID in the answer is its own.
      await f.run(id, cases[id].input);
      expect(seen.at(-1)!.headers["coordination-session"], id).toBeUndefined();
      expect(seen.at(-1)!.headers["idempotency-key"], id).toBeUndefined();
    }
    expect(seen.map(({ path }) => path)).toEqual(ids.filter(id => !sessionRequired.includes(id)).map(id => `/api/operations/${id}`));
  });

  it.each([
    ["an unreadable session file", (f: Fixture) => writeFileSync(join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME), "not a session", { mode: 0o600 })],
    ["a session the controller no longer accepts", (f: Fixture) => { saveOperatorSession(f.paths.stateDirectory, SESSION); }],
  ])("keeps admin_inspect and admin_stop usable with %s", async (_name, prepare) => {
    const f = fixture(); prepare(f);
    const dead = publicError(new OperationError("unauthenticated", "coordination_session_not_live"));
    const seen = await controller(f, ({ path, headers }) => headers["coordination-session"] ? { status: 401, body: { error: dead } }
      : { body: cases[path.slice("/api/operations/".length) as TestRunOperationId].answer });
    for (const id of [...sessionRequired, "test_run.read"] as const) expect(await refusal(f.run(id, cases[id].input)), id).toBeDefined();
    expect(f.lines).toEqual([]);
    seen.length = 0;
    await f.run("test_run.admin_inspect", { runId: RUN });
    await f.run("test_run.admin_stop", { runId: RUN, reason: "stuck run" }, "--idempotency-key", KEY);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([inspect(), stopped()]);
    expect(seen.map(({ headers }) => headers["coordination-session"])).toEqual([undefined, undefined]);
  });

  const wrong = ids.flatMap(id => cases[id].wrong.map(([name, answer]): [TestRunOperationId, string, object] => [id, name, answer]));
  it.each(wrong)("%s refuses a valid answer for %s", async (id, _name, answer) => {
    // The fixture must be a DTO the contract accepts, except the unknown queue field, or the target check is not what refuses it.
    if (id !== "test_queue.read") expect(() => decodeTestRunResult(id, answer)).not.toThrow();
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SESSION);
    await controller(f, () => ({ body: answer }));
    expect(await refusal(f.run(id, cases[id].input, ...(id === "test_run.admin_stop" ? ["--idempotency-key", KEY] : [])))).toMatchObject(testRunWrite(id)
      ? { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } : { reason: "admin_invalid_response", effect: null });
    expect(f.lines).toEqual([]);
  });

  it("passes a typed refusal through and never repeats the request", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SESSION);
    const error = publicError(new OperationError("forbidden", "not_originating_session", { effect: "not_started" }));
    const seen = await controller(f, () => ({ status: 403, body: { error } }));
    expect(await refusal(f.run("test_run.cancel", { runId: RUN }))).toEqual(error);
    expect(seen).toHaveLength(1); expect(f.lines).toEqual([]);
  });

  it("reports an enqueue whose answer was lost as unknown, and lookup_intent finds it with the original key", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SESSION);
    const accepted = new Map<unknown, Seen>();
    const seen = await controller(f, request => {
      if (request.path.endsWith("enqueue")) { accepted.set(request.headers["idempotency-key"], request); return null; }
      const { originalKey } = request.body as { originalKey: string };
      return { body: accepted.has(originalKey) ? { outcome: "found", status: full } : { outcome: "unavailable", releaseSafe: false } };
    });
    expect(await refusal(f.run("test_run.enqueue", enqueue, "--idempotency-key", KEY)))
      .toMatchObject({ category: "outcome_unknown", reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" });
    expect(seen).toHaveLength(1);
    await f.run("test_run.lookup_intent", { ...enqueue, originalKey: KEY });
    await f.run("test_run.lookup_intent", { ...enqueue, originalKey: "never-sent" });
    expect(f.lines.map(line => JSON.parse(line))).toEqual([{ outcome: "found", status: full }, { outcome: "unavailable", releaseSafe: false }]);
  });

  it("reports a committed write whose output failed as committed", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SESSION); await answerAll(f);
    const broken = { write() { throw new Error("EPIPE"); }, reportError() {} };
    expect(await refusal(runTestRunCommand(["test_run.cancel", "--input-stdin", "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory], broken, stdin({ runId: RUN }))))
      .toMatchObject({ reason: "output_unavailable", effect: "committed" });
  });

  it("gives the wait and the administrative stop their own deadlines, and only history the larger answer", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SESSION); await answerAll(f);
    const request = vi.spyOn(adminSocket, "requestAdminSocket");
    const limits = async (id: TestRunOperationId, input = cases[id].input) => { await f.run(id, input); return request.mock.lastCall!.slice(2, 4); };
    const ordinary = 256 * 1024;
    expect(await limits("test_run.wait")).toEqual([35_000, ordinary]);
    expect(await limits("test_run.admin_stop")).toEqual([45_000, ordinary]);
    expect(await limits("test_run.admin_stop", { runId: RUN, reason: "stuck run", waitMs: 0 })).toEqual([15_000, ordinary]);
    expect(await limits("test_run.admin_stop", { runId: RUN, reason: "stuck run", waitMs: 120_000 })).toEqual([135_000, ordinary]);
    expect(await limits("test_run.history_list")).toEqual([15_000, 1024 * 1024]);
    for (const id of ["test_run.enqueue", "test_run.metrics", "test_queue.set"] as const) expect(await limits(id), id).toEqual([15_000, ordinary]);
  });

  it("without a controller refuses every operation, and opens no database and leaves no lock", async () => {
    const f = fixture(false);
    for (const id of ids) {
      expect(await refusal(f.run(id, cases[id].input)), id).toMatchObject({ category: "unavailable", reason: "controller_unavailable", effect: testRunWrite(id) ? "not_started" : null });
      expect(existsSync(f.paths.databasePath), id).toBe(false);
      expect(existsSync(f.paths.controllerLockPath), id).toBe(false);
    }
    expect(f.lines).toEqual([]);
  });
});

it("names exactly the four writes", () => {
  const writes: TestRunMutationId[] = ["test_run.enqueue", "test_run.cancel", "test_run.admin_stop", "test_queue.set"];
  expect(ids.filter(testRunWrite).sort()).toEqual([...writes].sort());
});

describe("test-run wait", () => {
  /** An inspection of a found run; the fake controller fills in the run ID. */
  const inspected = (phase: string, state: string, reason: string, run: object = {}) => ({
    registrationId: "reg", found: true, resolution: { state, reason, nextStep: "None.", stopEffect: "none" },
    run: { worktreePath: "/tree", worktreeHead: "abcdef1", presetId: "node:test", presetName: "test", phase, queuedAt: QUEUED, startedAt: null,
      finishedAt: null, exitCode: null, signal: null, telemetry: null, source: { attribution: "pending", processOutcome: null, reasonCodes: [] }, ...run },
    ownership: { processGroup: "not_owned", stopping: false, preparing: false, preparationActive: false, preparationCleanupUnconfirmed: false,
      finalizing: false, queueClosed: false, admissionBlockReason: null },
    durableRecord: { write: "committed", phase, cleanup: null, finalizedAt: null },
  });
  type Inspected = ReturnType<typeof inspected>;
  const of = (inspection: Inspected, runId: string) => ({ ...inspection, runId, run: { ...inspection.run, runId } });
  const ended = (processOutcome: string) => ({ startedAt: QUEUED, finishedAt: TO, exitCode: processOutcome === "passed" ? 0 : 1, error: null,
    source: { attribution: "observed_match", processOutcome, reasonCodes: [] } });
  const queued = inspected("queued", "pending", "queued"), running = inspected("running", "pending", "running", { startedAt: QUEUED });
  const passed = inspected("passed", "confirmed", "finalized", ended("passed"));
  const failed = inspected("failed", "confirmed", "finalized", { ...ended("failed"), error: "exit code 1" });
  const finalizing = inspected("failed", "pending", "finalizing", ended("failed"));
  const refused = (...args: ConstructorParameters<typeof OperationError>) => {
    const error = publicError(new OperationError(...args));
    return { status: error.status, body: { error } };
  };
  const unknown = refused("not_found", "resource_not_found");
  const systemError = (code: string) => Object.assign(new Error("connect"), { code });

  /** A fake clock: only sleeping moves it. `onSleep` gets the time before each pause. */
  function waiter(f: Fixture, onSleep: (at: number) => void = () => undefined) {
    const clock = { ms: 0 };
    const wait = (...args: string[]) => runTestRunWait([...args, "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory], f.output.write,
      { now: () => clock.ms, sleep: async ms => { onSleep(clock.ms); clock.ms += ms; } });
    return { clock, wait };
  }
  /** Answers each run with its next inspection; the last one repeats. */
  const inspections = (f: Fixture, runs: Record<string, Inspected[]>) => controller(f, ({ body }) => {
    const { runId } = body as { runId: string }, answers = runs[runId];
    if (!answers) return unknown;
    return { body: of(answers.length > 1 ? answers.shift()! : answers[0]!, runId) };
  });

  it("takes 1 to 16 distinct run IDs and its three options, and refuses any other form with the usage before a store, lock or socket", async () => {
    expect(parseTestRunWait([RUN, OTHER_RUN, RUN])).toEqual({ runIds: [RUN, OTHER_RUN], timeoutSeconds: 3_600, dataDir: undefined, stateDir: undefined });
    expect(parseTestRunWait([RUN, "--timeout-seconds", "14400", "--data-dir", "/data", "--state-dir", "/state"]))
      .toEqual({ runIds: [RUN], timeoutSeconds: 14_400, dataDir: "/data", stateDir: "/state" });
    const many = Array.from({ length: 17 }, (_, index) => `4f9a8b8e-3c51-4c55-9a0f-${String(index).padStart(12, "0")}`);
    expect(parseTestRunWait(many.slice(1)).runIds).toHaveLength(16);

    const f = fixture(false), request = vi.spyOn(adminSocket, "requestAdminSocket");
    for (const args of [[], many, ["run-1"], [RUN, ""], [RUN, "--reason", "x"], [RUN, "--input-stdin"], [RUN, "--timeout-seconds"], [RUN, "--data-dir", "--state-dir"],
      ...["0", "14401", "1.5", "-1", "1e3", "abc"].map(seconds => [RUN, "--timeout-seconds", seconds]),
      [RUN, "--timeout-seconds", "5", "--timeout-seconds", "6"]]) {
      // The fixture's directories keep a parsing regression away from the host's own controller.
      await expect(runTestRunWait([...args, "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory], f.output.write), args.join(" ")).rejects.toThrow(TEST_RUN_WAIT_USAGE);
    }
    expect(request).not.toHaveBeenCalled(); expect(f.lines).toEqual([]);
    expect(existsSync(f.paths.dataDirectory)).toBe(false); expect(existsSync(f.paths.stateDirectory)).toBe(false);
  });

  it("prints one compact line per run as soon as it is finalized, over unbound inspections only", async () => {
    const f = fixture(), printed: number[] = [];
    saveOperatorSession(f.paths.stateDirectory, SESSION);
    const seen = await inspections(f, { [RUN]: [queued, running, finalizing, passed], [OTHER_RUN]: [running, passed] });
    const { clock, wait } = waiter(f, () => { printed.push(f.lines.length); });
    expect(await wait(RUN, OTHER_RUN)).toBe(0);
    expect(printed).toEqual([0, 1, 1]); expect(clock.ms).toBe(9_000);
    const line = { presetId: "node:test", worktreePath: "/tree", phase: "passed", exitCode: 0, processOutcome: "passed", attribution: "observed_match",
      startedAt: QUEUED, finishedAt: TO, error: null, resolution: "confirmed", reason: "finalized" };
    expect(f.lines).toEqual([JSON.stringify({ runId: OTHER_RUN, ...line }), JSON.stringify({ runId: RUN, ...line })]);
    expect(seen).toHaveLength(6);
    for (const { path, body, headers } of seen) {
      expect(path).toBe("/api/operations/test_run.admin_inspect"); expect(Object.keys(body as object)).toEqual(["runId"]);
      for (const name of ["coordination-session", "coordination-operator", "idempotency-key"]) expect(headers[name]).toBeUndefined();
    }
  });

  it.each<[string, number, Record<string, Inspected[]>, number, object[]]>([
    ["every run passed", 0, { [RUN]: [passed], [OTHER_RUN]: [passed] }, 0, [{ runId: RUN, resolution: "confirmed" }, { runId: OTHER_RUN, resolution: "confirmed" }]],
    ["a run finished without passing", 4, { [RUN]: [failed], [OTHER_RUN]: [passed] }, 0, [{ runId: RUN, phase: "failed", exitCode: 1, error: "exit code 1", resolution: "confirmed" }, { runId: OTHER_RUN }]],
    ["a run was still pending at the timeout, before one that failed", 2, { [RUN]: [running], [OTHER_RUN]: [failed] }, 100_000,
      [{ runId: OTHER_RUN, phase: "failed" }, { runId: RUN, phase: "running", resolution: "pending", reason: "running" }]],
    ["a run is unknown, before one that is pending", 3, { [RUN]: [running] }, 100_000,
      [{ runId: OTHER_RUN, phase: null, presetId: null, resolution: "unresolved", reason: "run_not_found" }, { runId: RUN, resolution: "pending" }]],
    ["the owner of an interrupted run was lost", 3, { [RUN]: [inspected("interrupted", "unresolved", "ownership_lost_after_restart")], [OTHER_RUN]: [passed] }, 0,
      [{ runId: RUN, phase: "interrupted", resolution: "unresolved", reason: "ownership_lost_after_restart" }, { runId: OTHER_RUN }]],
    ["the cleanup of a run that still says running failed", 3, { [RUN]: [running, inspected("running", "unresolved", "process_cleanup_unconfirmed")], [OTHER_RUN]: [passed] }, 3_000,
      [{ runId: OTHER_RUN }, { runId: RUN, phase: "running", resolution: "unresolved", reason: "process_cleanup_unconfirmed" }]],
  ])("answers when %s with exit code %i", async (_name, code, runs, elapsed, lines) => {
    const f = fixture(); await inspections(f, runs);
    const { clock, wait } = waiter(f);
    expect(await wait(RUN, OTHER_RUN, "--timeout-seconds", "100")).toBe(code);
    expect(clock.ms).toBe(elapsed);
    expect(f.lines.map(line => JSON.parse(line))).toEqual(lines.map(line => expect.objectContaining(line)));
  });

  it("reports a run whose record is gone, and an error text the controller withholds", async () => {
    const f = fixture(), withheld = of(failed, OTHER_RUN);
    await controller(f, ({ body }) => ({ body: (body as { runId: string }).runId === RUN ? inspect() : { ...withheld, run: { ...withheld.run, error: undefined } } }));
    expect(await waiter(f).wait(RUN, OTHER_RUN)).toBe(3);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([
      expect.objectContaining({ runId: RUN, phase: null, resolution: "unresolved", reason: "run_not_found" }),
      expect.objectContaining({ runId: OTHER_RUN, phase: "failed", error: null, resolution: "confirmed" })]);
  });

  it("survives a controller that shuts down, is away and starts again within a minute", async () => {
    const f = fixture(), request = vi.spyOn(adminSocket, "requestAdminSocket");
    for (const code of ["ECONNRESET", "EPIPE", "ENOENT", "ECONNREFUSED", "admin_timeout"]) request.mockRejectedValueOnce(systemError(code));
    const closing = [refused("busy", "listener_capacity"), refused("unavailable", "release_not_eligible"), refused("unauthenticated", "listener_closed"),
      refused("unavailable", "request_cancelled", { retry: "retry" }), refused("unavailable", "database_unavailable")];
    await controller(f, () => closing.shift() ?? { body: of(passed, RUN) });
    const { clock, wait } = waiter(f);
    expect(await wait(RUN)).toBe(0);
    expect(clock.ms).toBe(30_000); expect(closing).toEqual([]);
  });

  it("counts each outage on its own and gives up on one that lasts a minute", async () => {
    const f = fixture(), request = vi.spyOn(adminSocket, "requestAdminSocket");
    await controller(f, () => ({ body: of(running, RUN) }));
    for (let index = 0; index < 15; index++) request.mockRejectedValueOnce(systemError("ECONNREFUSED"));
    const { clock, wait } = waiter(f, at => { if (at === 45_000) request.mockRejectedValue(systemError("ECONNREFUSED")); });
    expect(await refusal(wait(RUN))).toMatchObject({ category: "unavailable", reason: "controller_unavailable" });
    expect(clock.ms).toBe(48_000 + 60_000); expect(f.lines).toEqual([]);
  });

  it("without a controller gives up after a minute, and opens no database and takes no lock", async () => {
    const f = fixture(false), { clock, wait } = waiter(f, () => { expect(existsSync(f.paths.controllerLockPath)).toBe(false); });
    expect(await refusal(wait(RUN))).toMatchObject({ category: "unavailable", reason: "controller_unavailable" });
    expect(clock.ms).toBe(60_000);
    expect(existsSync(f.paths.dataDirectory)).toBe(false); expect(existsSync(f.paths.stateDirectory)).toBe(false);
  });

  it("reports a run as pending when the timeout ends during an outage", async () => {
    const f = fixture(false), { clock, wait } = waiter(f);
    expect(await wait(RUN, "--timeout-seconds", "30")).toBe(2);
    expect(clock.ms).toBe(30_000);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([expect.objectContaining({ runId: RUN, phase: null, resolution: "pending", reason: null })]);
  });

  it("bounds each read by the time left and starts none after the timeout", async () => {
    const f = fixture(), { clock, wait } = waiter(f), request = vi.spyOn(adminSocket, "requestAdminSocket");
    // The first answer takes longer than the whole wait.
    const seen = await controller(f, () => { clock.ms += 10_000; return { body: of(running, RUN) }; });
    expect(await wait(RUN, OTHER_RUN, "--timeout-seconds", "5")).toBe(2);
    expect(request.mock.calls.map(call => call[2])).toEqual([5_000]);
    expect(seen).toHaveLength(1); expect(clock.ms).toBe(10_000);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([
      expect.objectContaining({ runId: RUN, phase: "running", resolution: "pending" }), expect.objectContaining({ runId: OTHER_RUN, phase: null, resolution: "pending" })]);
  });

  it("fails at once on another account's socket, a refusal and a foreign answer", async () => {
    const f = fixture(), request = vi.spyOn(adminSocket, "requestAdminSocket");
    const forbidden = refused("forbidden", "permission_denied"), answers = [forbidden, { body: of(passed, OTHER_RUN) }, { body: full }];
    await controller(f, () => answers.shift()!);
    const { clock, wait } = waiter(f);
    request.mockRejectedValueOnce(systemError("EACCES"));
    expect(await refusal(wait(RUN))).toMatchObject({ category: "unavailable", reason: "admin_socket_denied" });
    expect(await refusal(wait(RUN))).toEqual(forbidden.body.error);
    for (let index = 0; index < 2; index++) expect(await refusal(wait(RUN))).toMatchObject({ reason: "admin_invalid_response" });
    expect(clock.ms).toBe(0); expect(f.lines).toEqual([]);
  });
});
