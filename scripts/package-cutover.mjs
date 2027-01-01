// Finite installed-package acceptance of the cutover: databases of the published releases and the candidate.
//   node --import tsx scripts/package-cutover.mjs --case schema
//   node --import tsx scripts/package-cutover.mjs --case hop --baseline 0.1.0|0.1.1
//   node --import tsx scripts/package-cutover.mjs --case return --baseline 0.1.1|0.2.0
//   node --import tsx scripts/package-cutover.mjs --case repair --baseline 0.2.0
//   node --import tsx scripts/package-cutover.mjs --case claims --baseline 0.2.0
//   node --import tsx scripts/package-cutover.mjs --case modes --baseline 0.2.0
//   node --import tsx scripts/package-cutover.mjs --case interruption --baseline 0.2.0
//   node --import tsx scripts/package-cutover.mjs --case provider --baseline 0.2.0
//   node --import tsx scripts/package-cutover.mjs --case worker --baseline 0.2.0
//   node --import tsx scripts/package-cutover.mjs --case provisional
// Each takes [--community <tarball> --community-sha256 <digest>]; without them the built checkout is packed. Only the
// schema case needs tsx, for its reference built from the source. The releases come from the public npm registry. The
// provisional case takes its third package only from dist/cutover-provisional/: package.tgz and provenance.json, staged by
// an operator as private files. The provider case takes no supplied candidate. It reads two providers from fixed
// directories below dist/, the released one and the one that scripts/package-provider.mjs built from this checkout.
// Nothing is installed before every package matched its digests. Everything is written below one private temporary
// directory. The report and the progress lines carry fixed names and values, versions, digests and durations, never
// command output, paths or data.
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { processesEnded, readArtifact, safeFailure, verifyRelease } from "./package-archive-baselines.mjs";
import { cutoverOptions, installedVersion, PROVISIONAL, providerDigests, readProvisional, reportableCoverage, runPackageCommand, verifyCutoverCandidate } from "./package-cutover-baselines.mjs";
import { installProductionPrefix, productionInstallEnvironment } from "./package-install.mjs";

const repository = resolve(import.meta.dirname, "..");
const report = { result: "failed", case: null, baseline: null, releases: [], candidate: null, steps: [] };
const interruption = new AbortController();
/** An error outside the awaited flow. It fails the run; Node's own report would print its message and stack. */
let stray = false;

/** Loaded inside the guarded flow: a module that fails while loading must not print its path and stack. */
const CHECKS = {
  schema: async () => (await import("./package-cutover-schema.mjs")).checkSchemas,
  hop: async () => (await import("./package-cutover-hop.mjs")).checkHop,
  return: async () => (await import("./package-cutover-return.mjs")).checkReturn,
  repair: async () => (await import("./package-cutover-repair.mjs")).checkRepair,
  claims: async () => (await import("./package-cutover-claims.mjs")).checkClaims,
  modes: async () => (await import("./package-cutover-modes.mjs")).checkModes,
  interruption: async () => (await import("./package-cutover-interruption.mjs")).checkInterruption,
  provider: async () => (await import("./package-cutover-provider.mjs")).checkProvider,
  worker: async () => (await import("./package-cutover-worker.mjs")).checkWorker,
  provisional: async () => (await import("./package-cutover-provisional.mjs")).checkProvisional,
};
async function loadCase(name, providers) {
  let check, withInstalledRuntime, verifyProviders;
  try {
    check = await CHECKS[name](); ({ withInstalledRuntime } = await import("./package-cutover-runtime.mjs"));
    if (providers) ({ verifyProviders } = await import("./package-cutover-provider-artifacts.mjs"));
  } catch { throw new Error("archive: cutover case could not be loaded"); }
  if (typeof check !== "function" || typeof withInstalledRuntime !== "function" || (providers && typeof verifyProviders !== "function")) throw new Error("archive: cutover case has no entry");
  return { check, withInstalledRuntime, verifyProviders };
}

const bounded = (file, args, options) => runPackageCommand(file, args, { ...options, signal: interruption.signal });

async function step(name, action) {
  if (interruption.signal.aborted) throw new Error("archive: interrupted");
  process.stderr.write(`cutover acceptance: ${name}\n`);
  const started = performance.now(), entry = { name, ok: false, ms: 0 };
  report.steps.push(entry);
  try { const value = await action(); entry.ok = true; return value; }
  finally { entry.ms = Math.round(performance.now() - started); }
}

async function acceptance(root, { name, baseline, releases, supplied, expected, provisional, providers }) {
  // A missing case fails here, before any download.
  const { check, withInstalledRuntime, verifyProviders } = await step("case-load", () => loadCase(name, providers));

  // One directory for the packages; the rest of the root belongs to the case.
  const area = join(root, "packages"), directory = each => join(area, each);
  await mkdir(area, { mode: 0o700 });
  // npm runs in `work`, which stays empty, and reads no configuration beside a download.
  for (const each of ["work", "home", "tmp", "packed", "verified", "installed"]) await mkdir(directory(each), { mode: 0o700 });
  const work = directory("work");
  // npm and its install scripts keep no state outside the root, and a configured registry is not used.
  const env = { ...await productionInstallEnvironment(area), HOME: directory("home"), TMPDIR: directory("tmp"), npm_config_registry: "https://registry.npmjs.org/" };
  /** The checked bytes are the installed bytes, whatever happens to their source later. */
  const keep = async (id, bytes) => {
    const tarball = join(directory("verified"), `${id}.tgz`);
    await writeFile(tarball, bytes, { mode: 0o600, flag: "wx" });
    return tarball;
  };
  const destination = async id => {
    const path = join(directory("packed"), id);
    await mkdir(path, { mode: 0o700 });
    return path;
  };

  const artifacts = [];
  const sha256 = await step("candidate-artifact", async () => {
    let source = supplied;
    if (!source) {
      const { version } = JSON.parse(await readFile(join(repository, "package.json"), "utf8")), packed = await destination("candidate");
      await bounded("npm", ["pack", "--ignore-scripts", "--pack-destination", packed], { cwd: repository, env });
      source = join(packed, `worktree-control-${version}.tgz`);
    }
    const bytes = await readArtifact(source), digest = verifyCutoverCandidate(bytes, expected);
    artifacts.push({ id: "candidate", tarball: await keep("candidate", bytes) });
    return digest;
  });
  // Before the downloads: a missing or wrong staged file fails at once.
  const staged = provisional && await step("provisional-artifact", async () => {
    const { bytes, sha256: digest } = await readProvisional(provisional, sha256);
    artifacts.push({ id: "provisional", tarball: await keep("provisional", bytes), version: PROVISIONAL.version });
    return { sha256: digest, bytes: bytes.length };
  });
  // Also before the downloads. Its files stay in one directory of their own, and it installs nothing yet.
  const verified = providers && await step("provider-artifacts", async () => {
    const own = directory("providers");
    await mkdir(own, { mode: 0o700 });
    const { install, ...digests } = await verifyProviders({ root: own, env, bounded });
    return { install, digests: providerDigests(digests) };
  });
  for (const release of releases) await step(`release-artifact-${release.version}`, async () => {
    const packed = await destination(release.version);
    await bounded("npm", ["pack", `${release.name}@${release.version}`, "--ignore-scripts", "--pack-destination", packed], { cwd: work, env });
    const bytes = await readArtifact(join(packed, `${release.name}-${release.version}.tgz`));
    verifyRelease(bytes, release);
    artifacts.push({ id: release.version, tarball: await keep(release.version, bytes), version: release.version });
  });

  const packages = {};
  for (const { id, tarball, version: pinned } of artifacts) await step(`install-${id}`, async () => {
    const packageRoot = await installProductionPrefix(tarball, join(directory("installed"), id), work, env, bounded);
    const version = await installedVersion(packageRoot, pinned);
    if (id === "candidate") report.candidate = { version, sha256, source: supplied ? "supplied" : "checkout" };
    if (id === "provisional") report.provisional = { version, source: "supplied", ...staged, commit: PROVISIONAL.commit };
    packages[id] = packageRoot;
  });

  const entries = verified ? await step("install-providers", async () => {
    const { releasedEntry, candidateEntry } = await verified.install();
    report.providers = verified.digests;
    return { releasedEntry, candidateEntry };
  }) : undefined;

  // Set only once every check has passed and the runtime has ended.
  const coverage = await step(`case-${name}`, () => withInstalledRuntime({ root, packages }, ctx => check(ctx, baseline, entries)));
  report.coverage = reportableCoverage(coverage);
}

async function main() {
  let root, failure;
  const interrupt = () => interruption.abort();
  const strayError = () => { stray = true; };
  process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt); process.on("SIGHUP", interrupt);
  process.on("uncaughtException", strayError); process.on("unhandledRejection", strayError);
  try {
    if (process.platform === "win32") throw new Error("archive: POSIX process groups are required");
    const options = cutoverOptions(process.argv.slice(2));
    report.case = options.name;
    report.baseline = options.baseline ?? null;
    report.releases = options.releases.map(({ version, schema, sha256 }) => ({ version, schema, sha256 }));
    // A short name: the controllers' sockets below it have a bounded path length.
    root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-")));
    await acceptance(root, options);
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
