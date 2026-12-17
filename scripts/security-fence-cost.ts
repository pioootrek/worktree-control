/**
 * S1-3 managed cost profile of the security fence: ordinary starts and fenced
 * writes with the prepared publication, FULL durability only, at three
 * synthetic sizes. Each size runs in a child process of its own, over a fresh
 * database in a private directory under the nearest ancestor of the repository
 * that the controller accepts as a data-path ancestor (no group- or
 * world-writable directory without the sticky bit up to the root), on that
 * ancestor's filesystem (the OS temporary directory may be tmpfs, where fsync
 * costs nothing), removed afterwards. Nothing here changes a durability setting or production code:
 * the child counts the witness publications it observes through `node:fs`
 * and refuses to measure unless the ordinary opening left synchronous=FULL.
 *
 * Bounded: fixed sizes, fixed sample counts, one child at a time with a
 * deadline. It reports a distribution; it asserts no latency threshold (the
 * historical 5 ms window is not a current result). The historical NORMAL/FULL
 * comparison stays in sqlite-write-cost.ts.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";

const SIZES = [{ name: "small", projects: 10 }, { name: "medium", projects: 1_000 }, { name: "large", projects: 10_000 }] as const;
const SAMPLES = { starts: 15, recoveringStarts: 5, writes: 60, warmup: 5 } as const;
const CHILD_DEADLINE_MS = 240_000;
const PREFIX = "security-fence-cost-";
const self = fileURLToPath(import.meta.url), repository = resolve(dirname(self), "..");

type Distribution = { n: number; meanMs: number; p50Ms: number; p90Ms: number; p95Ms: number; p99Ms: number; maxMs: number };
type Phase = { elapsed: Distribution; cpuMsPerOperation: number; publicationsPerOperation: Record<string, number>; fsyncsPerOperation: number };

function distribution(samples: number[]): Distribution {
  const sorted = [...samples].sort((a, b) => a - b), at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return { n: sorted.length, meanMs: round(sorted.reduce((a, b) => a + b, 0) / sorted.length), p50Ms: round(at(0.5)), p90Ms: round(at(0.9)),
    p95Ms: round(at(0.95)), p99Ms: round(at(0.99)), maxMs: round(sorted.at(-1)!) };
}

/**
 * The nearest ancestor of the repository (its parent first) where the controller's private-path rule holds for the
 * whole chain up to the root, and which this user can write: the same rule private-storage.ts applies to data paths.
 */
function costParent(): string {
  const accepted = (path: string) => {
    for (let current = path; ; current = dirname(current)) {
      const mode = fs.lstatSync(current).mode;
      if ((mode & 0o022) && !(mode & 0o1000)) return false;
      if (current === dirname(current)) return true;
    }
  };
  for (let candidate = dirname(fs.realpathSync(repository)); ; candidate = dirname(candidate)) {
    try { fs.accessSync(candidate, fs.constants.W_OK | fs.constants.X_OK); if (accepted(candidate)) return candidate; } catch { /* Not writable here. */ }
    if (candidate === dirname(candidate)) throw new Error("No writable repository ancestor satisfies the controller's private-path rule.");
  }
}

/** The filesystem type of the mount holding `path`, from /proc/self/mountinfo (Linux); "unknown" elsewhere. */
function filesystemOf(path: string): string {
  try {
    let best = { point: "", type: "unknown" };
    for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
      const [left, right] = line.split(" - ");
      const point = left?.split(" ")[4], type = right?.split(" ")[0];
      if (point && type && (path === point || path.startsWith(point.endsWith("/") ? point : `${point}/`)) && point.length >= best.point.length) best = { point, type };
    }
    return best.type;
  } catch { return "unknown"; }
}

async function child(size: { name: string; projects: number }, directory: string): Promise<void> {
  // Count what the fence actually publishes: each rename into the witness by the state it carries, and every fsync.
  const witnessName = "/state.sqlite3.security/witness.json";
  const counts = { publications: new Map<string, number>(), fsyncs: 0 };
  let failConfirmation = false;
  const rename = fs.renameSync, fsync = fs.fsyncSync, read = fs.readFileSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith(witnessName)) {
      const state = (JSON.parse(read(from, "utf8") as string) as { payload: { state: string } }).payload.state;
      if (failConfirmation && state === "confirmed") { failConfirmation = false; throw Object.assign(new Error("Cost fixture: confirmation lost."), { code: "EIO" }); }
      counts.publications.set(state, (counts.publications.get(state) ?? 0) + 1);
    }
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.fsyncSync = ((fd: number) => { counts.fsyncs++; return fsync(fd); }) as typeof fs.fsyncSync;
  syncBuiltinESMExports();
  const { acquireControllerLock } = await import("../src/server/controller-lock");
  const { SqliteStateStore } = await import("../src/server/infrastructure/sqlite");
  const databasePath = join(directory, "data", "state.sqlite3"), lockPath = join(directory, "state", "controller.lock");
  fs.mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 }); fs.mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const open = () => { const lock = acquireControllerLock(lockPath); try { return { lock, store: SqliteStateStore.open(databasePath, lock) }; } catch (error) { lock.release(); throw error; } };
  const close = ({ lock, store }: { lock: { release(): void }; store: { close(): void } }) => { try { store.close(); } finally { lock.release(); } };
  const raw = (store: object) => (store as unknown as { database: import("better-sqlite3").Database }).database;
  const witness = () => (JSON.parse(read(join(directory, "data", "state.sqlite3.security", "witness.json"), "utf8") as string) as { payload: { state: string; epoch?: string; nextEpoch?: string } }).payload;
  const snapshot = () => ({ publications: new Map(counts.publications), fsyncs: counts.fsyncs, cpu: process.cpuUsage() });
  const phase = (samples: number[], before: ReturnType<typeof snapshot>, operations: number): Phase => {
    const cpu = process.cpuUsage(before.cpu), publications: Record<string, number> = {};
    for (const [state, value] of counts.publications) { const delta = value - (before.publications.get(state) ?? 0); if (delta) publications[state] = delta / operations; }
    return { elapsed: distribution(samples), cpuMsPerOperation: Math.round((cpu.user + cpu.system) / 10 / operations) / 100,
      publicationsPerOperation: publications, fsyncsPerOperation: Math.round((counts.fsyncs - before.fsyncs) / operations * 100) / 100 };
  };

  // Seed: a fresh store, then `projects` synthetic registrations in one fenced outer transaction.
  let handle = open();
  const connection = raw(handle.store);
  assert.equal(connection.pragma("synchronous", { simple: true }), 2, "the ordinary opening enforces synchronous=FULL");
  assert.equal(connection.pragma("journal_mode", { simple: true }), "wal");
  const sqliteVersion = (connection.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
  const seededAt = performance.now();
  connection.transaction(() => {
    for (let index = 0; index < size.projects; index++) {
      handle.store.addProject({ name: `Synthetic ${index}`, repositoryPath: join(directory, `repo-${index}`), port: 1024 + index, executable: "node", args: ["server.mjs"] });
    }
  })();
  const seedMs = Math.round(performance.now() - seededAt);
  const rows = (connection.prepare("SELECT (SELECT count(*) FROM projects) AS projects, (SELECT count(*) FROM controller_audit_events) AS audit").get() as { projects: number; audit: number });
  assert.equal(rows.projects, size.projects);
  assert.equal(witness().state, "confirmed");

  // Fenced writes: a project registration and an authentication policy save, each its own outer transaction.
  const writes: Record<string, Phase> = {};
  for (const operation of ["project registration", "authentication policy save"] as const) {
    const samples: number[] = [];
    let before = snapshot();
    for (let index = 0; index < SAMPLES.warmup + SAMPLES.writes; index++) {
      if (index === SAMPLES.warmup) { samples.length = 0; before = snapshot(); }
      const started = performance.now();
      if (operation === "project registration") handle.store.addProject({ name: `Measured ${index}`, repositoryPath: join(directory, `measured-${index}`), port: 20_000 + index, executable: "node", args: ["server.mjs"] });
      else handle.store.saveAuthenticationPolicy({ mode: "token", token: null, generation: index + 1 }, "cost.profile", "isolated");
      samples.push(performance.now() - started);
    }
    writes[operation] = phase(samples, before, SAMPLES.writes);
    // Every fenced outer transaction publishes exactly three durable witnesses: announced, prepared, confirmed.
    assert.deepEqual(writes[operation]!.publicationsPerOperation, { announced: 1, prepared: 1, confirmed: 1 });
    assert.equal(witness().state, "confirmed");
  }
  // A read-only operation publishes nothing.
  const readBefore = snapshot(), readSamples: number[] = [];
  for (let index = 0; index < SAMPLES.writes; index++) { const started = performance.now(); handle.store.listProjects(); readSamples.push(performance.now() - started); }
  const read_ = phase(readSamples, readBefore, SAMPLES.writes);
  assert.deepEqual(read_.publicationsPerOperation, {}, "a read publishes nothing");
  close(handle);

  // Ordinary start of an existing, confirmed database (lock, ownership, validation, admission), then close.
  const startSamples: number[] = [];
  const before = snapshot();
  for (let index = 0; index < SAMPLES.starts; index++) {
    const started = performance.now();
    handle = open();
    startSamples.push(performance.now() - started);
    close(handle);
  }
  const start = phase(startSamples, before, SAMPLES.starts);
  assert.deepEqual(start.publicationsPerOperation, {}, "an ordinary start of a confirmed database publishes nothing");

  // Ordinary start that recovers a committed prepared E1: the write's confirmation fails (latched owner),
  // the store is closed, and the next ordinary opening confirms E1. Only the opening is timed.
  const recoverySamples: number[] = [], recoveryPublications: Array<Record<string, number>> = [];
  let recoveryCpu = 0, recoveryFsyncs = 0;
  for (let index = 0; index < SAMPLES.recoveringStarts; index++) {
    handle = open();
    failConfirmation = true;
    assert.throws(() => handle.store.saveAuthenticationPolicy({ mode: "token", token: null, generation: 10_000 + index }, "cost.profile", "isolated"),
      (error: { code?: string }) => error.code === "security_fence_pending");
    assert.equal(failConfirmation, false, "the confirmation publication was attempted and failed");
    try { handle.store.close(); } catch { /* A latched owner may refuse its orderly close; ownership ends with the lock. */ }
    handle.lock.release();
    const prepared = witness();
    assert.equal(prepared.state, "prepared");
    const mark = snapshot(), started = performance.now();
    handle = open();
    recoverySamples.push(performance.now() - started);
    const cpu = process.cpuUsage(mark.cpu);
    recoveryCpu += (cpu.user + cpu.system) / 1000; recoveryFsyncs += counts.fsyncs - mark.fsyncs;
    const published: Record<string, number> = {};
    for (const [state, value] of counts.publications) { const delta = value - (mark.publications.get(state) ?? 0); if (delta) published[state] = delta; }
    recoveryPublications.push(published);
    assert.deepEqual(published, { confirmed: 1 }, "the recovering opening publishes exactly one confirmation");
    assert.deepEqual({ state: witness().state, epoch: witness().epoch }, { state: "confirmed", epoch: prepared.nextEpoch });
    close(handle);
  }
  const recoveringStart: Phase = { elapsed: distribution(recoverySamples), cpuMsPerOperation: Math.round(recoveryCpu / SAMPLES.recoveringStarts * 100) / 100,
    publicationsPerOperation: { confirmed: 1 }, fsyncsPerOperation: Math.round(recoveryFsyncs / SAMPLES.recoveringStarts * 100) / 100 };

  const usage = process.resourceUsage();
  process.stdout.write(`${JSON.stringify({ size: size.name, projects: rows.projects, auditRows: rows.audit, databaseBytes: fs.statSync(databasePath).size,
    seedMs, sqliteVersion, synchronous: "FULL", journalMode: "wal", writes, read: read_, start, recoveringStart,
    process: { peakRssBytes: usage.maxRSS * 1024, userCpuMs: Math.round(usage.userCPUTime / 1000), systemCpuMs: Math.round(usage.systemCPUTime / 1000) } })}\n`);
}

async function parent(): Promise<void> {
  const parentDirectory = costParent();
  const leftovers = () => fs.readdirSync(parentDirectory).filter(name => name.startsWith(PREFIX));
  const preexisting = new Set(leftovers());
  const results: Array<Record<string, unknown>> = [];
  const filesystem = filesystemOf(parentDirectory);
  for (const size of SIZES) {
    const directory = fs.mkdtempSync(join(parentDirectory, PREFIX));
    fs.chmodSync(directory, 0o700);
    try {
      const output = await new Promise<string>((accept, reject) => {
        const process_ = spawn(process.execPath, ["--import", "tsx", self, "--child", JSON.stringify({ size, directory })], { cwd: repository, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "", stderr = "";
        process_.stdout.on("data", chunk => { if (stdout.length < 1 << 20) stdout += chunk; });
        process_.stderr.on("data", chunk => { if (stderr.length < 1 << 16) stderr += chunk; });
        const timer = setTimeout(() => process_.kill("SIGKILL"), CHILD_DEADLINE_MS);
        process_.once("error", reject);
        process_.once("close", (code, signal) => {
          clearTimeout(timer);
          if (code === 0) accept(stdout); else reject(new Error(`Cost child ${size.name} failed (${code ?? signal}): ${stderr.slice(-4000)}`));
        });
      });
      results.push(JSON.parse(output.trim().split("\n").at(-1)!) as Record<string, unknown>);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
  const remaining = leftovers().filter(name => !preexisting.has(name));
  assert.deepEqual(remaining, [], "every private cost directory of this run is removed");
  const driver = createRequire(join(repository, "package.json"))("better-sqlite3/package.json") as { version: string };
  // One bounded line per record: the environment, then each size's metadata and each of its phases.
  console.log("SECURITY_FENCE_COST " + JSON.stringify({ nodeVersion: process.version, betterSqlite3: driver.version, platform: `${process.platform}-${process.arch}`,
    directory: { choice: "nearest repository ancestor accepted by the private-path rule (not the OS temporary directory)", levelsAboveRepository: relative(parentDirectory, repository).split(sep).length }, filesystem, durability: "synchronous=FULL, WAL (the ordinary opening's setting)",
    samples: SAMPLES, thresholds: "none asserted", cleanIsolation: { directoriesRemoved: true, oneChildPerSize: true }, sizes: results.map(result => result.size) }));
  for (const { writes, read, start, recoveringStart, ...meta } of results) {
    console.log(`SECURITY_FENCE_COST_SIZE ${JSON.stringify(meta)}`);
    const phases = { ...(writes as Record<string, unknown>), read, start, "recovering start": recoveringStart };
    for (const [phase, value] of Object.entries(phases)) console.log(`SECURITY_FENCE_COST_PHASE ${JSON.stringify({ size: meta.size, phase, ...(value as object) })}`);
  }
}

const index = process.argv.indexOf("--child");
if (index >= 0) {
  const { size, directory } = JSON.parse(process.argv[index + 1]!) as { size: { name: string; projects: number }; directory: string };
  await child(size, directory);
} else await parent();
