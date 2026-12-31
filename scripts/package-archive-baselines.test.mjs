import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARCHIVE_BASELINES, PROCESS_CLEANUP_UNCONFIRMED, archiveBaseline, endGroup, processesEnded, readArtifact, safeFailure, verifyCandidate, verifyRelease } from "./package-archive-baselines.mjs";
const bytes = Buffer.from("synthetic package");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const pinned = { bytes: bytes.length, sha256, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };

test("only the two pinned releases are baselines", () => {
  assert.deepEqual(Object.keys(ARCHIVE_BASELINES), ["0.1.1", "0.2.0"]);
  for (const [version, baseline] of Object.entries(ARCHIVE_BASELINES)) {
    assert.equal(archiveBaseline(version), baseline);
    assert.equal(baseline.version, version);
    assert.match(baseline.sha256, /^[a-f0-9]{64}$/);
    assert.equal(Buffer.from(baseline.integrity.slice("sha512-".length), "base64").length, 64);
  }
  for (const version of [undefined, "", "0.1.0", "v0.2.0", "latest", "toString"]) assert.throws(() => archiveBaseline(version), { message: "archive: unsupported baseline version" });
});

test("a release needs its exact length and both digests", () => {
  verifyRelease(bytes, pinned);
  const refused = { message: "archive: released package does not match its pinned digests" };
  assert.throws(() => verifyRelease(Buffer.from("synthetic packagE"), pinned), refused);
  for (const change of [{ bytes: bytes.length + 1 }, { sha256: "0".repeat(64) }, { integrity: "sha512-other" }]) assert.throws(() => verifyRelease(bytes, { ...pinned, ...change }), refused);
});

test("a candidate matches its stated digest", () => {
  assert.equal(verifyCandidate(bytes), sha256);
  assert.equal(verifyCandidate(bytes, sha256), sha256);
  for (const wrong of ["", "0".repeat(64)]) assert.throws(() => verifyCandidate(bytes, wrong), { message: "archive: candidate package does not match its stated digest" });
});

test("an artifact is a bounded regular file and a refusal names no path", async () => {
  const root = await mkdtemp(join(tmpdir(), "wtc-archive-input-"));
  try {
    const file = join(root, "package.tgz"), link = join(root, "link.tgz"), empty = join(root, "empty.tgz"), large = join(root, "large.tgz");
    await Promise.all([writeFile(file, bytes), symlink(file, link), writeFile(empty, ""), writeFile(large, "")]);
    await truncate(large, 16 * 1024 * 1024 + 1);
    assert.deepEqual(await readArtifact(file), bytes);
    for (const path of [root, link, empty, large, join(root, "absent.tgz")]) await assert.rejects(readArtifact(path), { message: "archive: package artifact is missing or not a bounded regular file" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("only fixed acceptance messages leave a failure", () => {
  assert.equal(safeFailure(new Error("archive: rich bundle differs")), "archive: rich bundle differs");
  const hostile = new Error("archive: x"); Object.defineProperty(hostile, "message", { get() { throw new Error("secret"); } });
  for (const error of [undefined, "archive: text", { message: "archive: object" }, new Error("Command failed: /private/path"), new Error("archive: /private/path"),
    new Error("archive: two\nlines"), new Error("archive: end\n"), new Error("archive: "), new Error(`archive: ${"x".repeat(112)}`), hostile]) assert.equal(safeFailure(error), "archive: unexpected failure");
});

test("only an unconfirmed process end keeps the private root", () => {
  assert.equal(PROCESS_CLEANUP_UNCONFIRMED, "archive: process cleanup was not confirmed");
  for (const failure of ["archive: package command cleanup was not confirmed", PROCESS_CLEANUP_UNCONFIRMED]) {
    assert.equal(processesEnded(failure), false);
    assert.equal(safeFailure(new Error(failure)), failure);
  }
  // A controller that ended with another exit code has ended.
  for (const failure of [undefined, "archive: released controller did not stop cleanly", "archive: interrupted", "archive: unexpected failure", "archive: package command failed",
    "archive: package command timed out", "archive: released CLI timed out"]) assert.equal(processesEnded(failure), true);
});

test("only an absent process group is a confirmed end", async () => {
  const refusing = code => () => { throw Object.assign(new Error("synthetic"), { code }); };
  assert.equal(await endGroup(4242, { kill: refusing("ESRCH"), milliseconds: 0 }), true);
  for (const kill of [refusing("EPERM"), refusing(undefined), () => true]) assert.equal(await endGroup(4242, { kill, milliseconds: 0 }), false);
  const calls = [], answers = [() => true, refusing("EPERM"), refusing("ESRCH")];
  assert.equal(await endGroup(4242, { kill: (...call) => { calls.push(call); return answers[calls.length - 1](); } }), true);
  assert.deepEqual(calls, Array(3).fill([-4242, "SIGKILL"]));
});
