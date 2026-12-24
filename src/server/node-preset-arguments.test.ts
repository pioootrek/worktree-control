// test-tier: heavy (child processes, network listeners, durable SQLite stores)
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { testRunPorts } from "./bootstrap/test-runs";
import { knowledgeFixture } from "./modules/operations/knowledge-writes-fixture";
import { ProjectTestCommandResolver } from "./test-command";
import { released, testRunTransports } from "./transports/test-run-transports-fixture";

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
  const f = await knowledgeFixture("token"); cleanup.push(() => f.cleanup());
  const w = await testRunTransports(f, {
    build: buildOperationsRuntime, ports: testRunPorts, defer: close => { cleanup.push(async () => { await close(); }); }, commands: new ProjectTestCommandResolver(),
    files: {
      "package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "node -e 0", "qa:shots": "node qa.mjs" } }),
      // Prints exactly what the script received, so the test sees the real argv.
      "qa.mjs": "console.log(`ARGV ${JSON.stringify(process.argv.slice(2))}`);\n",
      // pnpm 11 otherwise installs before every run, which writes node_modules into the fixture.
      ...(packageManager === "pnpm" ? { "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "verifyDepsBeforeRun: false\n" } : {}),
      "scripts/worktree-control-presets.json": JSON.stringify(presetManifest),
    },
  });
  const caller = await w.open("mcp", f.installationSecret);
  const enqueue = (args: unknown[] | undefined, key?: string, presetId = "node:qa:shots") =>
    caller.call("test_run.enqueue", { ...w.input(presetId), ...(args === undefined ? {} : { args }) }, key);
  /** The arguments the script received, from the run's own output; a run that did not pass fails with it. */
  const received = async (runId: string) => {
    const run = await w.finished(runId);
    const { lines } = released(await caller.call("test_run.logs", { runId }));
    expect(run.phase, `${run.error ?? ""}\n${lines.join("\n")}`).toBe("passed");
    return JSON.parse(lines.find(line => line.startsWith("ARGV "))!.slice("ARGV ".length)) as string[];
  };
  return { ...w, f, caller, enqueue, received };
}

describe("Node.js preset arguments through the real queue", () => {
  it.each(["npm", "pnpm"] as const)("delivers validated %s arguments to the script and keeps retries exact", async packageManager => {
    const w = await fixture(packageManager);
    const discovered = new ProjectTestCommandResolver().discover(w.repository);
    expect(discovered.map(preset => preset.id)).toEqual(["node:test", "node:qa:shots"]);
    expect(discovered[1].args?.flags["--viewport"]).toEqual({ kind: "enum", values: ["mobile", "desktop"], repeatable: false });

    const args = ["--viewport", "mobile", "--path", "/pl/dashboard", "--diff"];
    const { runId } = released(await w.enqueue(args, "qa-1"));
    expect((await w.stored(runId))?.args).toEqual(packageManager === "npm" ? ["run", "qa:shots", "--", ...args] : ["run", "qa:shots", ...args]);
    expect(released(await w.enqueue(args, "qa-1")).runId).toBe(runId);
    for (const other of [["--diff"], undefined]) {
      expect(await w.enqueue(other, "qa-1")).toMatchObject({ ok: false, error: { category: "conflict", reason: "idempotency_conflict" } });
    }
    expect(await w.received(runId)).toEqual(args);
    expect(released(await w.caller.call("test_run.read", { runId })).source).toMatchObject({ attribution: "observed_match", processOutcome: "passed" });
    expect(await w.runs()).toHaveLength(1);
  });

  it("runs without arguments as before and gives argument variants distinct command digests", async () => {
    const w = await fixture("npm");
    const plain = released(await w.enqueue(undefined)).runId;
    expect((await w.stored(plain))?.args).toEqual(["run", "qa:shots"]);
    expect(await w.received(plain)).toEqual([]);
    // The command identity used by history comparison includes the arguments.
    const variant = released(await w.enqueue(["--diff"])).runId;
    const history = released(await w.caller.call("test_run.history_list", { registrationId: w.registrationId,
      from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() }));
    const digests = new Map(history.items.map(item => [item.summary.runId, item.summary.commandDigest]));
    expect(digests.get(plain)).toBeDefined();
    expect(digests.get(variant)).toBeDefined();
    expect(digests.get(variant)).not.toBe(digests.get(plain));
  });

  it("refuses unknown flags, extra arguments and arguments for presets without an allowlist before queueing, on both transports", async () => {
    const w = await fixture("npm");
    const api = await w.open("api", w.f.installationSecret);
    for (const [presetId, args] of [
      ["node:qa:shots", ["--unknown"]],
      ["node:qa:shots", ["--viewport", "tablet"]],
      ["node:qa:shots", ["--path", "../../etc"]],
      ["node:qa:shots", ["--path", "/a", "--path", "/b", "--path", "/c", "--path", "/d", "--diff"]],
      ["node:test", ["--diff"]],
    ] as const) {
      for (const refused of [await w.enqueue([...args], undefined, presetId), await api.call("test_run.enqueue", { ...w.input(presetId), args })]) {
        // One fixed reason: the answer quotes neither the argument nor the allowlist.
        expect(refused).toMatchObject({ ok: false, error: { category: "invalid_request", reason: "invalid_test_command", effect: "not_started" } });
        for (const arg of args) expect(refused.text).not.toContain(arg);
      }
    }
    expect(await w.runs()).toEqual([]);
    const { runId } = released(await api.call("test_run.enqueue", { ...w.input("node:qa:shots"), args: ["--viewport", "desktop"] }));
    expect(await w.received(runId)).toEqual(["--viewport", "desktop"]);
  });
});
