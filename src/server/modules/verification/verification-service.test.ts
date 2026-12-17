import { describe, expect, it, vi } from "vitest";

import type { Project, TestRun, Worktree } from "@/shared/contracts";
import { BUILT_IN_TEST_PROFILES } from "../environments";
import { ProjectLifecycle } from "../lifecycle";
import { VerificationService } from "./index";
import { legacySourceEvidence } from "@/server/test-source-attribution";

function fixture() {
  const worktree: Worktree = {
    path: "/fixture/web", branch: "main", head: "abcdef123456", shortHead: "abcdef1",
    detached: false, locked: false, prunable: false, dirty: false,
  };
  const project: Project = {
    id: "web", name: "Web", repositoryPath: worktree.path, port: 3000,
    launchPreset: "node", tlsMode: "off", tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null,
    executable: "pnpm", args: ["run", "dev"], environment: { SERVER_ONLY: "server-value" },
    environmentProfiles: [{ name: "default", environment: { SERVER_ONLY: "server-value" } }],
    selectedEnvironmentProfile: "default", testEnvironmentProfiles: [...BUILT_IN_TEST_PROFILES],
    testPresetProfiles: {}, testPresetTimeouts: {}, godotWeb: null, healthcheckPath: "/", startupTimeoutMs: 30_000,
    selectedWorktreePath: worktree.path, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const run: TestRun = {
    id: "run-1", projectId: project.id, worktreePath: worktree.path, worktreeHead: worktree.head,
    worktreeBranch: worktree.branch, worktreeDirty: false, presetId: "node:test", presetName: "test",
    adapter: "node", actor: "agent:test", phase: "queued", queuePosition: 1,
    executable: "pnpm", args: ["run", "test"], cwd: worktree.path, queuedAt: project.createdAt,
    startedAt: null, finishedAt: null, exitCode: null, signal: null, error: null, logs: [],
    environmentMode: "clean", environmentProfile: "unit", inheritedServerProfile: null, environmentVariableNames: [], source: legacySourceEvidence(),
  };
  const authorize = vi.fn(() => null);
  const lifecycle = new ProjectLifecycle({
    getProject: () => project, listProjects: () => [project], authorizeReservation: authorize,
    getServerCapacitySettings: () => ({ enabled: false, limit: 2 }),
  }, { snapshot: vi.fn() });
  const resolve = vi.fn(() => ({
    preset: { id: "node:test", name: "test", adapter: "node" as const, timeoutMs: 30_000 },
    executable: "pnpm", args: ["run", "test"], cwd: worktree.path,
  }));
  const enqueue = vi.fn(() => run);
  const log = vi.fn();
  const service = new VerificationService(
    { getTestQueueSettings: () => ({ limit: 1 }), countTestRuns: () => 0, getTestRun: () => null, setProjectTestPresetTimeout: vi.fn() },
    { list: async () => [worktree] },
    { controller: log },
    { resolve, discover: () => [resolve().preset] },
    lifecycle,
    { enqueue, cancel: vi.fn(), status: () => ({ limit: 1, running: 0, queued: 0 }), setLimit: vi.fn() },
  );
  return { service, project, worktree, enqueue, authorize, resolve, log, run, lifecycle };
}

describe("verification admission without a controller or database", () => {
  it("resolves an exact discovered target and submits a clean profile with actor and idempotency", async () => {
    const { service, project, worktree, enqueue, log } = fixture();
    await service.enqueueTest(project.id, worktree.path, "node:test", { owner: "agent:test" }, "request-1");
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      projectId: project.id, worktree, actor: "agent:test", idempotencyKey: "request-1",
      environment: expect.objectContaining({ mode: "clean", profile: "unit", inheritedServerProfile: null, environment: expect.objectContaining({ NODE_ENV: "test" }) }),
    }));
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain("SERVER_ONLY");
    expect(JSON.stringify(log.mock.calls)).not.toContain("server-value");
  });

  it("rejects reservation conflicts before resolving a command or submitting a job", async () => {
    const { service, project, worktree, enqueue, authorize, resolve } = fixture();
    authorize.mockImplementationOnce(() => { throw new Error("reserved by another owner"); });
    await expect(service.enqueueTest(project.id, worktree.path, "node:test")).rejects.toThrow("reserved by another owner");
    expect(resolve).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("caller arguments for presets", () => {
  function observed() {
    const base = fixture();
    let observer: ((run: TestRun, stage: "preflight" | "finish") => Promise<unknown>) | undefined;
    const replay = vi.fn(() => null);
    const resolve = vi.fn((_path: string, _id: string, args: readonly string[] = []) => ({
      preset: { id: "node:qa", name: "qa", adapter: "node" as const, timeoutMs: 30_000 },
      executable: "pnpm", args: ["run", "qa", ...args], cwd: base.worktree.path,
    }));
    const enqueue = vi.fn((input: { command: { args: string[] } }) => ({ ...base.run, presetId: "node:qa", presetName: "qa", args: input.command.args }));
    const service = new VerificationService(
      { getTestQueueSettings: () => ({ limit: 1 }), countTestRuns: () => 0, getTestRun: () => null, setProjectTestPresetTimeout: vi.fn() },
      { list: async () => [base.worktree], observe: async () => ({ observedAt: "now", head: base.worktree.head, branch: "main", dirty: false, statusDigest: "d", statusEntries: 0, complete: true, errorCode: null }) },
      { controller: vi.fn() },
      { resolve, discover: () => [resolve("", "").preset] },
      base.lifecycle,
      { enqueue: enqueue as never, cancel: vi.fn(), status: () => ({ limit: 1, running: 0, queued: 0 }), setLimit: vi.fn(), replay,
        configureSourceObserver: (value: typeof observer) => { observer = value; } } as never,
    );
    return { ...base, service, resolve, enqueue, replay, preflight: (run: TestRun) => observer!(run, "preflight") };
  }

  it("resolves, replays and re-validates the same caller arguments at preflight", async () => {
    const f = observed();
    const run = await f.service.enqueueTest(f.project.id, f.worktree.path, "node:qa", { owner: "agent:test" }, "key", undefined, undefined, ["--viewport", "mobile"]);
    expect(f.replay).toHaveBeenCalledWith("agent:test", "key", f.project.id, f.worktree.path, "node:qa", ["--viewport", "mobile"]);
    expect(f.resolve).toHaveBeenLastCalledWith(f.worktree.path, "node:qa", ["--viewport", "mobile"]);
    expect(run.args).toEqual(["run", "qa", "--viewport", "mobile"]);
    f.resolve.mockClear();
    await f.preflight(run);
    expect(f.resolve).toHaveBeenCalledWith(f.worktree.path, "node:qa", ["--viewport", "mobile"]);
  });

  it("fails preflight when the allowlist no longer accepts the stored arguments", async () => {
    const f = observed();
    const run = await f.service.enqueueTest(f.project.id, f.worktree.path, "node:qa", undefined, undefined, undefined, undefined, ["--diff"]);
    f.resolve.mockImplementationOnce(() => { throw new Error("Argumenty presetu testowego są niedozwolone (unknown_flag)."); });
    await expect(f.preflight(run)).rejects.toThrow("(unknown_flag)");
    // A definition that now encodes the same arguments differently has changed.
    await expect(f.preflight({ ...run, executable: "npm" })).rejects.toThrow("zmieniła się");
  });
});
