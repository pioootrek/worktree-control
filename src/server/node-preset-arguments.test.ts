// test-tier: heavy (child processes, durable SQLite stores)
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { ControlService } from "./control-service";
import { DirectoryBrowser } from "./directory-browser";
import { EventStream } from "./events";
import { SystemGitWorktreeReader } from "./git-worktrees";
import { createControllerServer } from "./http-server";
import { nullLogWriter } from "./log-writer";
import { createMcpControllerServer } from "./mcp-http-server";
import { ProcessManager } from "./process-manager";
import { projectRegistrationFixture } from "./project-registration-fixture";
import { SqliteStateStore } from "./sqlite-store";
import { ProjectTestCommandResolver } from "./test-command";
import { TestJobManager } from "./test-job-manager";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const presetManifest = {
  version: 1,
  node: { presets: [{ script: "qa:shots", args: { maxCount: 8, flags: {
    "--viewport": { kind: "enum", values: ["mobile", "desktop"] },
    "--path": { kind: "text", maxLength: 64, leadingSlash: true, repeatable: true },
    "--diff": { kind: "switch" },
  } } }] },
};

async function fixture(packageManager: "npm" | "pnpm") {
  const root = mkdtempSync(join(tmpdir(), "wtc-node-preset-args-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "repo");
  mkdirSync(join(repository, "scripts"), { recursive: true });
  execFileSync("git", ["init", "--quiet", repository]);
  writeFileSync(join(repository, "package.json"), JSON.stringify({ name: "fixture", private: true,
    scripts: { test: "node -e 0", "qa:shots": "node qa.mjs" } }));
  // Prints exactly what the script received, so the test sees the real argv.
  writeFileSync(join(repository, "qa.mjs"), "console.log(`ARGV ${JSON.stringify(process.argv.slice(2))}`);\n");
  if (packageManager === "pnpm") {
    writeFileSync(join(repository, "pnpm-lock.yaml"), "");
    // pnpm 11 otherwise installs before every run, which writes node_modules into the fixture.
    writeFileSync(join(repository, "pnpm-workspace.yaml"), "verifyDepsBeforeRun: false\n");
  }
  writeFileSync(join(repository, "scripts/worktree-control-presets.json"), JSON.stringify(presetManifest));
  execFileSync("git", ["-C", repository, "add", "."]);
  execFileSync("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture"]);
  const store = new SqliteStateStore(join(root, "state.sqlite3")); cleanup.push(() => store.close());
  const processes = new ProcessManager(); cleanup.push(() => processes.stopAll());
  const manager = new TestJobManager(store, nullLogWriter); cleanup.push(() => manager.shutdown());
  const git = new SystemGitWorktreeReader();
  const service = new ControlService(store, git, processes, undefined, undefined, undefined, undefined, new ProjectTestCommandResolver(), manager);
  const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store, service, git });
  const project = { id: await registrations.register("Node QA", { repositoryPath: repository, port: 3211, launchPreset: "none" }) };
  return { root, repository, store, service, project };
}

const argv = (logs: string[]) => logs.find(line => line.startsWith("ARGV "))?.slice("ARGV ".length);
const TERMINAL = new Set(["passed", "failed", "cancelled", "timed_out", "interrupted"]);

// Waits for any terminal phase, then reports the run's output if it did not pass.
async function passedRun(service: ControlService, id: string) {
  await vi.waitFor(() => expect(TERMINAL.has(service.testRun(id).phase)).toBe(true), { timeout: 12_000 });
  const run = service.testRun(id);
  expect(run.phase, `${run.error ?? ""}\n${run.logs.join("\n")}`).toBe("passed");
  return run;
}

describe("Node.js preset arguments through the real queue", () => {
  it.each(["npm", "pnpm"] as const)("delivers validated %s arguments to the script and keeps retries exact", async packageManager => {
    const f = await fixture(packageManager);
    const discovered = new ProjectTestCommandResolver().discover(f.repository);
    expect(discovered.map(preset => preset.id)).toEqual(["node:test", "node:qa:shots"]);
    expect(discovered[1].args?.flags["--viewport"]).toEqual({ kind: "enum", values: ["mobile", "desktop"], repeatable: false });

    const args = ["--viewport", "mobile", "--path", "/pl/dashboard", "--diff"];
    const actor = { owner: "agent:mcp:qa" };
    const run = await f.service.enqueueTest(f.project.id, f.repository, "node:qa:shots", actor, "qa-1", args);
    expect(run.args).toEqual(packageManager === "npm" ? ["run", "qa:shots", "--", ...args] : ["run", "qa:shots", ...args]);
    expect((await f.service.enqueueTest(f.project.id, f.repository, "node:qa:shots", actor, "qa-1", args)).id).toBe(run.id);
    await expect(f.service.enqueueTest(f.project.id, f.repository, "node:qa:shots", actor, "qa-1", ["--diff"])).rejects.toThrow("Klucz idempotencji");
    await expect(f.service.enqueueTest(f.project.id, f.repository, "node:qa:shots", actor, "qa-1")).rejects.toThrow("Klucz idempotencji");
    const finished = await passedRun(f.service, run.id);
    expect(argv(finished.logs)).toBe(JSON.stringify(args));
    expect(finished.source).toMatchObject({ attribution: "observed_match", processOutcome: "passed" });
  });

  it("runs without arguments as before and gives argument variants distinct command digests", async () => {
    const f = await fixture("npm");
    const actor = { owner: "agent:mcp:qa" };
    const plain = await f.service.enqueueTest(f.project.id, f.repository, "node:qa:shots", actor, "plain");
    expect(plain.args).toEqual(["run", "qa:shots"]);
    expect(argv((await passedRun(f.service, plain.id)).logs)).toBe("[]");
    // Queued only: the command identity used by history comparison includes the arguments.
    const variant = await f.service.enqueueTest(f.project.id, f.repository, "node:qa:shots", actor, "variant", ["--diff"]);
    const window = { projectId: f.project.id, from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
    const digests = new Map(f.service.listTestHistory(window).items.map(item => [item.summary.runId, item.summary.commandDigest]));
    expect(digests.get(plain.id)).toBeDefined();
    expect(digests.get(variant.id)).toBeDefined();
    expect(digests.get(variant.id)).not.toBe(digests.get(plain.id));
  });

  it("refuses unknown flags, extra arguments and arguments for presets without an allowlist before queueing", async () => {
    const f = await fixture("npm");
    for (const [presetId, args, reason] of [
      ["node:qa:shots", ["--unknown"], "unknown_flag"],
      ["node:qa:shots", ["--viewport", "tablet"], "invalid_value"],
      ["node:qa:shots", ["--path", "../../etc"], "invalid_value"],
      ["node:qa:shots", ["--path", "/a", "--path", "/b", "--path", "/c", "--path", "/d", "--diff"], "too_many"],
      ["node:test", ["--diff"], "not_allowed"],
    ] as const) {
      await expect(f.service.enqueueTest(f.project.id, f.repository, presetId, undefined, undefined, args)).rejects.toThrow(`(${reason})`);
    }
    expect(f.store.listTestRuns()).toEqual([]);
  });

  it("accepts arguments through HTTP and MCP and refuses invalid ones with a localized reason", async () => {
    const f = await fixture("npm");
    const http = createControllerServer({ service: f.service, directoryBrowser: new DirectoryBrowser(f.root), events: new EventStream(), webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture-token",
      mcpStatus: () => ({ phase: "running", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
    const mcp = createMcpControllerServer({ service: f.service, port: 0, accessToken: "fixture-token" });
    for (const controller of [http, mcp]) {
      cleanup.push(() => controller.close());
      await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    }
    const base = `http://127.0.0.1:${(http.server.address() as AddressInfo).port}`;
    const post = (body: unknown) => fetch(`${base}/api/projects/${f.project.id}/tests`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "fixture-token", "Accept-Language": "en" }, body: JSON.stringify(body) });
    for (const args of [[], [1], "--diff", Array.from({ length: 33 }, () => "--diff")]) {
      const refused = await post({ worktreePath: f.repository, presetId: "node:qa:shots", args });
      expect(refused.status).toBe(400);
    }
    const unknown = await post({ worktreePath: f.repository, presetId: "node:qa:shots", args: ["--unknown"] });
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(await unknown.json())).toContain("(unknown_flag)");
    const accepted = await post({ worktreePath: f.repository, presetId: "node:qa:shots", args: ["--diff"] });
    expect(accepted.status).toBe(202);
    const httpRun = (await accepted.json() as { run: { id: string } }).run;
    expect(argv((await passedRun(f.service, httpRun.id)).logs)).toBe(JSON.stringify(["--diff"]));

    const client = new Client({ name: "node-preset-args", version: "1" }); cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`), { requestInit: { headers: { Authorization: "Bearer fixture-token" } } }));
    const presets = await client.callTool({ name: "list_test_presets", arguments: { projectId: f.project.id } });
    expect(presets.isError).toBe(true);
    expect(JSON.stringify(presets.content)).toContain("Tool list_test_presets not found");
    const refused = await client.callTool({ name: "run_test", arguments: { projectId: f.project.id, worktreePath: f.repository, presetId: "node:test", idempotencyKey: "mcp-refused", args: ["--diff"] } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("Test preset arguments are not allowed (not_allowed).");
    const result = await client.callTool({ name: "run_test", arguments: { projectId: f.project.id, worktreePath: f.repository, presetId: "node:qa:shots", idempotencyKey: "mcp-run", args: ["--viewport", "desktop"] } });
    expect(result.isError).not.toBe(true);
    const run = JSON.parse((result.content as Array<{ text: string }>)[0].text) as { id: string };
    expect(argv((await passedRun(f.service, run.id)).logs)).toBe(JSON.stringify(["--viewport", "desktop"]));
  });
});
