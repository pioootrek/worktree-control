import { unmanagedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireControllerLock } from "../server/controller-lock";
import { calculateHubImportPlanHash, KnowledgeError, type HubImportMapping, type HubImportPlan } from "../server/modules/knowledge";
import { resolveAppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { runAuthCommand } from "./auth-management";
import { assertLocalKnowledgeCommand, KNOWLEDGE_USAGE, parseKnowledgeCommandArgs, runHubImportExecuteCommand, runHubImportPlanCommand, runKnowledgeCommand } from "./knowledge-management";
import { legacyKnowledgeRefusal } from "./knowledge-operations";

describe("knowledge CLI global paths", () => {
  it("extracts path flags around an operation without changing its JSON input", () => {
    const input = JSON.stringify({ projectId: "project", description: "--data-dir", idempotencyKey: "key" });
    expect(parseKnowledgeCommandArgs(["--data-dir", "/tmp/custom data", "create_task", "--json", input, "--state-dir", "/tmp/custom state"]))
      .toEqual({ args: ["create_task", "--json", input], dataDir: "/tmp/custom data", stateDir: "/tmp/custom state" });
  });

  it("keeps input-file values opaque", () => {
    expect(parseKnowledgeCommandArgs(["create_task", "--input-file", "--data-dir", "--state-dir", "/tmp/state"]))
      .toEqual({ args: ["create_task", "--input-file", "--data-dir"], stateDir: "/tmp/state" });
  });

  it.each([["projects", "--data-dir"], ["projects", "--state-dir", "--json", "{}"]])("rejects a missing global path in %j", (...args) => {
    expect(() => parseKnowledgeCommandArgs(args)).toThrow("requires a directory path");
  });
});

describe("knowledge local command after the legacy route (D3-3b)", () => {
  const roots: string[] = [];
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
  const paths = () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-local-cli-")); roots.push(root);
    return { root, paths: resolveAppPaths(join(root, "data"), join(root, "state")) };
  };
  const credentials = { WORKTREE_CONTROL_TOKEN: "wsi_unused", WORKTREE_CONTROL_KNOWLEDGE_TOKEN: "wsk_unused" };

  it("refuses the five attachment operations before any credential, file or request", async () => {
    const { paths: p } = paths(), request = vi.spyOn(globalThis, "fetch");
    for (const [name, value] of Object.entries(credentials)) vi.stubEnv(name, value);
    for (const name of ["attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"]) {
      await expect(runKnowledgeCommand([name, "--input-file", "/nonexistent/input.json"], p), name)
        .rejects.toThrow(`knowledge ${name} runs on the operations surface, through the private socket or the controller lock.`);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses archive_project, restore_project and link_runtime with their replacements before any file, lock, store or request", async () => {
    const { root, paths: p } = paths(), request = vi.spyOn(globalThis, "fetch"), file = join(root, "input.json");
    writeFileSync(file, `{"projectId":"p","pad":"${"x".repeat(64 * 1024)}"}`);
    for (const [name, value] of Object.entries(credentials)) vi.stubEnv(name, value);
    const replacements = {
      archive_project: "Use: projects archive PROJECT_ID --expected-revision N",
      restore_project: "Use: projects restore PROJECT_ID --expected-revision N",
      link_runtime: "Use: projects attach PROJECT_ID --name NAME --repository PATH for a new registration,"
        + " or projects move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N for an existing one",
    };
    for (const [name, replacement] of Object.entries(replacements)) {
      const message = `knowledge ${name} was removed. ${replacement}`;
      expect(legacyKnowledgeRefusal(name), name).toBe(message);
      // An oversized file, a missing file, inline JSON and no input are all the same refusal: nothing is read.
      for (const args of [[name, "--input-file", file], [name, "--input-file", "/nonexistent/input.json"], [name, "--json", "{}"], [name]]) {
        await expect(runKnowledgeCommand(args, p), args.join(" ")).rejects.toThrow(message);
        expect(() => assertLocalKnowledgeCommand(args), args.join(" ")).toThrow(message);
      }
    }
    expect(request).not.toHaveBeenCalled();
    expect(existsSync(p.controllerLockPath)).toBe(false);
    expect(existsSync(p.databasePath)).toBe(false);
  });

  it("accepts only the Hub import commands; every other name is the usage, with no request", async () => {
    const { paths: p } = paths(), request = vi.spyOn(globalThis, "fetch");
    for (const name of ["plan-import", "execute-import"]) expect(() => assertLocalKnowledgeCommand([name]), name).not.toThrow();
    for (const args of [[], ["unknown_operation"], ["--json", "{}"], ["import"], ["create"], ["constructor"], ["__proto__"]]) {
      expect(() => assertLocalKnowledgeCommand(args), args.join(" ")).toThrow(KNOWLEDGE_USAGE);
      await expect(runKnowledgeCommand(args, p), args.join(" ")).rejects.toThrow(KNOWLEDGE_USAGE);
    }
    expect(KNOWLEDGE_USAGE).toMatch(/^Usage: knowledge plan-import /);
    for (const text of ["knowledge execute-import", "knowledge threads create", "knowledge OPERATION"]) expect(KNOWLEDGE_USAGE).toContain(text);
    expect(request).not.toHaveBeenCalled();
    expect(existsSync(p.databasePath)).toBe(false);
  });
});

describe("knowledge plan-import CLI", () => {
  const report = { formatVersion: 1, planId: "plan", planHash: "hash" } as HubImportPlan;

  it("validates flags and required option pairs", () => {
    expect(() => runHubImportPlanCommand(["plan-import", "--unknown", "x"], vi.fn(), vi.fn())).toThrow("Usage: knowledge plan-import");
    expect(() => runHubImportPlanCommand(["plan-import", "--repository", "/repo"], vi.fn(), vi.fn())).toThrow("--commit is required");
  });

  it("writes the report without a controller token and prefixes planner failures", () => {
    const write = vi.fn(), planner = vi.fn(() => report);
    runHubImportPlanCommand(["plan-import", "--repository", "/repo", "--commit", "a".repeat(40), "--source-id", "source", "--validator-repository", "/hub"], write, planner);
    expect(planner).toHaveBeenCalledWith({ repository: "/repo", commit: "a".repeat(40), sourceId: "source", validatorRepository: "/hub" }); expect(JSON.parse(write.mock.calls[0]![0])).toEqual(report);
    expect(() => runHubImportPlanCommand(["plan-import", "--repository", "/repo", "--commit", "a".repeat(40), "--source-id", "source", "--validator-repository", "/hub"], vi.fn(), () => { throw new KnowledgeError("limit_exceeded", "too large"); })).toThrow("limit_exceeded: too large");
  });
});

describe("knowledge execute-import CLI",()=>{
  it("rejects unknown flags before opening the controller database",()=>{
    expect(()=>runHubImportExecuteCommand(["execute-import","--unknown","x"],{} as never)).toThrow("Usage: knowledge execute-import");
  });

  it.each([" target","target ","-target","a/b","a b","ą","x".repeat(161)])("refuses the raw target ID %j before reading the plan or opening the controller database",target=>{
    // No paths and no plan file exist: reaching either would fail differently.
    expect(()=>runHubImportExecuteCommand(["execute-import","--plan-file","/nonexistent/plan.json","--target-id",target,"--target-name","Target"],{} as never)).toThrow(/^invalid_request: Target project ID/);
  });
});

describe("knowledge execute-import CLI as the local operator (row 7.41)", () => {
  const roots: string[] = [];
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
  function planFile(root: string): string {
    const payload = { id: "FEAT-open", title: "Imported in open mode" };
    const mapping: HubImportMapping = { sourcePath: "docs/backlog/feature/FEAT-open.json", sourceKind: "task", targetKind: "task", legacyId: "FEAT-open", disposition: "mapped", sourceSha256: "a".repeat(64), size: 10, mappedFields: Object.keys(payload), sourceOnlyFields: [], originalPayload: payload };
    const plan: HubImportPlan = { formatVersion: 1, mappingVersion: 2, planId: "", planHash: "", source: { sourceId: "fixture", repository: "/source", commit: "d".repeat(40), backlogPath: "docs/backlog" }, validator: { repository: "/validator", commit: "e".repeat(40), command: ["validate"], valid: true, diagnostics: [] }, counts: { files: 1, bytes: 10, tasks: 1, embeddedNotes: 0, done: 0, notes: 0, attachments: 0, documents: 0, configurations: 0, schemas: 0, derived: 0, unclassified: 0, mapped: 1, sourceOnly: 0, skipped: 0, missing: 0, conflicts: 0, unresolvedRelations: 0 }, mappings: [mapping], missing: [], conflicts: [], unresolvedRelations: [], guarantees: { dataWritten: false, sourceReadFromCommit: true, importedRepositoryScriptsExecuted: false } };
    plan.planHash = calculateHubImportPlanHash(plan); plan.planId = `hub:fixture:${"d".repeat(40)}:${plan.planHash.slice(0, 16)}`;
    const file = join(root, "plan.json"); writeFileSync(file, JSON.stringify(plan)); return file;
  }
  const args = (file: string, target: string, ...extra: string[]) => ["execute-import", "--plan-file", file, "--target-id", target, "--target-name", target, ...extra];
  const verifyPlan = (plan: HubImportPlan) => plan;
  /** A fresh installation in `mode` with a valid installation token, which the import must never read. */
  async function installation(mode: "open" | "token" | "better-auth") {
    const root = mkdtempSync(join(tmpdir(), "knowledge-import-cli-")); roots.push(root);
    const paths = resolveAppPaths(join(root, "data"), join(root, "state")), file = planFile(root);
    const generated: string[] = [];
    await runAuthCommand(["token", "generate"], paths, { write: (line) => generated.push(line) });
    const { token } = JSON.parse(generated[0]!) as { token: string };
    const store = new SqliteStateStore(paths.databasePath);
    try { store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode }, "fixture", "fixture"); } finally { store.close(); }
    return { root, paths, file, token };
  }
  /** Every credential variable the CLI has ever read, set to `value`. */
  const presentCredentials = (value: string) => {
    for (const name of ["WORKTREE_CONTROL_OWNER_TOKEN", "WORKTREE_CONTROL_TOKEN", "WORKTREE_CONTROL_KNOWLEDGE_TOKEN",
      "WORKTREE_SWITCHER_OWNER_TOKEN", "WORKTREE_SWITCHER_TOKEN", "WORKTREE_SWITCHER_KNOWLEDGE_TOKEN"]) vi.stubEnv(name, value);
  };
  const rows = (paths: ReturnType<typeof resolveAppPaths>, target: string) => {
    const database = unmanagedFixtureDatabase(paths.databasePath, { readonly: true });
    try {
      return {
        batches: database.prepare("SELECT target_project_id, actor_principal_id, authentication_method, status FROM knowledge_import_batches WHERE target_project_id = ?").all(target),
        projects: database.prepare("SELECT id, status, revision FROM knowledge_projects WHERE id = ?").all(target),
        legacyGrants: database.prepare("SELECT principal_id FROM knowledge_project_grants WHERE project_id = ?").all(target),
        accountGrants: database.prepare("SELECT account_id FROM account_grants WHERE project_id = ?").all(target),
        tasks: (database.prepare("SELECT count(*) AS count FROM knowledge_tasks WHERE project_id = ?").get(target) as { count: number }).count,
      };
    } finally { database.close(); }
  };

  it.each(["open", "token", "better-auth"] as const)("%s: imports offline as operator/local_lock with no grant, ignoring every presented credential", async mode => {
    const { paths, file, token } = await installation(mode);
    // No credential, a valid installation token and an invalid one all give the same operator batch.
    for (const [target, credential] of [[`${mode}-none`, null], [`${mode}-valid`, token], [`${mode}-invalid`, `${token}0`]] as const) {
      vi.unstubAllEnvs();
      if (credential !== null) presentCredentials(credential);
      const output: string[] = [];
      runHubImportExecuteCommand(args(file, target), paths, { verifyPlan, write: line => output.push(line) });
      expect(output).toHaveLength(1);
      expect(JSON.parse(output[0]!)).toMatchObject({ targetProjectId: target, actorPrincipalId: "operator", authenticationMethod: "local_lock", status: "published" });
      expect(rows(paths, target)).toEqual({
        batches: [{ target_project_id: target, actor_principal_id: "operator", authentication_method: "local_lock", status: "published" }],
        projects: [{ id: target, status: "active", revision: 1 }], legacyGrants: [], accountGrants: [], tasks: 1,
      });
      // The lock is released after the run; nothing of the credential reached the output.
      expect(existsSync(paths.controllerLockPath)).toBe(false);
      expect(output[0]).not.toContain(token);
    }
  });

  it("replays a published batch without a second project, record or grant", async () => {
    const { paths, file } = await installation("token");
    const first: string[] = [], replay: string[] = [];
    runHubImportExecuteCommand(args(file, "replayed"), paths, { verifyPlan, write: line => first.push(line) });
    runHubImportExecuteCommand(args(file, "replayed"), paths, { verifyPlan, write: line => replay.push(line) });
    expect(JSON.parse(replay[0]!)).toEqual(JSON.parse(first[0]!));
    expect(rows(paths, "replayed")).toMatchObject({ batches: [{ actor_principal_id: "operator" }], projects: [{ revision: 1 }], legacyGrants: [], accountGrants: [], tasks: 1 });
  });

  it("is refused while a controller holds the lock, with no store write and no request to the controller", async () => {
    const { paths, file, token } = await installation("token");
    presentCredentials(token);
    const fetch = vi.spyOn(globalThis, "fetch");
    const lock = acquireControllerLock(paths.controllerLockPath);
    try {
      expect(() => runHubImportExecuteCommand(args(file, "held"), paths, { verifyPlan })).toThrow("already running");
      // The dispatcher forwards no credential either: the same refusal, never the running service.
      await expect(runKnowledgeCommand(args(file, "held"), paths)).rejects.toThrow("already running");
    } finally { lock.release(); }
    expect(fetch).not.toHaveBeenCalled();
    expect(rows(paths, "held")).toEqual({ batches: [], projects: [], legacyGrants: [], accountGrants: [], tasks: 0 });
  });

  it("stops before any write when the lock is lost during the run, and resumes under a held lock", async () => {
    const { paths, file } = await installation("open");
    // Another owner's record replaces the lock file while the plan is verified: the lock is no longer held.
    const lost = (plan: HubImportPlan) => {
      writeFileSync(paths.controllerLockPath, `${JSON.stringify({ pid: process.pid, token: "another-owner", startedAt: new Date().toISOString() })}\n`);
      return plan;
    };
    expect(() => runHubImportExecuteCommand(args(file, "lost"), paths, { verifyPlan: lost })).toThrow(/^controller_lock_not_held:/);
    expect(rows(paths, "lost")).toEqual({ batches: [], projects: [], legacyGrants: [], accountGrants: [], tasks: 0 });
    // The foreign record is not removed by the failed run; once it is gone, the same import completes.
    expect(existsSync(paths.controllerLockPath)).toBe(true);
    rmSync(paths.controllerLockPath);
    const output: string[] = [];
    runHubImportExecuteCommand(args(file, "lost"), paths, { verifyPlan, write: line => output.push(line) });
    expect(JSON.parse(output[0]!)).toMatchObject({ actorPrincipalId: "operator", authenticationMethod: "local_lock", status: "published" });
  });

  it("refuses an invalid chunk size, revision, plan or batch flag before the lock or the store", async () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-import-cli-")); roots.push(root);
    const paths = resolveAppPaths(join(root, "data"), join(root, "state")), file = planFile(root), broken = join(root, "broken.json");
    writeFileSync(broken, "{");
    for (const chunk of ["0", "501", "1.5", "x"]) {
      expect(() => runHubImportExecuteCommand(args(file, "target", "--chunk-size", chunk), paths, { verifyPlan }), chunk).toThrow("invalid_request: Chunk size must be between 1 and 500.");
    }
    for (const revision of ["0", "-1", "1.5"]) {
      expect(() => runHubImportExecuteCommand(args(file, "target", "--expected-target-revision", revision), paths, { verifyPlan }), revision).toThrow("invalid_request: Expected target revision must be positive.");
    }
    expect(() => runHubImportExecuteCommand(args(broken, "target"), paths, { verifyPlan })).toThrow("invalid_request: Invalid import plan JSON.");
    expect(() => runHubImportExecuteCommand(args(file, "target", "--batch-id"), paths, { verifyPlan })).toThrow("Usage: knowledge execute-import");
    expect(existsSync(paths.controllerLockPath)).toBe(false);
    expect(existsSync(paths.databasePath)).toBe(false);
  });
});
