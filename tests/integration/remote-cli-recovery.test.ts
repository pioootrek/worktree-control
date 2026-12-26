import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ConfigurationResult } from "../../src/shared/contracts/configuration-results";
import type { RemoteResult } from "../../src/shared/contracts/remote-results";
import type { TestRunQueue } from "../../src/shared/contracts/test-run-results";
import type { WorkerRecoveryResult } from "../../src/shared/contracts/worker-recovery-results";
import { waitFor } from "../support/controller-fixture";
import { identityEnded, observeWorkerTicks, recoveryCommand, RECOVERY_INSPECT_RUNNING, RECOVERY_RECONCILE_RUNNING, RECOVERY_SAME_BOOT, RemoteCliRecoveryFixture, type RecoveryJournal, type RecoveryMcp } from "../support/remote-cli-recovery-fixture";

type Status = RemoteResult<"remote_verification.get">;
type Request = RemoteResult<"remote_verification.submit">;
describe.skipIf(process.platform !== "linux")("full CLI recovery acceptance", () => {
let fixture: RemoteCliRecoveryFixture | undefined;
beforeAll(async () => {
  // Keep direct vitest invocation behind the same artifact guard as the public script.
  expect((await recoveryCommand(process.execPath, ["scripts/build-fingerprint.mjs", "--check"])).code, "Run the managed build preset before this acceptance preset").toBe(0);
});
afterEach(async context => {
  if (fixture) {
    fixture.preserve ||= context.task.result?.state === "fail";
    const current = fixture; fixture = undefined; await current.close();
  }
}, 120_000);

function submission(f: RemoteCliRecoveryFixture, key: string) {
  return { projectId: f.broker.parentProjectId, workerId: "recovery-worker", commitSha: f.sha, presetId: "node:test", idempotencyKey: key };
}
async function status(client: RecoveryMcp, requestId: string) { return client.call<Status>("remote_verification_get", { requestId }); }
async function active(f: RemoteCliRecoveryFixture, client: RecoveryMcp, requestId: string) {
  return waitFor(async () => {
    const current = await status(client, requestId);
    const starts = (await f.events()).filter(event => event.event === "start");
    if (current.attempt?.phase !== "running" || starts.length !== 2) return null;
    expect(starts.map(event => event.role).sort()).toEqual(["descendant", "launcher"]);
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    for (const event of starts) {
      expect(event).toMatchObject({ sha: f.sha, attemptId: current.attempt.attemptId, boot });
      expect(await identityEnded(event.process)).toBe(false);
    }
    expect(current.attempt.executedCommitSha).toBe(f.sha);
    expect(current.report).toMatchObject({ attemptId: current.attempt.attemptId, executedCommitSha: f.sha, phase: "running" });
    return current;
  }, 20_000, () => "fixture_remote_command_and_descendant_not_running");
}
/** The installation submits and reads on the operations endpoint; the legacy endpoint serves no remote verification. */
async function submitter(f: RemoteCliRecoveryFixture) {
  const legacy = await f.broker.mcp("/mcp");
  expect(await legacy.refused("submit_remote_verification", {}, "Tool submit_remote_verification not found")).toBe(true);
  return f.broker.mcp();
}
const submit = (client: RecoveryMcp, input: ReturnType<typeof submission>) => client.call<Request>("remote_verification_submit", input);

/**
 * The recovery commands of the stopped worker. The controller lock is their
 * authority, so the credential of the environment plays no part. Inspection
 * answers from the durable journal; this boot is the one of the crash, so
 * reconciling is refused exactly. Neither changes the journal.
 */
async function recoveryInSameBoot(f: RemoteCliRecoveryFixture, attemptId: string, operationId: string, before: RecoveryJournal) {
  const inspections = [];
  for (const args of [["--attempt-id", attemptId], []]) {
    const { stdout, stderr } = await f.worker.cli(["remote-verification", "inspect", ...args]);
    expect(stderr).toBe("");
    for (const hidden of [before.provenance.signature, before.provenance.host, before.provenance.installation, before.provenance.assignmentDigest]) expect(stdout.includes(hidden)).toBe(false);
    inspections.push(JSON.parse(stdout) as WorkerRecoveryResult<"worker.recovery_inspect">);
  }
  for (const inspection of inspections) expect(inspection).toEqual({ truncated: false, attempts: [{
    attemptId, localRunId: before.localRunId, workerId: before.workerId, lastPhase: before.lastPhase, cleanup: before.cleanup, acknowledgedSequence: before.acknowledgedSequence,
    blocked: true, recoverable: false, code: "recovery_same_boot_unconfirmed", provenance: { boot: before.provenance.boot, retainedPaths: before.provenance.retainedPaths }, recovery: null }] });
  const reconcile = await f.worker.refusal(["remote-verification", "reconcile", "--attempt-id", attemptId, "--operation-id", operationId], RECOVERY_SAME_BOOT);
  expect(reconcile).toEqual({ code: 1, exact: true });
  expect(await f.worker.journal(attemptId)).toEqual(before);
  return { inspection: inspections[0], reconcile };
}
/** While the worker's controller holds the lock, both commands are refused exactly. */
async function recoveryWhileRunning(f: RemoteCliRecoveryFixture, attemptId: string, operationId: string) {
  const refusals = {
    inspect: await f.worker.refusal(["remote-verification", "inspect"], RECOVERY_INSPECT_RUNNING),
    reconcile: await f.worker.refusal(["remote-verification", "reconcile", "--attempt-id", attemptId, "--operation-id", operationId], RECOVERY_RECONCILE_RUNNING),
  };
  expect(refusals).toEqual({ inspect: { code: 1, exact: true }, reconcile: { code: 1, exact: true } });
  return refusals;
}
async function singleExecution(f: RemoteCliRecoveryFixture, attemptId: string) {
  const events = await f.events();
  expect(events.filter(event => event.event === "start").map(event => event.role).sort()).toEqual(["descendant", "launcher"]);
  expect(events.every(event => event.sha === f.sha && event.attemptId === attemptId)).toBe(true);
  expect(await readFile(join(f.human, "uncommitted.txt"), "utf8")).toBe("preserve human work\n");
}

it("recovers a full broker CLI SIGKILL, replays the exact request and receives the original command result", async () => {
  const f = await RemoteCliRecoveryFixture.create(value => { fixture = value; });
  let client = await submitter(f);
  const input = submission(f, "broker-cli-crash");
  const request = await submit(client, input);
  await f.save(join(f.root, "submission.json"), { input, requestId: request.requestId });
  const running = await active(f, client, request.requestId);
  expect(running).toMatchObject({ requestId: request.requestId, own: true });
  const attemptId = running.attempt!.attemptId, localRunId = running.report!.localRunId;
  await f.broker.stop(true);
  // Worker command is still gated while the same broker installation reopens.
  expect((await f.events()).filter(event => event.event === "exit")).toEqual([]);
  await f.broker.start(); client = await submitter(f);
  // The key is retained per caller: the replay answers with the durable request.
  expect((await submit(client, input)).requestId).toBe(request.requestId);
  const recovered = await status(client, request.requestId);
  expect(recovered).toMatchObject({ executionUncertain: true, requestId: request.requestId, own: true, attempt: { attemptId, phase: "uncertain", executedCommitSha: f.sha }, report: running.report });
  await singleExecution(f, attemptId);
  await f.release();
  const completed = await waitFor(async () => {
    const current = await status(client, request.requestId); return current.attempt?.phase === "succeeded" ? current : null;
  }, 20_000, () => "fixture_original_result_not_delivered_after_broker_restart");
  expect(completed).toMatchObject({ executionUncertain: false, requestId: request.requestId, own: true, commitSha: f.sha, phase: "completed",
    attempt: { attemptId, executedCommitSha: f.sha }, report: { attemptId, localRunId, executedCommitSha: f.sha, exitCode: 0,
      phase: "succeeded", execution: { cleanup: "confirmed" }, source: { attribution: "observed_match", finishCommitSha: f.sha } } });
  expect(completed.report!.presetFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(completed.report!.environmentFingerprint).toMatch(/^[a-f0-9]{64}$/);
  await f.waitNaturalExit();
  expect((await f.events()).filter(event => event.event === "exit").map(event => event.reason)).toEqual(["released", "released"]);
  expect((await submit(client, input)).requestId).toBe(request.requestId);
  await observeWorkerTicks();
  expect((await status(client, request.requestId)).report).toEqual(completed.report);
  await singleExecution(f, attemptId);
  await f.save(join(f.root, "broker-recovery.json"), { running, recovered, completed });
  await f.evidence("broker-cli-crash", { requestId: request.requestId, attemptId, localRunId, executedCommitSha: completed.report!.executedCommitSha, phase: completed.report!.phase });
}, 180_000);

it("quarantines a full worker CLI SIGKILL, inspects it under the lock alone, refuses to reconcile it in the same boot and blocks finite admission without remote configuration", async () => {
  const f = await RemoteCliRecoveryFixture.create(value => { fixture = value; });
  // Keep original signed installation, artifacts and private diagnostics for independent review.
  f.preserve = true;
  const client = await submitter(f), input = submission(f, "worker-cli-crash");
  const request = await submit(client, input);
  await f.save(join(f.root, "submission.json"), { input, requestId: request.requestId });
  const running = await active(f, client, request.requestId), attemptId = running.attempt!.attemptId;
  await f.worker.stop(true);
  for (const event of (await f.events()).filter(event => event.event === "start")) expect(await identityEnded(event.process)).toBe(false);
  const before = await f.worker.journal(attemptId);
  expect(before).toMatchObject({ attemptId, localRunId: running.report!.localRunId, workerId: "recovery-worker", lastPhase: "running",
    blocked: true, recoverable: false, reconciled: false, code: "recovery_same_boot_unconfirmed", audit: null });
  expect(before.anchorSha256).toMatch(/^[a-f0-9]{64}$/);
  const assignment = { projectId: input.projectId, workerId: input.workerId, commitSha: input.commitSha, presetId: input.presetId, requestId: request.requestId, attemptId };
  expect(before.provenance).toMatchObject({ version: 1, attemptId, localRunId: running.report!.localRunId,
    assignmentDigest: createHash("sha256").update(JSON.stringify(assignment)).digest("hex"),
    boot: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(), root: await f.pathIdentity(f.workspaces), cache: await f.pathIdentity(f.cache) });
  expect(before.provenance.signature).toMatch(/^[a-f0-9]{64}$/);
  expect(before.provenance.retainedPaths).toEqual([join(f.workspaces, attemptId), join(f.workspaces, `.home-${attemptId}`), join(f.workspaces, `.tmp-${attemptId}`), f.cache]);
  const operationId = "worker-cli-crash-same-boot";
  const recoveryBefore = await recoveryInSameBoot(f, attemptId, operationId, before);
  await f.worker.start(false);
  const whileRunning = await recoveryWhileRunning(f, attemptId, operationId);
  const local = await f.worker.mcp("/mcp");
  expect(await local.refused("get_test_queue", {}, "Tool get_test_queue not found")).toBe(true);
  // list_worktrees left /mcp with the project family (D3-1e). The fixture knows the human
  // worktree's path; the preset discovery for that exact path proves it is discovered.
  expect(await local.refused("list_worktrees", { projectId: f.worker.projectId }, "Tool list_worktrees not found")).toBe(true);
  expect(await local.refused("list_test_presets", { projectId: f.worker.projectId }, "Tool list_test_presets not found")).toBe(true);
  const operations = await f.worker.mcp();
  // The queue says that it admits nothing; the reason, the unconfirmed cleanup, stays internal (D3-7).
  expect(await operations.call<TestRunQueue>("test_queue_read")).toMatchObject({ admissionAvailable: false, running: 0, queued: 0 });
  const presets = await operations.call<ConfigurationResult<"test_preset.list">>("test_preset_list", { registrationId: f.worker.projectId });
  const exact = presets.worktrees.find(entry => entry.worktreePath === f.human);
  expect(exact?.presets.some(preset => preset.id === "node:test")).toBe(true);
  // A refused write is a protocol error with the public reason, not a tool result.
  await expect(operations.call("test_run_enqueue", { registrationId: f.worker.projectId, worktreePath: exact!.worktreePath, presetId: "node:test", idempotencyKey: "blocked-without-remote-config" })).rejects.toThrow("test_queue_blocked");
  await f.worker.stop();
  await f.worker.start();
  const uncertain = await waitFor(async () => { const current = await status(client, request.requestId); return current.report?.phase === "uncertain" ? current : null; }, 20_000, () => "fixture_worker_uncertain_report_missing");
  expect(uncertain).toMatchObject({ executionUncertain: true, requestId: request.requestId, own: true, attempt: { attemptId, phase: "uncertain", executedCommitSha: f.sha },
    report: { attemptId, localRunId: running.report!.localRunId, phase: "uncertain" } });
  const restarted = await f.worker.mcp();
  expect(await restarted.call<TestRunQueue>("test_queue_read")).toMatchObject({ admissionAvailable: false });
  expect((await submit(client, input)).requestId).toBe(request.requestId);
  await observeWorkerTicks(); await singleExecution(f, attemptId);
  await f.release(); await f.waitNaturalExit();
  await observeWorkerTicks();
  // Natural orphan exit is not authority to upgrade the immutable outcome or release admission.
  expect((await status(client, request.requestId)).report).toEqual(uncertain.report);
  expect(await restarted.call<TestRunQueue>("test_queue_read")).toMatchObject({ admissionAvailable: false });
  await f.worker.stop();
  const after = await f.worker.journal(attemptId);
  expect(after).toMatchObject({ blocked: true, recoverable: false, reconciled: false, code: "recovery_same_boot_unconfirmed", lastPhase: "uncertain", audit: null,
    provenance: before.provenance, journal: before.journal, anchorSha256: before.anchorSha256 });
  const recoveryAfter = await recoveryInSameBoot(f, attemptId, operationId, after);
  for (const path of before.provenance.retainedPaths) expect((await f.pathIdentity(path)).path).toBe(path);
  await singleExecution(f, attemptId);
  await f.save(join(f.root, "worker-recovery.json"), { requestId: request.requestId, attemptId, operationId, before, after, uncertain, events: await f.events(),
    recovery: { before: recoveryBefore, whileRunning, after: recoveryAfter }, actualRebootExecuted: false, interactiveT3AcceptanceExecuted: false });
  await f.evidence("worker-cli-crash", { requestId: request.requestId, attemptId, localRunId: running.report!.localRunId, executedCommitSha: f.sha,
    phase: uncertain.report!.phase, admissionAvailable: false, recovery: "refused_same_boot", actualRebootExecuted: false });
}, 180_000);
it("refuses a pending controller restart once fixture teardown begins", async () => {
  const f = await RemoteCliRecoveryFixture.create(value => { fixture = value; });
  await f.worker.stop();
  const restart = f.worker.start(false);
  const closed = f.close();
  await expect(restart).rejects.toThrow("fixture_closing");
  await closed;
  await expect(f.worker.start()).rejects.toThrow("fixture_closing");
  await expect(f.broker.start()).rejects.toThrow("fixture_closing");
  fixture = undefined;
}, 90_000);
});
