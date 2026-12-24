// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlService } from "./control-service";
import type { GitWorktreeReader } from "./git-worktrees";
import { IdentityService } from "./modules/identity";
import type { ProcessManager } from "./process-manager";
import { SqliteStateStore } from "./sqlite-store";

// D3-5 retired the scoped runtime facade (ScopedRuntimeService) and D3-7 the
// scoped verification one: claims, runtime control and test runs are the
// `claim.*`, `runtime.*` and `test_run.*` operations, covered in the
// operations module, its composition tests, control-service-runtime.test.ts and
// transports/test-runs-transports.test.ts. D3-8a retired the diagnostics, storage,
// capacity and Godot Web entries (bootstrap/system.test.ts). What stays here is the retirement itself.
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

describe("scoped agent runtime and verification retirement", () => {
  it("keeps no legacy runtime, claim, configuration, test or project status entry on the facade", () => {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-scoped-runtime-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(directory, "state.sqlite3"));
    cleanups.push(() => store.close());
    const identity = new IdentityService(store, undefined, undefined, undefined, undefined, store);
    const service = new ControlService(store, {} as GitWorktreeReader, {} as ProcessManager, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, identity);
    for (const name of [
      "scopedProjects", "scopedProjectStatus", "scopedWorktrees", "claimScopedProject", "renewScopedClaim", "releaseScopedClaim",
      "operateScopedRuntime", "authorizeScopedRuntimeReplay", "mutateHumanRuntime", "operate", "operateClaimedRuntime", "claimProject",
      "renewAgentClaim", "releaseAgentClaim", "reserve", "release", "runtimeMetrics", "compactProjectStatus",
      "waitForScopedStatusChange", "scopedCompactProjectStatus",
      "setProjectTls", "setProjectEnvironment", "saveEnvironmentProfile", "selectEnvironmentProfile", "deleteEnvironmentProfile",
      "testEnvironmentProfiles", "saveTestEnvironmentProfile", "deleteTestEnvironmentProfile", "assignTestPresetProfile", "setTestPresetTimeout",
      "humanConfigurationOperation", "scopedEnvironmentProfiles", "selectScopedEnvironmentProfile", "scopedProjectConfiguration",
      "setScopedTestPresetTimeout", "authorizeScopedConfiguration", "authorizeScopedConfigurationReplay", "scopedTestPresets",
      // D3-7: the scoped, human and installation test entries; `test_run.*` and `test_queue.*` replace them.
      "enqueueScopedTest", "scopedTestRun", "cancelScopedTest", "waitForScopedTestChange", "scopedTestLogs", "scopedTestQueue",
      "humanVerificationOperation", "listTestHistory", "testRunSummary", "testMetrics", "compareTestRuns", "compactTestRunStatus",
      "waitForStatusChange", "cancelStatusWaits",
      // D3-8a: storage, capacity, logs and Godot Web; the system operations replace them.
      "scopedRuntimeLogs", "scopedProjectStorage", "scopedServerCapacity", "scopedDiagnosticActions", "scopedRuntimeEnabled", "serverCapacity", "setServerCapacity",
      "runtimeLogs", "configureGodotWeb", "rebuildWebExport", "webExportStatus", "refreshWorktreeStorage", "deleteWorktreeCache",
    ]) expect(name in service, name).toBe(false);
  });
});
