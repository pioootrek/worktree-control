// The packages and cases of the cutover acceptance, and the decisions of its entry point that need no installed package:
// arguments, pinned digests, the finite npm commands, the installed package's identity and what a case may report.
import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ARCHIVE_BASELINES, endGroup, readArtifact, verifyCandidate } from "./package-archive-baselines.mjs";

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

/** The baselines a case accepts, null for a case without one, and the releases it installs beside the candidate. */
const CASES = Object.freeze({
  schema: { baselines: null, releases: () => ["0.1.0", "0.1.1", "0.2.0"] },
  hop: { baselines: ["0.1.0", "0.1.1"], releases: baseline => [baseline, "0.2.0"] },
  return: { baselines: ["0.1.1", "0.2.0"], releases: baseline => [baseline] },
  repair: { baselines: ["0.2.0"], releases: baseline => [baseline] },
});

/** The case, its releases and the supplied candidate that these arguments name. A refusal never repeats an argument. */
export function cutoverOptions(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, strict: true, allowPositionals: false,
      options: Object.fromEntries(["case", "baseline", "community", "community-sha256"].map(name => [name, { type: "string" }])) }));
  } catch { throw fail("invalid arguments"); }
  const { case: name, baseline, community, "community-sha256": sha256 } = values;
  if (name === undefined || !Object.hasOwn(CASES, name)) throw fail("unsupported cutover case");
  const { baselines, releases } = CASES[name];
  if (baselines ? !baselines.includes(baseline) : baseline !== undefined) throw fail("unsupported baseline for this cutover case");
  if ((community === undefined) !== (sha256 === undefined) || community === "" || (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256))) throw fail("a supplied candidate needs its path and its sha256");
  return { name, baseline, releases: releases(baseline).map(version => CUTOVER_RELEASES[version]), supplied: community && resolve(community), expected: sha256 };
}

/** Whether the digest is that of a published release, 0.1.0 included. */
export const isReleased = sha256 => Object.values(CUTOVER_RELEASES).some(release => release.sha256 === sha256);

/** The candidate's SHA-256. Beyond the archive acceptance's refusals, the candidate must not be the 0.1.0 release. */
export function verifyCutoverCandidate(bytes, expected) {
  const sha256 = verifyCandidate(bytes, expected);
  if (isReleased(sha256)) throw fail("candidate package is a released package");
  return sha256;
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
 * must be real, not links out of the prefix. A release must be exactly `expected`; the candidate's version is only
 * reported, because it may equal a release's until the next version is set.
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
