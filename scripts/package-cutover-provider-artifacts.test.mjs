import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ARCHIVE_BASELINES, safeFailure } from "./package-archive-baselines.mjs";
import { checkoutPins, PROVIDER_TARBALL, readCandidateProvider, readReleasedProvider, RELEASED_PROVIDER, verifyProviders } from "./package-cutover-provider-artifacts.mjs";
import { PROVIDER_LOCK, PROVIDER_RELEASE_FILES } from "./provider-release.mjs";

const { lock: LOCK, provenance: PROVENANCE, checksums: CHECKSUMS, notices, license, guide } = PROVIDER_RELEASE_FILES;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const refusal = message => error => { assert.equal(error.message, `archive: ${message}`); assert.equal(safeFailure(error), error.message); return true; };
async function temporary(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-pr-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const NAME = "@worktree-control/auth-provider-better-auth-proof", DEPENDENCIES = { "@scope/one": "1.0.0", two: "2.0.0" };
const locked = (name, version) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${version}.tgz`, integrity: "sha512-synthetic" });
/** A lock with a scoped, a plain and a nested package. `entry` replaces fields of the plain one. */
const lockOf = (entry = {}) => JSON.stringify({ name: NAME, version: "0.0.0", lockfileVersion: 3, packages: {
  "": { name: NAME, version: "0.0.0", dependencies: DEPENDENCIES },
  "node_modules/@scope/one": locked("@scope/one", "1.0.0"),
  "node_modules/two": { ...locked("two", "2.0.0"), ...entry },
  "node_modules/two/node_modules/three": locked("three", "3.0.0"),
} });
const PINS = {
  released: { commit: "a".repeat(40), core: "0.2.0", contract: 5, implementation: "0.0.0-proof.5" },
  candidate: { commit: "b".repeat(40), core: "0.3.0", contract: 6, implementation: "0.0.0-proof.6" },
};
const ENTRIES = { released: "export const released = 1;", candidate: "export const localAdministration = 'v1';" };

/** One synthetic source directory. `state` writes the provenance and, for a candidate, the checksums that belong to it. */
async function source(root, label, { tarball = `synthetic ${label} tarball`, lock = lockOf() } = {}) {
  const directory = join(root, `${label}-source`), pins = { ...PINS[label], tarball: hash(tarball), lock: hash(lock) };
  const files = { tarball: PROVIDER_TARBALL, lock: LOCK, notices, license, guide }, path = name => join(directory, name);
  const contents = { [PROVIDER_TARBALL]: tarball, [LOCK]: lock, ...(label === "candidate" ? { [notices]: "notices", [license]: "license", [guide]: "guide" } : {}) };
  const provenance = {
    schemaVersion: 1, kind: "optional-authentication-provider", package: { name: NAME, version: "0.0.0", private: true, license: "MIT" },
    provider: { id: "better-auth", contract: pins.contract, implementationVersion: pins.implementation },
    compatibleCore: { name: "worktree-control", version: pins.core }, source: { commit: pins.commit, dirty: false },
    artifact: { filename: PROVIDER_TARBALL, sha256: pins.tarball, bytes: Buffer.byteLength(tarball) },
    dependencyLock: { filename: LOCK, sha256: pins.lock, pinnedTo: "pnpm-lock.yaml", dependencies: DEPENDENCIES },
    reproducibility: { builds: 2, identical: true }, build: { node: "v24", npm: "11" }, ci: null, distribution: "separate-optional-artifact", files,
  };
  const state = async value => {
    const text = typeof value === "string" ? value : JSON.stringify({ ...provenance, ...value });
    await writeFile(path(PROVENANCE), text, { mode: 0o600 });
    pins.provenance = hash(text);
  };
  await mkdir(directory, { mode: 0o700 });
  for (const [name, bytes] of Object.entries(contents)) await writeFile(path(name), bytes, { mode: 0o600 });
  if (label === "candidate") await writeFile(path(CHECKSUMS), Object.values(files).map(name => `${hash(contents[name])}  ${name}\n`).join(""), { mode: 0o600 });
  await state({});
  const reader = label === "released" ? readReleasedProvider : readCandidateProvider;
  return { root, directory, pins, path, state, provenance, lock, read: (at = directory) => reader(at, pins) };
}

test("the released provider is pinned beside its core", () => {
  assert(Object.isFrozen(RELEASED_PROVIDER));
  assert.equal(RELEASED_PROVIDER.commit, ARCHIVE_BASELINES["0.2.0"].sourceCommit);
  assert.equal(RELEASED_PROVIDER.core, "0.2.0");
  const digests = ["tarball", "lock", "provenance", "entry"].map(name => RELEASED_PROVIDER[name]);
  for (const digest of digests) assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(new Set(digests).size, 4);
});

test("both providers are read when every statement agrees", async t => {
  const root = await temporary(t);
  for (const label of ["released", "candidate"]) {
    const { read, pins } = await source(root, label), result = await read();
    assert.equal(hash(result.tarball), pins.tarball);
    assert.deepEqual(result.lock.packages[""].dependencies, DEPENDENCIES);
  }
});

test("a synthetic release does not pass the real pins", async t => {
  const { directory } = await source(await temporary(t), "released");
  await assert.rejects(readReleasedProvider(directory), refusal("released provider does not match its pinned digests"));
});

test("a source directory is real, protected and holds nothing else", async t => {
  for (const [label, mode] of [["released", 0o750], ["candidate", 0o720]]) {
    const { root, directory, path, read } = await source(await temporary(t), label), unprotected = refusal(`${label} provider directory is missing or not protected`);
    await assert.rejects(read(join(root, "absent")), unprotected);
    await assert.rejects(read(path(LOCK)), unprotected);
    await symlink(directory, join(root, "link"));
    await assert.rejects(read(join(root, "link")), unprotected);
    await chmod(directory, mode);
    await assert.rejects(read(), unprotected);
    await chmod(directory, 0o700);
    await writeFile(path(".npmrc"), "");
    await assert.rejects(read(), refusal(`${label} provider directory holds other files`));
    await rm(path(".npmrc"));
    await read();
    await rm(path(LOCK));
    await assert.rejects(read(), refusal(`${label} provider directory holds other files`));
  }
});

test("each input is a bounded regular file with one name", async t => {
  for (const [label, problem] of [["released", "released provider input is not a private bounded file"], ["candidate", "candidate provider input is not a protected bounded file"]]) {
    for (const name of [PROVIDER_TARBALL, LOCK, PROVENANCE]) {
      const { root, path, read } = await source(await temporary(t), label), aside = join(root, "aside");
      if (label === "released" || name === PROVENANCE) {
        await chmod(path(name), 0o640);
        await assert.rejects(read(), refusal(problem));
        await chmod(path(name), 0o600);
      }
      await link(path(name), aside);
      await assert.rejects(read(), refusal(problem));
      await rm(path(name));
      await symlink(aside, path(name));
      await assert.rejects(read(), refusal(problem));
      await rm(path(name));
      await mkdir(path(name));
      await assert.rejects(read(), refusal(problem));
      await rm(path(name), { recursive: true });
      await rename(aside, path(name));
      await read();
      for (const size of [0, 1024 * 1024 + 1]) { await truncate(path(name), size); await assert.rejects(read(), refusal(problem)); }
    }
  }
});

test("a companion that the candidate build copied may be readable by others", async t => {
  const { path, read } = await source(await temporary(t), "candidate");
  for (const name of [LOCK, notices, license, guide]) await chmod(path(name), 0o664);
  await read();
});

test("the provenance states the pinned clean source and exactly this package", async t => {
  for (const label of ["released", "candidate"]) {
    const { state, read, provenance, pins } = await source(await temporary(t), label);
    await state("private text");
    await assert.rejects(read(), refusal(`${label} provider provenance is unreadable`));
    for (const value of ["null", "[]", { source: undefined }, { source: { commit: pins.commit.slice(0, 8), dirty: false } }, { source: { commit: "c".repeat(40), dirty: false } }]) {
      await state(value);
      await assert.rejects(read(), refusal(`${label} provider provenance names another source`));
    }
    for (const dirty of [true, undefined, "false"]) {
      await state({ source: { commit: pins.commit, dirty } });
      await assert.rejects(read(), refusal(`${label} provider source was not clean`));
    }
    const { artifact, dependencyLock, compatibleCore, provider, files } = provenance;
    for (const value of [{ schemaVersion: 2 }, { kind: "other" }, { package: { ...provenance.package, private: false } }, { provider: { ...provider, contract: 4 } },
      { provider: { ...provider, implementationVersion: "0.0.0-proof.4" } }, { compatibleCore: { ...compatibleCore, version: "0.1.1" } }, { artifact: { ...artifact, sha256: "0".repeat(64) } },
      { artifact: { ...artifact, bytes: artifact.bytes + 1 } }, { artifact: { ...artifact, filename: "other.tgz" } }, { dependencyLock: { ...dependencyLock, sha256: "0".repeat(64) } },
      { dependencyLock: { ...dependencyLock, dependencies: {} } }, { reproducibility: { builds: 1, identical: true } }, { files: { ...files, tarball: "other.tgz" } }, { extra: true }]) {
      await state(value);
      await assert.rejects(read(), refusal(`${label} provider does not match its provenance`));
    }
    await state({ ci: { runId: "1" }, build: { node: "v22" } });
    await read();
  }
});

test("changed bytes match neither the release pins nor the candidate checksums", async t => {
  for (const name of [PROVIDER_TARBALL, LOCK, PROVENANCE]) {
    const { path, read } = await source(await temporary(t), "released");
    await writeFile(path(name), "changed");
    await assert.rejects(read(), refusal("released provider does not match its pinned digests"));
  }
  for (const name of [PROVIDER_TARBALL, LOCK, notices, license, guide, CHECKSUMS]) {
    const { path, read } = await source(await temporary(t), "candidate");
    await writeFile(path(name), "changed");
    await assert.rejects(read(), refusal("candidate provider does not match its checksums"));
  }
});

test("a lock is the checkout's own and pins every package to the registry", async t => {
  const { directory, pins } = await source(await temporary(t), "candidate");
  await assert.rejects(readCandidateProvider(directory, { ...pins, lock: "0".repeat(64) }), refusal("candidate provider lock is not the lock of this checkout"));
  for (const entry of [{ integrity: undefined }, { integrity: "sha1-synthetic" }, { resolved: undefined }, { resolved: "https://example.invalid/two.tgz" }, { version: undefined }]) {
    for (const label of ["released", "candidate"]) {
      const { read } = await source(await temporary(t), label, { lock: lockOf(entry) });
      await assert.rejects(read(), refusal(`${label} provider lock has an unpinned package`));
    }
  }
});

test("the checkout pins come from its head, manifest and committed lock", async () => {
  const repository = resolve(import.meta.dirname, ".."), pins = await checkoutPins({ PATH: process.env.PATH });
  assert.match(pins.commit, /^[0-9a-f]{40}$/);
  assert.equal(pins.core, JSON.parse(await readFile(join(repository, "package.json"), "utf8")).version);
  assert.equal(pins.lock, hash(await readFile(join(repository, PROVIDER_LOCK))));
  await assert.rejects(checkoutPins({ PATH: "/nonexistent" }), refusal("checkout identity is unreadable"));
});

/**
 * Both sources with a stand-in for tar and npm. `shipped` and `modules` change what each writes for one label, and
 * `after` runs once npm has finished.
 */
async function trial(t, { shipped = {}, modules = {}, after, entries = ENTRIES, sources = {} } = {}) {
  const root = await temporary(t), calls = [], env = { PATH: "/synthetic" };
  const released = await source(root, "released", sources.released), candidate = await source(root, "candidate", sources.candidate);
  released.pins.entry = hash(ENTRIES.released);
  const write = async (directory, files) => {
    for (const [name, text] of Object.entries(files)) {
      if (text === null) continue;
      await mkdir(dirname(join(directory, name)), { recursive: true });
      await writeFile(join(directory, name), text);
    }
  };
  const bounded = async (file, args, options) => {
    calls.push({ file, args, options });
    const directory = args[args.indexOf(file === "tar" ? "-C" : "--prefix") + 1], label = directory.endsWith("released") ? "released" : "candidate";
    if (file === "tar") {
      const manifest = JSON.stringify({ name: NAME, version: "0.0.0", private: true, license: "MIT", main: "dist/index.js", dependencies: DEPENDENCIES });
      return write(directory, { LICENSE: "license", "THIRD_PARTY_NOTICES.md": "notices", "dist/index.js": entries[label],
        "npm-shrinkwrap.json": { released, candidate }[label].lock, "package.json": manifest, ...shipped[label] });
    }
    const manifest = version => JSON.stringify({ version });
    await write(directory, { "node_modules/@scope/one/package.json": manifest("1.0.0"), "node_modules/two/package.json": manifest("2.0.0"),
      "node_modules/two/node_modules/three/package.json": manifest("3.0.0"), "node_modules/two/dist/package.json": "{}", ...modules[label] });
    await after?.(directory, label);
  };
  const verify = () => verifyProviders({ root, env, bounded }, { releasedDirectory: released.directory, candidateDirectory: candidate.directory, releasedPins: released.pins, candidatePins: candidate.pins });
  return { root, env, calls, released, candidate, verify };
}

test("both providers are verified first and then installed from private copies", async t => {
  const { root, env, calls, released, candidate, verify } = await trial(t), result = await verify();
  assert.deepEqual(calls, []);
  assert.equal(result.releasedSha256, released.pins.tarball);
  assert.equal(result.candidateSha256, candidate.pins.tarball);
  const area = join(root, "providers");
  for (const label of ["released", "candidate"]) assert.equal((await lstat(join(area, `${label}.tgz`))).mode & 0o777, 0o600);
  // The sources may change or go, because only the copies are used from here on.
  await rm(released.directory, { recursive: true });
  await rm(candidate.directory, { recursive: true });
  assert.deepEqual(await result.install(), { releasedEntry: join(area, "released", "dist", "index.js"), candidateEntry: join(area, "candidate", "dist", "index.js") });
  assert.deepEqual(calls.map(({ file, args }) => [file, ...args]), ["released", "candidate"].flatMap(label => [
    ["tar", "-xzf", join(area, `${label}.tgz`), "-C", join(area, label), "--strip-components=1", "--no-same-owner"],
    ["npm", "ci", "--prefix", join(area, label), "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
  ]));
  for (const { options } of calls) assert.deepEqual(options, { cwd: area, env });
  for (const label of ["released", "candidate"]) {
    assert.equal((await lstat(join(area, label, "dist"))).mode & 0o022, 0);
    assert.equal((await lstat(join(area, label, "dist", "index.js"))).mode & 0o022, 0);
  }
  await assert.rejects(result.install(), refusal("provider installation failed"));
});

test("the candidate is not the release", async t => {
  const same = await trial(t, { sources: { candidate: { tarball: "synthetic released tarball" } } });
  await assert.rejects(same.verify(), refusal("candidate provider is the released provider"));
  const { released, candidate, verify } = await trial(t);
  candidate.pins.commit = released.pins.commit;
  await candidate.state({ source: { commit: released.pins.commit, dirty: false } });
  await assert.rejects(verify(), refusal("candidate provider is the released provider"));
});

test("a refused source runs no command and keeps no copy", async t => {
  const { root, calls, candidate, verify } = await trial(t);
  await candidate.state({ source: { commit: candidate.pins.commit, dirty: true } });
  await assert.rejects(verify(), refusal("candidate provider source was not clean"));
  assert.deepEqual(calls, []);
  await assert.rejects(lstat(join(root, "providers")), { code: "ENOENT" });
  await candidate.state({});
  await mkdir(join(root, "providers"));
  await assert.rejects(verify(), refusal("provider copies could not be kept"));
});

test("a copy that changed after its verification is not unpacked", async t => {
  const { root, calls, verify } = await trial(t), { install } = await verify();
  await writeFile(join(root, "providers", "released.tgz"), "changed");
  await assert.rejects(install(), refusal("released provider copy changed before installation"));
  assert.deepEqual(calls, []);
});

test("an unpacked package is the verified one, before npm runs", async t => {
  const manifest = value => JSON.stringify({ name: NAME, version: "0.0.0", private: true, license: "MIT", main: "dist/index.js", dependencies: DEPENDENCIES, ...value });
  for (const [files, problem] of [
    [{ ".npmrc": "registry=https://example.invalid/" }, "holds other files"], [{ LICENSE: null }, "holds other files"],
    [{ "package.json": manifest({ name: "other" }) }, "has another manifest"], [{ "package.json": manifest({ main: "other.js" }) }, "has another manifest"],
    [{ "package.json": manifest({ dependencies: {} }) }, "has another manifest"], [{ "npm-shrinkwrap.json": "{}" }, "ships another lock"],
    [{ "dist/index.js": "other" }, "ships another entry"],
  ]) {
    const { calls, verify } = await trial(t, { shipped: { released: files } }), { install } = await verify();
    await assert.rejects(install(), refusal(`released provider package ${problem}`));
    assert.deepEqual(calls.map(({ file }) => file), ["tar"]);
  }
});

test("the installed tree is the lock's, and the entry stays as it was shipped", async t => {
  const manifest = version => JSON.stringify({ version });
  for (const files of [{ "node_modules/two/package.json": manifest("2.0.1") }, { "node_modules/two/node_modules/three/package.json": null }, { "node_modules/@scope/extra/package.json": manifest("1.0.0") }]) {
    const { verify } = await trial(t, { modules: { candidate: files } }), { install } = await verify();
    await assert.rejects(install(), refusal("candidate provider dependencies differ from the lock"));
  }
  for (const name of ["dist/index.js", "npm-shrinkwrap.json"]) {
    const { verify } = await trial(t, { after: (directory, label) => label === "candidate" ? writeFile(join(directory, name), "changed") : undefined }), { install } = await verify();
    await assert.rejects(install(), refusal("candidate provider changed during installation"));
  }
});

test("the candidate entry differs from the released one and has local administration", async t => {
  const same = await (await trial(t, { entries: { ...ENTRIES, candidate: ENTRIES.released } })).verify();
  await assert.rejects(same.install(), refusal("candidate provider entry is the released entry"));
  const without = await (await trial(t, { entries: { ...ENTRIES, candidate: "export const other = 1;" } })).verify();
  await assert.rejects(without.install(), refusal("candidate provider has no local administration"));
});

test("a failed command keeps its fixed words, and any other error loses its text", async t => {
  for (const [thrown, expected] of [["archive: package command timed out", "package command timed out"], ["/private/path", "provider installation failed"]]) {
    const { verify } = await trial(t, { after: () => { throw new Error(thrown); } }), { install } = await verify();
    await assert.rejects(install(), refusal(expected));
  }
});
