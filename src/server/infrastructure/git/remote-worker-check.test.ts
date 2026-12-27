import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nothingRuns, workerPathProblems, workerSetupProblems, type WorkerSetupInput } from "./remote-worker-check";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wtc-worker-check-"))); roots.push(root);
  const at = (...parts: string[]) => join(root, ...parts);
  for (const path of [at("data"), at("human", ".git"), at("clones", "game", ".git")]) mkdirSync(path, { recursive: true, mode: 0o755 });
  // Directories follow the umask of whoever runs the suite.
  for (const path of [at("data"), at("human"), at("clones"), at("clones", "game")]) chmodSync(path, 0o755);
  const input: WorkerSetupInput = {
    workspaceRoot: at("w"), databasePath: at("data", "state.sqlite3"), projects: [{ id: "local", repositoryPath: at("human") }],
    mappings: [{ projectId: "remote", localProjectId: "local", sourceCachePath: at("clones", "game") }],
    identity: () => ({ host: "a".repeat(64), boot: "00000000-0000-4000-8000-000000000000" }),
  };
  const found = (change: Partial<WorkerSetupInput> = {}) => workerPathProblems({ ...input, ...change });
  const clone = (sourceCachePath: string) => found({ mappings: [{ ...input.mappings[0]!, sourceCachePath }] });
  return { root, at, input, found, clone };
}

describe("the paths of a worker", () => {
  it("are right for a workspace that does not exist yet, and nothing is created", () => {
    const f = fixture();
    expect(f.found()).toEqual([]);
    expect(f.found({ workspaceRoot: f.at("new", "below", "w") })).toEqual([]);
    expect(() => realpathSync(f.at("w"))).toThrow();
  });

  it("names every directory that others can change in one command", () => {
    const f = fixture();
    mkdirSync(f.at("w")); chmodSync(f.at("w"), 0o775); chmodSync(f.at("clones"), 0o775); chmodSync(f.at("clones", "game"), 0o757); chmodSync(f.at("data"), 0o770);
    expect(f.found()).toEqual([
      { code: "worker_data_unsafe", projectId: null, path: f.at("data"), correction: { command: `chmod go-w ${f.at("data")}` } },
      { code: "worker_workspace_unsafe", projectId: null, path: f.at("w"), correction: { command: `chmod go-w ${f.at("w")}` } },
      { code: "worker_clone_unsafe", projectId: "remote", path: f.at("clones", "game"), correction: { command: `chmod go-w ${f.at("clones", "game")} ${f.at("clones")}` } },
    ]);
  });

  it("quotes a path for the shell", () => {
    const f = fixture(), path = f.at("it's a place");
    mkdirSync(path); chmodSync(path, 0o775);
    expect(f.found({ workspaceRoot: path })[0]!.correction).toEqual({ command: `chmod go-w '${path.replace("'", "'\\''")}'` });
  });

  it("gives the real path for one that leads through a link, and refuses a file", () => {
    const f = fixture();
    symlinkSync(f.at("clones"), f.at("alias")); writeFileSync(f.at("file"), "");
    expect(f.found({ workspaceRoot: f.at("alias", "w") })).toEqual([{ code: "workspace_root_invalid", projectId: null, path: f.at("alias"), correction: { use: f.at("clones", "w") } }]);
    expect(f.found({ workspaceRoot: f.at("file") })).toMatchObject([{ code: "workspace_root_invalid", path: f.at("file"), correction: null }]);
  });

  it("tells a missing clone from one that is not the worker's own", () => {
    const f = fixture();
    expect(f.clone(f.at("nowhere"))).toEqual([{ code: "worker_clone_missing", projectId: "remote", path: f.at("nowhere"), correction: { command: `(umask 022 && git clone REPOSITORY_ADDRESS ${f.at("nowhere")})` } }]);
    expect(f.clone(f.at("clones"))).toMatchObject([{ code: "worker_clone_missing" }]);
    mkdirSync(f.at("linked")); writeFileSync(f.at("linked", ".git"), "gitdir: elsewhere\n"); symlinkSync(f.at("human"), f.at("human-alias"));
    for (const path of [f.at("human"), f.at("human-alias"), f.at("linked")]) expect(f.clone(path), path).toMatchObject([{ code: "independent_source_cache_required", path }]);
    expect(f.found({ workspaceRoot: f.at("clones", "game", "w") })).toMatchObject([{ code: "worker_paths_overlap", projectId: "remote" }]);
  });

  it("offers no clone at a place where it would be refused afterwards", () => {
    const f = fixture();
    symlinkSync(f.at("human"), f.at("human-alias"));
    for (const path of [f.at("w", "game"), f.at("w")]) expect(f.clone(path), path).toEqual([{ code: "worker_paths_overlap", projectId: "remote", path, correction: null }]);
    for (const path of [f.at("human", "new", "game"), f.at("human-alias", "game")]) expect(f.clone(path), path).toEqual([{ code: "independent_source_cache_required", projectId: "remote", path, correction: null }]);
  });

  it("names an unknown or lost local project and a machine without an identity", () => {
    const f = fixture();
    expect(f.found({ projects: [] })).toEqual([{ code: "worker_project_unknown", projectId: "remote", path: null, correction: { command: "worktree-control projects list" } }]);
    expect(f.found({ projects: [{ id: "local", repositoryPath: f.at("gone") }] })).toMatchObject([{ code: "worker_project_missing", path: f.at("gone") }]);
    expect(f.found({ identity: () => { throw new Error("recovery_linux_required"); } })).toMatchObject([{ code: "worker_identity_unavailable", projectId: null }]);
  });

  it("stop the whole worker only when no project is left", () => {
    const f = fixture(), other = { ...f.input.mappings[0]!, projectId: "other", sourceCachePath: f.at("nowhere") }, mappings = [...f.input.mappings, other];
    const problems = f.found({ mappings });
    expect(nothingRuns(problems, mappings)).toBe(false);
    expect(nothingRuns(problems, [other])).toBe(true);
    chmodSync(f.at("data"), 0o775);
    expect(nothingRuns(f.found({ mappings }), mappings)).toBe(true);
    expect(nothingRuns([], mappings)).toBe(false);
  });
});

describe.runIf(process.platform === "linux")("the tools of a worker", () => {
  const version = process.versions.node;
  function tools(change: { nodeExecutable?: string; nodeVersion?: string; pnpmVersion?: string; mode?: number; script?: string; entryPoint?: string }) {
    const f = fixture(), pnpm = f.at(change.entryPoint ?? "pnpm.cjs");
    mkdirSync(dirname(pnpm), { recursive: true });
    writeFileSync(pnpm, change.script ?? "if (process.env.WTC_CHECK_SECRET) process.exit(9); console.log('11.5.2')"); chmodSync(pnpm, change.mode ?? 0o664);
    const dependencySetup = { kind: "pnpm" as const, nodeExecutable: change.nodeExecutable ?? process.execPath, nodeVersion: change.nodeVersion ?? version, pnpmEntryPoint: pnpm,
      pnpmVersion: change.pnpmVersion ?? "11.5.2", scripts: "ignore" as const };
    return workerSetupProblems({ ...f.input, mappings: [{ ...f.input.mappings[0]!, dependencySetup }] }).map(({ code, correction }) => ({ code, correction: JSON.parse(JSON.stringify(correction).replaceAll(f.at("."), "/ROOT")) as typeof correction }));
  }

  it("may be a pnpm file that only Node reads, and get nothing of this process's environment", () => {
    process.env.WTC_CHECK_SECRET = "secret";
    try { expect(tools({})).toEqual([]); } finally { delete process.env.WTC_CHECK_SECRET; }
  });

  it("offers no Node version that the configuration refuses", () => {
    const f = fixture(), node = f.at("node");
    writeFileSync(node, "#!/bin/sh\necho v20.19.0\n"); chmodSync(node, 0o755);
    expect(tools({ nodeExecutable: node })).toContainEqual({ code: "worker_node_mismatch", correction: { use: process.execPath } });
  });

  it("are named when they are missing, open to everybody or of another version", () => {
    expect(tools({ nodeExecutable: "/nowhere/node" })).toEqual([{ code: "worker_node_unavailable", correction: { use: process.execPath } }]);
    expect(tools({ mode: 0o666 })).toEqual([{ code: "worker_pnpm_unavailable", correction: { command: "(umask 022 && npm install --prefix /PNPM_DIRECTORY pnpm@11.5.2)" } }]);
    expect(tools({ script: "process.exit(1)" })).toEqual([{ code: "worker_pnpm_unavailable", correction: null }]);
    expect(tools({ nodeVersion: "22.0.0", pnpmVersion: "11.6.0" })).toEqual([
      { code: "worker_node_mismatch", correction: { use: version } }, { code: "worker_pnpm_mismatch", correction: { command: "(umask 022 && npm install --prefix /PNPM_DIRECTORY pnpm@11.6.0)" } }]);
    // A file that npm installed is replaced where it is, and the configuration stays right.
    for (const file of ["pnpm.mjs", "pnpm.cjs"]) expect(tools({ entryPoint: `tools/node_modules/pnpm/bin/${file}`, script: "process.stdout.write('10.0.0')" })).toEqual([
      { code: "worker_pnpm_mismatch", correction: { command: "(umask 022 && npm install --prefix /ROOT/tools pnpm@11.5.2)" } }]);
  });
});
