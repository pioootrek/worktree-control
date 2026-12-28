import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { configurationFixture } from "@/server/configuration-fixture";
import { seedProjectRole } from "./account-seeds";
import { HUMAN_PASSWORD } from "./fixture";
import { PRESET, REGISTRATION, runtimeFixture, SECRET, type Reply } from "./runtime-operations-fixture";
import { UNKNOWN_API_PATH } from "../../../src/shared/contracts/unknown-api-path";

/**
 * D3-7: human test runs of real provider sessions through `/api/operations`,
 * on a real finite-job queue. An accepted run keeps the authority of the
 * session that enqueued it, and the queue checks that authority again before
 * every start. Only that session cancels it; reading follows the role.
 */
type F = Awaited<ReturnType<typeof runtimeFixture>>;
type Human = Awaited<ReturnType<F["humans"]>>[number];
const LOST = [401, 403, 404, 409];

async function fixture() {
  const f = await runtimeFixture({ tests: true });
  await f.startController();
  const [operator] = await f.humans(1);
  await f.grant(operator!.accountId);
  await operator!.open();
  const input = { registrationId: REGISTRATION, worktreePath: f.worktree, presetId: PRESET };
  const enqueue = async (key: string, client = operator!, extra: object = {}) => {
    const reply = await client.run("test_run.enqueue", { ...input, ...extra }, key);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body as { runId: string; phase: string; cursor: string };
  };
  /**
   * An enqueued run behind a blocked queue, with the cursor of its settled status. The receipt precedes the run's
   * queue position, so a wait on the receipt's cursor answers `changed` at once.
   */
  const queued = async (key: string) => {
    const { runId } = await enqueue(key);
    return await vi.waitFor(async () => {
      const { status, body } = await operator!.run("test_run.read", { runId, compact: true });
      expect({ status, phase: body.phase, queuePosition: body.queuePosition }).toEqual({ status: 200, phase: "queued", queuePosition: expect.any(Number) });
      return { runId, cursor: body.cursor as string };
    });
  };
  /** One more signed-in human with a role and its own coordination session. */
  const human = async (role?: string) => {
    const [client] = await f.humans(1);
    if (role) await f.grant(client!.accountId, role);
    await client!.open();
    return client!;
  };
  const claim = async (client: Human) => {
    const reply = await client.run("claim.acquire", { registrationId: REGISTRATION, worktreePath: f.worktree }, `claim-${randomUUID()}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body.claimId as string;
  };
  const runs = () => f.core(store => store.listTestRuns(REGISTRATION));
  return { ...f, operator: operator!, input, enqueue, queued, human, claim, runs };
}
function refused(reply: Reply, status: number, reason: string) {
  expect(reply).toMatchObject({ status, body: { error: { reason } } });
  expect(Object.keys(reply.body)).toEqual(["error"]);
  expect(JSON.stringify(reply.body)).not.toContain(SECRET);
}

/** Each way a signed-in human loses the authority an accepted run depends on. */
const losses: Record<string, (f: F, client: Human) => Promise<unknown>> = {
  "role revoked": (f, client) => f.revoke(client.accountId),
  "role reduced to reader": async (f, client) => { await f.revoke(client.accountId); await f.grant(client.accountId, "reader"); },
  "account disabled": (f, client) => f.account("disable", client.accountId),
  "signed out": async (_f, client) => expect((await client.call("/api/auth/sign-out", {})).status).toBe(200),
  "provider session expired": f => f.sql('UPDATE authentication_ba_session SET "expiresAt"=?', new Date(Date.now() - 60_000).toISOString()),
  "account generation changed": f => f.sql("UPDATE authentication_account_policies SET generation=generation+1"),
  "account policy changed": f => f.sql("UPDATE authentication_account_policies SET policy_revision=policy_revision+1"),
  "provider subject mapped again": (f, client) => f.sql("UPDATE authentication_provider_subjects SET linked_at=? WHERE principal_id=?",
    new Date(Date.now() + 1_000).toISOString(), client.accountId),
};

describe("D3-7: human test runs through /api/operations", () => {
  it("keeps the retired cookie route closed", async () => {
    const f = await fixture();
    const legacy = { operation: "enqueue", projectId: REGISTRATION, worktreePath: f.worktree, presetId: PRESET, idempotencyKey: "legacy" };
    expect(await f.operator.call("/api/runtime/tests", legacy)).toMatchObject({ status: 401, body: { code: "invalid_credential" } });
    expect(await f.operator.call("/api/runtime/tests", legacy, {}, false)).toMatchObject({ status: 404, body: UNKNOWN_API_PATH });
    expect(await f.runs()).toEqual([]);
    expect(f.spawns()).toBe(0);
  });

  it("runs an unclaimed enqueue once in the clean profile, replays its key and finds it by the original key", async () => {
    const f = await fixture();
    const queued = await f.enqueue("once");
    const stored = await f.terminal(queued.runId);
    expect(stored).toMatchObject({ phase: "passed", environmentMode: "clean", actor: `account:${f.operator.accountId}` });
    expect(await f.enqueue("once")).toMatchObject({ runId: queued.runId });
    refused(await f.operator.run("test_run.enqueue", { ...f.input, presetId: "node:other" }, "once"), 409, "idempotency_conflict");
    expect(await f.operator.run("test_run.read", { runId: queued.runId })).toMatchObject({ status: 200, body: {
      view: "full", registrationId: REGISTRATION, phase: "passed", releaseSafe: true, source: { attribution: "observed_match" } } });
    expect(await f.operator.run("test_run.lookup_intent", { ...f.input, originalKey: "once" }))
      .toMatchObject({ status: 200, body: { outcome: "found", status: { runId: queued.runId, phase: "passed" } } });
    refused(await f.operator.run("test_run.lookup_intent", { ...f.input, originalKey: "never" }), 404, "resource_not_found");
    refused(await f.operator.run("test_run.cancel", { runId: queued.runId }, "late"), 409, "run_terminal");
    expect(f.spawns()).toBe(1);
    // A test run never starts or stops the managed server, and no reply so far carried the output or the argv.
    expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
    expect(JSON.stringify(f.seen)).not.toContain(SECRET);
    const logs = await f.operator.run("test_run.logs", { runId: queued.runId });
    expect(logs.status).toBe(200);
    expect(JSON.stringify(logs.body.lines)).toContain(SECRET);
  });

  it("lets a reader read but not run, hides runs without a role and gates the inspection by role", async () => {
    const f = await fixture();
    const { runId } = await f.enqueue("shared");
    await f.terminal(runId);
    const reader = await f.human("reader"), stranger = await f.human(), maintainer = await f.human("maintainer");
    expect(await reader.run("test_run.read", { runId, compact: true })).toMatchObject({ status: 200, body: { view: "compact", runId } });
    refused(await reader.run("test_run.enqueue", f.input, "reader"), 403, "permission_denied");
    refused(await reader.run("test_run.cancel", { runId }, "reader-cancel"), 403, "permission_denied");
    refused(await reader.run("test_run.admin_stop", { runId, reason: "not allowed", waitMs: 0 }, "reader-stop"), 403, "permission_denied");
    refused(await maintainer.run("test_queue.set", { limit: 2 }), 403, "permission_denied");
    expect(await reader.run("test_queue.read", {})).toMatchObject({ status: 200, body: { limit: 1 } });
    for (const id of [runId, randomUUID()]) refused(await stranger.run("test_run.read", { runId: id }), 404, "resource_not_found");
    refused(await stranger.run("test_run.enqueue", f.input, "stranger"), 404, "resource_not_found");
    // The reader's roles hold config:read and logs:read, but neither claims:manage nor runtime:administer.
    const limited = await reader.run("test_run.admin_inspect", { runId });
    expect(limited).toMatchObject({ status: 200, body: { found: true, run: { command: expect.any(Object) } } });
    expect(limited.body.run).not.toHaveProperty("requesterKind"); expect(limited.body).not.toHaveProperty("audit");
    const full = await maintainer.run("test_run.admin_inspect", { runId });
    expect(full).toMatchObject({ status: 200, body: { run: { requesterKind: "human" }, audit: expect.anything() } });
    expect(f.spawns()).toBe(1);
  });

  it("needs a coordination session to enqueue and refuses authority, commands and environments as input", async () => {
    const f = await fixture();
    refused(await f.operator.run("test_run.enqueue", f.input, "unbound", ""), 401, "coordination_session_required");
    for (const extra of [{ actor: "owner" }, { sessionOwner: "agent:mcp:forged" }, { principalId: f.operator.accountId }, { projectId: f.projectId },
      { command: "node" }, { environment: {} }, { idempotencyKey: "body" }]) {
      refused(await f.operator.run("test_run.enqueue", { ...f.input, ...extra }, "strict"), 400, "invalid_test_run_input");
    }
    expect((await f.operator.call("/api/operations/test_run.enqueue", f.input, { Origin: "https://foreign.invalid" })).status).toBe(403);
    expect((await f.operator.call("/api/operations/test_run.enqueue", f.input, {}, false)).status).toBe(401);
    expect(await f.runs()).toEqual([]);
  });

  it("cancels an active process only from its originating session and confirms the cleanup", async () => {
    const f = await fixture();
    f.setDelay(4_000);
    const { runId } = await f.enqueue("active");
    await vi.waitFor(() => expect(f.spawns()).toBe(1), { timeout: 5_000 });
    const colleague = await f.human("operator"), again = f.browser();
    expect((await again.login(f.operator.address)).status).toBe(200);
    // Not even the same human: a new sign-in is another session.
    await again.open();
    for (const client of [colleague, again]) {
      refused(await client.run("test_run.cancel", { runId }, "foreign"), 403, "not_originating_session");
      refused(await client.run("test_run.lookup_intent", { ...f.input, originalKey: "active" }), 404, "resource_not_found");
      expect(await client.run("test_run.read", { runId })).toMatchObject({ status: 200, body: { phase: "running" } });
    }
    expect(await f.operator.run("test_run.cancel", { runId }, "own")).toMatchObject({ status: 200, body: { runId } });
    expect(await f.terminal(runId)).toMatchObject({ phase: "cancelled", telemetry: { cleanup: "confirmed" } });
  });

  it("lets a maintainer stop a run whose session is gone, and nobody below that role", async () => {
    const f = await fixture();
    f.setDelay(4_000);
    const { runId } = await f.enqueue("abandoned");
    await vi.waitFor(() => expect(f.spawns()).toBe(1), { timeout: 5_000 });
    const colleague = await f.human("operator"), maintainer = await f.human("maintainer");
    expect((await f.operator.call("/api/auth/sign-out", {})).status).toBe(200);
    refused(await colleague.run("test_run.admin_stop", { runId, reason: "session is gone" }, "colleague"), 403, "permission_denied");
    // The takeover needs no coordination session.
    expect(await maintainer.run("test_run.admin_stop", { runId, reason: "session is gone" }, "takeover", "")).toMatchObject({ status: 200, body: {
      runId, registrationId: REGISTRATION, action: "cancel", requestId: "takeover", after: { phase: "cancelled" } } });
    expect(await f.terminal(runId)).toMatchObject({ phase: "cancelled", telemetry: { cleanup: "confirmed" } });
  });

  it.each(Object.keys(losses))("writes no run when authority is lost during the enqueue's Git read: %s", async name => {
    const f = await fixture(), entered = f.held(), resume = f.held();
    f.hooks.list = async () => { entered.open(); await resume.opened; };
    const pending = f.operator.run("test_run.enqueue", f.input, "lost");
    await entered.opened;
    expect(f.admission().coreActive).toBe(0);
    await losses[name]!(f, f.operator);
    resume.open();
    expect(LOST).toContain((await pending).status);
    expect(await f.runs()).toEqual([]);
    expect(f.spawns()).toBe(0);
  });

  it.each(Object.keys(losses))("does not start a queued run whose requester lost authority: %s", async name => {
    const f = await fixture(), release = await f.block();
    const { runId } = await f.enqueue("queued");
    await losses[name]!(f, f.operator);
    release();
    expect((await f.terminal(runId)).phase).toBe("failed");
    expect(f.spawns()).toBe(0);
  });

  it("decides at dispatch on the current role: a grant returned before the start runs the job", async () => {
    const f = await fixture(), release = await f.block();
    const { runId } = await f.enqueue("regranted");
    await f.revoke(f.operator.accountId);
    refused(await f.operator.run("test_run.read", { runId }), 404, "resource_not_found");
    await f.grant(f.operator.accountId);
    release();
    expect((await f.terminal(runId)).phase).toBe("passed");
    expect(f.spawns()).toBe(1);
  });

  it("keeps accepted unclaimed work when only the coordination session closes", async () => {
    const f = await fixture(), release = await f.block();
    const { runId } = await f.enqueue("closed");
    expect((await f.operator.run("coordination.close", {})).status).toBe(200);
    release();
    expect((await f.terminal(runId)).phase).toBe("passed");
    // The new session of the same sign-in finds the run by its key, and still cannot cancel it.
    await f.operator.open();
    expect(await f.operator.run("test_run.lookup_intent", { ...f.input, originalKey: "closed" }))
      .toMatchObject({ status: 200, body: { outcome: "found", status: { runId } } });
    refused(await f.operator.run("test_run.cancel", { runId }, "cancel"), 403, "not_originating_session");
  });

  it.each(["another session", "the requester's own session"])("blocks an unclaimed run with a claim taken after the enqueue: %s", async holder => {
    const f = await fixture(), release = await f.block();
    const { runId } = await f.enqueue("unclaimed");
    await f.claim(holder === "another session" ? await f.human("operator") : f.operator);
    release();
    expect((await f.terminal(runId)).phase).toBe("failed");
    expect(f.spawns()).toBe(0);
  });

  it("runs under the caller's own claim and refuses every other use of a claimed worktree", async () => {
    const f = await fixture(), other = await f.human("operator");
    const reservationId = await f.claim(f.operator);
    refused(await other.run("test_run.enqueue", f.input, "foreign"), 409, "claim_held_by_another_session");
    refused(await other.run("test_run.enqueue", { ...f.input, reservationId }, "borrowed"), 409, "claim_held_by_another_session");
    refused(await f.operator.run("test_run.enqueue", f.input, "unnamed"), 409, "reservation_mismatch");
    refused(await f.operator.run("test_run.enqueue", { ...f.input, reservationId: randomUUID() }, "wrong"), 409, "reservation_mismatch");
    expect(await f.runs()).toEqual([]);
    const claimed = await f.enqueue("claimed", f.operator, { reservationId });
    expect((await f.terminal(claimed.runId)).phase).toBe("passed");
    // A claimed run needs that exact claim at its start.
    const release = await f.block();
    const queued = await f.enqueue("released", f.operator, { reservationId });
    expect((await f.operator.run("claim.release", { registrationId: REGISTRATION, claimId: reservationId }, "release")).status).toBe(200);
    release();
    expect((await f.terminal(queued.runId)).phase).toBe("failed");
    expect(f.spawns()).toBe(1);
  });

  it("decides again after the source preflight, immediately before the spawn", async () => {
    const f = await fixture(), release = await f.block(), entered = f.held(), resume = f.held();
    const { runId } = await f.enqueue("preflight");
    f.hooks.observe = async () => { entered.open(); await resume.opened; };
    release();
    await entered.opened;
    expect(f.admission().coreActive).toBe(0);
    await f.revoke(f.operator.accountId);
    resume.open();
    expect((await f.terminal(runId)).phase).toBe("failed");
    expect(f.spawns()).toBe(0);
  });

  // A role reduced to reader keeps tests:read, so that wait goes on: see the next test.
  it.each(Object.keys(losses).filter(name => name !== "role reduced to reader"))("ends a parked wait and frees its slot when the caller loses authority: %s", async name => {
    const f = await fixture(); await f.block();
    const { runId, cursor } = await f.queued("waited");
    const pending = f.operator.run("test_run.wait", { runId, cursor, timeoutMs: 20_000 });
    await vi.waitFor(() => expect(f.waiters()).toBe(1));
    await vi.waitFor(() => expect(f.admission().coreActive).toBe(0));
    await losses[name]!(f, f.operator);
    expect(LOST).toContain((await pending).status);
    expect(f.waiters()).toBe(0);
  });

  it("keeps a wait that the remaining role still allows, limits waits per session and frees disconnected ones", async () => {
    const f = await fixture(), release = await f.block();
    const { runId, cursor } = await f.queued("waited");
    const input = { runId, cursor, timeoutMs: 20_000 };
    const open = Array.from({ length: 4 }, () => f.operator.begin("test_run.wait", input));
    await vi.waitFor(() => expect(f.waiters()).toBe(4));
    refused(await f.operator.run("test_run.wait", input), 503, "too_many_waiters");
    for (const { call } of open) call.destroy();
    await Promise.allSettled(open.map(({ reply }) => reply));
    await vi.waitFor(() => expect(f.waiters()).toBe(0));
    expect(await f.operator.run("test_run.wait", { ...input, timeoutMs: 10 })).toMatchObject({ status: 200, body: { changed: false, status: { cursor } } });
    expect(await f.operator.run("test_run.wait", { ...input, cursor: "foreign" })).toMatchObject({ status: 200, body: { changed: true, status: { cursor } } });
    const reader = await f.human("reader");
    const pending = reader.run("test_run.wait", input);
    await vi.waitFor(() => expect(f.waiters()).toBe(1));
    release();
    expect(await pending).toMatchObject({ status: 200, body: { changed: true, status: { runId } } });
    expect(f.waiters()).toBe(0);
  });

  it("refuses a wait that ended during a provider borrow once a queued revocation commits first", async () => {
    const f = await fixture(); await f.block();
    const { runId, cursor } = await f.queued("borrowed");
    const waiting = f.operator.run("test_run.wait", { runId, cursor, timeoutMs: 300 });
    await vi.waitFor(() => expect(f.waiters()).toBe(1));
    const entered = f.held(), resume = f.held();
    const borrowed = f.core(store => store.authenticationProviderStorage()).then(storage => storage.borrow(async () => { entered.open(); await resume.opened; }));
    await entered.opened;
    const revoked = f.core(store => { seedProjectRole(store, f.operator.accountId, f.projectId, "operator", false); });
    await vi.waitFor(() => expect(f.waiters()).toBe(0));
    resume.open();
    await borrowed; await revoked;
    refused(await waiting, 404, "resource_not_found");
  });

  it("interrupts a queued run at restart without running it again and changes every wait cursor", async () => {
    const f = await fixture();
    const { runId } = await f.enqueue("restart");
    const saved = await f.terminal(runId);
    await f.stopController();
    // A queued record left behind by a lost process is no authority to run it again.
    await f.offline(store => { store.saveTestRun({ ...saved, phase: "queued", finishedAt: null }); });
    await f.startController();
    const read = await f.operator.run("test_run.read", { runId });
    expect(read).toMatchObject({ status: 200, body: { phase: "interrupted" } });
    expect(await f.enqueue("restart")).toMatchObject({ runId });
    expect(await f.operator.run("test_run.lookup_intent", { ...f.input, originalKey: "restart" }))
      .toMatchObject({ status: 200, body: { outcome: "found", status: { runId, phase: "interrupted" } } });
    await f.stopController(); await f.startController();
    const again = await f.operator.run("test_run.read", { runId });
    expect({ ...again.body, cursor: null }).toEqual({ ...read.body, cursor: null });
    expect(again.body.cursor).not.toBe(read.body.cursor);
    expect(f.spawns()).toBe(1);
  });

  it.each(["configuration", "disposal"])("does not start a queued run after the provider lost its %s", async loss => {
    const f = await fixture(), release = await f.block();
    const { runId } = await f.enqueue("provider");
    if (loss === "disposal") await f.provider().dispose();
    else await f.provider().execute({ command: "auth-provider", action: "configure",
      input: { module: join(f.root, "provider.mjs"), origin: "https://next-controller.test", signingSecret: { kind: "preserve" } } });
    expect((await f.operator.run("test_run.read", { runId })).status).not.toBe(200);
    release();
    expect((await f.terminal(runId)).phase).toBe("failed");
    expect(f.spawns()).toBe(0);
  });

  it.each(["preserve", "reset"] as const)("fences queued runs at account recovery (factors: %s), and a new sign-in cannot adopt the old key", async factors => {
    const f = await fixture(), release = await f.block();
    const { runId } = await f.enqueue("recovered"), password = `replacement-${HUMAN_PASSWORD}`;
    await f.recover(f.operator.accountId, password, factors);
    release();
    expect((await f.terminal(runId)).phase).toBe("failed");
    expect((await f.operator.login(f.operator.address, password)).status).toBe(200);
    await f.operator.open();
    refused(await f.operator.run("test_run.lookup_intent", { ...f.input, originalKey: "recovered" }), 404, "resource_not_found");
    refused(await f.operator.run("test_run.cancel", { runId }, "cancel"), 403, "not_originating_session");
    expect(f.spawns()).toBe(0);
  });

  it("answers a deleted run detail as unavailable and never runs its key again", async () => {
    const f = await fixture();
    const { runId } = await f.enqueue("retained");
    await f.terminal(runId);
    await f.sql("DELETE FROM test_runs WHERE id=?", runId);
    expect(await f.operator.run("test_run.lookup_intent", { ...f.input, originalKey: "retained" }))
      .toEqual(expect.objectContaining({ status: 200, body: { outcome: "unavailable", releaseSafe: false } }));
    await f.operator.run("test_run.enqueue", f.input, "retained");
    expect(await f.runs()).toEqual([]);
    expect(f.spawns()).toBe(1);
  });

  it("applies a changed preset timeout to later enqueues only", async () => {
    const f = await fixture();
    f.setDelay(100);
    const release = await f.block();
    const before = await f.enqueue("before");
    await f.core(store => configurationFixture(store, REGISTRATION).timeout(f.worktree, PRESET, 1));
    const after = await f.enqueue("after");
    release();
    expect((await f.terminal(before.runId)).phase).toBe("passed");
    expect((await f.terminal(after.runId)).phase).toBe("timed_out");
  });

  it("refuses a preset whose test profile inherits the server environment", async () => {
    const f = await fixture();
    await f.core(store => {
      const configuration = configurationFixture(store, REGISTRATION);
      configuration.testProfile({ name: "inherited", policy: { mode: "inherit-server-profile", serverProfile: "default" },
        environment: {}, nodeEnv: null, requiredVariables: [] });
      configuration.assign(PRESET, "inherited");
    });
    refused(await f.operator.run("test_run.enqueue", f.input, "inherited"), 403, "test_environment_forbidden");
    expect(await f.runs()).toEqual([]);
    expect(f.spawns()).toBe(0);
  });
});
