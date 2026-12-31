import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROCESS_CLEANUP_UNCONFIRMED } from "./package-archive-baselines.mjs";
import { withArchiveRuntime } from "./package-archive-runtime.mjs";

/** Stands in for both installed CLIs. `plan.json` in the instance's home holds its answers by command, in order. */
const CLI = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
const command = args.slice(0, args.findIndex(arg => arg.startsWith("--"))).join(" ");
const plan = JSON.parse(readFileSync("plan.json", "utf8"));
if (command === "start") {
  if (plan.lingers) writeFileSync("descendant", String(spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" }).pid));
  process.on("SIGTERM", () => process.exit(plan.exit));
  setInterval(() => {}, 1000);
  writeFileSync(option("--state-dir") + "/service-access.json", JSON.stringify({ pid: process.pid, localDashboardEndpoint: "http://127.0.0.1:" + option("--port") }));
} else {
  const earlier = existsSync("calls") ? readFileSync("calls", "utf8").split("\\n").filter(call => call === command).length : 0;
  appendFileSync("calls", command + "\\n");
  process.stdout.write(JSON.stringify(plan[command][earlier]));
}
`;

async function run(t, version, fn) {
  const root = await mkdtemp(join(tmpdir(), "wtc-arc-rt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, installed] of [["old", version], ["new", "0.2.0"]]) {
    const directory = join(root, name, "dist", "cli");
    await mkdir(directory, { recursive: true });
    await writeFile(join(root, name, "package.json"), JSON.stringify({ name: "worktree-control", version: installed }));
    await writeFile(join(directory, "index.js"), CLI);
  }
  return withArchiveRuntime({ root, version, oldRoot: join(root, "old"), newRoot: join(root, "new") }, fn);
}
const prepare = (instance, plan) => writeFile(join(instance.home, "plan.json"), JSON.stringify(plan));

const fence = (code, trusted, establishmentAllowed) => ({ code: `security_fence_${code}`, trusted, establishmentAllowed, preflight: "a".repeat(64) });
const ABSENT = fence("establishment_required", false, true), CURRENT = fence("current", true, false), RESTORED = fence("recovery_required", false, false);
const planHash = "b".repeat(64);
const answers = (initial, { target = 64, applied = 64 } = {}) => ({
  "auth fence inspect": [initial],
  "auth fence establish": [{ ...CURRENT, changed: true, quarantined: false }],
  "auth fence resume": [{ ...CURRENT, changed: true, quarantined: true }],
  // The fence act has already run the schema steps, so the plan starts at the target schema.
  "upgrade inspect": [{ state: "upgrade_needed", schemaVersion: 64, target, planHash }, { state: "current", schemaVersion: 64, target: 64 }],
  "upgrade apply": [{ state: "current", alreadyApplied: false, planHash, schemaVersion: applied }],
});
/** The failure of one upgrade, or null, and the candidate commands it ran. */
async function upgrade(t, version, name, plan) {
  let message = null, calls;
  await run(t, version, async ctx => {
    await prepare(ctx[name], plan);
    try { await ctx.upgrade(ctx[name]); } catch (error) { ({ message } = error); }
    calls = (await readFile(join(ctx[name].home, "calls"), "utf8")).trim().split("\n");
  });
  return { message, calls };
}

test("each instance gets only the fence act of its expected state", async t => {
  const rest = ["upgrade inspect", "upgrade apply", "upgrade inspect"];
  for (const [version, name, initial, acts] of [["0.1.1", "source", ABSENT, ["auth fence establish"]], ["0.2.0", "source", CURRENT, []],
    ["0.1.1", "twin", RESTORED, ["auth fence resume"]], ["0.2.0", "twin", RESTORED, ["auth fence resume"]]]) {
    assert.deepEqual(await upgrade(t, version, name, answers(initial)), { message: null, calls: ["auth fence inspect", ...acts, ...rest] });
  }
});

test("an unexpected fence stops before any recovery", async t => {
  for (const [version, name, initial] of [["0.2.0", "source", RESTORED], ["0.2.0", "source", ABSENT], ["0.1.1", "source", RESTORED], ["0.1.1", "source", CURRENT],
    ["0.1.1", "twin", ABSENT], ["0.2.0", "twin", CURRENT], ["0.2.0", "source", { ...CURRENT, trusted: false }], ["0.1.1", "source", { ...ABSENT, establishmentAllowed: false }]]) {
    assert.deepEqual(await upgrade(t, version, name, answers(initial)), { message: `archive: ${name} fence is not in its expected state`, calls: ["auth fence inspect"] });
  }
});

test("the plan and the applied upgrade reach the candidate schema", async t => {
  const planned = await upgrade(t, "0.2.0", "source", answers(CURRENT, { target: 63 }));
  assert.deepEqual(planned, { message: "archive: candidate plan has another target schema", calls: ["auth fence inspect", "upgrade inspect"] });
  assert.equal((await upgrade(t, "0.2.0", "source", answers(CURRENT, { applied: 63 }))).message, "archive: candidate applied another schema");
});

test("a controller that ended with another exit code is a confirmed end", async t => {
  await assert.rejects(run(t, "0.2.0", async ctx => {
    await prepare(ctx.source, { exit: 3 });
    await ctx.serveLegacy(ctx.source, async () => {});
  }), { message: "archive: released controller did not stop cleanly" });
});

test("a descendant that keeps the output open outranks the first failure", async t => {
  let descendant;
  try {
    await assert.rejects(run(t, "0.2.0", async ctx => {
      await prepare(ctx.source, { exit: 0, lingers: true });
      await ctx.serveLegacy(ctx.source, async () => {
        descendant = Number(await readFile(join(ctx.source.home, "descendant"), "utf8"));
        throw new Error("archive: first failure");
      });
    }), { message: PROCESS_CLEANUP_UNCONFIRMED });
  } finally { if (descendant) process.kill(descendant, "SIGKILL"); }
});

test("an interrupted caller must settle before the cleanup is confirmed", async t => {
  // Emitted, not sent: only the runtime's own listener hears it.
  await assert.rejects(run(t, "0.2.0", async ctx => { process.emit("SIGHUP"); await ctx.modern(ctx.fresh, ["auth"]); }), { message: "archive: interrupted" });
  await assert.rejects(run(t, "0.2.0", () => { process.emit("SIGHUP"); return new Promise(() => {}); }), { message: PROCESS_CLEANUP_UNCONFIRMED });
});
