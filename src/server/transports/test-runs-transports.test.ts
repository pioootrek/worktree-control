// test-tier: heavy (child processes, network listeners, durable SQLite stores)
import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTestRunWait } from "@/cli/test-run-commands";
import { listenAdminSocket } from "@/server/admin-socket";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { testRunPorts } from "@/server/bootstrap/test-runs";
import { iso, NOW } from "@/server/modules/operations/adapters/credential-verifier-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "@/server/modules/operations/knowledge-writes-fixture";
import { TEST_RUN_WAIT_MAX_MS, testRunMutationIds } from "@/shared/contracts/test-run-operations";
import { TEST_QUEUE_RESOURCE_URI } from "./operations-mcp-resources";
import { TEST_RUN_TOOLS } from "./test-run-expectations-fixture";
import {
  COMMAND_SENTINEL, eventually, FAILING, HELD, OUTPUT_SENTINEL, QUICK, released, testRunTransports, type Outcome, type TestRunTransports,
} from "./test-run-transports-fixture";
import { storedCredentials } from "../../../tests/support/stored-state";

/**
 * The fourteen test-run operations (D3-7) as a caller sees them on
 * `/api/operations/<id>` and `/mcp/operations`: real listeners, composition,
 * store, Git repository, job manager and process groups. Agents hold project
 * roles in better-auth mode; the installation token acts in token mode.
 * Behaviour both transports share runs on each of them.
 */
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
});

const TRANSPORTS = ["api", "mcp"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WRITES: readonly string[] = testRunMutationIds;
const KEYED = ["test_run_admin_stop", "test_run_cancel", "test_run_enqueue"];
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};

async function world(mode: Mode = "better-auth") {
  const f = await knowledgeFixture(mode, { grants }); fixtures.push(f);
  const w = await testRunTransports(f, { build: buildOperationsRuntime, ports: testRunPorts, defer: close => { cleanups.push(close); } });
  /** An agent's token, with one role on the registration's project unless `role` is null. */
  const agent = async (id: string, role: "reader" | "operator" | null = "operator") => {
    await f.agent(id, role === null ? [] : [[role, w.projectId]]);
    return f.agents.get(id)!;
  };
  const revoke = (credential: string) => f.admitted(() => {
    expect(storedCredentials(f.store).revokeCredential(credential.slice(4, 40), iso(f.clock.now), "fixture")).toBe(true);
  });
  const claim = () => f.admitted(() => f.store.claimSlots().readSlot(w.registrationId, f.clock.now)?.claim ?? null);
  return { ...w, f, agent, revoke, claim };
}
type World = Awaited<ReturnType<typeof world>>;

/**
 * A refusal's five public fields and nothing else: no path, output, command,
 * credential or stack. Every refused write states that its effect never began.
 */
function refusal(w: World, outcome: Outcome<unknown>, category: string, status: number, reason: string, retry = "none",
  effect: string | null = outcome.ok || !WRITES.includes(outcome.operation) ? null : "not_started") {
  if (outcome.ok) throw new Error(`expected a refusal: ${outcome.text}`);
  expect(outcome.error, outcome.text).toEqual(answer(category, status, reason, retry, effect));
  expectSafe(w, outcome.text);
  expect(outcome.text).not.toContain(w.f.root);
}
/** A comparison names `command` only as an equality flag, so a boolean under a forbidden key is no leak. */
function expectSafe(w: World, text: string) {
  for (const secret of [OUTPUT_SENTINEL, COMMAND_SENTINEL, process.execPath, w.f.installationSecret, ...w.f.agents.values()]) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/\bat [^"]*\.[jt]s:\d|node_modules|"(stack|command|args|cwd|logs|lines|actor|owner|session|credentialId|environment\w*)":(?!true|false)/);
}
const waiters = (w: TestRunTransports) => w.service.statusWaitDiagnostics().waiters;
const window = () => ({ from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() });

describe("catalogue of the test-run operations", () => {
  it("lists each tool exactly once, with a key only on enqueue, cancel and admin_stop, and the queue second among the resources", async () => {
    const w = await world();
    const credential = await w.agent("agent-a", "reader");
    const listed = (await w.rpc(credential, "tools/list", {}).reply).body as
      { result: { tools: Array<{ name: string; inputSchema: { additionalProperties: boolean; properties: Record<string, { pattern?: string; minLength?: number; maxLength?: number }> } }> } };
    const tools = listed.result.tools.filter(tool => /^test_(run|queue)_/.test(tool.name));
    expect(tools.map(tool => tool.name).sort()).toEqual(TEST_RUN_TOOLS);
    expect(tools.filter(tool => "idempotencyKey" in tool.inputSchema.properties).map(tool => tool.name).sort()).toEqual(KEYED);
    expect(tools.every(tool => tool.inputSchema.additionalProperties === false)).toBe(true);
    // Lead decision (D3-7): one key grammar for every keyed operation, admin_stop included.
    const schemas = KEYED.map(name => tools.find(tool => tool.name === name)!.inputSchema.properties.idempotencyKey!);
    for (const schema of schemas) {
      expect(schema).toEqual(schemas[0]);
      const accepted = new RegExp(schema.pattern!);
      for (const key of ["x", ":lead", ".", "k".repeat(128)]) expect(accepted.test(key), key).toBe(true);
      for (const key of ["", "bad key", "k".repeat(129)]) expect(accepted.test(key), key).toBe(false);
    }

    const resources = (await w.rpc(credential, "resources/list", {}).reply).body as { result: { resources: Array<{ uri: string }> } };
    expect(resources.result.resources.slice(0, 2).map(resource => resource.uri)).toEqual(["worktree-switcher://projects", TEST_QUEUE_RESOURCE_URI]);
    const queue = (await w.rpc(credential, "resources/read", { uri: TEST_QUEUE_RESOURCE_URI }).reply).body as { result: { contents: Array<{ text: string }> } };
    expect(JSON.parse(queue.result.contents[0]!.text)).toEqual(released(await w.unbound("api", credential).call("test_queue.read", {})));
  });

  it("answers no retired or misspelled name on either transport", async () => {
    const w = await world();
    const credential = await w.agent("agent-a");
    for (const operation of ["test_run.list", "test_run.run", "test_queue.status"]) {
      expect((await w.post(credential, operation, "{}").reply).status, operation).toBe(404);
      const call = (await w.rpc(credential, "tools/call", { name: operation.replace(".", "_"), arguments: {} }).reply).body as { result?: { isError?: boolean }; error?: object };
      expect(call.error ?? call.result?.isError, operation).toBeTruthy();
    }
    for (const name of ["run_test", "get_test_run", "cancel_test_run", "wait_for_status_change"]) {
      const call = (await w.rpc(credential, "tools/call", { name, arguments: {} }).reply).body as { result?: { isError?: boolean }; error?: object };
      expect(call.error ?? call.result?.isError, name).toBeTruthy();
    }
    expect(await w.runs()).toEqual([]);
  });
});

describe.each(TRANSPORTS)("test runs over %s", transport => {
  it("enqueues once per key, returns the retained answer to a retry and refuses the key for another request", async () => {
    const w = await world();
    const caller = await w.open(transport, await w.agent("agent-a"));
    const first = released(await caller.call("test_run.enqueue", w.input(HELD), "enqueue-1"));
    expect(first).toMatchObject({ view: "full", registrationId: w.registrationId, worktreePath: w.repository, presetId: HELD, releaseSafe: false });
    await w.running(first.runId);
    // The run has moved on; the retry still gets the answer of the one enqueue.
    expect(released(await caller.call("test_run.enqueue", w.input(HELD), "enqueue-1"))).toEqual(first);
    refusal(w, await caller.call("test_run.enqueue", w.input(QUICK), "enqueue-1"), "conflict", 409, "idempotency_conflict");
    refusal(w, await caller.call("test_run.enqueue", w.input(HELD, { args: ["--other"] }), "enqueue-1"), "conflict", 409, "idempotency_conflict");
    expect(await w.runs()).toHaveLength(1);
    w.releaseHeld();
    expect((await w.finished(first.runId)).phase).toBe("passed");
    expect(w.spawned()).toHaveLength(1);
  });

  it("releases a finished run through every read without its output, command or arguments; only logs carry output", async () => {
    const w = await world();
    const caller = await w.open(transport, await w.agent("agent-a"));
    const passed = released(await caller.call("test_run.enqueue", w.input(QUICK, { args: ["--viewport"] }))).runId;
    await w.finished(passed);
    const failed = released(await caller.call("test_run.enqueue", w.input(FAILING))).runId;
    await w.finished(failed);
    const reader = w.unbound(transport, await w.agent("agent-b", "reader"));
    const read = async <N extends Parameters<typeof reader.call>[0]>(operation: N, input: object) => {
      const outcome = await reader.call(operation, input);
      const value = released(outcome);
      expectSafe(w, outcome.text);
      return value;
    };
    expect(await read("test_run.read", { runId: passed })).toMatchObject({ view: "full", phase: "passed", exitCode: 0, releaseSafe: true, source: { attribution: "observed_match", processOutcome: "passed" } });
    expect(await read("test_run.read", { runId: failed, compact: true })).toMatchObject({ view: "compact", phase: "failed", exitCode: 3, releaseSafe: true });
    expect(await read("test_run.summary", { runId: passed })).toMatchObject({ summary: { runId: passed, registrationId: w.registrationId }, detailAvailable: true });
    const selection = { registrationId: w.registrationId, ...window() };
    const page = await read("test_run.history_list", { ...selection, limit: 1 });
    expect(page.items.map(item => item.summary.runId)).toEqual([failed]);
    const rest = await read("test_run.history_list", { ...selection, limit: 1, cursor: page.nextCursor });
    expect(rest.items.map(item => item.summary.runId)).toEqual([passed]);
    expect(await read("test_run.metrics", selection)).toMatchObject({ selection: { matched: 2 }, processOutcomes: { passed: 1, failed: 1 } });
    expect(await read("test_run.compare", { leftRunId: passed, rightRunId: failed })).toMatchObject({ differences: { command: true, preset: true, worktree: false } });
    expect(await read("test_queue.read", {})).toMatchObject({ running: 0, queued: 0 });
    // Inspection without runtime:administer or claims:manage: no audit, no requester.
    const inspection = await reader.call("test_run.admin_inspect", { runId: passed });
    expect(released(inspection)).toMatchObject({ runId: passed, found: true, durableRecord: { phase: "passed" } });
    expect(released(inspection)).not.toHaveProperty("audit");
    expect(released(inspection).run).not.toHaveProperty("requesterKind");
    const logs = released(await reader.call("test_run.logs", { runId: passed, limit: 1 }));
    expect(logs.lines).toEqual([OUTPUT_SENTINEL]);
  });

  it("hides runs from an account without the project's role and refuses writes to a reader", async () => {
    const w = await world();
    const caller = await w.open(transport, await w.agent("agent-a"));
    const { runId } = released(await caller.call("test_run.enqueue", w.input()));
    await w.finished(runId);
    const outsider = await w.open(transport, await w.agent("agent-b", null));
    const absent = randomUUID();
    for (const id of [runId, absent]) {
      for (const operation of ["test_run.read", "test_run.logs", "test_run.summary", "test_run.admin_inspect", "test_run.cancel"] as const) {
        refusal(w, await outsider.call(operation, { runId: id }), "not_found", 404, "resource_not_found");
      }
      refusal(w, await outsider.call("test_run.wait", { runId: id, cursor: "unobserved" }), "not_found", 404, "resource_not_found");
    }
    refusal(w, await outsider.call("test_run.enqueue", w.input()), "not_found", 404, "resource_not_found");
    const reader = await w.open(transport, await w.agent("agent-c", "reader"));
    refusal(w, await reader.call("test_run.enqueue", w.input()), "forbidden", 403, "permission_denied");
    refusal(w, await reader.call("test_run.cancel", { runId }), "forbidden", 403, "permission_denied");
    refusal(w, await reader.call("test_run.admin_stop", { runId, reason: "not allowed" }), "forbidden", 403, "permission_denied");
    refusal(w, await reader.call("test_queue.set", { limit: 2 }), "forbidden", 403, "permission_denied");
    expect(await w.runs()).toHaveLength(1);
  });

  it("cancels only from the originating session, returns the retained answer and stays truthful until cleanup", async () => {
    const w = await world();
    const credential = await w.agent("agent-a");
    const caller = await w.open(transport, credential);
    const { runId } = released(await caller.call("test_run.enqueue", w.input(HELD)));
    await w.running(runId);
    // The same credential in another session, and another operator of the project.
    refusal(w, await (await w.open(transport, credential)).call("test_run.cancel", { runId }), "forbidden", 403, "not_originating_session");
    refusal(w, await (await w.open(transport, await w.agent("agent-b"))).call("test_run.cancel", { runId }), "forbidden", 403, "not_originating_session");
    const cancelled = released(await caller.call("test_run.cancel", { runId }, "cancel-1"));
    expect(cancelled).toMatchObject({ runId, phase: "running", releaseSafe: false });
    expect((await w.finished(runId)).phase).toBe("cancelled");
    expect(released(await caller.call("test_run.cancel", { runId }, "cancel-1"))).toEqual(cancelled);
    refusal(w, await caller.call("test_run.cancel", { runId }, "cancel-2"), "conflict", 409, "run_terminal");
    expect(released(await caller.call("test_run.read", { runId }))).toMatchObject({ phase: "cancelled", releaseSafe: true });
  });

  it("requires a live session to enqueue, and a closed one can no longer cancel its run", async () => {
    const w = await world();
    const credential = await w.agent("agent-a");
    const refused = await w.unbound(transport, credential).call("test_run.enqueue", w.input());
    expect(refused).toMatchObject({ ok: false, error: { category: "unauthenticated", status: 401 } });
    expect(await w.runs()).toEqual([]);
    const caller = await w.open(transport, credential);
    const { runId } = released(await caller.call("test_run.enqueue", w.input(HELD)));
    await w.running(runId);
    await caller.close();
    expect(await caller.call("test_run.cancel", { runId })).toMatchObject({ ok: false, error: { category: "unauthenticated", status: 401 } });
    // The started run outlives its session.
    expect((await w.stored(runId))?.phase).toBe("running");
    w.releaseHeld();
    expect((await w.finished(runId)).phase).toBe("passed");
  });

  it("admits a claimed worktree only to its holder naming that reservation", async () => {
    const w = await world();
    const holder = await w.open(transport, await w.agent("agent-a"));
    const other = await w.open(transport, await w.agent("agent-b"));
    const { claimId } = released(await holder.invoke("claim.acquire", { registrationId: w.registrationId, worktreePath: w.repository })) as { claimId: string };
    refusal(w, await other.call("test_run.enqueue", w.input()), "claim_held", 409, "claim_held_by_another_session");
    refusal(w, await other.call("test_run.enqueue", w.input(QUICK, { reservationId: claimId })), "claim_held", 409, "claim_held_by_another_session");
    refusal(w, await holder.call("test_run.enqueue", w.input()), "conflict", 409, "reservation_mismatch");
    refusal(w, await holder.call("test_run.enqueue", w.input(QUICK, { reservationId: randomUUID() })), "conflict", 409, "reservation_mismatch");
    expect(await w.runs()).toEqual([]);
    const { runId } = released(await holder.call("test_run.enqueue", w.input(QUICK, { reservationId: claimId })));
    expect((await w.finished(runId)).phase).toBe("passed");
    // Neither a refusal nor a run touches the claim.
    expect(await w.claim()).toMatchObject({ claimId, worktreePath: w.repository });
  });

  it("refuses a queued run at dispatch, before any process, once another session claims the worktree", async () => {
    const w = await world();
    const credential = await w.agent("agent-a");
    const caller = await w.open(transport, credential);
    const held = released(await caller.call("test_run.enqueue", w.input(HELD))).runId;
    await w.running(held);
    const claimed = released(await caller.call("test_run.enqueue", w.input())).runId;
    const other = await w.open(transport, await w.agent("agent-b"));
    const { claimId } = released(await other.invoke("claim.acquire", { registrationId: w.registrationId, worktreePath: w.repository })) as { claimId: string };
    w.releaseHeld();
    await w.finished(held);
    expect(await w.finished(claimed)).toMatchObject({ startedAt: null, source: { processOutcome: null }, telemetry: { termination: "rejected" } });
    expect(await w.claim()).toMatchObject({ claimId });
    released(await other.invoke("claim.release", { registrationId: w.registrationId, claimId }));
    expect(w.spawned()).toHaveLength(1);
  });

  it("refuses a queued run at dispatch once its credential is revoked", async () => {
    const w = await world();
    const credential = await w.agent("agent-a");
    const caller = await w.open(transport, credential);
    const held = released(await caller.call("test_run.enqueue", w.input(HELD))).runId;
    await w.running(held);
    const queued = released(await caller.call("test_run.enqueue", w.input())).runId;
    await w.revoke(credential);
    w.releaseHeld();
    // Revocation does not reach into the process that already started.
    expect((await w.finished(held)).phase).toBe("passed");
    expect(await w.finished(queued)).toMatchObject({ startedAt: null, telemetry: { termination: "rejected" } });
    expect(w.spawned()).toHaveLength(1);
  });

  it("answers a wait once: at once for an unknown cursor, on the first change, or unchanged at its timeout", async () => {
    const w = await world();
    const caller = await w.open(transport, await w.agent("agent-a"));
    const { runId } = released(await caller.call("test_run.enqueue", w.input(HELD)));
    await w.running(runId);
    const seen = released(await caller.call("test_run.wait", { runId, cursor: "unobserved" }));
    expect(seen).toMatchObject({ changed: true, status: { view: "compact", runId, phase: "running" } });
    const quiet = released(await caller.call("test_run.wait", { runId, cursor: seen.status.cursor, timeoutMs: 1 }));
    expect(quiet).toEqual({ changed: false, status: seen.status });
    /**
     * MCP buffers its answer before the final decision. A run that is just finishing can change in between: the answer
     * is then the fixed `release_payload_changed` conflict, never a stale status, and the same wait is asked again.
     */
    const settled = async (sent: ReturnType<typeof wait>, cursor: string) => {
      let outcome = await sent;
      while (transport === "mcp" && !outcome.ok && outcome.error.reason === "release_payload_changed") outcome = await wait(cursor);
      return released(outcome);
    };
    const wait = (cursor: string) => caller.call("test_run.wait", { runId, cursor, timeoutMs: 5_000 });
    const parked = caller.send("test_run.wait", { runId, cursor: seen.status.cursor, timeoutMs: TEST_RUN_WAIT_MAX_MS });
    await eventually(() => waiters(w) === 1, "the wait to park");
    w.releaseHeld();
    // Every later change belongs to the next wait: this one has a single answer and gives its slot back.
    let last = await settled(parked.outcome, seen.status.cursor);
    expect(last.changed).toBe(true);
    expect(last.status.cursor).not.toBe(seen.status.cursor);
    await eventually(() => waiters(w) === 0, "the slot to be free");
    while (!last.status.releaseSafe) {
      const { cursor } = last.status;
      last = await settled(wait(cursor), cursor);
    }
    expect(last.status).toMatchObject({ phase: "passed", exitCode: 0 });
  });

  it("frees a wait's slot when its caller leaves, bounds one session to four waits and leaves the run alone", async () => {
    const w = await world();
    const caller = await w.open(transport, await w.agent("agent-a"));
    const { runId } = released(await caller.call("test_run.enqueue", w.input(HELD)));
    await w.running(runId);
    const { cursor } = released(await caller.call("test_run.read", { runId, compact: true }));
    const parked = Array.from({ length: 4 }, () => caller.send("test_run.wait", { runId, cursor, timeoutMs: TEST_RUN_WAIT_MAX_MS }));
    await eventually(() => waiters(w) === 4, "four waits to park");
    refusal(w, await caller.call("test_run.wait", { runId, cursor }), "busy", 503, "too_many_waiters", "retry");
    for (const wait of parked) wait.disconnect();
    for (const wait of parked) await expect(wait.outcome).rejects.toThrow();
    await eventually(() => waiters(w) === 0, "the abandoned waits to end");
    expect(w.service.statusWaitDiagnostics()).toEqual({ waiters: 0, waiterTimers: 0, targets: 0, samplerTimers: 0 });
    expect((await w.stored(runId))?.phase).toBe("running");
  });

  it("ends a parked wait whose credential is revoked without its status", async () => {
    const w = await world();
    const credential = await w.agent("agent-a");
    const caller = await w.open(transport, credential);
    const { runId } = released(await caller.call("test_run.enqueue", w.input(HELD)));
    await w.running(runId);
    const { cursor } = released(await caller.call("test_run.read", { runId, compact: true }));
    const parked = caller.send("test_run.wait", { runId, cursor, timeoutMs: TEST_RUN_WAIT_MAX_MS });
    await eventually(() => waiters(w) === 1, "the wait to park");
    await w.revoke(credential);
    const ended = await parked.outcome;
    expect(ended).toMatchObject({ ok: false, error: { category: "unauthenticated", status: 401 } });
    expect(ended.text).not.toContain(runId);
    await eventually(() => waiters(w) === 0, "the slot to be free");
  });

  it("keeps the committed run of a caller that left before its answer, and lookup_intent tells that credential alone", async () => {
    const w = await world();
    const credential = await w.agent("agent-a");
    const caller = await w.open(transport, credential);
    const enqueue = w.jobs.enqueue.bind(w.jobs);
    let leave = () => {};
    vi.spyOn(w.jobs, "enqueue").mockImplementationOnce((...args) => { const run = enqueue(...args); leave(); return run; });
    const sent = caller.send("test_run.enqueue", w.input(QUICK, { args: ["--one"] }), "lost-1");
    leave = sent.disconnect;
    await expect(sent.outcome).rejects.toThrow();
    const [run] = await eventually(async () => { const runs = await w.runs(); return runs.length ? runs : null; }, "the committed run");
    expect((await w.finished(run!.id)).phase).toBe("passed");
    await w.idle();
    const intent = { registrationId: w.registrationId, worktreePath: w.repository, presetId: QUICK, args: ["--one"], originalKey: "lost-1" };
    // Another session of the same credential finds it: the proof is the credential's, not the lost connection's.
    const again = await w.open(transport, credential);
    expect(released(await again.call("test_run.lookup_intent", intent))).toMatchObject({ outcome: "found", status: { runId: run!.id, phase: "passed", releaseSafe: true } });
    refusal(w, await again.call("test_run.lookup_intent", { ...intent, args: ["--two"] }), "not_found", 404, "resource_not_found");
    refusal(w, await again.call("test_run.lookup_intent", { ...intent, originalKey: "never" }), "not_found", 404, "resource_not_found");
    const other = await w.open(transport, await w.agent("agent-b"));
    refusal(w, await other.call("test_run.lookup_intent", intent), "not_found", 404, "resource_not_found");
    expect(await w.runs()).toHaveLength(1);
  });

  it("refuses invalid requests before queueing with fixed reasons that quote nothing", async () => {
    const w = await world();
    const caller = await w.open(transport, await w.agent("agent-a"));
    for (const field of ["actor", "owner", "environment", "command", "profile", "leaseToken", "projectId", "sessionId"]) {
      refusal(w, await caller.call("test_run.enqueue", { ...w.input(), [field]: "injected-value" }), "invalid_request", 400, "invalid_test_run_input");
    }
    for (const args of [[], [""], ["x".repeat(257)], Array.from({ length: 33 }, () => "--a"), "--diff", [1]]) {
      refusal(w, await caller.call("test_run.enqueue", { ...w.input(), args }), "invalid_request", 400, "invalid_test_run_input");
    }
    refusal(w, await caller.call("test_run.enqueue", w.input(QUICK, { args: ["--refused"] })), "invalid_request", 400, "invalid_test_command");
    refusal(w, await caller.call("test_run.enqueue", w.input("node:arbitrary")), "not_found", 404, "preset_not_found");
    refusal(w, await caller.call("test_run.enqueue", w.input(QUICK, { worktreePath: join(w.f.root, "elsewhere") })), "conflict", 409, "worktree_unavailable");
    refusal(w, await caller.call("test_run.enqueue", w.input(QUICK, { expectedMappingVersion: 9_999 })), "conflict", 409, "mapping_version_conflict");
    refusal(w, await caller.call("test_run.enqueue", w.input(), "bad key"), "invalid_request", 400, "invalid_idempotency_key");
    // Git's own failure text names the repository.
    renameSync(join(w.repository, ".git"), join(w.repository, ".git-gone"));
    refusal(w, await caller.call("test_run.enqueue", w.input()), "unavailable", 503, "worktree_discovery_failed");
    expect(await w.runs()).toEqual([]);
    expect(w.spawned()).toEqual([]);
  });

  it("gives the installation token no output or command on read, and admin_stop any key of the shared grammar", async () => {
    const w = await world("token");
    const caller = await w.open(transport, w.f.installationSecret);
    const { runId } = released(await caller.call("test_run.enqueue", w.input(HELD)));
    await w.running(runId);
    // Disposition 4.3: the installation token reads the same DTO as every other caller.
    const read = await caller.call("test_run.read", { runId });
    expect(released(read)).toMatchObject({ view: "full", phase: "running" });
    expectSafe(w, read.text);
    const stop = { runId, reason: "stuck run", waitMs: 10_000 };
    const first = released(await caller.call("test_run.admin_stop", stop, ":"));
    expect(first).toMatchObject({ requestId: ":", runId, registrationId: w.registrationId, action: "cancel", outcome: "confirmed" });
    expect((await w.finished(runId)).phase).toBe("cancelled");
    expect(released(await caller.call("test_run.admin_stop", stop, ":"))).toEqual(first);
    refusal(w, await caller.call("test_run.admin_stop", { ...stop, reason: "another reason" }, ":"), "conflict", 409, "idempotency_conflict");
    for (const key of ["x", ".lead", "k".repeat(128)]) {
      expect(released(await caller.call("test_run.admin_stop", stop, key))).toMatchObject({ requestId: key, action: "none", outcome: "confirmed" });
    }
    expect(released(await caller.call("test_run.admin_stop", stop)).requestId).toMatch(UUID);
    for (const key of ["bad key", "k".repeat(129)]) {
      refusal(w, await caller.call("test_run.admin_stop", stop, key), "invalid_request", 400, "invalid_idempotency_key");
    }
    const inspected = released(await caller.call("test_run.admin_inspect", { runId }));
    expect(inspected.audit?.map(entry => entry.requestId)).toEqual(expect.arrayContaining([":", "x", ".lead", "k".repeat(128)]));
  });

  it("discovers the presets of one exact worktree and tells a caller without access nothing about paths", async () => {
    const w = await world();
    const reader = w.unbound(transport, await w.agent("agent-a", "reader")), stranger = w.unbound(transport, await w.agent("agent-b", null));
    const one = (worktreePath: unknown) => ({ registrationId: w.registrationId, worktreePath });
    const elsewhere = one(join(w.f.root, "elsewhere"));
    expect(released(await reader.invoke("test_preset.list", one(w.repository)))).toMatchObject({ registrationId: w.registrationId, worktrees: [{ worktreePath: w.repository }] });
    refusal(w, await reader.invoke("test_preset.list", elsewhere), "conflict", 409, "worktree_unavailable");
    refusal(w, await reader.invoke("test_preset.list", one("relative")), "invalid_request", 400, "invalid_input");
    for (const input of [one(w.repository), elsewhere]) refusal(w, await stranger.invoke("test_preset.list", input), "not_found", 404, "resource_not_found");
    renameSync(join(w.repository, ".git"), join(w.repository, ".git-gone"));
    refusal(w, await reader.invoke("test_preset.list", one(w.repository)), "unavailable", 503, "worktree_discovery_failed", "retry");
  });

  it("sets the queue limit without a key and refuses one", async () => {
    const w = await world("token");
    const caller = w.unbound(transport, w.f.installationSecret);
    expect(released(await caller.call("test_queue.set", { limit: 3 }))).toEqual({ limit: 3, shortRunSlot: false, running: 0, shortRunning: 0, queued: 0, available: 3, admissionAvailable: true });
    refusal(w, await caller.call("test_queue.set", { limit: 4 }, "queue-1"), "invalid_request", 400, "idempotency_not_supported");
    refusal(w, await caller.call("test_queue.set", { limit: 17 }), "invalid_request", 400, "invalid_test_run_input");
    expect(released(await caller.call("test_queue.read", {}))).toMatchObject({ limit: 3 });
    expect(released(await caller.call("test_queue.set", { limit: 3, shortRunSlot: true }))).toMatchObject({ limit: 3, shortRunSlot: true });
    expect(released(await caller.call("test_queue.set", { limit: 2 }))).toMatchObject({ limit: 2, shortRunSlot: true });
    refusal(w, await caller.call("test_queue.set", { limit: 2, shortRunSlot: "yes" }), "invalid_request", 400, "invalid_test_run_input");
  });
});

describe("test-run wait over the admin socket", () => {
  it.each<Mode>(["token", "better-auth"])("%s: needs no session, follows a run until it is finalized and reads the error text", async mode => {
    const w = await world(mode);
    const socket = await listenAdminSocket(w.f.paths.adminSocketPath, vi.fn(), w.runtime); cleanups.push(() => socket.close());
    const caller = await w.open("api", mode === "token" ? w.f.installationSecret : await w.agent("agent-a"));
    const wait = async (runId: string, onSleep: (printed: number) => void = () => undefined) => {
      const lines: string[] = [];
      const code = await runTestRunWait([runId, "--data-dir", w.f.paths.dataDirectory, "--state-dir", w.f.paths.stateDirectory], line => { lines.push(line); },
        { sleep: async () => { onSleep(lines.length); await new Promise(resolve => setTimeout(resolve, 20)); } });
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain(COMMAND_SENTINEL);
      return { code, line: JSON.parse(lines[0]!) as unknown };
    };

    const held = released(await caller.call("test_run.enqueue", w.input(HELD))).runId;
    await w.running(held);
    const release = vi.fn((printed: number) => { expect(printed).toBe(0); w.releaseHeld(); });
    expect(await wait(held, release)).toEqual({ code: 0, line: expect.objectContaining({ runId: held, presetId: HELD, worktreePath: w.repository, phase: "passed",
      exitCode: 0, processOutcome: "passed", attribution: "observed_match", error: null, resolution: "confirmed", reason: "finalized" }) });
    expect(release).toHaveBeenCalled();

    // The operator holds logs:read, so the run's error text is released to it.
    const failing = released(await caller.call("test_run.enqueue", w.input(FAILING))).runId;
    expect(await wait(failing)).toEqual({ code: 4, line: expect.objectContaining({ runId: failing, phase: "failed", exitCode: 3, resolution: "confirmed",
      error: expect.stringContaining("3") }) });
    const absent = randomUUID();
    expect(await wait(absent)).toEqual({ code: 3, line: expect.objectContaining({ runId: absent, phase: null, resolution: "unresolved", reason: "run_not_found" }) });
  });
});

describe("transport limits of the test-run operations", () => {
  it("an MCP cancellation ends a parked wait with request_cancelled and frees its slot", async () => {
    const w = await world();
    const caller = await w.open("mcp", await w.agent("agent-a"));
    const { runId } = released(await caller.call("test_run.enqueue", w.input(HELD)));
    await w.running(runId);
    const { cursor } = released(await caller.call("test_run.read", { runId, compact: true }));
    const parked = caller.send("test_run.wait", { runId, cursor, timeoutMs: TEST_RUN_WAIT_MAX_MS });
    await eventually(() => waiters(w) === 1, "the wait to park");
    await parked.cancel();
    refusal(w, await parked.outcome, "unavailable", 503, "request_cancelled", "retry");
    await eventually(() => waiters(w) === 0, "the slot to be free");
    expect((await w.stored(runId))?.phase).toBe("running");
  });

  it("the API listener takes the largest valid enqueue and refuses a body over 64 KiB before queueing", async () => {
    const w = await world();
    const caller = await w.open("api", await w.agent("agent-a"));
    // 32 arguments of 256 code units, each three bytes in UTF-8: over the 16 KiB of an ordinary unix body.
    const args = Array.from({ length: 32 }, () => "€".repeat(256));
    const { runId } = released(await caller.call("test_run.enqueue", w.input(QUICK, { args })));
    expect((await w.finished(runId)).phase).toBe("passed");
    expect(JSON.parse(w.spawned()[0]!)).toEqual([COMMAND_SENTINEL, ...args]);
    refusal(w, await caller.call("test_run.enqueue", { ...w.input(), args: ["x".repeat(65 * 1024)] }), "payload_too_large", 413, "request_too_large", "none", null);
    expect(await w.runs()).toHaveLength(1);
  });
});
