// test-tier: heavy (durable SQLite stores)
import { resumeFixtureSecurity } from "../../infrastructure/sqlite/fixtures/protected-security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleOwnerRefusal } from "@/server/bootstrap/user-backups";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { SecurityFenceError } from "@/server/infrastructure/sqlite/security-fence";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import type { UserScheduleSettings } from "@/shared/contracts/user-backup-operations";
import { BackupOperations, backupPolicySchema, UserSchedules, userBackupPolicySchema, type UserScheduleDependencies } from "./index";
import { changeRole, createHumanAccount, disableAccount, tokenModeInstallation } from "./fixtures/backup-accounts";
import { readRecord, writeRecord } from "./records";
import type { ScheduleOwner } from "./user-export-artifact";
import { z } from "zod";
import { addKnowledgeProject } from "../../../../tests/support/stored-state";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); for (const close of cleanup.splice(0).reverse()) await close(); });
const noCommit = () => {};
const INSTALLATION: ScheduleOwner = { kind: "installation" }, OPERATOR: ScheduleOwner = { kind: "operator" };

/** A real store whose accounts own the schedules: Alice and Bob are human maintainers of the project. */
function fixture(userOptions: Record<string, unknown> = {}, serviceOptions: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "user-schedules-"));
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  const { actor: installation } = tokenModeInstallation(store);
  const project = addKnowledgeProject(store, "Allowed discussions", installation);
  const alice: ScheduleOwner = { kind: "account", accountId: createHumanAccount(store, "alice") }, bob: ScheduleOwner = { kind: "account", accountId: createHumanAccount(store, "bob") };
  for (const account of ["alice", "bob"]) changeRole(store, account, project.id, "maintainer");
  const knowledge = new LegacyKnowledgeContentService(store);
  knowledge.createThread(project.id, { title: "Visible topic", body: "Visible content" }, { idempotencyKey: "thread" }, installation);
  let now = Date.now(), maintenance = false, mode = "better-auth";
  const backups = new BackupOperations(backupPolicySchema.parse({ directory: join(root, "service"), ...serviceOptions }), { source: store, databasePath: join(root, "state.sqlite3"), attachmentDirectory: join(root, "attachments"), applicationVersion: "test", estimateBytes: () => store.backupEstimateBytes(), permitted: () => true, maintenance: () => maintenance, clock: () => now });
  const policy = userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: [project.id], targets: [{ id: "local", directory: join(root, "exports") }, { id: "other", directory: join(root, "other-exports") }], minIntervalSeconds: 60, ...userOptions });
  const deps: UserScheduleDependencies = { refusal: scheduleOwnerRefusal(store, () => mode), exportDiscussions: (id, budget) => store.exportUserDiscussions(id, budget), clock: () => now };
  let schedules = new UserSchedules(policy, backups, deps);
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => store.close(), () => backups.close(), () => schedules.close());
  const settings = (patch: Partial<UserScheduleSettings> = {}): UserScheduleSettings => ({ projectId: project.id, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30, ...patch });
  const path = join(backups.recordDirectory, "user-schedules.json");
  const advance = (ms = 60_000) => { now += ms; };
  return {
    root, store, installation, project, knowledge, backups, policy, deps, alice, bob, settings, path, advance,
    get schedules() { return schedules; },
    ledger: () => readRecord(path, z.any())!,
    create: (patch: Partial<UserScheduleSettings> = {}, owner: ScheduleOwner = alice) => schedules.saveSchedule(settings(patch), { owner }, noCommit),
    update: (id: string, patch: Partial<UserScheduleSettings> = {}, expectedVersion = schedules.schedule(id)!.version) => schedules.saveSchedule(settings(patch), { id, expectedVersion }, noCommit),
    /** One due tick, with everything it queued. */
    async run() { advance(); schedules.tick(); await backups.drain(); return schedules.executions()[0]!; },
    /** Holds the executor, so a due run stays queued until `release`. */
    async block() { let release!: () => void; backups.enqueueExport("blocking", 1, () => new Promise<void>(resolve => { release = resolve; }), () => {}); await Promise.resolve(); return () => { release(); return backups.drain(); }; },
    restart: (patch: Partial<UserScheduleDependencies> = {}, options: Record<string, unknown> = {}) => { schedules.close(); schedules = new UserSchedules({ ...policy, ...options }, backups, { ...deps, ...patch }); return schedules; },
    maintain: () => { maintenance = true; }, setMode: (value: string) => { mode = value; },
    archive: () => knowledge.archiveProject(project.id, store.getKnowledgeProject(project.id)!.revision, { idempotencyKey: "archive" }, installation),
    restore: () => knowledge.restoreProject(project.id, store.getKnowledgeProject(project.id)!.revision, { idempotencyKey: "restore" }, installation),
  };
}
type Fixture = ReturnType<typeof fixture>;

describe("export schedules and their policy", () => {
  it("defaults off without enabling service automation", async () => {
    const f = fixture({ enabled: false });
    expect(f.schedules.policy.enabled).toBe(false);
    expect(() => f.create()).toThrow("policy");
    f.advance(); f.schedules.tick(); await f.backups.drain();
    expect(f.schedules.executions()).toEqual([]);
    expect(f.backups.overview().schedule.nextAt).toBeNull();
  });
  it("runs user exports with the service schedule disabled, and switching one off leaves service deadlines alone", async () => {
    const f = fixture({}, { intervalSeconds: 60 }), before = f.backups.overview().schedule.nextAt;
    const { id } = f.create(); f.update(id, { enabled: false });
    expect(f.backups.overview().schedule.nextAt).toBe(before);
    const g = fixture(); g.create();
    expect(await g.run()).toMatchObject({ state: "succeeded", reason: null });
    expect(g.backups.overview().schedule.lastOperation).toBeNull();
  });
  it("issues the ID, keeps the owner of an existing schedule and refuses settings outside the policy", () => {
    const f = fixture(), saved = f.create();
    expect(saved).toMatchObject({ owner: f.alice, version: 1, suspended: null, reason: null });
    expect(f.create().id).not.toBe(saved.id);
    // An update names no owner, whoever makes it.
    expect(f.update(saved.id, { retainCount: 1 })).toMatchObject({ id: saved.id, owner: f.alice, version: 2 });
    for (const patch of [{ projectId: "foreign" }, { targetId: "foreign" }, { intervalSeconds: 59 }, { retainCount: 11 }, { retainDays: 31 }]) {
      expect(() => f.create(patch), JSON.stringify(patch)).toThrow("policy");
      expect(() => f.update(saved.id, patch), JSON.stringify(patch)).toThrow("policy");
    }
    expect(f.schedules.schedule(saved.id)!.version).toBe(2);
  });
  it("refuses an unknown schedule and a stale version without a change", () => {
    const f = fixture(), { id } = f.create();
    for (let version = 1; version < 6; version++) f.update(id);
    const before = readFileSync(f.path), commit = vi.fn();
    expect(() => f.schedules.saveSchedule(f.settings(), { id: randomUUID(), expectedVersion: 1 }, commit)).toThrow("missing");
    for (const expectedVersion of [1, 5, 7]) expect(() => f.schedules.saveSchedule(f.settings(), { id, expectedVersion }, commit)).toThrow("changed");
    expect(commit).not.toHaveBeenCalled(); expect(readFileSync(f.path).equals(before)).toBe(true);
    expect(f.update(id).version).toBe(7);
  });
  it("commits once, after every check and before the first change", () => {
    const f = fixture(), before = readFileSync(f.path);
    const commit = vi.fn(() => { expect(readFileSync(f.path).equals(before)).toBe(true); expect(f.schedules.schedules()).toEqual([]); });
    const refused = vi.fn(() => { throw new Error("stale authority"); });
    expect(() => f.schedules.saveSchedule(f.settings(), { owner: f.alice }, refused)).toThrow("stale authority");
    expect(refused).toHaveBeenCalledTimes(1); expect(f.schedules.schedules()).toEqual([]); expect(readFileSync(f.path).equals(before)).toBe(true);
    f.schedules.saveSchedule(f.settings(), { owner: f.alice }, commit);
    expect(commit).toHaveBeenCalledTimes(1); expect(f.ledger().schedules).toHaveLength(1);
  });
  it("stores an owner and settings, never a credential, session or grant", async () => {
    const f = fixture(), { id } = f.create(); await f.run();
    const ledger = f.ledger();
    expect(ledger).toMatchObject({ format: 3, schedules: [{ id, owner: { kind: "account", accountId: "alice" } }] });
    expect(Object.keys(ledger).sort()).toEqual(["executions", "format", "schedules"]);
    expect(JSON.stringify(ledger)).not.toMatch(/credential|actor|session|grant|role|maintainer|token/i);
  });
  it("bounds the schedules of one owner and of the controller, and always lets one be switched off", () => {
    const f = fixture({ maxSchedules: 1 }), { id } = f.create();
    expect(f.schedules.remaining(f.alice)).toBe(0); expect(f.schedules.remaining(f.bob)).toBe(1);
    expect(() => f.create()).toThrow("limit"); f.create({}, f.bob);
    expect(() => f.store.exportUserDiscussions(f.project.id, 1)).toThrow("limits");
    const ledger = f.ledger();
    while (ledger.schedules.length < 256) ledger.schedules.push({ ...ledger.schedules[0], id: randomUUID(), owner: { kind: "account", accountId: `fixture-owner-${ledger.schedules.length}` } });
    writeRecord(f.path, ledger); f.restart();
    expect(f.schedules.remaining(INSTALLATION)).toBe(0); expect(() => f.create({}, INSTALLATION)).toThrow("limit");
    expect(f.update(id, { enabled: false })).toMatchObject({ enabled: false, version: 2, nextAt: null });
    expect(f.ledger().schedules.slice(1)).toEqual(ledger.schedules.slice(1));
  });
});

describe("the stored owner", () => {
  /** What takes the right away, its reason, and what gives it back. */
  const losses: Record<string, { reason: string; owner?: ScheduleOwner; mode?: string; lose: (f: Fixture) => void; regain?: (f: Fixture) => void }> = {
    "a revoked role": { reason: "permission_lost", lose: f => changeRole(f.store, "alice", f.project.id, "maintainer", false), regain: f => changeRole(f.store, "alice", f.project.id, "maintainer") },
    "a role that only reads": { reason: "permission_lost", lose: f => { changeRole(f.store, "alice", f.project.id, "reader"); changeRole(f.store, "alice", f.project.id, "maintainer", false); }, regain: f => changeRole(f.store, "alice", f.project.id, "maintainer") },
    "a disabled account": { reason: "owner_unavailable", lose: f => { disableAccount(f.store, "alice"); } },
    "an archived project": { reason: "project_unavailable", lose: f => { f.archive(); }, regain: f => { f.restore(); } },
    "an installation owner under better-auth": { reason: "owner_unavailable", owner: INSTALLATION, mode: "token", lose: f => f.setMode("better-auth"), regain: f => f.setMode("token") },
  };
  /** The moment the right is lost: before the run is due, while it waits, and while its complete file is staged. */
  const moments: Record<string, { state: string; run: (f: Fixture, lose: () => void) => Promise<void> }> = {
    "before dispatch": { state: "denied", async run(f, lose) { lose(); await f.run(); } },
    "while queued": { state: "failed", async run(f, lose) { const release = await f.block(); f.advance(); f.schedules.tick(); lose(); await release(); } },
    "while staged": { state: "failed", async run(f, lose) {
      const rename = fs.renameSync; let staged = 0;
      vi.spyOn(fs, "renameSync").mockImplementation((...args) => { rename(...args); if (String(args[1]).endsWith(".partial")) { staged++; lose(); } }); syncBuiltinESMExports();
      await f.run(); vi.restoreAllMocks(); syncBuiltinESMExports();
      expect(staged).toBe(1);
    } },
  };
  for (const [loss, { reason, owner, mode, lose, regain }] of Object.entries(losses)) for (const [moment, { state, run }] of Object.entries(moments)) {
    it(`publishes nothing after ${loss} ${moment}, and runs again only after a save`, async () => {
      const f = fixture(); if (mode) f.setMode(mode);
      const { id } = f.create({}, owner ?? f.alice);
      await run(f, () => lose(f));
      const execution = f.schedules.executions()[0]!;
      expect(execution).toMatchObject({ state, reason, hash: null, bytes: 0 });
      expect(f.schedules.schedule(id)).toMatchObject({ enabled: true, suspended: reason, nextAt: null, version: 1 });
      expect(existsSync(execution.destination)).toBe(false); expect(f.schedules.available(execution)).toBe(false);
      expect(() => f.schedules.artifact(execution)).toThrow("missing");
      // A full authority the mode admits could export the project. It never stands in for the owner.
      if (reason !== "project_unavailable") expect(f.deps.refusal(OPERATOR, f.project.id)).toBeNull();
      await f.run(); expect(f.schedules.executions()).toHaveLength(1);
      expect(() => f.update(id)).toThrow("owner");
      if (!regain) return;
      regain(f);
      await f.run(); expect(f.schedules.executions()).toHaveLength(1);
      f.restart(); await f.run(); expect(f.schedules.executions()).toHaveLength(1);
      expect(f.schedules.schedule(id)!.suspended).toBe(reason);
      expect(f.update(id)).toMatchObject({ version: 2, suspended: null });
      expect(await f.run()).toMatchObject({ state: "succeeded", configuration: { version: 2 } });
    });
  }
  it("suspends only the schedule whose owner lost the project", async () => {
    const f = fixture(), a = f.create(), b = f.create({}, f.bob);
    changeRole(f.store, "alice", f.project.id, "maintainer", false); await f.run();
    expect(f.schedules.schedule(a.id)!.suspended).toBe("permission_lost"); expect(f.schedules.schedule(b.id)!.suspended).toBeNull();
    expect(f.schedules.executions().map(value => [value.configuration.owner, value.state])).toEqual([[f.bob, "succeeded"], [f.alice, "denied"]]);
  });
  it.each(["open", "token", "better-auth"])("exports for a stored operator in %s mode", async mode => {
    const f = fixture(); f.setMode(mode); f.create({}, OPERATOR);
    expect(await f.run()).toMatchObject({ state: "succeeded", configuration: { owner: OPERATOR } });
  });
  it("switches a suspended or refused schedule off, but moves it only with the owner's right", async () => {
    const f = fixture(), { id } = f.create();
    changeRole(f.store, "alice", f.project.id, "maintainer", false); await f.run();
    const commit = vi.fn();
    for (const patch of [{ enabled: false, targetId: "other" }, { enabled: true }]) {
      expect(() => f.schedules.saveSchedule(f.settings(patch), { id, expectedVersion: 1 }, commit)).toThrow("owner");
    }
    expect(commit).not.toHaveBeenCalled();
    expect(f.update(id, { enabled: false })).toMatchObject({ enabled: false, version: 2, suspended: null, nextAt: null });
    expect(() => f.update(id, { enabled: true })).toThrow("owner");
    // The policy no longer allows the project at all.
    f.restart({}, { projects: ["another"] });
    expect(() => f.update(id, { enabled: false, targetId: "other" })).toThrow("policy");
    expect(f.update(id, { enabled: false }).version).toBe(3);
  });
  it("needs the owner's right on another project when a switched-off schedule moves there", () => {
    const f = fixture(), other = addKnowledgeProject(f.store, "Second", f.installation), { id } = f.create();
    f.restart({}, { projects: [f.project.id, other.id] });
    expect(() => f.update(id, { enabled: false, projectId: other.id })).toThrow("owner");
    changeRole(f.store, "alice", other.id, "maintainer");
    expect(f.update(id, { enabled: false, projectId: other.id })).toMatchObject({ projectId: other.id, owner: f.alice, version: 2 });
  });
});

describe("runs", () => {
  it("exports only allowlisted discussion fields, excluding raw history, identities, secrets and another project", async () => {
    const f = fixture(), other = addKnowledgeProject(f.store, "OTHER TENANT", f.installation);
    f.knowledge.createThread(other.id, { title: "OTHER SECRET", body: "OTHER CONTENT" }, { idempotencyKey: "other" }, f.installation);
    f.create();
    const artifact = f.schedules.artifact(await f.run()), serialized = JSON.stringify(artifact);
    expect(artifact).toMatchObject({ format: 2, owner: f.alice, projectId: f.project.id });
    expect(serialized).toContain("Visible content");
    for (const forbidden of ["OTHER TENANT", "OTHER CONTENT", "verifierHash", "created_by", "importSources", "history", "requiredPrincipals", "attachments", "actor", "credentialId"]) expect(serialized).not.toContain(forbidden);
    expect(Object.keys(artifact.data).sort()).toEqual(["project", "replies", "threads"]);
  });
  it("chooses a queued service backup before user work, preserves active work and enforces per-owner capacity", async () => {
    const f = fixture({ queueLimit: 1 }, { intervalSeconds: 60, queueLimit: 5 }), order: string[] = [], original = f.deps.exportDiscussions;
    f.deps.exportDiscussions = (...args) => { order.push("user"); expect(f.backups.overview().schedule.lastOperation?.state).toBe("succeeded"); return original(...args); };
    f.create(); f.create(); f.create({}, f.bob);
    const release = await f.block();
    f.advance(); f.schedules.tick(); f.backups.tick();
    expect(order).toEqual([]);
    await release();
    expect(order).toEqual(["user", "user"]);
    // A limited run is a missed run: the schedule keeps its next deadline.
    expect(f.schedules.executions().map(value => [value.configuration.owner, value.state, value.reason])).toEqual([[f.bob, "succeeded", null], [f.alice, "denied", "limit"], [f.alice, "succeeded", null]]);
    expect(f.schedules.schedules().every(value => value.suspended === null && value.nextAt !== null)).toBe(true);
  });
  it("a lowered schedule limit stops every run of an owner above it until enough schedules are off", async () => {
    const f = fixture(), first = f.create(), second = f.create(), other = f.create({}, f.bob);
    f.restart({}, { maxSchedules: 1 });
    await f.run();
    expect(f.schedules.executions().map(value => [value.configuration.id, value.state, value.reason])).toEqual([[other.id, "succeeded", null], [second.id, "denied", "policy"], [first.id, "denied", "policy"]]);
    expect(f.schedules.schedules().map(value => f.schedules.attention(value))).toEqual(["policy", "policy", null]);
    expect(() => f.update(first.id, { retainCount: 1 })).toThrow("policy");
    f.update(second.id, { enabled: false });
    await f.run();
    expect(f.schedules.attention(f.schedules.schedule(first.id)!)).toBeNull();
    expect(f.schedules.executions().find(value => value.configuration.id === first.id)).toMatchObject({ state: "succeeded", reason: null });
    expect(() => f.update(second.id)).toThrow("policy");
  });
  it("advances one overdue slot, whatever was missed, and none again after a restart", async () => {
    const f = fixture(); f.create();
    f.advance(86400_000); f.schedules.tick(); await f.backups.drain();
    f.restart().tick(); await f.backups.drain(); expect(f.schedules.executions()).toHaveLength(1);
    f.advance(86400_000); f.schedules.tick(); await f.backups.drain(); expect(f.schedules.executions()).toHaveLength(2);
  });
  it.each([["an edit", { intervalSeconds: 120 }], ["switching off", { enabled: false }]])("%s cancels the queued run of the old version", async (_name, patch) => {
    const f = fixture(), { id } = f.create(), release = await f.block();
    f.advance(); f.schedules.tick(); const changed = f.update(id, patch); await release();
    expect(changed.nextAt).toBe("enabled" in patch ? null : f.deps.clock!() + 120_000);
    expect(f.schedules.executions()).toEqual([expect.objectContaining({ state: "failed", reason: "changed", configuration: expect.objectContaining({ version: 1 }) })]);
    expect(f.schedules.schedule(id)).toMatchObject({ version: 2, suspended: null });
  });
  it("retention deletes only matching schedule artifacts and switching off retains every copy", async () => {
    const f = fixture(), a = f.create({ retainCount: 1 }); f.create({}, f.bob);
    await f.run(); const [other, first] = f.schedules.executions();
    const unknown = join(f.root, "exports", "pre-migration-v1-protected.json"); writeFileSync(unknown, "protected", { mode: 0o600 });
    await f.run();
    expect(existsSync(first!.destination)).toBe(false); expect(existsSync(other!.destination)).toBe(true); expect(readFileSync(unknown, "utf8")).toBe("protected");
    f.update(a.id, { enabled: false, retainCount: 1 });
    const latest = f.schedules.executions().find(value => value.configuration.id === a.id && f.schedules.available(value))!;
    f.advance(86400_000 * 60); f.schedules.tick(); await f.backups.drain(); expect(existsSync(latest.destination)).toBe(true);
  });
  it("retention removes copies past their age but never the last one", async () => {
    const f = fixture(); f.create({ retainCount: 10, retainDays: 1 });
    const first = await f.run(); f.advance(86400_000 * 2);
    const second = await f.run(); expect(existsSync(first.destination)).toBe(false); expect(existsSync(second.destination)).toBe(true);
  });
  it("records export failure and skips runs in maintenance without a complete artifact", async () => {
    const f = fixture(), exportDiscussions = f.deps.exportDiscussions; f.create();
    f.deps.exportDiscussions = () => { throw new Error("injected failure"); };
    const failed = await f.run();
    expect(failed).toMatchObject({ state: "failed", reason: "failed" }); expect(f.schedules.available(failed)).toBe(false);
    f.deps.exportDiscussions = exportDiscussions; f.maintain();
    expect(f.schedules.busy).toBe(true); expect(() => f.create()).toThrow("busy"); expect(() => f.schedules.assertRecovery()).toThrow("busy");
    await f.run(); expect(f.schedules.executions()).toHaveLength(1);
  });
  it("checks storage and cooperative time limits before publication", async () => {
    for (const failure of ["bytes", "time"] as const) {
      const f = fixture({ maxBytes: 1024 ** 2 }); f.create();
      f.deps.exportDiscussions = () => { if (failure === "time") f.advance(31_000); return { body: "x".repeat(failure === "bytes" ? 1024 ** 2 : 1) }; };
      const run = await f.run();
      expect(run).toMatchObject({ state: "failed", reason: "limit" }); expect(existsSync(run.destination)).toBe(false);
    }
  });
  it("preserves foreign publication material and refuses overwrite or download", async () => {
    const f = fixture(), release = await f.block(); f.create(); f.advance(); f.schedules.tick();
    const { destination } = f.schedules.executions()[0]!;
    // The exact path is operator material before the queued export runs.
    mkdirSync(join(f.root, "exports"), { mode: 0o700 }); writeFileSync(destination, "foreign evidence", { mode: 0o600 });
    await release();
    expect(readFileSync(destination, "utf8")).toBe("foreign evidence");
    const run = f.schedules.executions()[0]!;
    expect(run).toMatchObject({ state: "failed" }); expect(() => f.schedules.artifact(run)).toThrow("missing");
  });
  it("reads a file only under a policy that still allows its project and target", async () => {
    const f = fixture(); f.create(); const run = await f.run();
    for (const options of [{ enabled: false }, { projects: ["another"] }, { targets: [f.policy.targets[1]] }]) {
      f.restart({}, options); expect(() => f.schedules.artifact(run), JSON.stringify(options)).toThrow("policy");
    }
    expect(f.restart().artifact(run)).toMatchObject({ executionId: run.executionId });
  });
  it("keeps every recent result and the last one of each schedule, and drops older ones without a file", async () => {
    const f = fixture(), idle = f.create({}, f.bob); f.deps.exportDiscussions = () => { throw new Error("no file"); };
    const kept = await f.run(); f.update(idle.id, { enabled: false }); f.create();
    for (let index = 0; index < 60; index++) await f.run();
    expect(f.schedules.executions()).toHaveLength(52);
    expect(f.schedules.execution(kept.executionId)).not.toBeNull();
  });
});

describe("restarts and restores", () => {
  /** The ledger of a controller that stopped before it recorded the end of its last run. */
  const unfinished = (f: Fixture) => {
    const ledger = f.ledger();
    Object.assign(ledger.executions[0], { state: "running", reason: null, finishedAt: null, hash: null, bytes: 0 }); writeRecord(f.path, ledger);
  };
  it("a restart interrupts a queued run and does not reconstruct the queue", async () => {
    const f = fixture(), release = await f.block(); f.create(); f.advance(); f.schedules.tick();
    const queued = readFileSync(f.path); await release(); rmSync(f.schedules.executions()[0]!.destination);
    writeFileSync(f.path, queued, { mode: 0o600 });
    f.restart(); f.schedules.tick(); await f.backups.drain();
    expect(f.schedules.executions()).toEqual([expect.objectContaining({ state: "interrupted", reason: "interrupted" })]);
  });
  it("reconciles an interrupted run only for its complete exact artifact and an owner who may still export", async () => {
    const f = fixture(); f.create(); await f.run();
    unfinished(f); expect(f.restart().executions()[0]).toMatchObject({ state: "succeeded", reason: null });
    unfinished(f); f.restart({ restoreGeneration: () => "restored" });
    expect(f.schedules.executions()[0]).toMatchObject({ state: "interrupted" });
    unfinished(f); changeRole(f.store, "alice", f.project.id, "maintainer", false);
    expect(f.restart().executions()[0]).toMatchObject({ state: "interrupted" });
    changeRole(f.store, "alice", f.project.id, "maintainer"); unfinished(f);
    const { destination } = f.restart().executions()[0]!; expect(f.schedules.artifact(f.schedules.executions()[0]!)).toMatchObject({ projectId: f.project.id });
    writeFileSync(destination, "corrupt", { mode: 0o600 });
    expect(() => f.schedules.artifact(f.schedules.executions()[0]!)).toThrow();
    unfinished(f); expect(f.restart().executions()[0]).toMatchObject({ state: "interrupted" });
    expect(readFileSync(destination, "utf8")).toBe("corrupt");
  });
  it("suspends every running schedule after a restore, with the owner's rights intact, until it is saved", async () => {
    const f = fixture(), { id } = f.create(), off = f.create({ enabled: false }), release = await f.block();
    f.advance(); f.schedules.tick(); const queued = readFileSync(f.path); await release(); writeFileSync(f.path, queued, { mode: 0o600 });
    const restored = { restoreGeneration: () => "restored" };
    f.restart(restored); expect(f.deps.refusal(f.alice, f.project.id)).toBeNull();
    expect(f.schedules.schedule(id)).toMatchObject({ suspended: "restored", nextAt: null, enabled: true, version: 1 });
    expect(f.schedules.schedule(off.id)).toMatchObject({ suspended: null, enabled: false });
    expect(f.schedules.executions()[0]).toMatchObject({ state: "interrupted" });
    await f.run(); f.restart(restored); await f.run(); expect(f.schedules.executions()).toHaveLength(1);
    expect(f.update(id)).toMatchObject({ version: 2, suspended: null });
    expect(await f.run()).toMatchObject({ state: "succeeded" });
    // The saved version belongs to this generation: another start does not suspend it.
    expect(f.restart(restored).schedule(id)!.suspended).toBeNull();
  });
  it("keeps versions across an older SQLite snapshot and decides the owner on the restored grants", async () => {
    const f = fixture(), snapshot = join(f.root, "before.sqlite3"); await f.store.backup(snapshot);
    const { id } = f.create(); for (let version = 1; version <= 5; version++) f.update(id);
    await resumeFixtureSecurity(snapshot);
    const restoredStore = new SqliteStateStore(snapshot); cleanup.push(() => restoredStore.close());
    f.restart({ refusal: scheduleOwnerRefusal(restoredStore, () => "better-auth"), restoreGeneration: () => "sqlite-rollback" });
    expect(f.schedules.schedule(id)).toMatchObject({ version: 6, suspended: "restored", owner: f.alice });
    const before = readFileSync(f.path);
    expect(() => f.update(id, {}, 1)).toThrow("changed");
    // The recovery quarantine reset every grant: the live store's own grant does not count.
    expect(() => f.update(id)).toThrow("owner"); expect(readFileSync(f.path).equals(before)).toBe(true);
    changeRole(restoredStore, "alice", f.project.id, "maintainer");
    expect(f.update(id)).toMatchObject({ version: 7, suspended: null });
  });
  it("fails closed after uncertain persistence instead of confirming an in-memory change", () => {
    const f = fixture(), { id } = f.create(), before = readFileSync(f.path);
    chmodSync(f.backups.recordDirectory, 0o500);
    try {
      expect(() => f.update(id)).toThrow(); expect(() => f.update(id)).toThrow("busy");
      expect(f.schedules.busy).toBe(true); expect(f.schedules.attention(f.schedules.schedules()[0]!)).toBe("busy");
    } finally { chmodSync(f.backups.recordDirectory, 0o700); }
    expect(readFileSync(f.path).equals(before)).toBe(true);
    f.restart(); expect(f.update(id, {}, 1).version).toBe(2);
  });
  // A tick whose own write may have landed stops the schedules like an uncertain ledger (above), rather than going on over it.
  it.each([
    ["it needs a recovery", Object.assign(new Error("fence"), { code: "security_fence_recovery_required" })],
    ["the outcome of a tick's own COMMIT is unknown", new SecurityFenceError("security_fence_pending", undefined, { phase: "commit", reason: "commit_unknown", commit: "unknown" })],
  ])("goes on by itself after ticks the database refused for now, and stops when %s", async (_case, stopping) => {
    const f = fixture(); f.create(); vi.useFakeTimers();
    try {
      const admission = f.backups.admission, refusals: unknown[] = [];
      Object.defineProperty(f.backups, "admission", { value: { ...admission, detached: async (operation: () => unknown) => { if (refusals.length) throw refusals.shift(); return operation(); } } });
      const ticked = async (...errors: unknown[]) => { refusals.push(...errors); await vi.advanceTimersByTimeAsync(1000 * errors.length); expect(refusals).toEqual([]); return f.schedules.busy; };
      f.schedules.start(); await vi.advanceTimersByTimeAsync(0);
      expect(await ticked(...["security_fence_pending", "SQLITE_FULL"].map(code => Object.assign(new Error(code), { code })))).toBe(false);
      // Neither a latched fence's ordinary refusal nor a proved rollback leaves anything uncertain.
      expect(await ticked(new SecurityFenceError("security_fence_pending"), new SecurityFenceError("security_fence_pending", undefined, { phase: "announce", reason: "publication", commit: "not_committed" }))).toBe(false);
      expect(await ticked(stopping)).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("tells why an enabled schedule exports nothing when the policy no longer allows it", async () => {
    const f = fixture(), { id } = f.create();
    f.restart({}, { minIntervalSeconds: 3600 });
    expect(f.schedules.attention(f.schedules.schedules()[0]!)).toBe("policy");
    expect(await f.run()).toMatchObject({ state: "denied", reason: "policy" });
    // A policy is the operator's to change back: it does not suspend the schedule.
    expect(f.schedules.schedule(id)).toMatchObject({ suspended: null }); expect(f.schedules.schedule(id)!.nextAt).not.toBeNull();
    f.restart(); expect(await f.run()).toMatchObject({ state: "succeeded" });
  });
  it("keeps an expired complete publication as interrupted evidence and charges only its owner's quota", async () => {
    const f = fixture({ maxBytes: 1024 ** 2 }); f.deps.exportDiscussions = () => ({ threads: [{ body: "x".repeat(700_000) }], replies: [] });
    f.create(); await f.run();
    const file = f.schedules.executions()[0]!.destination, before = readFileSync(file);
    unfinished(f); f.advance(600_000); f.restart();
    const interrupted = f.schedules.executions()[0]!;
    expect(interrupted).toMatchObject({ state: "interrupted" }); expect(() => f.schedules.artifact(interrupted)).toThrow("missing");
    f.schedules.tick(); await f.backups.drain();
    expect(f.schedules.executions()[0]).toMatchObject({ state: "failed", reason: "limit" });
    f.create({}, f.bob);
    expect(await f.run()).toMatchObject({ configuration: { owner: f.bob }, state: "succeeded" });
    expect(readFileSync(file).equals(before)).toBe(true);
  });
  it("leaves the staged file of a refused owner to the recovery operations", async () => {
    const f = fixture(); f.create(); const exportDiscussions = f.deps.exportDiscussions;
    f.deps.exportDiscussions = (...args) => { changeRole(f.store, "alice", f.project.id, "maintainer", false); return exportDiscussions(...args); };
    const { executionId } = await f.run();
    expect(readdirSync(join(f.root, "exports"))).toEqual([`.user-export-${executionId}.partial`]);
    const preview = f.schedules.recovery.preview(executionId); expect(preview).toMatchObject({ staging: true, eligible: true });
    f.schedules.recovery.cleanup(executionId, preview.confirmation, noCommit);
    expect(readdirSync(join(f.root, "exports"))).toEqual([]);
  });
});
