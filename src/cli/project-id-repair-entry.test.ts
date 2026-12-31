// test-tier: heavy (child processes)
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openStoreAt49 } from "../server/infrastructure/sqlite/fixtures/released-schema";
import { resolveAppPaths } from "../server/paths";

/**
 * A lost result through the CLI entry, on a standard output that refuses every
 * write. The other output cases are in `project-id-repair-commands.test.ts`.
 */
const FULL_DEVICE = "/dev/full";
const repositoryRoot = resolve(import.meta.dirname, "../..");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe.skipIf(!existsSync(FULL_DEVICE))("project-ids through the CLI entry without a working standard output", () => {
  it("ends with one fixed JSON body and exit code 1, and releases the controller lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "cli-full-output-")), home = join(root, "home"), paths = resolveAppPaths(join(root, "data"), join(root, "state"));
    roots.push(root); mkdirSync(home);
    openStoreAt49(paths.databasePath).close();
    const environment: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: home,
      XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CONFIG_HOME: join(home, ".config") };
    const output = openSync(FULL_DEVICE, "w");
    let stderr = "", code: number | null;
    try {
      const child = spawn(process.execPath, ["--import", "tsx", join(repositoryRoot, "src/cli/index.ts"), "project-ids", "inspect", "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
        { cwd: repositoryRoot, env: environment, stdio: ["ignore", output, "pipe"], timeout: 30_000 });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      code = await new Promise<number | null>((done, reject) => { child.once("error", reject); child.once("close", done); });
    } finally { closeSync(output); }
    expect(code, stderr).toBe(1);
    // Node or its loader may print warnings of its own first, but never the failure's text.
    expect(stderr).not.toContain("ENOSPC"); expect(stderr.split("project_ids_output_unavailable")).toHaveLength(2);
    expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? "")).toEqual({ code: "project_ids_output_unavailable", error: expect.stringContaining("No project ID was changed"), nextStep: "project-ids inspect" });
    expect(existsSync(paths.controllerLockPath)).toBe(false);
  }, 60_000);
});
