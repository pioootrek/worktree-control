import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { candidateRefusals, checkRefusals, provisionalRefusals } from "./package-cutover-provisional-refusals.mjs";

const SECRET = "synthetic-secret", HASH = "0".repeat(64);
const HISTORY = { code: "upgrade_history_unrecognized", nextStep: "none" };
const BACKUP = { error: { category: "unavailable", status: 503, reason: "backup_failed", retry: "none", effect: "not_started" } };
const UPGRADE = { code: "upgrade_failed", error: "The upgrade command failed. Nothing about the cause is reported; run upgrade inspect before another attempt.", nextStep: "upgrade inspect" };
const FENCE = { code: "security_fence_pending", error: "Security checkpoint publication is unconfirmed; use protected offline auth fence inspect." };
const START = "Unsupported or unrecognized database schema (migration checksum or name). Use a compatible release or inspect an isolated copy; the source was not migrated.";
const CANDIDATE = ["upgrade inspect", "upgrade apply", "project-ids inspect", "project-ids inspect --mapping", "project-ids apply", "project-ids imports", "auth fence inspect", "auth status", "backup create", "start"];
const PROVISIONAL = ["upgrade inspect", "auth fence inspect", "start"];

/** The command and a mapping option, without values. */
const nameOf = args => args.includes("--mapping") ? "project-ids inspect --mapping" : args[0] === "backup" ? "backup create" : args.slice(0, args.indexOf("--expect") === -1 ? undefined : 2).join(" ");
const answer = line => ({ status: 1, stdout: "", stderr: `(node) warning\n${line}\n` });

/**
 * Runs `checkRefusals` against a stand-in for the runtime, whose commands answer as listed. `change(name, output, context)`
 * may return another output or leave something behind.
 */
async function run(t, kind, change = () => {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-refusals-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = { name: "source" }, clone = { name: "clone" }, clones = [], probes = [];
  const files = new Map([[source, { "data/state.sqlite3": "digest" }]]);
  const lines = new Map([...candidateRefusals("/m", "/b"), ...provisionalRefusals().map(each => ({ ...each, provisional: true }))]
    .map(({ args, line, provisional }) => [`${provisional ? "provisional" : "candidate"} ${nameOf(args)}`, line]));
  const ctx = {
    root,
    async files(instance) { return { ...files.get(instance) }; },
    async clone(from, name) { assert.equal(from, source); clones.push(name); files.set(clone, { ...files.get(from) }); return clone; },
    async refusalProbe(pkg, instance, args, expected) {
      assert.equal(instance, clone);
      const name = nameOf(args);
      probes.push({ pkg, name, args });
      const output = answer(lines.get(`${pkg} ${name}`));
      if (expected(await change(name, output, { args, files, source, clone }) ?? output) !== true) throw new Error("archive: runtime refusal");
    },
  };
  let value = null, message = null;
  try { value = await checkRefusals(ctx, source, kind); }
  catch (error) { ({ message } = error); assert.equal(safeFailure(error), message); assert.ok(!message.includes(SECRET)); }
  return { value, message, clones, probes, root };
}

test("the candidate is probed with the same commands on both provisional sources", async t => {
  for (const kind of ["fresh", "upgraded"]) {
    const { value, message, clones, probes, root } = await run(t, kind);
    assert.equal(message, null);
    assert.equal(value, 10);
    assert.deepEqual(clones, [`probe-${kind}`]);
    assert.deepEqual(probes.map(({ name }) => name), CANDIDATE);
    assert.ok(probes.every(({ pkg }) => pkg === "candidate"));

    const argsOf = name => probes.find(each => each.name === name).args;
    const mapping = argsOf("project-ids inspect --mapping").at(-1), backups = argsOf("upgrade apply").at(-1);
    assert.deepEqual(argsOf("upgrade apply"), ["upgrade", "apply", "--expect", HASH, "--backup-dir", backups]);
    assert.deepEqual(argsOf("project-ids apply"), ["project-ids", "apply", "--expect", HASH, "--backup-dir", backups]);
    assert.deepEqual(argsOf("backup create"), ["backup", "create", join(backups, "copy")]);
    assert.deepEqual(await readdir(backups), []);
    // As the candidate demands it: an old ID outside the grammar and a new one within it, each once.
    const { format, projects, ...others } = JSON.parse(await readFile(mapping, "utf8")), grammar = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
    assert.deepEqual([format, projects.length, Object.keys(projects[0]), others], [1, 1, ["from", "to"], {}]);
    assert.deepEqual([grammar.test(projects[0].from), grammar.test(projects[0].to)], [false, true]);
    assert.equal((await lstat(mapping)).mode & 0o777, 0o600);
    for (const directory of [dirname(mapping), backups]) {
      assert.equal(dirname(directory), root);
      assert.equal((await lstat(directory)).mode & 0o777, 0o700);
    }
    assert.ok(relative(backups, mapping).startsWith(".."));
  }
});

test("the provisional build is probed with three commands on the frozen source and needs no input", async t => {
  const { value, message, clones, probes, root } = await run(t, "frozen");
  assert.equal(message, null);
  assert.equal(value, 3);
  assert.deepEqual(clones, ["probe-frozen"]);
  assert.deepEqual(probes, [["upgrade", "inspect"], ["auth", "fence", "inspect"], ["start"]].map(args => ({ pkg: "provisional", name: args.join(" "), args })));
  assert.deepEqual(await readdir(root), []);
});

test("each command has the one answer its package gives it", () => {
  for (const { args, line } of candidateRefusals("/m", "/b")) {
    const body = JSON.parse(line);
    if (args[0] === "backup") { assert.deepEqual(body, BACKUP); continue; }
    const { error, ...rest } = body;
    assert.deepEqual(rest, HISTORY);
    assert.match(error, /^upgrade_history_unrecognized: Unsupported or unrecognized database schema \(migration checksum or name\): .+ Next step: none\.$/);
  }
  const [upgrade, fence, start] = provisionalRefusals().map(({ line }) => line);
  assert.deepEqual([JSON.parse(upgrade), JSON.parse(fence), start], [UPGRADE, FENCE, START]);
});

test("another refusal of any command names that command and not its output", async t => {
  const problems = new Set();
  for (const [kind, names] of [["fresh", CANDIDATE], ["frozen", PROVISIONAL]]) {
    for (const name of names) {
      // Each is some failure with exit code 1, which alone proves nothing.
      const { message, probes } = await run(t, kind, command => command === name ? answer(JSON.stringify({ code: "upgrade_wrong_state", error: SECRET, nextStep: "none" })) : undefined);
      assert.match(message, new RegExp(`^archive: ${kind === "fresh" ? "candidate" : "provisional"} [a-z -]+ gave another refusal$`));
      problems.add(message);
      assert.equal(probes.at(-1).name, name);
    }
  }
  assert.equal(problems.size, CANDIDATE.length + PROVISIONAL.length);
});

test("a refusal needs its exit code, no answer and exactly its line at the end", async t => {
  const extended = ({ stderr }) => `${JSON.stringify({ ...JSON.parse(stderr.trimEnd().split("\n").at(-1)), state: "current" })}\n`;
  for (const other of [() => ({ status: 2 }), () => ({ stdout: SECRET }), () => ({ stderr: "" }), ({ stderr }) => ({ stderr: `${stderr}${SECRET}\n` }), output => ({ stderr: extended(output) })]) {
    const { message } = await run(t, "upgraded", (name, output) => name === "auth status" ? { ...output, ...other(output) } : undefined);
    assert.equal(message, "archive: candidate auth status gave another refusal");
  }
});

test("the answers of one command are not accepted from another", async t => {
  const backup = await run(t, "fresh", name => name === "backup create" ? answer(candidateRefusals("/m", "/b")[0].line) : undefined);
  assert.equal(backup.message, "archive: candidate backup create gave another refusal");
  const start = await run(t, "frozen", name => name === "start" ? answer(candidateRefusals("/m", "/b")[0].line) : undefined);
  assert.equal(start.message, "archive: provisional start gave another refusal");
});

test("a backup that a refused command leaves is found at once", async t => {
  for (const name of ["upgrade apply", "project-ids apply", "backup create"]) {
    const { message, probes } = await run(t, "fresh", async (command, output, { args }) => {
      if (command !== name) return;
      if (name === "backup create") await mkdir(args.at(-1)); else await writeFile(join(args.at(-1), ".partial-copy"), SECRET);
    });
    assert.equal(message, "archive: refused command left a backup");
    assert.equal(probes.at(-1).name, name);
  }
});

test("a changed clone or source fails after the last command", async t => {
  const changed = which => (name, output, { files, [which]: instance }) => { if (name === "start") files.set(instance, { "data/state.sqlite3": "other" }); };
  for (const kind of ["fresh", "frozen"]) {
    assert.equal((await run(t, kind, changed("clone"))).message, "archive: refused clone differs from its source");
    assert.equal((await run(t, kind, changed("source"))).message, "archive: refusal check changed its source");
  }
});

test("an unknown source is refused before anything is read or copied", async t => {
  for (const kind of ["candidate", "provisional", "", undefined]) {
    const { message, clones, probes } = await run(t, kind);
    assert.equal(message, "archive: unknown source of a refusal check");
    assert.deepEqual([clones, probes], [[], []]);
  }
});

test("inputs that cannot be created fail with fixed text", async () => {
  const root = join(await realpath(tmpdir()), `wtc-cut-refusals-${SECRET}`, "missing");
  const ctx = { root, async files() { return {}; }, async clone() { return {}; }, async refusalProbe() { assert.fail("no command may run"); } };
  await assert.rejects(checkRefusals(ctx, {}, "fresh"), { message: "archive: refusal inputs could not be created" });
});
