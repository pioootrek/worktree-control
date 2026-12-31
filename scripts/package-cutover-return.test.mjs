import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureBootstrap, checkReturn, endedTokens, refusedWith, releasedRefusals, revokeRestored, treeDigests } from "./package-cutover-return.mjs";

const SCHEMA = "Unsupported or unrecognized database schema. Use a compatible release or inspect an isolated copy; the source was not migrated.";
const digest = data => createHash("sha256").update(data).digest("hex");

test("a refusal needs its exit code, no answer and exactly its last line", () => {
  const expected = refusedWith("No."), result = { status: 1, stdout: "", stderr: "(node) warning\nNo.\n" };
  assert.equal(expected(result), true);
  for (const other of [{ status: 0 }, { status: 2 }, { stdout: "No.\n" }, { stderr: "No. More.\n" }, { stderr: "No.\nat file\n" }, { stderr: "" }]) assert.equal(expected({ ...result, ...other }), false);
});

test("the released versions are probed by reads, writes, a backup and a start", () => {
  const names = (baseline, newer) => releasedRefusals(baseline, "/r/copy", newer).map(({ args }) => args.join(" "));
  assert.deepEqual(names("0.1.1", "/r/new"), ["auth status", "identity recover-owner", "backup create /r/copy", "backup restore /r/new", "start"]);
  assert.deepEqual(names("0.2.0", null), ["auth status", "identity recover-owner", "backup create /r/copy", "auth fence inspect", "start"]);
});

test("a schema refusal is not accepted for another reason, nor another reason for it", () => {
  const answer = line => ({ status: 1, stdout: "", stderr: `${line}\n` });
  const fence = "security_fence_recovery_required: Use protected offline auth fence inspect, then establish or resume with its current preflight. Preserve recovery evidence.";
  for (const { args, expected } of releasedRefusals("0.2.0", "/r/copy", null)) {
    assert.equal(expected(answer(SCHEMA)), args[1] !== "fence");
    assert.equal(expected(answer(fence)), false);
  }
});

test("a backup tree is every file and directory, and never a link", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-return-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "attachments", "ab"), { recursive: true });
  await writeFile(join(root, "manifest.json"), "{}");
  await writeFile(join(root, "attachments", "ab", "object"), "bytes");
  assert.deepEqual(await treeDigests(root), { attachments: null, "attachments/ab": null, "attachments/ab/object": digest("bytes"), "manifest.json": digest("{}") });
  await symlink(join(root, "manifest.json"), join(root, "attachments", "link"));
  await assert.rejects(treeDigests(root), { message: "archive: backup tree holds a link or a special file" });
  await assert.rejects(treeDigests(join(root, "missing")), { message: "archive: backup tree is unreadable" });
});

test("a backup tree is not read through a linked root or a linked directory above it", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-return-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const refused = { message: "archive: backup tree is not a directory at its own path" };
  await mkdir(join(root, "real", "tree"), { recursive: true });
  await writeFile(join(root, "real", "tree", "manifest.json"), "{}");
  await symlink(join(root, "real", "tree"), join(root, "tree"));
  await symlink(join(root, "real"), join(root, "above"));
  assert.deepEqual(await treeDigests(join(root, "real", "tree")), { "manifest.json": digest("{}") });
  for (const path of [join(root, "tree"), join(root, "above", "tree"), join(root, "real", "tree", "manifest.json")]) await assert.rejects(treeDigests(path), refused);
  // A path that was direct at first is refused once a directory above it became a link, as in a final comparison.
  await rm(join(root, "above"));
  await mkdir(join(root, "above", "tree"), { recursive: true });
  assert.deepEqual(await treeDigests(join(root, "above", "tree")), {});
  await rm(join(root, "above"), { recursive: true });
  await symlink(join(root, "real"), join(root, "above"));
  await assert.rejects(treeDigests(join(root, "above", "tree")), refused);
});

test("the bootstrap session is taken from the seed's one successful answer, which passes unchanged", async () => {
  const source = {}, twin = {}, args = ["identity", "bootstrap-owner"];
  const answer = (id, status = 0) => ({ status, stdout: JSON.stringify({ principalId: "p", credential: { id }, token: `token-${id}` }), stderr: "" });
  const capture = async calls => {
    const captured = captureBootstrap(async (instance, given, env) => { assert.deepEqual(env, { A: "b" }); return calls.find(call => call.instance === instance && call.args === given).result; }, source);
    for (const { instance, args: given, result } of calls) assert.equal(await captured.legacy(instance, given, { A: "b" }), result);
    return captured;
  };
  const other = { instance: twin, args, result: answer("twin") }, recovery = { instance: source, args: ["identity", "recover-owner"], result: answer("recovery") };
  const captured = await capture([other, { instance: source, args, result: answer("first") }, recovery]);
  assert.deepEqual(captured.session(), { id: "first", token: "token-first" });

  const missing = { message: "archive: seed did not bootstrap exactly one owner session" };
  for (const calls of [[], [other, recovery], [{ instance: source, args, result: answer("first", 1) }]]) assert.throws((await capture(calls)).session, missing);
  const twice = await capture([{ instance: source, args, result: answer("first") }]);
  await twice.legacy(source, args, { A: "b" });
  assert.throws(twice.session, missing);
  for (const [stdout, message] of [["token-first", "returned no JSON"], ["null", "returned no credential"], ['{"token":"token-first"}', "returned no credential"], ['{"credential":{"id":"first"}}', "returned no session"]]) {
    assert.throws((await capture([{ instance: source, args, result: { status: 0, stdout, stderr: "" } }])).session, { message: `archive: owner bootstrap ${message}` });
  }
});

const SEEDED = { thread: { projectId: "project", threadId: "thread" }, agentId: "agent", installation: "installation", agent: "token-issued",
  owners: [{ id: "bootstrap", token: "token-bootstrap" }, { id: "recovery", token: "token-recovery" }] };
const LATER = { installation: "later" };

/**
 * A restored 0.1.1 installation in memory: two owner sessions, two agent tokens and the installation token. `dead` do not
 * work from the start, `kept` stay active although their revocation is confirmed.
 */
function restoredInstallation({ dead = [], kept = [] } = {}) {
  const active = new Set(["bootstrap", "recovery", "archive", "issued"].filter(id => !dead.includes(id))), revoked = [];
  let installation = SEEDED.installation;
  const answer = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  const commands = {
    knowledge: (_, env) => env.WORKTREE_CONTROL_KNOWLEDGE_TOKEN === installation || active.has(env.WORKTREE_CONTROL_KNOWLEDGE_TOKEN.replace("token-", "")) ? answer({ id: "thread" })
      : { status: 1, stdout: "", stderr: `${JSON.stringify({ code: "invalid_credential", error: "An active knowledge credential is required." })}\n` },
    auth: () => answer({ token: installation = "rotated" }),
    identity: ([, action, , id], env) => {
      assert.equal(env.WORKTREE_CONTROL_OWNER_TOKEN, installation);
      if (action === "list-agent-tokens") return answer({ credentials: ["archive", "issued"].map(each => ({ id: each, status: active.has(each) ? "active" : "revoked" })) });
      assert.equal(action, "revoke-token");
      revoked.push(id);
      if (!kept.includes(id)) active.delete(id);
      return answer({ revoked: true });
    },
  };
  const database = { prepare: sql => ({ get: () => ({ n: sql.includes("principal_credentials WHERE") ? active.size : 4 }) }) };
  return { active, revoked, ctx: { run: async (pkg, instance, args, env) => commands[args[0]](args, env), serve: async (pkg, instance, args, action) => action(), read: async (instance, query) => query(database) } };
}

test("a restored 0.1.1 installation loses both owner sessions and every agent token", async () => {
  const { ctx, active, revoked } = restoredInstallation();
  assert.equal(await revokeRestored(ctx, "0.1.1", {}, SEEDED, LATER), "rotated");
  assert.deepEqual([...active], []);
  assert.deepEqual(revoked.sort(), ["archive", "bootstrap", "issued", "recovery"]);
});

test("a credential of any kind that stays active after the revocations fails the way back", async () => {
  for (const id of ["bootstrap", "recovery", "archive", "issued"]) {
    await assert.rejects(revokeRestored(restoredInstallation({ kept: [id] }).ctx, "0.1.1", {}, SEEDED, LATER), { message: "archive: revocation left an active credential" });
  }
  // A case that forgets the bootstrap session, as this one once did.
  await assert.rejects(revokeRestored(restoredInstallation().ctx, "0.1.1", {}, { ...SEEDED, owners: [SEEDED.owners[1]] }, LATER), { message: "archive: revocation left an active credential" });
});

test("each seeded credential must work in the restored installation before it is revoked", async () => {
  for (const id of ["bootstrap", "recovery", "issued"]) {
    const { ctx, revoked } = restoredInstallation({ dead: [id] });
    await assert.rejects(revokeRestored(ctx, "0.1.1", {}, SEEDED, LATER), { message: "archive: restored credential does not work as the backup holds it" });
    assert.deepEqual(revoked, []);
  }
});

test("the returned installation is asked to refuse both owner sessions, whichever release it is", () => {
  assert.deepEqual(endedTokens(SEEDED, LATER), ["installation", "token-bootstrap", "token-recovery", "token-issued", "later"]);
});

test("another baseline is refused before anything is used", async () => {
  for (const baseline of ["0.1.0", "candidate", undefined]) await assert.rejects(checkReturn({}, baseline), { message: "archive: unsupported return baseline" });
});
