// The released packages and the local candidate of the archive acceptance, checked before npm installs them, and the
// decisions of its entry point on failures and cleanup.
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { PUBLIC_BASELINE } from "./package-artifact.mjs";

/**
 * The immutable npm releases whose bundles the candidate must read, by version. `schema` is the database schema the
 * release writes. The 0.2.0 pins agree in the registry metadata, the GitHub release and its CI provenance.
 */
export const ARCHIVE_BASELINES = Object.freeze({
  "0.1.1": PUBLIC_BASELINE,
  "0.2.0": Object.freeze({
    name: "worktree-control", version: "0.2.0", bytes: 1249818, schema: 49,
    sha256: "d48e297a26174ca350a9e8ac1171f36dbc0420fa19d59dcffef6ac18af06e6d5",
    integrity: "sha512-T3gx8ilwhCDUw+kIPRd0Wf33zrlCKcea9PlUaOhDMG+JbNVVKkmUwjub7LblKfHnuqR+rSVuEcQqcRzWRcBQwA==",
    sourceCommit: "97d0a68d477db7c36922ea8cb4e4101841e42f21",
  }),
});
const MAXIMUM_BYTES = 16 * 1024 * 1024;
const sha256Of = bytes => createHash("sha256").update(bytes).digest("hex");

/** The pinned release of exactly this version. */
export function archiveBaseline(version) {
  if (typeof version !== "string" || !Object.hasOwn(ARCHIVE_BASELINES, version)) throw new Error("archive: unsupported baseline version");
  return ARCHIVE_BASELINES[version];
}

/** The bytes of a regular file of at most 16 MiB. A failure never names the path. */
export async function readArtifact(path) {
  let bytes;
  try {
    const file = await lstat(path);
    if (file.isFile() && file.size <= MAXIMUM_BYTES) bytes = await readFile(path);
  } catch { /* The file system error names the path. */ }
  if (!bytes?.length || bytes.length > MAXIMUM_BYTES) throw new Error("archive: package artifact is missing or not a bounded regular file");
  return bytes;
}

/** A registry download is untrusted until its length and both pinned digests match. */
export function verifyRelease(bytes, baseline) {
  if (bytes.length !== baseline.bytes || sha256Of(bytes) !== baseline.sha256
    || `sha512-${createHash("sha512").update(bytes).digest("base64")}` !== baseline.integrity) throw new Error("archive: released package does not match its pinned digests");
}

/**
 * The candidate's SHA-256. A supplied artifact must match the digest its caller states. A released package is refused:
 * the candidate may carry the same version, and a release would then only be compared with itself.
 */
export function verifyCandidate(bytes, expected) {
  const sha256 = sha256Of(bytes);
  if (expected !== undefined && expected !== sha256) throw new Error("archive: candidate package does not match its stated digest");
  if (Object.values(ARCHIVE_BASELINES).some(baseline => baseline.sha256 === sha256)) throw new Error("archive: candidate package is a released package");
  return sha256;
}

/** The message of a failure when it is one of this acceptance's own fixed texts; any other error may carry paths, output or secrets. */
export function safeFailure(error) {
  let message;
  try { if (error instanceof Error) message = error.message; } catch { /* no message */ }
  return typeof message === "string" && message.length <= 120 && /^archive: [A-Za-z0-9 ._-]+$/.test(message) ? message : "archive: unexpected failure";
}

/** The failures after which a process may still use the private root, with the exact texts of the entry point and the runtime. */
const UNCONFIRMED_ENDS = new Set([
  "archive: package command cleanup was not confirmed",
  "archive: process cleanup was not confirmed",
  "archive: released CLI left a process behind",
  "archive: candidate CLI left a process behind",
  // Also the text for a controller whose descendant kept its output open.
  "archive: released controller did not stop cleanly",
]);
/** Whether the root may be removed after this safe failure, or after none. */
export const processesEnded = failure => !UNCONFIRMED_ENDS.has(failure);

/**
 * Kills the process group until the system reports that it does not exist. Only ESRCH confirms the end: a delivered
 * signal or another error, such as EPERM, does not. False when there is no confirmation within the time.
 */
export async function endGroup(pid, { kill = (id, signal) => process.kill(id, signal), milliseconds = 5_000 } = {}) {
  const deadline = performance.now() + milliseconds;
  for (;;) {
    try { kill(-pid, "SIGKILL"); } catch (error) { if (error?.code === "ESRCH") return true; }
    if (performance.now() >= deadline) return false;
    await pause(50);
  }
}
