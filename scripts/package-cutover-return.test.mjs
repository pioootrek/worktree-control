import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReturn, refusedWith, releasedRefusals, treeDigests } from "./package-cutover-return.mjs";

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
  const root = await mkdtemp(join(tmpdir(), "wtc-return-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "attachments", "ab"), { recursive: true });
  await writeFile(join(root, "manifest.json"), "{}");
  await writeFile(join(root, "attachments", "ab", "object"), "bytes");
  assert.deepEqual(await treeDigests(root), { attachments: null, "attachments/ab": null, "attachments/ab/object": digest("bytes"), "manifest.json": digest("{}") });
  await symlink(join(root, "manifest.json"), join(root, "attachments", "link"));
  await assert.rejects(treeDigests(root), { message: "archive: backup tree holds a link or a special file" });
  await assert.rejects(treeDigests(join(root, "missing")), { message: "archive: backup tree is unreadable" });
});

test("another baseline is refused before anything is used", async () => {
  for (const baseline of ["0.1.0", "candidate", undefined]) await assert.rejects(checkReturn({}, baseline), { message: "archive: unsupported return baseline" });
});
