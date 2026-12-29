// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { openStoreAt49 } from "../server/infrastructure/sqlite/fixtures/released-schema";
import { resolveAppPaths } from "../server/paths";

/**
 * `project-ids inspect` as mounted in the CLI entry (`src/cli/index.ts`, run
 * with tsx in a clean environment): exit code, one JSON document on standard
 * output or the JSON error body on standard error. The runner's own behaviour
 * is in `upgrade.test.ts`.
 */
const exec = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function installation() {
  const root = mkdtempSync(join(tmpdir(), "cli-entry-")); roots.push(root);
  mkdirSync(join(root, "home"));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  return { root, paths, directories: ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory] };
}
async function cli(root: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = join(root, "home");
  const environment: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: home,
    XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CONFIG_HOME: join(home, ".config") };
  try {
    const { stdout, stderr } = await exec(process.execPath, ["--import", "tsx", join(repositoryRoot, "src/cli/index.ts"), ...args],
      { cwd: repositoryRoot, env: environment, encoding: "utf8", timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (error) { const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string }; return { code, stdout, stderr }; }
}
const body = (result: { stderr: string }) => JSON.parse(result.stderr.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
const HASH = "a".repeat(64);
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

describe("project-ids through the CLI entry", () => {
  it("refuses malformed arguments with the JSON body and exit code 1, before touching the installation", async () => {
    const { root, directories } = installation();
    const cases = [["project-ids"], ["project-ids", "apply"], ["project-ids", "inspect", "--offset", "100"], ["project-ids", "inspect", "--offset", "0", "--expect", HASH], ["project-ids", "inspect", "--port", "4000"]];
    // One process at a time: a start that a wrong route would run must not hide among parallel ones.
    for (const args of cases) {
      const result = await cli(root, [...args, ...directories]);
      expect(result, args.join(" ")).toMatchObject({ code: 1, stdout: "" });
      expect(body(result), args.join(" ")).toMatchObject({ code: "upgrade_invalid_input", nextStep: "project-ids inspect" });
    }
    expect(readdirSync(root)).toEqual(["home"]);
    expect(readdirSync(join(root, "home"))).toEqual([]);
  }, 60_000);

  it("prints the invalid IDs of a stopped schema-49 installation as inert JSON, as upgrade inspect directs, and fails without a database by the fixed body", async () => {
    const { root, paths, directories } = installation(), id = "bad\u001b[31m\u009b\u202eid", at = "2025-03-01T10:00:00.000Z";
    const store = openStoreAt49(paths.databasePath);
    try {
      for (const project of [id, "plain"]) store.saveKnowledgeProject({ id: project, name: "Fixture", status: "active", revision: 1, createdAt: at, updatedAt: at }, "fixture");
    } finally { store.close(); }
    const upgrade = await cli(root, ["upgrade", "inspect", ...directories]);
    expect(upgrade.code, upgrade.stderr).toBe(0);
    expect(JSON.parse(upgrade.stdout)).toMatchObject({ state: "upgrade_needed", nextStep: "project-ids inspect", projectIds: { count: 1 } });
    const inspected = await cli(root, ["project-ids", "inspect", ...directories]);
    expect(inspected.code, inspected.stderr).toBe(0);
    expect(inspected.stdout).not.toMatch(RAW_CONTROL);
    expect(JSON.parse(inspected.stdout)).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, totalProjects: 2, offset: 0, nextOffset: null, projectIds: { count: 1, projects: [{ id, status: "active" }] } });
    const changed = await cli(root, ["project-ids", "inspect", "--offset", "1", "--expect", HASH, ...directories]);
    expect(changed).toMatchObject({ code: 1, stdout: "" });
    expect(body(changed)).toMatchObject({ code: "upgrade_base_changed", nextStep: "project-ids inspect" });

    const missing = installation(), refused = await cli(missing.root, ["project-ids", "inspect", ...missing.directories]);
    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(body(refused)).toMatchObject({ code: "upgrade_failed" });
    expect(refused.stderr).not.toContain(missing.root);
    expect(existsSync(missing.paths.databasePath)).toBe(false);
  }, 60_000);
});
