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
 * S1-4 adds the idempotency profile: the real `operation_idempotency` writes
 * of the controller's owned store (`SqliteStateStore.operationIdempotency()`,
 * schema step 55), each in its admitted phase, at bounded numbers of unexpired
 * rows from small to near the store's 10 000-record capacity, one fresh
 * database per level, with room left for the measured keys within the total
 * and per-principal quotas. Reservation, start and completion are measured
 * separately; each is its own owned outer transaction and must publish exactly
 * one announced, prepared and confirmed witness and advance the checkpoint, and
 * the retained read (the record a replay answers from) must publish nothing,
 * fsync nothing and leave the checkpoint as it was. The operations runner is
 * not imported (decision U keeps its importers closed); the store port is the
 * runner's SQLite side, so this measures the durable cost the runner pays.
 *
 * Bounded: fixed sizes, fixed sample counts, one child at a time with a
 * deadline. It reports a distribution; it asserts no latency threshold (the
 * historical 5 ms window is not a current result). The historical NORMAL/FULL
 * comparison stays in sqlite-write-cost.ts.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";
import { addRegistration } from "../tests/support/stored-state";

const SIZES = [{ name: "small", projects: 10 }, { name: "medium", projects: 1_000 }, { name: "large", projects: 10_000 }] as const;
const SAMPLES = { starts: 15, recoveringStarts: 5, writes: 60, warmup: 5 } as const;
/**
 * Unexpired retained records before the idempotency samples (S1-4). The measured principal holds
 * at most IDEMPOTENCY_OWN_ROWS of them and the rest belong to other principals of at most 1 000 each,
 * so the measured keys (warm-up included) still fit the per-principal (1 000) and total (10 000) quotas.
 */
const IDEMPOTENCY_LEVELS = [{ name: "small", rows: 10 }, { name: "medium", rows: 1_000 }, { name: "large", rows: 5_000 }, { name: "near capacity", rows: 9_900 }] as const;
const IDEMPOTENCY_OWN_ROWS = 900;
const IDEMPOTENCY_PHASES = ["reserve", "start", "completion", "retained read"] as const;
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

/**
 * Counts what the fence actually publishes: each rename into the witness by the state it carries, and every
 * fsync. `failConfirmation` makes the next confirmed publication fail once (the recovering-start fixture).
 * Installed before the store modules load, in the measuring child only.
 */
function instrument() {
  const witnessName = "/state.sqlite3.security/witness.json";
  const counts = { publications: new Map<string, number>(), fsyncs: 0 }, fault = { failConfirmation: false };
  const rename = fs.renameSync, fsync = fs.fsyncSync, read = fs.readFileSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith(witnessName)) {
      const state = (JSON.parse(read(from, "utf8") as string) as { payload: { state: string } }).payload.state;
      if (fault.failConfirmation && state === "confirmed") { fault.failConfirmation = false; throw Object.assign(new Error("Cost fixture: confirmation lost."), { code: "EIO" }); }
      counts.publications.set(state, (counts.publications.get(state) ?? 0) + 1);
    }
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.fsyncSync = ((fd: number) => { counts.fsyncs++; return fsync(fd); }) as typeof fs.fsyncSync;
  syncBuiltinESMExports();
  /** The witness publications by state since `before`. */
  const publishedSince = (before: Map<string, number>) => {
    const published: Record<string, number> = {};
    for (const [state, value] of counts.publications) { const delta = value - (before.get(state) ?? 0); if (delta) published[state] = delta; }
    return published;
  };
  return { counts, fault, read, publishedSince };
}

/** A private installation of one child: the controller lock and the ordinary opening, as a controller start does it. */
async function installationIn(directory: string, read: typeof fs.readFileSync) {
  const { acquireControllerLock } = await import("../src/server/controller-lock");
  const { SqliteStateStore } = await import("../src/server/infrastructure/sqlite");
  const databasePath = join(directory, "data", "state.sqlite3"), lockPath = join(directory, "state", "controller.lock");
  fs.mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 }); fs.mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const open = () => { const lock = acquireControllerLock(lockPath); try { return { lock, store: SqliteStateStore.open(databasePath, lock) }; } catch (error) { lock.release(); throw error; } };
  const close = ({ lock, store }: { lock: { release(): void }; store: { close(): void } }) => { try { store.close(); } finally { lock.release(); } };
  const raw = (store: object) => (store as unknown as { database: import("better-sqlite3").Database }).database;
  const witness = () => (JSON.parse(read(join(directory, "data", "state.sqlite3.security", "witness.json"), "utf8") as string) as { payload: { state: string; epoch?: string; nextEpoch?: string } }).payload;
  return { databasePath, open, close, raw, witness };
}

async function child(size: { name: string; projects: number }, directory: string): Promise<void> {
  const { counts, fault, read } = instrument();
  const { databasePath, open, close, raw, witness } = await installationIn(directory, read);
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
      addRegistration(handle.store, { name: `Synthetic ${index}`, repositoryPath: join(directory, `repo-${index}`), port: 1024 + index, executable: "node", args: ["server.mjs"] });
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
      if (operation === "project registration") addRegistration(handle.store, { name: `Measured ${index}`, repositoryPath: join(directory, `measured-${index}`), port: 20_000 + index, executable: "node", args: ["server.mjs"] });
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
    fault.failConfirmation = true;
    assert.throws(() => handle.store.saveAuthenticationPolicy({ mode: "token", token: null, generation: 10_000 + index }, "cost.profile", "isolated"),
      (error: { code?: string }) => error.code === "security_fence_pending");
    assert.equal(fault.failConfirmation, false, "the confirmation publication was attempted and failed");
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

/**
 * S1-4: the controller's owned idempotency store at one level of unexpired retained records. The seed writes
 * `level.rows` completed records through the same port (reserve, start, complete), all inside one owned outer
 * transaction; then each measured key is reserved, started, completed and read back, each write in its own
 * admitted phase and its own owned outer transaction, exactly as the runner drives the store.
 */
async function idempotencyChild(level: { name: string; rows: number }, directory: string): Promise<void> {
  const { counts, read, publishedSince } = instrument();
  const { databasePath, open, close, raw, witness } = await installationIn(directory, read);
  const { OPERATION_IDEMPOTENCY_LIMITS: LIMITS } = await import("../src/server/infrastructure/sqlite/operation-idempotency-queries");
  const measured = SAMPLES.warmup + SAMPLES.writes, own = Math.min(level.rows, IDEMPOTENCY_OWN_ROWS);
  assert(level.rows + measured <= LIMITS.total, "the level leaves room for every measured key within the total quota");
  assert(own + measured <= LIMITS.perPrincipal, "the measured principal keeps room for every measured key");
  const handle = open();
  try {
    const connection = raw(handle.store), port = handle.store.operationIdempotency(), admission = handle.store.admission;
    assert.equal(connection.pragma("synchronous", { simple: true }), 2, "the ordinary opening enforces synchronous=FULL");
    assert.equal(connection.pragma("journal_mode", { simple: true }), "wal");
    const sqliteVersion = (connection.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
    const epoch = () => connection.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get() as string;
    // Synthetic values within the table's grammars; one fingerprint-key generation, as one controller lifetime has.
    const keyId = randomBytes(16).toString("hex"), operationId = "cost.profile_write", now = Date.now();
    const recordOf = (principal: string, index: number) => {
      const idempotencyKey = `cost-${index}`;
      return { key: { operationId, principal, idempotencyKey }, attempt: `attempt-${index}`, keyId,
        fingerprint: `hmac-sha256:v1:${createHash("sha256").update(`${principal}/${idempotencyKey}`).digest("hex")}`,
        resourcesJson: JSON.stringify({ projectId: `project-${index % 50}` }), resultJson: JSON.stringify({ value: index }) };
    };
    type Synthetic = ReturnType<typeof recordOf>;
    const reserve = (record: Synthetic) => port.reserve({ key: record.key, attempt: record.attempt, keyId, fingerprint: record.fingerprint, resourcesJson: record.resourcesJson, now });
    // A live attempt keeps the full per-record charge; the completion replaces it with the record's actual size.
    const start = (record: Synthetic) => port.advance({ key: record.key, attempt: record.attempt, state: "started", resourcesJson: record.resourcesJson,
      resultJson: null, transitionsJson: null, chargedBytes: LIMITS.recordBytes, now });
    const complete = (record: Synthetic) => port.advance({ key: record.key, attempt: record.attempt, state: "completed", resourcesJson: record.resourcesJson,
      resultJson: record.resultJson, transitionsJson: null, chargedBytes: Buffer.byteLength(record.resourcesJson) + Buffer.byteLength(record.resultJson), now });

    // Seed: the measured principal's own records, then other principals of at most `perPrincipal` records each.
    const owners: string[] = [];
    for (let index = 0; index < level.rows; index++) owners.push(index < own ? "cost:measured" : `cost:seed-${Math.floor((index - own) / LIMITS.perPrincipal)}`);
    const seedBefore = new Map(counts.publications), seededAt = performance.now();
    await admission.run(() => connection.transaction(() => {
      owners.forEach((principal, index) => {
        const record = recordOf(principal, index);
        assert.equal(reserve(record), "reserved"); assert.equal(start(record), true); assert.equal(complete(record), true);
      });
    })());
    const seedMs = Math.round(performance.now() - seededAt), seedPublications = publishedSince(seedBefore);
    assert.deepEqual(seedPublications, { announced: 1, prepared: 1, confirmed: 1 }, "the seed is one owned outer transaction");
    const unexpired = () => (connection.prepare("SELECT count(*) AS n FROM operation_idempotency WHERE expires_at>?").get(now) as { n: number }).n;
    assert.equal(unexpired(), level.rows);
    assert.equal(witness().state, "confirmed");

    const accumulated = Object.fromEntries(IDEMPOTENCY_PHASES.map(phase => [phase, { samples: [] as number[], cpuMicros: 0, fsyncs: 0, publications: {} as Record<string, number> }]));
    /** One store call in its own admitted phase; only the call is timed. Each changing write is one triple and a new epoch; the read is neither. */
    const measure = async <T>(phase: typeof IDEMPOTENCY_PHASES[number], kept: boolean, action: () => T): Promise<T> => {
      const before = { publications: new Map(counts.publications), fsyncs: counts.fsyncs, epoch: epoch() };
      let elapsed = 0, cpu = { user: 0, system: 0 }, active = 0;
      const value = await admission.run(() => {
        active = handle.store.admissionSnapshot().coreActive;
        const cpuBefore = process.cpuUsage(), started = performance.now();
        const result = action();
        elapsed = performance.now() - started; cpu = process.cpuUsage(cpuBefore);
        return result;
      });
      const published = publishedSince(before.publications), fsyncs = counts.fsyncs - before.fsyncs;
      assert.equal(active, 1, "the store call runs inside one admitted phase");
      if (phase === "retained read") {
        assert.deepEqual(published, {}, "a retained read publishes nothing"); assert.equal(fsyncs, 0, "a retained read fsyncs nothing");
        assert.equal(epoch(), before.epoch, "a retained read leaves the checkpoint");
      } else {
        assert.deepEqual(published, { announced: 1, prepared: 1, confirmed: 1 }, `one ${phase} is one owned outer transaction`);
        const after = epoch(); assert.notEqual(after, before.epoch, `a ${phase} advances the checkpoint`);
        assert.deepEqual({ state: witness().state, epoch: witness().epoch }, { state: "confirmed", epoch: after });
      }
      if (kept) {
        const entry = accumulated[phase]!;
        entry.samples.push(elapsed); entry.cpuMicros += cpu.user + cpu.system; entry.fsyncs += fsyncs;
        for (const [state, count] of Object.entries(published)) entry.publications[state] = (entry.publications[state] ?? 0) + count;
      }
      return value;
    };
    for (let index = 0; index < measured; index++) {
      const record = recordOf("cost:measured", level.rows + index), kept = index >= SAMPLES.warmup;
      assert.equal(await measure("reserve", kept, () => reserve(record)), "reserved");
      assert.equal(await measure("start", kept, () => start(record)), true);
      assert.equal(await measure("completion", kept, () => complete(record)), true);
      const retained = await measure("retained read", kept, () => port.read(record.key, now));
      assert.deepEqual(retained.kind === "row" ? { state: retained.row.state, result: retained.row.resultJson } : retained, { state: "completed", result: record.resultJson });
    }
    assert.equal(unexpired(), level.rows + measured);
    const phases: Record<string, Phase> = {};
    for (const [phase, entry] of Object.entries(accumulated)) {
      const n = entry.samples.length, per: Record<string, number> = {};
      for (const [state, count] of Object.entries(entry.publications)) per[state] = count / n;
      phases[phase] = { elapsed: distribution(entry.samples), cpuMsPerOperation: Math.round(entry.cpuMicros / 10 / n) / 100,
        publicationsPerOperation: per, fsyncsPerOperation: Math.round(entry.fsyncs / n * 100) / 100 };
    }
    const usage = process.resourceUsage();
    process.stdout.write(`${JSON.stringify({ level: level.name, seededRows: level.rows, unexpiredRowsAfter: level.rows + measured, measuredPrincipalRows: own + measured,
      principals: new Set(owners).add("cost:measured").size, databaseBytes: fs.statSync(databasePath).size, seedMs, seedPublications, sqliteVersion,
      synchronous: "FULL", journalMode: "wal", phases,
      process: { peakRssBytes: usage.maxRSS * 1024, userCpuMs: Math.round(usage.userCPUTime / 1000), systemCpuMs: Math.round(usage.systemCPUTime / 1000) } })}\n`);
  } finally { close(handle); }
}

/** One measuring child with a deadline; its last stdout line is its JSON result. */
async function measureIn(label: string, args: string[]): Promise<Record<string, unknown>> {
  const output = await new Promise<string>((accept, reject) => {
    const process_ = spawn(process.execPath, ["--import", "tsx", self, ...args], { cwd: repository, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    process_.stdout.on("data", chunk => { if (stdout.length < 1 << 20) stdout += chunk; });
    process_.stderr.on("data", chunk => { if (stderr.length < 1 << 16) stderr += chunk; });
    const timer = setTimeout(() => process_.kill("SIGKILL"), CHILD_DEADLINE_MS);
    process_.once("error", reject);
    process_.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) accept(stdout); else reject(new Error(`Cost child ${label} failed (${code ?? signal}): ${stderr.slice(-4000)}`));
    });
  });
  return JSON.parse(output.trim().split("\n").at(-1)!) as Record<string, unknown>;
}

async function parent(): Promise<void> {
  const parentDirectory = costParent();
  const leftovers = () => fs.readdirSync(parentDirectory).filter(name => name.startsWith(PREFIX));
  const preexisting = new Set(leftovers());
  const results: Array<Record<string, unknown>> = [];
  const filesystem = filesystemOf(parentDirectory);
  const isolated = async (label: string, args: (directory: string) => string[]) => {
    const directory = fs.mkdtempSync(join(parentDirectory, PREFIX));
    fs.chmodSync(directory, 0o700);
    try { return await measureIn(label, args(directory)); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  };
  for (const size of SIZES) results.push(await isolated(size.name, directory => ["--child", JSON.stringify({ size, directory })]));
  const idempotency: Array<Record<string, unknown>> = [];
  for (const level of IDEMPOTENCY_LEVELS) {
    idempotency.push(await isolated(`idempotency ${level.name}`, directory => ["--idempotency-child", JSON.stringify({ level, directory })]));
  }
  const remaining = leftovers().filter(name => !preexisting.has(name));
  assert.deepEqual(remaining, [], "every private cost directory of this run is removed");
  const driver = createRequire(join(repository, "package.json"))("better-sqlite3/package.json") as { version: string };
  // One bounded line per record: the environment, then each size's metadata and each of its phases.
  console.log("SECURITY_FENCE_COST " + JSON.stringify({ nodeVersion: process.version, betterSqlite3: driver.version, platform: `${process.platform}-${process.arch}`,
    directory: { choice: "nearest repository ancestor accepted by the private-path rule (not the OS temporary directory)", levelsAboveRepository: relative(parentDirectory, repository).split(sep).length }, filesystem, durability: "synchronous=FULL, WAL (the ordinary opening's setting)",
    samples: SAMPLES, thresholds: "none asserted", cleanIsolation: { directoriesRemoved: true, oneChildPerSize: true }, sizes: results.map(result => result.size),
    idempotency: { levels: IDEMPOTENCY_LEVELS, measuredPrincipalSeedRows: IDEMPOTENCY_OWN_ROWS, phases: IDEMPOTENCY_PHASES,
      timing: "the owned store's call inside its own admitted phase; each write its own owned outer transaction", rows: "unexpired retained records" } }));
  for (const { writes, read, start, recoveringStart, ...meta } of results) {
    console.log(`SECURITY_FENCE_COST_SIZE ${JSON.stringify(meta)}`);
    const phases = { ...(writes as Record<string, unknown>), read, start, "recovering start": recoveringStart };
    for (const [phase, value] of Object.entries(phases)) console.log(`SECURITY_FENCE_COST_PHASE ${JSON.stringify({ size: meta.size, phase, ...(value as object) })}`);
  }
  for (const { phases, ...meta } of idempotency) {
    console.log(`SECURITY_FENCE_COST_IDEMPOTENCY_LEVEL ${JSON.stringify(meta)}`);
    for (const [phase, value] of Object.entries(phases as Record<string, unknown>)) {
      console.log(`SECURITY_FENCE_COST_IDEMPOTENCY_PHASE ${JSON.stringify({ level: meta.level, seededRows: meta.seededRows, phase, ...(value as object) })}`);
    }
  }
}

const index = process.argv.indexOf("--child"), idempotencyIndex = process.argv.indexOf("--idempotency-child");
if (index >= 0) {
  const { size, directory } = JSON.parse(process.argv[index + 1]!) as { size: { name: string; projects: number }; directory: string };
  await child(size, directory);
} else if (idempotencyIndex >= 0) {
  const { level, directory } = JSON.parse(process.argv[idempotencyIndex + 1]!) as { level: { name: string; rows: number }; directory: string };
  await idempotencyChild(level, directory);
} else await parent();
