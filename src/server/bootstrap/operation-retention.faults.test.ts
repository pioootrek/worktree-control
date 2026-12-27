// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths, type AppPaths } from "@/server/paths";
import { acquireControllerLock } from "@/server/controller-lock";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { initializeOperationRetention } from "./operation-retention";
import { maintainSecurityFence } from "./security-maintenance";
import { applyUpgrade, inspectUpgrade } from "./upgrade-maintenance";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { EffectScope, MutationOperation } from "@/server/modules/operations/operation";
import { createWorld } from "@/server/modules/operations/operations-fixture";
import { onProject } from "@/server/modules/operations/requirements";
import { OperationRunner, type MutationReleaseOptions, type RunResult } from "@/server/modules/operations/runner";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { key, projectA } from "@/server/modules/operations/runner-fixture";

/**
 * D1b decision 7 and amendment A4: fault injection through the real,
 * file-backed and fenced store facade. Each case writes through the real
 * adapter on a disposable owner and injects at one transition:
 *
 * - `before`: the write's statement is refused by SQLite before it changes
 *   anything (a BEFORE trigger); the fence stays healthy;
 * - `inner`: the security fence's image stamp fails after an inner statement,
 *   while the write's transaction can still roll back; the fence latches;
 * - `after`: the stamp fails after the write's own transaction committed (a
 *   landed write whose acknowledgement throws); the fence latches.
 *
 * Then the owner is closed and the database reopened as the next controller
 * start does (the controller lock, `SqliteStateStore.open`, then the repair),
 * and the first caller's answer, the durable record and the retry's answer
 * are compared with decision Z.
 *
 * From step 55 (S1-4) the idempotency table is fenced, so every write here is
 * an owned outer transaction with its own E1 (`recovery` of each row):
 * - `none`: nothing was announced, or the live owner proved the rollback and
 *   confirmed E0; the next start opens normally;
 * - `automatic`: the latched write committed after its prepared witness; the
 *   locked start confirms the exact prepared E1, and the repair decides;
 * - `explicit`: the latched write rolled back but the latch left its
 *   announcement unconfirmed (E0 with an announced E1): the start refuses
 *   (`unprepared`) and only `auth fence resume` and the upgrade recover, whose
 *   invalidation turns every surviving record into `unknown`.
 */
const injection = vi.hoisted(() => ({ path: "", armed: null as null | "inner" | "after", inTransaction: (): boolean => false, fired: 0 }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: unknown, ...rest: unknown[]) => {
    if (injection.armed && path === injection.path && (injection.armed === "inner") === injection.inTransaction()) {
      injection.armed = null; injection.fired++;
      throw Object.assign(new Error("EIO: injected image stamp failure"), { code: "EIO" });
    }
    return (actual.lstatSync as (...values: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  injection.armed = null; injection.path = ""; injection.fired = 0; injection.inTransaction = () => false;
  for (const close of closers.splice(0).reverse()) { try { close(); } catch { /* a latched owner may refuse */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function installation(): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "idempotency-faults-"));
  roots.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}
type Point = "reserved" | "started" | "completed" | "unknown" | "release";
type Mode = "before" | "inner" | "after";

/** The controller's ordinary start: its lock, then the store opened under it (which may confirm a prepared E1). */
function controllerStart(paths: AppPaths) {
  const lock = acquireControllerLock(paths.controllerLockPath);
  let store: SqliteStateStore;
  try { store = SqliteStateStore.open(paths.databasePath, lock); } catch (error) { lock.release(); throw error; }
  let open = true;
  const close = () => { if (!open) return; open = false; try { store.close(); } finally { lock.release(); } };
  closers.push(close);
  return { store, close };
}
/** The start's refusal as its public code and bounded diagnostic, or "opened". */
function startRefusal(paths: AppPaths): unknown {
  try { controllerStart(paths).close(); return "opened"; }
  catch (error) { return { code: (error as { code?: unknown }).code, diagnostic: (error as { diagnostic?: unknown }).diagnostic }; }
}
/** `auth fence resume`, then the upgrade the quarantine makes necessary, as the operator runs them. */
async function explicitRecovery(paths: AppPaths) {
  const status = maintainSecurityFence(paths, { action: "inspect" });
  maintainSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" });
  const inspection = inspectUpgrade(paths);
  await applyUpgrade(paths, { expect: inspection.planHash! }, { directory: join(paths.dataDirectory, "..", "maintenance"), applicationVersion: "test" });
}

/** Opens the owner as the controller does and installs the one-shot injection for `point`. */
async function owner(paths: AppPaths, world: ReturnType<typeof createWorld>, inject?: { point: Point; mode: Mode }) {
  const { store, close } = controllerStart(paths);
  const retention = await initializeOperationRetention({ store, now: () => world.clock.now, logs: { controller: () => undefined } });
  if (!retention) throw new Error("retention unavailable");
  const database = ownedFixtureDatabase(store);
  if (inject) {
    let pending = true;
    const target = (transition: string) => pending && transition === inject.point;
    database.function("test_fail", (transition: unknown) => { if (inject.mode !== "before" || !target(String(transition))) return 0; pending = false; return 1; });
    database.function("test_arm", (transition: unknown) => {
      if (inject.mode === "before" || !target(String(transition))) return 0;
      pending = false; injection.armed = inject.mode; return 0;
    });
    injection.path = store.canonicalDatabasePath;
    injection.inTransaction = () => database.inTransaction;
    database.exec(`
      CREATE TEMP TRIGGER fault_insert_before BEFORE INSERT ON main.operation_idempotency WHEN test_fail(NEW.state) BEGIN SELECT RAISE(ABORT,'injected'); END;
      CREATE TEMP TRIGGER fault_update_before BEFORE UPDATE ON main.operation_idempotency WHEN test_fail(NEW.state) BEGIN SELECT RAISE(ABORT,'injected'); END;
      CREATE TEMP TRIGGER fault_delete_before BEFORE DELETE ON main.operation_idempotency WHEN test_fail('release') BEGIN SELECT RAISE(ABORT,'injected'); END;
      CREATE TEMP TRIGGER fault_insert_after AFTER INSERT ON main.operation_idempotency BEGIN SELECT test_arm(NEW.state); END;
      CREATE TEMP TRIGGER fault_update_after AFTER UPDATE ON main.operation_idempotency BEGIN SELECT test_arm(NEW.state); END;
      CREATE TEMP TRIGGER fault_delete_after AFTER DELETE ON main.operation_idempotency BEGIN SELECT test_arm('release'); END;`);
  }
  const runner = new OperationRunner({ ...world.runtime({ idempotency: retention.idempotency, fingerprintKey: retention.fingerprintKey }), admission: store.admission });
  const record = () => {
    // Read on the raw file after the owner closed, so a latched fence cannot hide the durable row.
    return () => (database.prepare("SELECT state FROM operation_idempotency").get() as { state: string } | undefined)?.state ?? "none";
  };
  return { store, runner, database, record: record(), close };
}

interface Counters { effects: number }
/** `entry` admitted effect; `throws` past the commit point (unknown outcome); `declared` refuses before its commit point. */
function operation(kind: "entry" | "throws" | "declared", counters: Counters): MutationOperation<Record<string, never>, { value: number }, { value: number }> {
  return {
    id: "fixture.fault_write", kind: "mutation",
    requirement: { require: onProject("runtime:control", "registration") },
    parse: () => ({}), resources: () => ({ registration: { kind: "registration", id: "reg-1" } }),
    effect: kind === "declared"
      ? { mode: "admitted", commitPoint: "declared", run: (_input, _scope: EffectScope) => { counters.effects++; throw new Error("refused before commit /secret"); } }
      : { mode: "admitted", run: () => { counters.effects++; if (kind === "throws") throw new Error("effect failed /secret"); return { value: 1 }; } },
    retain: true, publicKeys: ["value"], project: result => ({ value: result.value }),
  };
}

const summary = (result: RunResult<unknown>) => result.ok ? (result.replayed ? "replay" : "fresh") : `${result.error.category}/${result.error.effect}`;

/**
 * Decision Z, row by row: [point, mode] → the first caller's effect state, the
 * durable record before the reopen, after the reopen's repair, and the retry's
 * answer after the reopen.
 */
type Recovery = "none" | "automatic" | "explicit";
const MATRIX: ReadonlyArray<{ point: Point; mode: Mode; first: string; before: string; recovery: Recovery; after: string; retry: string; effects: number; latched: boolean }> = [
  { point: "reserved", mode: "before", first: "internal/not_started", before: "none", recovery: "none", after: "none", retry: "fresh", effects: 1, latched: false },
  { point: "reserved", mode: "inner", first: "unavailable/not_started", before: "none", recovery: "explicit", after: "none", retry: "fresh", effects: 1, latched: true },
  { point: "reserved", mode: "after", first: "unavailable/not_started", before: "reserved", recovery: "automatic", after: "none", retry: "fresh", effects: 1, latched: true },
  { point: "started", mode: "before", first: "internal/not_started", before: "none", recovery: "none", after: "none", retry: "fresh", effects: 1, latched: false },
  // The quarantine's invalidation does not know that a reserved effect never began: it is unknown, never re-run.
  { point: "started", mode: "inner", first: "unavailable/not_started", before: "reserved", recovery: "explicit", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: true },
  { point: "started", mode: "after", first: "unavailable/not_started", before: "started", recovery: "automatic", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: true },
  { point: "completed", mode: "before", first: "unavailable/cleanup_unconfirmed", before: "unknown", recovery: "none", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: false },
  { point: "completed", mode: "inner", first: "unavailable/cleanup_unconfirmed", before: "started", recovery: "explicit", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: true },
  // The lost acknowledgement of a committed completion: the locked start confirms its prepared E1 and the retry replays.
  { point: "completed", mode: "after", first: "unavailable/cleanup_unconfirmed", before: "completed", recovery: "automatic", after: "completed", retry: "replay", effects: 0, latched: true },
  { point: "unknown", mode: "before", first: "outcome_unknown/unknown", before: "unknown", recovery: "none", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: false },
  { point: "unknown", mode: "inner", first: "outcome_unknown/unknown", before: "started", recovery: "explicit", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: true },
  { point: "unknown", mode: "after", first: "outcome_unknown/unknown", before: "unknown", recovery: "automatic", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: true },
  { point: "release", mode: "before", first: "internal/not_started", before: "reserved", recovery: "none", after: "none", retry: "internal/not_started", effects: 1, latched: false },
  { point: "release", mode: "inner", first: "internal/not_started", before: "reserved", recovery: "explicit", after: "unknown", retry: "outcome_unknown/unknown", effects: 0, latched: true },
  { point: "release", mode: "after", first: "internal/not_started", before: "none", recovery: "automatic", after: "none", retry: "internal/not_started", effects: 1, latched: true },
];
/** What the witness of a latched owner leaves for the next start: a refusal only when the recovery is explicit. */
const UNPREPARED = { code: "security_fence_recovery_required", diagnostic: { phase: "admission", reason: "unprepared", commit: "none" } };
/** The next controller start of a matrix row: the explicit recovery first when its witness needs one, then the owner. */
async function reopen(paths: AppPaths, world: ReturnType<typeof createWorld>, recovery: Recovery) {
  if (recovery === "explicit") {
    expect(startRefusal(paths)).toEqual(UNPREPARED);
    await explicitRecovery(paths);
  }
  return owner(paths, world);
}

describe("idempotency writes through the real facade: decision Z", () => {
  it.each(MATRIX)("$point $mode: first $first, durable $before, $recovery recovery → $after, retry $retry", async row => {
    const paths = installation();
    // The quarantine and the upgrade of an explicit recovery use the wall clock; the runtime clock follows it here.
    const world = createWorld({ now: Date.now() });
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const operator = world.operator();
    const counters: Counters = { effects: 0 };
    const kind = row.point === "unknown" ? "throws" : row.point === "release" ? "declared" : "entry";
    const first = await owner(paths, world, { point: row.point, mode: row.mode });
    const answer = await first.runner.run(operation(kind, counters), operator, {}, key("k-1"));
    expect(summary(answer)).toBe(row.first);
    expect(JSON.stringify(answer)).not.toContain("secret");
    expect(injection.fired).toBe(row.mode === "before" ? 0 : 1);
    // A latched fence refuses every later call on this owner; a healthy one still answers.
    if (row.latched) expect(() => first.store.getAuthenticationPolicy()).toThrow(/security_fence/);
    else expect(first.record()).toBe(row.before);
    const effectsBefore = counters.effects;
    expect(effectsBefore).toBe(row.point === "reserved" || row.point === "started" ? 0 : 1);
    first.close();
    // The durable record, read without an owner's fence (read-only, after the close).
    const raw = new Database(paths.databasePath, { readonly: true });
    try { expect((raw.prepare("SELECT state FROM operation_idempotency").get() as { state: string } | undefined)?.state ?? "none").toBe(row.before); } finally { raw.close(); }
    // The next controller start: the locked opening (with the explicit recovery first when the witness needs it), then the repair.
    const second = await reopen(paths, world, row.recovery);
    expect(second.record()).toBe(row.after);
    const retry = await second.runner.run(operation(kind, counters), operator, {}, key("k-1"));
    expect(summary(retry)).toBe(row.retry);
    expect(counters.effects - effectsBefore).toBe(row.effects);
  }, 30_000);
});

describe("a landed write whose acknowledgement threw, then a recovery", () => {
  it("is invalidated by the quarantine when the reopen requires one: the retry answers outcome_unknown", async () => {
    const paths = installation();
    // The quarantine and the upgrade use the wall clock; the runtime clock follows it here.
    const world = createWorld({ now: Date.now() });
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const operator = world.operator(), counters: Counters = { effects: 0 };
    const first = await owner(paths, world, { point: "completed", mode: "after" });
    expect(summary(await first.runner.run(operation("entry", counters), operator, {}, key("k-1")))).toBe("unavailable/cleanup_unconfirmed");
    first.close();
    // An outside change the fence detects at the next opening, so ordinary access needs the recovery.
    const outside = unmanagedFixtureDatabase(paths.databasePath);
    try {
      expect(outside.prepare("SELECT state FROM operation_idempotency").pluck().get()).toBe("completed");
      outside.prepare("UPDATE security_checkpoint SET epoch=lower(hex(randomblob(32)))").run();
    } finally { outside.close(); }
    expect(() => new SqliteStateStore(paths.databasePath)).toThrow(/security_fence_recovery_required/);
    const status = maintainSecurityFence(paths, { action: "inspect" });
    maintainSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" });
    const inspection = inspectUpgrade(paths);
    await applyUpgrade(paths, { expect: inspection.planHash! }, { directory: join(paths.dataDirectory, "..", "maintenance"), applicationVersion: "test" });
    const second = await owner(paths, world);
    expect(second.record()).toBe("unknown");
    expect(summary(await second.runner.run(operation("entry", counters), operator, {}, key("k-1")))).toBe("outcome_unknown/unknown");
    expect(counters.effects).toBe(1);
  }, 30_000);
});

/**
 * D2b-1: the same matrix through `mutationRelease`. Every first answer and
 * every retry is written inside an admitted phase (`writes`), never returned
 * for a later write, and is compared with all five public fields. `active` is
 * the real gate's count of admitted core participants at the moment of the
 * write (`admissionSnapshot`, which reads no SQL, so a latched fence cannot
 * hide it); a write after the runner returned observes 0 (the negative
 * control below). The durable record before the reopen and after its repair
 * is the one decision Z gives `run()`.
 */
interface Written { kind: "commit" | "refuse"; value: unknown; active: number }
async function released(owner: { runner: OperationRunner; store: SqliteStateStore }, write: MutationOperation<Record<string, never>, { value: number }, { value: number }>,
  context: ReturnType<ReturnType<typeof createWorld>["operator"]>, commit?: () => void) {
  const writes: Written[] = [];
  const active = () => owner.store.admissionSnapshot().coreActive;
  const options: MutationReleaseOptions<{ value: number }> = {
    eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER, idempotencyKey: "k-1",
    commit: value => { writes.push({ kind: "commit", value, active: active() }); commit?.(); },
    refuse: error => { writes.push({ kind: "refuse", value: error, active: active() }); },
  };
  const result = await owner.runner.mutationRelease(write, context, {}, options);
  const error = result.status === "committed" ? (writes[0]?.kind === "refuse" ? writes[0].value as { category: string; effect: string } : null)
    : result.error;
  return { status: result.status, writes, summary: error ? `${error.category}/${error.effect}` : "commit", result, options };
}
const asWritten = (summary: string) => (summary === "fresh" || summary === "replay" ? "commit" : summary);
const fields = (category: string, status: number, reason: string, retry: string, effect: string) => ({ category, status, reason, retry, effect });
/** The one write of a matrix row's first answer or retry, five fields and all. */
function matrixWrite(summary: string, retry: boolean, mode?: Mode): Written {
  const refuse = (value: object): Written => ({ kind: "refuse", value, active: 1 });
  switch (summary) {
    case "fresh": case "replay": return { kind: "commit", value: { value: 1 }, active: 1 };
    // A write the fence refused before the commit point; one that landed unconfirmed is not worth an immediate retry.
    case "unavailable/not_started": return refuse(fields("unavailable", 503, "database_unavailable", mode === "after" ? "none" : "retry", "not_started"));
    // Any other fault of the store or a declared handler's untyped throw, all before the commit point.
    case "internal/not_started": return refuse(fields("internal", 500, "unexpected_failure", "none", "not_started"));
    case "unavailable/cleanup_unconfirmed": return refuse(fields("unavailable", 503, "finalization_unconfirmed", "inspect_first", "cleanup_unconfirmed"));
    // The first caller saw its own effect fail; a retry is told about the earlier attempt.
    case "outcome_unknown/unknown": return refuse(retry ? fields("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown")
      : fields("outcome_unknown", 409, "effect_interrupted", "inspect_first", "unknown"));
    default: throw new Error(`no expected write for ${summary}`);
  }
}

describe("mutationRelease through the real facade: decision Z", () => {
  it.each(MATRIX)("$point $mode: first $first, durable $before, $recovery recovery → $after, retry $retry", async row => {
    const paths = installation();
    const world = createWorld({ now: Date.now() });
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const operator = world.operator();
    const counters: Counters = { effects: 0 };
    const kind = row.point === "unknown" ? "throws" : row.point === "release" ? "declared" : "entry";
    const first = await owner(paths, world, { point: row.point, mode: row.mode });
    const answer = await released(first, operation(kind, counters), operator);
    // Each first answer of the matrix is a refusal, written once inside the phase that established it.
    expect(answer.status).toBe("committed");
    expect(answer.writes).toEqual([matrixWrite(row.first, false, row.mode)]);
    expect(answer.summary).toBe(row.first);
    expect(JSON.stringify(answer.writes)).not.toContain("secret");
    expect(injection.fired).toBe(row.mode === "before" ? 0 : 1);
    if (row.latched) expect(() => first.store.getAuthenticationPolicy()).toThrow(/security_fence/);
    else expect(first.record()).toBe(row.before);
    const effectsBefore = counters.effects;
    expect(effectsBefore).toBe(row.point === "reserved" || row.point === "started" ? 0 : 1);
    first.close();
    const raw = new Database(paths.databasePath, { readonly: true });
    try { expect((raw.prepare("SELECT state FROM operation_idempotency").get() as { state: string } | undefined)?.state ?? "none").toBe(row.before); } finally { raw.close(); }
    const second = await reopen(paths, world, row.recovery);
    expect(second.record()).toBe(row.after);
    const retry = await released(second, operation(kind, counters), operator);
    expect(retry.status).toBe("committed");
    expect(retry.writes).toEqual([matrixWrite(row.retry, true)]);
    expect(retry.summary).toBe(asWritten(row.retry));
    expect(counters.effects - effectsBefore).toBe(row.effects);
  }, 30_000);

  it("negative control: a callback called after the runner returned observes no admitted participant", async () => {
    const paths = installation();
    const world = createWorld();
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const counters: Counters = { effects: 0 };
    const first = await owner(paths, world);
    const answer = await released(first, operation("declared", counters), world.operator());
    expect(answer.writes).toEqual([matrixWrite("internal/not_started", false)]);
    answer.options.refuse(fields("internal", 500, "unexpected_failure", "none", "not_started") as PublicOperationError);
    expect(answer.writes.map(write => write.active)).toEqual([1, 0]);
  });
});

describe("mutationRelease through the real facade: decision 4 with a reopen", () => {
  type Kind = "entry" | "throws" | "declared" | "finalize";
  const write = (kind: Kind, counters: Counters) => kind === "finalize"
    ? { ...operation("entry", counters), finalize: () => { throw new Error("audit store down /secret"); } }
    : operation(kind, counters);

  it.each<{ name: string; kind: Kind; commitThrows?: boolean; first: { status: string; kind?: "commit" | "refuse"; error?: object }; before: string; after: string; retry: string; retryError?: object; effects: number }>([
    { name: "a success", kind: "entry", first: { status: "committed", kind: "commit" }, before: "completed", after: "completed", retry: "commit", effects: 0 },
    { name: "a failed delivery of a success", kind: "entry", commitThrows: true,
      first: { status: "commit_failed", error: fields("internal", 500, "release_commit_failed", "none", "committed") }, before: "completed", after: "completed", retry: "commit", effects: 0 },
    { name: "a refusal before the commit point", kind: "declared",
      first: { status: "committed", kind: "refuse", error: fields("internal", 500, "unexpected_failure", "none", "not_started") }, before: "none", after: "none", retry: "internal/not_started",
      retryError: fields("internal", 500, "unexpected_failure", "none", "not_started"), effects: 1 },
    { name: "an unknown effect", kind: "throws",
      first: { status: "committed", kind: "refuse", error: fields("outcome_unknown", 409, "effect_interrupted", "inspect_first", "unknown") }, before: "unknown", after: "unknown", retry: "outcome_unknown/unknown",
      retryError: fields("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), effects: 0 },
    { name: "an unconfirmed cleanup", kind: "finalize",
      first: { status: "committed", kind: "refuse", error: fields("unavailable", 503, "finalization_unconfirmed", "inspect_first", "cleanup_unconfirmed") }, before: "unknown", after: "unknown", retry: "outcome_unknown/unknown",
      retryError: fields("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), effects: 0 },
  ])("$name: the five fields, then the record before and after the reopen", async row => {
    const paths = installation();
    const world = createWorld();
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const operator = world.operator();
    const counters: Counters = { effects: 0 };
    const first = await owner(paths, world);
    const answer = await released(first, write(row.kind, counters), operator, row.commitThrows ? () => { throw new Error("socket gone /secret"); } : undefined);
    expect(answer.status).toBe(row.first.status);
    if (row.first.kind) expect(answer.writes.map(each => [each.kind, each.active])).toEqual([[row.first.kind, 1]]);
    if (row.first.error) expect(answer.status === "committed" ? answer.writes[0].value : (answer.result as { error: unknown }).error).toEqual(row.first.error);
    if (row.first.kind === "commit") expect(answer.writes[0].value).toEqual({ value: 1 });
    expect(JSON.stringify(answer)).not.toContain("secret");
    expect(first.record()).toBe(row.before);
    const effectsBefore = counters.effects;
    first.close();
    const second = await owner(paths, world);
    expect(second.record()).toBe(row.after);
    const retry = await released(second, write(row.kind, counters), operator);
    expect(retry.summary).toBe(row.retry);
    expect(retry.writes).toEqual([row.retry === "commit" ? { kind: "commit", value: { value: 1 }, active: 1 } : { kind: "refuse", value: row.retryError, active: 1 }]);
    expect(counters.effects - effectsBefore).toBe(row.effects);
    expect(second.record()).toBe(row.retry === "commit" ? "completed" : row.after);
  });

  it("a failed delivery of a replay after the reopen leaves the completed record untouched", async () => {
    const paths = installation();
    const world = createWorld();
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const operator = world.operator();
    const counters: Counters = { effects: 0 };
    const first = await owner(paths, world);
    expect((await released(first, write("entry", counters), operator)).summary).toBe("commit");
    first.close();
    const second = await owner(paths, world);
    const stored = second.database.prepare("SELECT * FROM operation_idempotency").all();
    const answer = await released(second, write("entry", counters), operator, () => { throw new Error("socket gone"); });
    expect(answer.result).toEqual({ status: "commit_failed", error: fields("internal", 500, "release_commit_failed", "none", "not_started") });
    expect(second.database.prepare("SELECT * FROM operation_idempotency").all()).toEqual(stored);
    expect(counters.effects).toBe(1);
  });
});
