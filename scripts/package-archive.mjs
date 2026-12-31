// Finite installed-package acceptance: the candidate reads the project bundles a released version wrote.
//   node scripts/package-archive.mjs --baseline 0.1.1|0.2.0 [--community <tarball> --community-sha256 <digest>]
// Without --community the built checkout is packed. The release comes from the public npm registry and is installed only
// after its pinned digests match. Everything is written below one private temporary directory. The report and the
// progress lines carry fixed names and values, versions, digests and durations, never command output, paths or data.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { archiveBaseline, endGroup, processesEnded, readArtifact, safeFailure, verifyCandidate, verifyRelease } from "./package-archive-baselines.mjs";
import { checkArchives } from "./package-archive-check.mjs";
import { withArchiveRuntime } from "./package-archive-runtime.mjs";
import { seedArchives } from "./package-archive-seed.mjs";
import { installProductionPrefix, productionInstallEnvironment } from "./package-install.mjs";

const repository = resolve(import.meta.dirname, "..");
const report = { result: "failed", baseline: null, candidate: null, steps: [] };
const interruption = new AbortController();
/** An error outside the awaited flow. It fails the run; Node's own report would print its message and stack. */
let stray = false;

/** One npm command in its own process group, which ends with it: also at its deadline and when the run is interrupted. */
function bounded(file, args, { cwd, env, timeout = 120_000 }) {
  return new Promise((accept, reject) => {
    if (interruption.signal.aborted) return reject(new Error("archive: interrupted"));
    const child = spawn(file, args, { cwd, env, detached: true, stdio: "ignore" });
    let settled = false;
    // The first outcome counts. The caller hears of it once the group has ended, or that this was not confirmed.
    const settle = async failure => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); interruption.signal.removeEventListener("abort", interrupted);
      if (child.pid !== undefined && !await endGroup(child.pid)) reject(new Error("archive: package command cleanup was not confirmed"));
      else if (failure) reject(new Error(failure));
      else accept();
    };
    const interrupted = () => settle("archive: interrupted");
    const timer = setTimeout(() => settle("archive: package command timed out"), timeout);
    interruption.signal.addEventListener("abort", interrupted, { once: true });
    child.once("error", () => settle("archive: package command failed"));
    child.once("exit", code => settle(code === 0 ? null : "archive: package command failed"));
  });
}

async function step(name, action) {
  if (interruption.signal.aborted) throw new Error("archive: interrupted");
  process.stderr.write(`archive acceptance: ${name}\n`);
  const started = performance.now(), entry = { name, ok: false, ms: 0 };
  report.steps.push(entry);
  try { const value = await action(); entry.ok = true; return value; }
  finally { entry.ms = Math.round(performance.now() - started); }
}

async function install(tarball, prefix, area, env) {
  const packageRoot = await installProductionPrefix(tarball, prefix, area, env, bounded);
  const { name, version } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (name !== "worktree-control" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,40})?$/.test(version)) throw new Error("archive: installed package has another name or version form");
  return { packageRoot, version };
}

/** Every bundle names the pinned schema, so the release itself wrote it and no newer build did. */
async function checkWriter(fixtures, schema) {
  for (const key of ["bRich", "bEmpty", "bGone", "bShared", "bEdited"]) {
    const manifest = JSON.parse(await readFile(join(fixtures[key], "manifest.json"), "utf8"));
    if (manifest.formatVersion !== 1 || manifest.schemaVersion !== schema) throw new Error("archive: released bundle has another format or schema");
  }
}

async function acceptance(root, baseline, supplied, expected) {
  // One directory for the packages; the rest of the root belongs to the fixtures.
  const area = join(root, "packages"), packed = join(area, "packed"), released = join(area, "released"), home = join(area, "home"), temporary = join(area, "tmp");
  await mkdir(area, { mode: 0o700 });
  await Promise.all([packed, released, home, temporary].map(path => mkdir(path, { mode: 0o700 })));
  // npm and its install scripts keep no state outside the root, and a configured registry is not used.
  const env = { ...await productionInstallEnvironment(area), HOME: home, TMPDIR: temporary, npm_config_registry: "https://registry.npmjs.org/" };

  const candidate = await step("candidate-artifact", async () => {
    const tarball = join(packed, "candidate.tgz");
    let source = supplied;
    if (!source) {
      const { version } = JSON.parse(await readFile(join(repository, "package.json"), "utf8"));
      await bounded("npm", ["pack", "--ignore-scripts", "--pack-destination", packed], { cwd: repository, env });
      source = join(packed, `worktree-control-${version}.tgz`);
    }
    // The checked bytes are the installed bytes, whatever happens to a supplied file later.
    const bytes = await readArtifact(source), sha256 = verifyCandidate(bytes, expected);
    await writeFile(tarball, bytes, { mode: 0o600 });
    return { tarball, sha256 };
  });
  const release = await step("released-artifact", async () => {
    await bounded("npm", ["pack", `${baseline.name}@${baseline.version}`, "--ignore-scripts", "--pack-destination", released], { cwd: area, env });
    const tarball = join(released, `${baseline.name}-${baseline.version}.tgz`);
    verifyRelease(await readArtifact(tarball), baseline);
    return tarball;
  });
  const oldRoot = await step("released-install", async () => {
    const { packageRoot, version } = await install(release, join(area, "old"), area, env);
    if (version !== baseline.version) throw new Error("archive: installed release has another version");
    return packageRoot;
  });
  const newRoot = await step("candidate-install", async () => {
    // The candidate's version is only reported: it may equal the release's until the next version is set.
    const { packageRoot, version } = await install(candidate.tarball, join(area, "new"), area, env);
    report.candidate = { version, sha256: candidate.sha256, source: supplied ? "supplied" : "checkout" };
    return packageRoot;
  });
  // Set only once every check has passed and the runtime has ended.
  report.coverage = await step("archive-runtime", () => withArchiveRuntime({ root, version: baseline.version, oldRoot, newRoot }, async ctx => {
    const fixtures = await step("released-bundles", async () => { const seeded = await seedArchives(ctx); await checkWriter(seeded, baseline.schema); return seeded; });
    return step("candidate-transfers", () => checkArchives(ctx, fixtures));
  }));
}

function options() {
  let values;
  try { ({ values } = parseArgs({ strict: true, allowPositionals: false, options: { baseline: { type: "string" }, community: { type: "string" }, "community-sha256": { type: "string" } } })); }
  catch { throw new Error("archive: invalid arguments"); }
  const { community, "community-sha256": sha256 } = values;
  if ((community === undefined) !== (sha256 === undefined) || community === "" || (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256))) throw new Error("archive: a supplied candidate needs its path and its sha256");
  return { baseline: archiveBaseline(values.baseline), supplied: community && resolve(community), expected: sha256 };
}

async function main() {
  let root, failure;
  const interrupt = () => interruption.abort();
  const strayError = () => { stray = true; };
  process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt); process.on("SIGHUP", interrupt);
  process.on("uncaughtException", strayError); process.on("unhandledRejection", strayError);
  try {
    if (process.platform === "win32") throw new Error("archive: POSIX process groups are required");
    const { baseline, supplied, expected } = options();
    report.baseline = { version: baseline.version, schema: baseline.schema, sha256: baseline.sha256 };
    // A short name: the controllers' sockets below it have a bounded path length.
    root = await realpath(await mkdtemp(join(tmpdir(), "wtc-arc-")));
    await acceptance(root, baseline, supplied, expected);
  } catch (error) { failure = safeFailure(error); }
  // A process that may still run keeps its files: the private root stays, and the report says so without its path.
  const retained = !processesEnded(failure);
  if (retained) report.cleanup = "retained";
  else {
    try { if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 }); report.cleanup = "clean"; }
    catch { report.cleanup = "failed"; failure ??= "archive: cleanup failed"; }
  }
  process.off("SIGINT", interrupt); process.off("SIGTERM", interrupt); process.off("SIGHUP", interrupt);
  if (interruption.signal.aborted && !retained) failure = "archive: interrupted";
  else if (stray) failure ??= "archive: unexpected failure";
  if (failure) report.error = failure; else report.result = "passed";
  // A process that did not end would keep this one waiting for it.
  process.stdout.write(`${JSON.stringify(report)}\n`, () => { if (retained) process.exit(1); });
  if (!failure) process.exitCode = 0;
}

// Only a completed run passes: also an event loop that ends early leaves this code.
process.exitCode = 1;
void main();
