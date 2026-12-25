import { afterEach, describe, expect, it } from "vitest";

import type { ConfigurationResult } from "../../src/shared/contracts/configuration-results";
import type { TestRunFullStatus, TestRunQueue, TestRunResult } from "../../src/shared/contracts/test-run-results";
import { startControllerFixture, waitFor, type ControllerFixture, type FixtureMcpClient, type FixtureProject } from "../support/controller-fixture";

// The test-run tools of `/mcp/operations` (D3-7); the legacy `/mcp` test tools are retired.
const enqueue = (mcp: FixtureMcpClient, project: FixtureProject, worktreePath: string, presetId: string, idempotencyKey: string) =>
  mcp.call<TestRunFullStatus>("test_run_enqueue", { registrationId: project.id, worktreePath, presetId, idempotencyKey });
const read = (mcp: FixtureMcpClient, runId: string) => mcp.call<TestRunFullStatus>("test_run_read", { runId });

/** Waits for a phase; a terminal one counts once its cleanup is confirmed and durable (`releaseSafe`). */
async function waitForPhase(mcp: FixtureMcpClient, runId: string, phase: TestRunFullStatus["phase"]): Promise<TestRunFullStatus> {
  return waitFor(async () => {
    const run = await read(mcp, runId);
    return run.phase === phase && (phase === "queued" || phase === "running" || run.releaseSafe) ? run : null;
  }, 15_000, () => `Test run ${runId} did not reach ${phase}.`);
}
/** The status carries no output; it is a separate, bounded read. */
const output = async (mcp: FixtureMcpClient, runId: string) => (await mcp.call<TestRunResult<"test_run.logs">>("test_run_logs", { runId })).lines.join("\n");

describe("managed test queue through a real controller", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("discovers and runs portable Node and Django presets with qualified source and final output", async () => {
    fixture = await startControllerFixture(2, ["node", "django"]);
    const mcp = await fixture.mcp(undefined, "/mcp/operations");
    try {
      const [node, django] = fixture.projects;
      for (const [project, id] of [[node!, "node:test"], [django!, "django:test"]] as const) {
        const page = await mcp.call<ConfigurationResult<"test_preset.list">>("test_preset_list", { registrationId: project.id });
        expect(page.registrationId).toBe(project.id);
        expect(page.worktrees.find(tree => tree.worktreePath === project.main)?.presets)
          .toContainEqual(expect.objectContaining({ id, enqueueable: true }));
      }
      const alternate = await mcp.call<ConfigurationResult<"test_preset.list">>("test_preset_list", { registrationId: node!.id, worktreePath: node!.alternate });
      expect(alternate.worktrees.map(tree => tree.worktreePath)).toEqual([node!.alternate]);
      await expect(mcp.call("test_preset_list", { registrationId: node!.id, worktreePath: `${node!.alternate}-missing` })).rejects.toThrow(/worktree_unavailable/);

      const nodeRun = await enqueue(mcp, node!, node!.main, "node:test", "portable-node");
      const completedNode = await waitForPhase(mcp, nodeRun.runId, "passed");
      expect(completedNode).toMatchObject({ registrationId: node!.id, presetId: "node:test", exitCode: 0, source: { attribution: "observed_match", processOutcome: "passed" } });
      expect(await output(mcp, nodeRun.runId)).toContain("verification project-a:main pass");

      const djangoRun = await enqueue(mcp, django!, django!.main, "django:test", "portable-django");
      const completedDjango = await waitForPhase(mcp, djangoRun.runId, "passed");
      expect(completedDjango).toMatchObject({ registrationId: django!.id, presetId: "django:test", exitCode: 0, source: { attribution: "observed_match", processOutcome: "passed" } });
      expect(await output(mcp, djangoRun.runId)).toContain("django verification project-b:main");
    } finally { await mcp.close(); }
  });

  it("serializes one worktree, runs distinct worktrees concurrently, and honors a lowered limit", async () => {
    fixture = await startControllerFixture(2);
    const mcp = await fixture.mcp(undefined, "/mcp/operations");
    try {
      const [a, b] = fixture.projects;
      expect(await mcp.call<TestRunQueue>("test_queue_set", { limit: 2 })).toMatchObject({ limit: 2 });
      const first = await enqueue(mcp, a!, a!.main, "node:test:hold", "parallel-main");
      const alternate = await enqueue(mcp, a!, a!.alternate, "node:test:hold", "parallel-alternate");
      await Promise.all([waitForPhase(mcp, first.runId, "running"), waitForPhase(mcp, alternate.runId, "running")]);

      const sameWorktree = await enqueue(mcp, a!, a!.main, "node:test", "same-worktree");
      expect((await waitForPhase(mcp, sameWorktree.runId, "queued")).queuePosition).not.toBeNull();
      expect(await mcp.call<TestRunQueue>("test_queue_set", { limit: 1 })).toMatchObject({ limit: 1 });
      const waiting = await enqueue(mcp, b!, b!.main, "node:test", "after-lower");
      expect(await mcp.call<TestRunQueue>("test_queue_read")).toMatchObject({ limit: 1, running: 2, queued: 2, available: 0, admissionAvailable: true });

      await fixture.releaseTestGate(a!, a!.main);
      await waitForPhase(mcp, first.runId, "passed");
      expect((await read(mcp, waiting.runId)).phase).toBe("queued");
      await fixture.releaseTestGate(a!, a!.alternate);
      await Promise.all([
        waitForPhase(mcp, alternate.runId, "passed"),
        waitForPhase(mcp, sameWorktree.runId, "passed"),
        waitForPhase(mcp, waiting.runId, "passed"),
      ]);

      const events = await fixture.testEvents(a!);
      const firstFinished = events.findIndex(({ event, identity }) => event === "finish" && identity === "project-a:main");
      const sameStarted = events.findIndex(({ event, identity, mode }) => event === "start" && identity === "project-a:main" && mode === "pass");
      expect(firstFinished).toBeGreaterThanOrEqual(0);
      expect(sameStarted).toBeGreaterThan(firstFinished);
    } finally { await mcp.close(); }
  });

  it("starts one run with a short timeout beside a full queue once the short-run slot is on", async () => {
    fixture = await startControllerFixture(2);
    const mcp = await fixture.mcp(undefined, "/mcp/operations");
    try {
      const [a, b] = fixture.projects;
      expect(await mcp.call<TestRunQueue>("test_queue_set", { limit: 1, shortRunSlot: true })).toMatchObject({ limit: 1, shortRunSlot: true });
      const heavy = await enqueue(mcp, a!, a!.main, "node:test:hold", "slot-heavy");
      await waitForPhase(mcp, heavy.runId, "running");
      // The default timeout of 15 minutes keeps a run out of the slot; a preset override of 2 minutes lets it in.
      const long = await enqueue(mcp, a!, a!.alternate, "node:test", "slot-long");
      const { revision } = await mcp.call<{ revision: number }>("config_read", { registrationId: b!.id });
      await mcp.call("preset_timeout_set", { registrationId: b!.id, worktreePath: b!.main, presetId: "node:test:hold", timeoutMs: 120_000, expectedRevision: revision });
      const short = await enqueue(mcp, b!, b!.main, "node:test:hold", "slot-short");
      await waitForPhase(mcp, short.runId, "running");
      expect(await mcp.call<TestRunQueue>("test_queue_read")).toMatchObject({ limit: 1, shortRunSlot: true, running: 2, shortRunning: 1, queued: 1, available: 0 });
      expect((await read(mcp, long.runId)).phase).toBe("queued");

      await fixture.releaseTestGate(b!, b!.main);
      await waitForPhase(mcp, short.runId, "passed");
      expect((await read(mcp, long.runId)).phase).toBe("queued");
      await fixture.releaseTestGate(a!, a!.main);
      await Promise.all([waitForPhase(mcp, heavy.runId, "passed"), waitForPhase(mcp, long.runId, "passed")]);
    } finally { await mcp.close(); }
  });

  it("replays idempotent submissions and restricts cancellation to the creating MCP session", async () => {
    fixture = await startControllerFixture(1);
    const owner = await fixture.mcp(undefined, "/mcp/operations");
    const competitor = await fixture.mcp(undefined, "/mcp/operations");
    try {
      const project = fixture.projects[0]!;
      const run = await enqueue(owner, project, project.main, "node:test:hold", "owned-run");
      expect(await enqueue(owner, project, project.main, "node:test:hold", "owned-run")).toEqual(run);
      await expect(enqueue(owner, project, project.main, "node:test", "owned-run")).rejects.toThrow(/idempotency_conflict/);
      await waitForPhase(owner, run.runId, "running");
      await waitFor(async () => (await fixture!.testEvents(project)).some(({ event }) => event === "start") || null,
        5_000, () => "Owned test process did not record its start.");
      await expect(competitor.call("test_run_cancel", { runId: run.runId })).rejects.toThrow(/not_originating_session/);
      await owner.call("test_run_cancel", { runId: run.runId });
      const cancelled = await waitForPhase(owner, run.runId, "cancelled");
      expect(cancelled).toMatchObject({ source: { processOutcome: "cancelled" } });
      expect((await fixture.testEvents(project)).filter(({ event }) => event === "start")).toHaveLength(1);
    } finally {
      await competitor.close();
      await owner.close();
    }
  });
});
