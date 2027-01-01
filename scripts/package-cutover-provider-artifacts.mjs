// The two Better Auth providers of the cutover acceptance. The released one is staged by an operator and pinned by
// digest. The candidate is the output of package-provider.mjs for this checkout. Both carry the same package name,
// version, file name and lock, so only digests and the source commit tell them apart. Both are verified before anything
// is installed, and the bytes that were verified are the bytes that are installed. Messages are fixed text.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { safeFailure } from "./package-archive-baselines.mjs";
import { check, parse } from "./package-archive-compare.mjs";
import { PROVIDER_CONTRACT, PROVIDER_IMPLEMENTATION, PROVIDER_LOCK, PROVIDER_RELEASE_FILES } from "./provider-release.mjs";

const exec = promisify(execFile);
const repository = resolve(import.meta.dirname, "..");
/** The two places a provider is taken from, both ignored by Git. No argument names another. */
const RELEASED_DIRECTORY = join(repository, "dist", "cutover-provider-020"), CANDIDATE_DIRECTORY = join(repository, "dist", "provider-release");
const FILE_BYTES = 1024 * 1024;

const PACKAGE = Object.freeze({ name: "@worktree-control/auth-provider-better-auth-proof", version: "0.0.0", private: true, license: "MIT" });
export const PROVIDER_TARBALL = "worktree-control-auth-provider-better-auth-proof-0.0.0.tgz";
const { lock: LOCK, provenance: PROVENANCE, checksums: CHECKSUMS, notices, license, guide } = PROVIDER_RELEASE_FILES;
/** The files of a provenance, in the order of its checksum list. */
const FILES = Object.freeze({ tarball: PROVIDER_TARBALL, lock: LOCK, notices, license, guide });
const ENTRY = "dist/index.js";
/** All that a provider tarball holds. Another file, such as an npm configuration, could change what npm installs. */
const SHIPPED = ["LICENSE", "THIRD_PARTY_NOTICES.md", ENTRY, "npm-shrinkwrap.json", "package.json"].sort();
/** A package's own manifest below the installation, and not one deeper inside a package. */
const INSTALLED_MANIFEST = /^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package\.json$/;

/** The provider of the 0.2.0 GitHub release. The digests of its three files agree with the release's own asset digests. */
export const RELEASED_PROVIDER = Object.freeze({
  commit: "97d0a68d477db7c36922ea8cb4e4101841e42f21", core: "0.2.0", contract: 5, implementation: "0.0.0-proof.5",
  tarball: "a8262b7b2dabef296b0171ac4e748ddcbf6c886615974e68b4b300d68e6139cc",
  lock: "ca0512dda6d791ee7ab44f49f9eb1c703fc945bfa5923345c187573809df5394",
  provenance: "f40394ab92faf66ae0a32328f44ed4b580c4407ffe47d95c85e47213cb11fbef",
  entry: "5e7d7d766a79b49284bb7c64aa47563459ee1a46320fd3b436070faa04d739ec",
});

const sha256Of = bytes => createHash("sha256").update(bytes).digest("hex");
/** The action's own fixed failure, or `problem` in place of an error that could name a path. */
async function fixed(problem, action) {
  try { return await action(); } catch (error) { throw safeFailure(error) === error?.message ? error : new Error(`archive: ${problem}`); }
}

/** The bytes of a bounded regular file of this user with one name, whose mode has no bit of `refused`. The opened file is judged and read. */
async function readOwned(path, refused, problem) {
  let handle, bytes;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = await handle.stat();
    if (file.isFile() && file.nlink === 1 && file.uid === process.getuid() && (file.mode & refused) === 0 && file.size > 0 && file.size <= FILE_BYTES) {
      // One byte more than the size, so that a file that grows meanwhile is refused and not read on.
      const buffer = Buffer.alloc(file.size + 1);
      let length = 0;
      for (let count = 1; count > 0 && length < buffer.length; length += count) ({ bytesRead: count } = await handle.read(buffer, length, buffer.length - length));
      if (length === file.size) bytes = buffer.subarray(0, length);
    }
  } catch { /* The file system error names the path. */ }
  finally { await handle?.close().catch(() => { /* It was only read. */ }); }
  check(bytes, problem);
  return bytes;
}

/** A real directory of this user, whose mode has no bit of `refused`, with exactly these entries. */
async function checkDirectory(directory, refused, names, label) {
  let contained = false, entries;
  try {
    const file = await lstat(directory);
    contained = file.isDirectory() && file.uid === process.getuid() && (file.mode & refused) === 0 && await realpath(directory) === directory;
    entries = (await readdir(directory)).sort();
  } catch { /* The file system error names the path. */ }
  check(contained && entries, `${label} provider directory is missing or not protected`);
  check(isDeepStrictEqual(entries, [...names].sort()), `${label} provider directory holds other files`);
}

/** The provenance must state exactly this package, from this clean commit. Only `build` and `ci` are free, because they name no content. */
function checkProvenance(bytes, pins, artifact, lock, label) {
  const provenance = Object(parse(bytes.toString("utf8"), `${label} provider provenance is unreadable`));
  check(provenance.source?.commit === pins.commit, `${label} provider provenance names another source`);
  check(provenance.source.dirty === false, `${label} provider source was not clean`);
  const stated = Object.fromEntries(Object.entries(provenance).filter(([key]) => key !== "build" && key !== "ci"));
  check(isDeepStrictEqual(stated, {
    schemaVersion: 1, kind: "optional-authentication-provider", package: { ...PACKAGE },
    provider: { id: "better-auth", contract: pins.contract, implementationVersion: pins.implementation },
    compatibleCore: { name: "worktree-control", version: pins.core },
    source: { commit: pins.commit, dirty: false },
    artifact: { filename: PROVIDER_TARBALL, sha256: sha256Of(artifact), bytes: artifact.length },
    dependencyLock: { filename: LOCK, sha256: pins.lock, pinnedTo: "pnpm-lock.yaml", dependencies: lock.packages[""].dependencies },
    reproducibility: { builds: 2, identical: true },
    distribution: "separate-optional-artifact", files: { ...FILES },
  }), `${label} provider does not match its provenance`);
}
/** The lock, after its digest matched. npm must take every package from the public registry and check its integrity. */
function readLock(bytes, label) {
  const lock = parse(bytes.toString("utf8"), `${label} provider lock is unreadable`), packages = Object.entries(Object(lock?.packages));
  check(lock?.lockfileVersion === 3 && lock.packages?.[""]?.name === PACKAGE.name && packages.length > 1 && packages.every(([path, entry]) => path === ""
    || (typeof entry?.version === "string" && /^sha512-/.test(entry.integrity) && String(entry.resolved).startsWith("https://registry.npmjs.org/"))), `${label} provider lock has an unpinned package`);
  return lock;
}

/** The staged release. Its directory and files are private, and all three digests are pinned. */
export async function readReleasedProvider(directory, pins = RELEASED_PROVIDER) {
  await checkDirectory(directory, 0o077, [PROVIDER_TARBALL, LOCK, PROVENANCE], "released");
  const read = name => readOwned(join(directory, name), 0o077, "released provider input is not a private bounded file");
  const tarball = await read(PROVIDER_TARBALL), lockBytes = await read(LOCK), provenance = await read(PROVENANCE);
  check(sha256Of(tarball) === pins.tarball && sha256Of(lockBytes) === pins.lock && sha256Of(provenance) === pins.provenance, "released provider does not match its pinned digests");
  const lock = readLock(lockBytes, "released");
  checkProvenance(provenance, pins, tarball, lock, "released");
  return { tarball, lock, pins };
}

/**
 * The provider built from this checkout. `pins` come from the checkout itself. The build keeps the mode of the files it
 * copies, so only the provenance and the checksum list must be private. They bind the other files by digest.
 */
export async function readCandidateProvider(directory, pins) {
  const names = Object.values(FILES);
  await checkDirectory(directory, 0o022, [...names, CHECKSUMS, PROVENANCE], "candidate");
  const read = (name, refused = 0) => readOwned(join(directory, name), refused, "candidate provider input is not a protected bounded file");
  const provenance = await read(PROVENANCE, 0o077), checksums = await read(CHECKSUMS, 0o077), files = [];
  for (const name of names) files.push(await read(name));
  check(checksums.toString("utf8") === names.map((name, index) => `${sha256Of(files[index])}  ${name}\n`).join(""), "candidate provider does not match its checksums");
  const [tarball, lockBytes] = files;
  check(sha256Of(lockBytes) === pins.lock, "candidate provider lock is not the lock of this checkout");
  const lock = readLock(lockBytes, "candidate");
  checkProvenance(provenance, pins, tarball, lock, "candidate");
  return { tarball, lock, pins };
}

/** What the candidate's provenance must state: the commit, core version and committed lock of this checkout. */
export const checkoutPins = env => fixed("checkout identity is unreadable", async () => {
  const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 4096,
    env: { PATH: env.PATH, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const commit = stdout.trim();
  check(/^[0-9a-f]{40}$/.test(commit), "checkout head is not a commit");
  const core = JSON.parse(await readFile(join(repository, "package.json"), "utf8")).version;
  return { commit, core, contract: PROVIDER_CONTRACT, implementation: PROVIDER_IMPLEMENTATION, lock: sha256Of(await readFile(join(repository, PROVIDER_LOCK))) };
});

/** Every entry below a directory that is not a directory itself, with its relative path. Links are not followed. */
async function contentsOf(directory) {
  return (await readdir(directory, { recursive: true, withFileTypes: true })).filter(each => !each.isDirectory())
    .map(each => ({ path: relative(directory, join(each.parentPath, each.name)), regular: each.isFile() }));
}

/** Unpacks one verified tarball into its own new directory and installs its lock there. Returns the entry and its digest. */
async function installProvider({ area, label, env, bounded }, { tarball, lock, pins }) {
  const archive = join(area, `${label}.tgz`), directory = join(area, label), entry = join(directory, ENTRY);
  const kept = await readOwned(archive, 0o077, `${label} provider copy changed before installation`);
  check(kept.equals(tarball), `${label} provider copy changed before installation`);
  await mkdir(directory, { mode: 0o700 });
  await bounded("tar", ["-xzf", archive, "-C", directory, "--strip-components=1", "--no-same-owner"], { cwd: area, env });
  const shipped = await contentsOf(directory);
  check(shipped.every(({ regular }) => regular) && isDeepStrictEqual(shipped.map(({ path }) => path).sort(), SHIPPED), `${label} provider package holds other files`);
  // The controller refuses an entry that others can write on its path, whatever umask tar used.
  await chmod(dirname(entry), 0o700);
  await chmod(entry, 0o600);
  const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  check(Object.entries(PACKAGE).every(([key, value]) => manifest?.[key] === value) && manifest.main === ENTRY
    && isDeepStrictEqual(manifest.dependencies, lock.packages[""].dependencies), `${label} provider package has another manifest`);
  const digests = async () => [sha256Of(await readFile(entry)), sha256Of(await readFile(join(directory, "npm-shrinkwrap.json")))];
  const before = await digests();
  check(before[1] === pins.lock, `${label} provider package ships another lock`);
  check(pins.entry === undefined || before[0] === pins.entry, `${label} provider package ships another entry`);
  // `npm install <tarball>` would ignore the shipped lock and resolve again.
  await bounded("npm", ["ci", "--prefix", directory, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: area, env });
  check(isDeepStrictEqual(await digests(), before), `${label} provider changed during installation`);
  const installed = await Promise.all((await contentsOf(directory)).filter(({ path }) => INSTALLED_MANIFEST.test(path))
    .map(async ({ path }) => [dirname(path), JSON.parse(await readFile(join(directory, path), "utf8")).version]));
  const locked = Object.entries(lock.packages).filter(([path]) => path !== "").map(([path, { version }]) => [path, version]);
  check(isDeepStrictEqual(Object.fromEntries(installed), Object.fromEntries(locked)), `${label} provider dependencies differ from the lock`);
  check(await realpath(entry) === entry, `${label} provider entry is outside its directory`);
  return { entry, digest: before[0], text: await readFile(entry, "utf8") };
}

/**
 * Verifies both providers and keeps private copies below `root`, a canonical private directory. Nothing is unpacked or
 * installed before the caller runs `install`, which works once. `bounded` runs one finite command and reports no output.
 * The last argument exists for the tests.
 */
export async function verifyProviders({ root, env, bounded }, { releasedDirectory = RELEASED_DIRECTORY, candidateDirectory = CANDIDATE_DIRECTORY,
  releasedPins = RELEASED_PROVIDER, candidatePins } = {}) {
  const released = await readReleasedProvider(releasedDirectory, releasedPins);
  const candidate = await readCandidateProvider(candidateDirectory, candidatePins ?? await checkoutPins(env));
  const releasedSha256 = sha256Of(released.tarball), candidateSha256 = sha256Of(candidate.tarball);
  check(candidateSha256 !== releasedSha256 && candidate.pins.commit !== released.pins.commit, "candidate provider is the released provider");
  const area = join(root, "providers");
  await fixed("provider copies could not be kept", async () => {
    await mkdir(area, { mode: 0o700 });
    for (const [label, { tarball }] of [["released", released], ["candidate", candidate]]) await writeFile(join(area, `${label}.tgz`), tarball, { mode: 0o600, flag: "wx" });
  });
  const install = () => fixed("provider installation failed", async () => {
    const old = await installProvider({ area, label: "released", env, bounded }, released);
    const current = await installProvider({ area, label: "candidate", env, bounded }, candidate);
    check(current.digest !== old.digest, "candidate provider entry is the released entry");
    // The one capability that the release lacks. Without it the candidate's controller refuses every enrollment.
    check(current.text.includes("localAdministration"), "candidate provider has no local administration");
    return { releasedEntry: old.entry, candidateEntry: current.entry };
  });
  return { releasedSha256, candidateSha256, install };
}
