// test-tier: heavy (durable SQLite stores)
import { configurationFixture } from "@/server/configuration-fixture";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSnapshot, Worktree } from "@/shared/contracts";
import type { RuntimeAction } from "@/shared/contracts/runtime-access";
import { ControlService } from "./control-service";
import type { GitWorktreeReader } from "./git-worktrees";
import type { LaunchCommandResolver } from "./launch-command";
import { IdentityService, type AuthenticatedPrincipal } from "./modules/identity";
import { ScopedRuntimeError } from "./modules/runtime";
import type { ProcessManager } from "./process-manager";
import { syntheticRuntimeAuthority } from "./scoped-runtime-authority-fixture";
import { SqliteStateStore } from "./sqlite-store";

// Real application service, SQLite and IdentityService; Git and the managed
// process are fakes. Runtime delegations and scoped credentials are synthetic
// rows sponsored by an active human account (no live issuer exists since
// D3-1a). D3-5 retired the scoped runtime facade (ScopedRuntimeService): the
// runtime and claim use cases run as the `runtime.*` and `claim.*` operations,
// covered in the operations module, its composition tests and
// control-service-runtime.test.ts. What stays here is the retirement itself.

const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const SENTINEL = "SENTINEL-must-not-leak";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-scoped-runtime-"));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  const identity = new IdentityService(store, undefined, undefined, undefined, undefined, store);
  const authority = syntheticRuntimeAuthority(store);
  const project = store.addProject({ name: "Web", repositoryPath: "/code/web", port: 3610, executable: "pnpm", args: ["run", "dev"] });
  const foreign = store.addProject({ name: `Foreign-${SENTINEL}`, repositoryPath: "/code/foreign", port: 3611, executable: "pnpm", args: ["run", "dev"] });
  configurationFixture(store, project.id).profile("default", { API_KEY: SENTINEL });
  const worktree = (path: string, branch: string): Worktree => ({ path, head: "abc", shortHead: "abc", branch, detached: false, locked: false, prunable: false, dirty: false, statusError: SENTINEL });
  const worktrees = [worktree("/code/web", "main"), worktree("/code/web-feature", "feature")];
  const runtimes = new Map<string, RuntimeSnapshot>();
  const runtime = (id: string) => {
    if (!runtimes.has(id)) runtimes.set(id, {
      phase: "stopped", pid: null, worktreePath: null, startedAt: null, error: SENTINEL, failure: null, logs: [`token=${SENTINEL}`],
      resources: { status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [] },
    });
    return runtimes.get(id)!;
  };
  const hooks: { beforeGitReturn?: () => void; duringStop?: () => void; beforeStartHook?: () => void; afterSpawn?: () => void } = {};
  let spawned = 0;
  let nextPid = 500;
  const list = vi.fn(async () => { hooks.beforeGitReturn?.(); return worktrees; });
  const git = { list } as unknown as GitWorktreeReader;
  const start = vi.fn(async (target: { id: string }, path: string, beforeSpawn?: () => void) => {
    hooks.beforeStartHook?.();
    beforeSpawn?.();
    spawned += 1;
    Object.assign(runtime(target.id), { phase: "running", pid: nextPid++, worktreePath: path, startedAt: new Date().toISOString() });
    hooks.afterSpawn?.();
  });
  const stop = vi.fn(async (id: string) => {
    hooks.duringStop?.();
    Object.assign(runtime(id), { phase: "stopped", pid: null, worktreePath: null, startedAt: null });
  });
  const statusSummary = vi.fn((id: string) => {
    const { phase, worktreePath, startedAt } = runtime(id);
    return { phase, worktreePath, startedAt, failureCode: null, ownsProcess: phase === "running" };
  });
  const processes = { snapshot: (id: string) => ({ ...runtime(id) }), statusSummary, start, stop } as unknown as ProcessManager;
  const resolve = vi.fn<LaunchCommandResolver["resolve"]>(() => ({ preset: "node", executable: "pnpm", args: ["run", "dev"], portMethod: "environment", tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }));
  const service = new ControlService(store, git, processes, undefined,
    { resolve },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, identity);
  const agent = authority.agent();
  const grant = (actions: readonly RuntimeAction[], projectId = project.id, expectedRevision = 0) =>
    authority.delegate({ principalId: agent.id, projectId, actions, expectedRevision });
  const credential = (actions: readonly RuntimeAction[]): AuthenticatedPrincipal => identity.authenticateBearer(
    authority.issue({ principalId: agent.id, label: "scoped", projects: [{ projectId: project.id, actions }] }).token);
  const revoke = () => {
    const current = store.getRuntimeDelegation(agent.id, project.id)!;
    authority.revokeDelegation({ principalId: agent.id, projectId: project.id, expectedRevision: current.revision });
  };
  const session = { owner: "agent:mcp:scoped-session" };
  return { store, identity, authority, project, foreign, service, git, list, statusSummary, start, stop, resolve, hooks, runtime, grant, credential, revoke, session, agent, spawned: () => spawned };
}

describe("scoped agent runtime retirement", () => {
  it("keeps no legacy runtime, claim, configuration or project status entry on the facade", () => {
    const f = fixture();
    for (const name of [
      "scopedProjects", "scopedProjectStatus", "scopedWorktrees", "claimScopedProject", "renewScopedClaim", "releaseScopedClaim",
      "operateScopedRuntime", "authorizeScopedRuntimeReplay", "mutateHumanRuntime", "operate", "operateClaimedRuntime", "claimProject",
      "renewAgentClaim", "releaseAgentClaim", "reserve", "release", "runtimeMetrics", "compactProjectStatus",
      "waitForScopedStatusChange", "scopedCompactProjectStatus",
      "setProjectTls", "setProjectEnvironment", "saveEnvironmentProfile", "selectEnvironmentProfile", "deleteEnvironmentProfile",
      "testEnvironmentProfiles", "saveTestEnvironmentProfile", "deleteTestEnvironmentProfile", "assignTestPresetProfile", "setTestPresetTimeout",
      "humanConfigurationOperation", "scopedEnvironmentProfiles", "selectScopedEnvironmentProfile", "scopedProjectConfiguration",
      "setScopedTestPresetTimeout", "authorizeScopedConfiguration", "authorizeScopedConfigurationReplay", "scopedTestPresets",
    ]) expect(name in f.service, name).toBe(false);
    // The scoped verification tools are still registered on this flag.
    expect(f.service.scopedRuntimeEnabled()).toBe(true);
    f.store.close();
  });

  // D3-3c retired the project target of the scoped legacy wait: project.wait replaces it on the operation
  // surfaces. The run wait, its rechecks, shared budget and cancellation are covered with the scoped
  // verification service (control-service-scoped-verification.test.ts).
  it("retires the project target of the scoped legacy wait before any waiter or discovery", async () => {
    const f = fixture();
    f.grant(["projects:read"]);
    const actor = f.credential(["projects:read"]);
    for (const input of [
      { projectId: f.project.id, cursor: "unobserved", timeoutMs: 50 },
      { projectId: f.project.id, runId: "00000000-0000-4000-8000-00000000dead", cursor: "unobserved", timeoutMs: 50 },
    ]) {
      const error = await Promise.resolve().then(() => f.service.waitForScopedTestChange(actor, f.session, input)).then(() => null, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(ScopedRuntimeError);
      expect(error).toMatchObject({ code: "invalid_request" });
      expect((error as Error).message).not.toContain(f.project.id);
    }
    expect(f.service.statusWaitDiagnostics()).toEqual({ waiters: 0, waiterTimers: 0, targets: 0, samplerTimers: 0 });
    expect(f.list).not.toHaveBeenCalled();
    f.store.close();
  });
});
