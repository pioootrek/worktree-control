// The packages and cases of the cutover acceptance, and the decisions of its entry point that need no installed package:
// arguments, pinned digests, the finite npm commands, the installed package's identity and what a case may report.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ARCHIVE_BASELINES, endGroup, readArtifact, verifyCandidate } from "./package-archive-baselines.mjs";
import { check, parse } from "./package-archive-compare.mjs";

const fail = message => new Error(`archive: ${message}`);

/**
 * Every published release, oldest first, by version. `schema` is the database schema the release writes. The 0.1.0
 * integrity is the registry's; its length and SHA-256 were taken from the bytes with that integrity. The registry names
 * no source commit for it, so none is pinned here.
 */
export const CUTOVER_RELEASES = Object.freeze({
  "0.1.0": Object.freeze({
    name: "worktree-control", version: "0.1.0", bytes: 881329, schema: 28,
    sha256: "070df41355923360be21495b84838543f3d29f62e5c15a3842aa006d423e9f3f",
    integrity: "sha512-HIqe9MnbAA0jK+PZK7zjTAzGrMnmAlwSjzA+vsAn4CJAsp2zE2ANPMt0t/Z4jl0Ne0TZ6AoHEPeGL45bCjQ0pQ==",
  }),
  "0.1.1": ARCHIVE_BASELINES["0.1.1"],
  "0.2.0": ARCHIVE_BASELINES["0.2.0"],
});

/**
 * The last integration build before the schema freeze. It was never published, so an operator stages its tarball. Its
 * manifest carries the version of the 0.2.0 release. Two builds need not give the same bytes, so no digest is pinned.
 */
export const PROVISIONAL = Object.freeze({
  version: "0.2.0", commit: "b2c3bd438e893f930f31050f5c5c28e0130dbe0e", tree: "8d481c6fbac23789cb62f1f2d6d90e9762ff0465",
});
/** The one place its package is taken from, ignored by Git. No argument names another. */
const PROVISIONAL_DIRECTORY = resolve(import.meta.dirname, "..", "dist", "cutover-provisional");
const PROVISIONAL_BYTES = 16 * 1024 * 1024, PROVENANCE_BYTES = 32 * 1024;

/**
 * The baselines a case accepts, null for a case without one, and the releases it installs beside the candidate. A
 * `staged` case also installs the provisional package. A case with `providers` also installs the released provider and
 * the one built from this checkout, so it takes no supplied candidate.
 */
const CASES = Object.freeze({
  schema: { baselines: null, releases: () => ["0.1.0", "0.1.1", "0.2.0"] },
  hop: { baselines: ["0.1.0", "0.1.1"], releases: baseline => [baseline, "0.2.0"] },
  return: { baselines: ["0.1.1", "0.2.0"], releases: baseline => [baseline] },
  repair: { baselines: ["0.2.0"], releases: baseline => [baseline] },
  claims: { baselines: ["0.2.0"], releases: baseline => [baseline] },
  modes: { baselines: ["0.2.0"], releases: baseline => [baseline] },
  interruption: { baselines: ["0.2.0"], releases: baseline => [baseline] },
  provider: { baselines: ["0.2.0"], releases: baseline => [baseline], providers: true },
  worker: { baselines: ["0.2.0"], releases: baseline => [baseline] },
  provisional: { baselines: null, releases: () => ["0.2.0"], staged: true },
});

/**
 * The case, its releases and the supplied candidate that these arguments name, and for a staged case the directory of
 * the provisional package. `providers` is true for a case with the two providers. A refusal never repeats an argument.
 */
export function cutoverOptions(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, strict: true, allowPositionals: false,
      options: Object.fromEntries(["case", "baseline", "community", "community-sha256"].map(name => [name, { type: "string" }])) }));
  } catch { throw fail("invalid arguments"); }
  const { case: name, baseline, community, "community-sha256": sha256 } = values;
  if (name === undefined || !Object.hasOwn(CASES, name)) throw fail("unsupported cutover case");
  const { baselines, releases, staged, providers = false } = CASES[name];
  if (baselines ? !baselines.includes(baseline) : baseline !== undefined) throw fail("unsupported baseline for this cutover case");
  if ((community === undefined) !== (sha256 === undefined) || community === "" || (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256))) throw fail("a supplied candidate needs its path and its sha256");
  if (providers && community !== undefined) throw fail("this cutover case takes only the built checkout");
  return { name, baseline, releases: releases(baseline).map(version => CUTOVER_RELEASES[version]), supplied: community && resolve(community), expected: sha256,
    provisional: staged && PROVISIONAL_DIRECTORY, providers };
}

/** The digests of the two verified providers, for the report. Any other text could be a path, and equal ones name one provider. */
export function providerDigests({ releasedSha256: released, candidateSha256: candidate }) {
  check([released, candidate].every(sha256 => typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256)) && released !== candidate, "provider artifacts have no two distinct digests");
  return { released, candidate };
}

/** Whether the digest is that of a published release, 0.1.0 included. */
export const isReleased = sha256 => Object.values(CUTOVER_RELEASES).some(release => release.sha256 === sha256);

/** The candidate's SHA-256. Beyond the archive acceptance's refusals, the candidate must not be the 0.1.0 release. */
export function verifyCutoverCandidate(bytes, expected) {
  const sha256 = verifyCandidate(bytes, expected);
  if (isReleased(sha256)) throw fail("candidate package is a released package");
  return sha256;
}

const isPrivate = file => file.uid === process.getuid() && (file.mode & 0o077) === 0;
/** The bytes of a private regular file with one name and no link on its path. The opened file itself is judged and read. */
async function readPrivate(path, maximum) {
  let handle, bytes;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = await handle.stat();
    if (file.isFile() && file.nlink === 1 && isPrivate(file) && file.size > 0 && file.size <= maximum && await realpath(path) === path) {
      // One byte more than the size: a file that grows meanwhile is refused, not read on.
      const buffer = Buffer.alloc(file.size + 1);
      let length = 0;
      for (let count = 1; count > 0 && length < buffer.length; length += count) ({ bytesRead: count } = await handle.read(buffer, length, buffer.length - length));
      if (length === file.size) bytes = buffer.subarray(0, length);
    }
  } catch { /* The file system error names the path. */ }
  finally { await handle?.close().catch(() => { /* It was only read. */ }); }
  check(bytes, "provisional input is missing or not a private bounded file");
  return bytes;
}

/**
 * The provisional package's bytes and SHA-256 from `directory`, a canonical path. Its provenance is the operator's
 * statement, not proof: nothing in the package names its commit. The package must be the stated one, and neither a
 * release nor the candidate, whose digest is `candidate`: each would only be compared with itself.
 */
export async function readProvisional(directory, candidate) {
  let contained = false;
  try {
    const file = await lstat(directory);
    contained = file.isDirectory() && isPrivate(file) && await realpath(directory) === directory;
  } catch { /* The file system error names the path. */ }
  check(contained, "provisional directory is missing or not private");
  const text = (await readPrivate(join(directory, "provenance.json"), PROVENANCE_BYTES)).toString("utf8");
  const { source, tree, sha256, bytes: size } = Object(parse(text, "provisional provenance is unreadable"));
  check(source === PROVISIONAL.commit && tree === PROVISIONAL.tree, "provisional provenance names another source");
  check(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256) && Number.isSafeInteger(size) && size > 0, "provisional provenance states no digest and size");
  check(!isReleased(sha256), "provisional package is a released package");
  check(sha256 !== candidate, "provisional package is the candidate");
  const bytes = await readPrivate(join(directory, "package.tgz"), PROVISIONAL_BYTES);
  check(bytes.length === size && createHash("sha256").update(bytes).digest("hex") === sha256, "provisional package does not match its provenance");
  return { bytes, sha256 };
}

/**
 * One npm command in its own process group and without its output. The group ends with the command, also at its deadline
 * and when `signal` aborts. The caller hears of the first outcome once the group has ended, or that this was not confirmed.
 */
export function runPackageCommand(file, args, { cwd, env, signal, timeout = 120_000 }) {
  return new Promise((accept, reject) => {
    if (signal.aborted) return reject(fail("interrupted"));
    const child = spawn(file, args, { cwd, env, detached: true, stdio: "ignore" });
    let settled = false;
    const settle = async failure => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); signal.removeEventListener("abort", interrupted);
      if (child.pid !== undefined && !await endGroup(child.pid)) reject(fail("package command cleanup was not confirmed"));
      else if (failure) reject(fail(failure));
      else accept();
    };
    const interrupted = () => settle("interrupted");
    const timer = setTimeout(() => settle("package command timed out"), timeout);
    signal.addEventListener("abort", interrupted, { once: true });
    child.once("error", () => settle("package command failed"));
    child.once("exit", code => settle(code === 0 ? null : "package command failed"));
  });
}

/**
 * The version of the package npm installed at `packageRoot`, a canonical path. The directory, its manifest and its CLI
 * must be real, not links out of the prefix. A release and the provisional package must be exactly `expected`; the
 * candidate's version is only reported, because it may equal a release's until the next version is set.
 */
export async function installedVersion(packageRoot, expected) {
  let manifest, contained = false;
  try {
    const cli = join(packageRoot, "dist", "cli", "index.js");
    contained = await realpath(packageRoot) === packageRoot && await realpath(cli) === cli && (await lstat(cli)).isFile();
    manifest = JSON.parse((await readArtifact(join(packageRoot, "package.json"))).toString("utf8"));
  } catch { throw fail("installed package is unreadable"); }
  if (!contained) throw fail("installed package is outside its prefix");
  const version = manifest?.version;
  if (manifest?.name !== "worktree-control" || typeof version !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,40})?$/.test(version)) throw fail("installed package has another name or version form");
  if (expected !== undefined && version !== expected) throw fail("installed release has another version");
  return version;
}

const PACKAGE_IDS = new Set([...Object.keys(CUTOVER_RELEASES), "candidate"]);
const COVERAGE_VALUES = 2_000, COVERAGE_DEPTH = 8;
/**
 * A copy of a case's coverage, for the report. It holds counters, timings, booleans, null and package IDs under short
 * plain keys. Any other text could be a path, an identifier or a credential of the fixture, so it fails the run.
 */
export function reportableCoverage(coverage) {
  let remaining = COVERAGE_VALUES;
  const refused = () => fail("case coverage is not reportable");
  const copy = (value, depth) => {
    if (depth > COVERAGE_DEPTH || --remaining < 0) throw refused();
    if (value === null || typeof value === "boolean" || Number.isFinite(value) || (typeof value === "string" && PACKAGE_IDS.has(value))) return value;
    if (Array.isArray(value)) return Array.from(value, each => copy(each, depth + 1));
    if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw refused();
    return Object.fromEntries(Object.entries(value).map(([key, each]) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(key)) throw refused();
      return [key, copy(each, depth + 1)];
    }));
  };
  if (coverage === null || typeof coverage !== "object" || Array.isArray(coverage) || !Object.keys(coverage).length) throw refused();
  return copy(coverage, 0);
}
