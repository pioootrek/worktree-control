// test-tier: heavy (durable records)
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { BackupOperations, backupPolicySchema, UserSchedules, userBackupPolicySchema, type UserScheduleDependencies } from "./index";
import { readRecord, recordHash, writeRecord } from "./records";

/**
 * The records of a released controller. The IDs, times and artifact hashes
 * come from one run of v0.2.0, so a changed reading of its files shows up as
 * another hash. Format 1 had the same fields without `mutationGeneration`.
 */
const SCHEDULE = "c80d2cb3-aa9d-4dee-8d44-02935917910b", AGENT_SCHEDULE = "07923650-31fe-49fc-a24e-76f905861053", INSTALLATION_SCHEDULE = "1a5f0c52-6a53-4b6c-9f0e-0c8f7c1f4f10";
const RUNS = [
  { executionId: "b811a87e-bb88-4adc-a100-bc890933d136", version: 2, dueAt: 1796119320000, hash: "351b035b336b71825d2da8dd234ed51848efd817c3762a8b6121a91ecaddc801" },
  { executionId: "74499798-ab5c-477b-a9e2-0f1d4f3a6983", version: 2, dueAt: 1796119440000, hash: "e9524cd3c4476d0216a7a48aa844e1149c9390e709c407c2a04fd0c2cf716d47" },
  { executionId: "7f219139-ee85-4293-80bf-efcb513ba0c8", version: 3, dueAt: 1796119500000, hash: "abe1ca1dfcd5e1e5cec3c390ed0fc123bb3cc2ae23bfc40d81a7b314c3c66bfb" },
] as const;
const [PUBLISHED, PENDING, LAST] = RUNS;
const BYTES = 455;

const legacySchedule = (patch: Record<string, unknown> = {}) => ({
  projectId: "project", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 5, retainDays: 30, id: SCHEDULE, ownerId: "account-human",
  actor: { principalId: "account-human", principalKind: "owner", credentialId: "credential-human", authenticationMethod: "owner_session" },
  restoreGeneration: "", version: 3, nextAt: 1796119560000 as number | null, reason: null, retention: "succeeded", ...patch,
});
const legacyExecution = (root: string, run: (typeof RUNS)[number]) => ({
  executionId: run.executionId, configuration: legacySchedule({ version: run.version, intervalSeconds: run.version === 2 ? 120 : 60, nextAt: run.dueAt + 60_000 }),
  dueAt: run.dueAt, deadline: run.dueAt + 30_000 as number | null, state: "succeeded", reason: null as string | null, finishedAt: new Date(run.dueAt).toISOString() as string | null,
  destination: join(root, "exports", `user-export-${run.executionId}.json`), hash: run.hash as string | null, bytes: BYTES,
});
type LegacyExecution = ReturnType<typeof legacyExecution>;

function journalEntry(execution: LegacyExecution, phase: "publication" | "pending") {
  const directory = lstatSync(join(execution.destination, "..")), file = lstatSync(execution.destination);
  const snapshot = {
    executionId: execution.executionId,
    binding: recordHash({ executionId: execution.executionId, configuration: execution.configuration, dueAt: execution.dueAt, destination: execution.destination, deadline: execution.deadline }),
    directory: { dev: directory.dev, ino: directory.ino, uid: directory.uid, mode: directory.mode },
    file: { dev: file.dev, ino: file.ino, uid: file.uid, mode: file.mode, size: file.size, mtimeMs: file.mtimeMs, birthtimeMs: file.birthtimeMs },
    checksum: execution.hash, staging: false,
  };
  return { ...snapshot, confirmation: recordHash(snapshot), phase };
}

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** Payload and checksum. The checksum is canonical, so the order of the keys says nothing. */
const envelope = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/** A state directory as a released controller left it: ledger, exported files and recovery journal. */
function released(format: 1 | 2, change: (ledger: { schedules: ReturnType<typeof legacySchedule>[]; executions: LegacyExecution[] }) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "user-schedule-migration-"));
  let now = LAST.dueAt + 10_000;
  const backups = new BackupOperations(backupPolicySchema.parse({}), { databasePath: join(root, "state.sqlite3"), attachmentDirectory: join(root, "attachments"), applicationVersion: "test", source: { backup: async () => {} }, estimateBytes: () => 1, permitted: () => true, maintenance: () => false, clock: () => now });
  const policy = userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: ["project"], targets: [{ id: "local", directory: join(root, "exports") }], minIntervalSeconds: 60 });
  mkdirSync(join(root, "exports"), { mode: 0o700 });
  const executions = RUNS.map(run => legacyExecution(root, run));
  for (const execution of executions) {
    const { configuration: job } = execution;
    writeRecord(execution.destination, { format: 1, source: "user-schedule", ownerId: job.ownerId, scope: job.scope, projectId: job.projectId, targetId: job.targetId, scheduleId: job.id, version: job.version,
      executionId: execution.executionId, dueAt: new Date(execution.dueAt).toISOString(), data: { project: { id: "project", name: "Fixture" }, threads: [], replies: [] } });
  }
  const entries = [journalEntry(executions[0]!, "publication"), journalEntry(executions[1]!, "pending"), journalEntry(executions[2]!, "publication")];
  writeRecord(join(backups.recordDirectory, "user-export-recovery.json"), { format: 1, entries });
  const agent = { principalId: "account-agent", principalKind: "agent", credentialId: "credential-agent", authenticationMethod: "agent_token" };
  const schedules = [
    legacySchedule(),
    legacySchedule({ id: AGENT_SCHEDULE, ownerId: "account-agent", actor: agent, enabled: false, version: 2, nextAt: null, retention: "idle" }),
    legacySchedule({ id: INSTALLATION_SCHEDULE, ownerId: "installation", actor: { principalId: "installation", principalKind: "installation", credentialId: "credential-installation", authenticationMethod: "installation_token" }, version: 1, reason: "forbidden", retention: "failed" }),
  ];
  const contents = { schedules, executions };
  change(contents);
  const mutations = [{ ownerId: "account-human", key: `usm1:b418530d44aeb717bf3c19ad2734b885:${SCHEDULE}:2:b0257246c25f449bb9e9cf4107617c3d`, hash: "556b17c0812a2f5d3ecdd0828ac585425c90e80402516a70e66f4601b82a5a43", response: legacySchedule() }];
  const ledger = { ...contents, mutations, ...(format === 2 ? { format, mutationGeneration: "b418530d44aeb717bf3c19ad2734b885" } : { format }) };
  const path = join(backups.recordDirectory, "user-schedules.json"), copy = join(backups.recordDirectory, `user-schedules.format-${format}.json`);
  writeRecord(path, ledger);
  const open: UserSchedules[] = [];
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => backups.close(), () => { for (const value of open) value.close(); });
  return {
    root, backups, executions, entries, ledger, path, copy,
    advance: (ms: number) => { now += ms; },
    start(deps: Partial<UserScheduleDependencies> = {}) {
      const value = new UserSchedules(policy, backups, { refusal: () => null, exportDiscussions: () => ({ project: { id: "project", name: "Fixture" }, threads: [], replies: [] }), clock: () => now, ...deps });
      open.push(value);
      return value;
    },
    stored: () => readRecord(path, z.any())!,
  };
}

for (const format of [1, 2] as const) {
  it(`keeps the settings, versions, results and files of format ${format} and drops its credentials and receipts`, async () => {
    const f = released(format), before = envelope(f.path), refusal = vi.fn(() => null), schedules = f.start({ refusal });
    const settings = { projectId: "project", scope: "knowledge-discussions", targetId: "local", retainCount: 5, retainDays: 30, intervalSeconds: 60 };
    expect(schedules.schedules()).toEqual([
      { ...settings, id: SCHEDULE, owner: { kind: "account", accountId: "account-human" }, enabled: true, version: 3, restoreGeneration: "", nextAt: null, suspended: "upgraded", reason: null, retention: "succeeded" },
      { ...settings, id: AGENT_SCHEDULE, owner: { kind: "account", accountId: "account-agent" }, enabled: false, version: 2, restoreGeneration: "", nextAt: null, suspended: null, reason: null, retention: "idle" },
      { ...settings, id: INSTALLATION_SCHEDULE, owner: { kind: "installation" }, enabled: true, version: 1, restoreGeneration: "", nextAt: null, suspended: "upgraded", reason: null, retention: "failed" },
    ]);
    expect(schedules.executions().map(value => [value.executionId, value.state, value.configuration.version, value.dueAt, value.hash, value.bytes, schedules.available(value)]))
      .toEqual([...RUNS].reverse().map(run => [run.executionId, "succeeded", run.version, run.dueAt, run.hash, BYTES, true]));
    for (const execution of schedules.executions()) expect(schedules.artifact(execution)).toMatchObject({ format: 1, ownerId: "account-human", data: { project: { id: "project" } } });
    const stored = f.stored();
    expect(Object.keys(stored).sort()).toEqual(["executions", "format", "schedules"]); expect(stored.format).toBe(3);
    expect(JSON.stringify(stored)).not.toMatch(/credential|usm1|actor|ownerId|mutation|owner_session|agent_token|installation_token/);
    expect(envelope(f.copy)).toEqual(before); expect(lstatSync(f.copy).mode & 0o077).toBe(0);
    // No old right is read: nothing runs before a save, whatever the owner may do now.
    f.advance(600_000); schedules.tick(); await f.backups.drain();
    expect(schedules.executions()).toHaveLength(3); expect(refusal).not.toHaveBeenCalled();
  });

  it(`previews and cleans the files of format ${format} with the journal and the confirmation of the old release`, () => {
    const f = released(format), schedules = f.start();
    expect(schedules.recovery.list().map(value => [value.executionId, value.recoveryState])).toEqual([[PUBLISHED.executionId, "publication"], [PENDING.executionId, "pending"], [LAST.executionId, "publication"]]);
    expect(schedules.recovery.preview(PUBLISHED.executionId)).toMatchObject({ confirmation: f.entries[0]!.confirmation, eligible: true, bytes: BYTES });
    for (const entry of f.entries) expect(schedules.recovery.cleanup(entry.executionId, entry.confirmation, () => {})).toEqual({ executionId: entry.executionId, bytes: BYTES });
    expect(readdirSync(join(f.root, "exports"))).toEqual([]);
    schedules.close();
    const again = f.start();
    expect(again.recovery.list()).toEqual([]);
    expect(again.recovery.cleanup(PENDING.executionId, f.entries[1]!.confirmation, () => {})).toEqual({ executionId: PENDING.executionId, bytes: BYTES });
  });
}

it("finishes a cleanup that the old release had stopped after its unlink", () => {
  const f = released(2), schedules = f.start();
  unlinkSync(f.executions[1]!.destination);
  expect(schedules.recovery.preview(PENDING.executionId)).toMatchObject({ recoveryState: "pending", eligible: true });
  schedules.recovery.cleanup(PENDING.executionId, f.entries[1]!.confirmation, () => {});
  expect(schedules.recovery.preview(PENDING.executionId).recoveryState).toBe("completed");
});

it("previews a file from before the recovery journal and refuses one that a foreign owner wrote", () => {
  const f = released(1);
  unlinkSync(join(f.backups.recordDirectory, "user-export-recovery.json"));
  const envelope = JSON.parse(readFileSync(f.executions[0]!.destination, "utf8"));
  writeRecord(f.executions[0]!.destination, { ...envelope.payload, ownerId: "account-agent" });
  const schedules = f.start();
  expect(() => schedules.recovery.preview(PUBLISHED.executionId)).toThrow("changed");
  const view = schedules.recovery.preview(PENDING.executionId);
  expect(view).toMatchObject({ recoveryState: null, eligible: true });
  schedules.recovery.cleanup(PENDING.executionId, view.confirmation, () => {});
  expect(readdirSync(join(f.root, "exports")).sort()).toEqual([LAST, PUBLISHED].map(run => `user-export-${run.executionId}.json`).sort());
});

it("runs a migrated schedule only after a save, and its retention then reaches the old files", async () => {
  const f = released(2), schedules = f.start();
  const settings = { projectId: "project", scope: "knowledge-discussions" as const, targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 1, retainDays: 30 };
  expect(schedules.saveSchedule(settings, { id: SCHEDULE, expectedVersion: 3 }, () => {})).toMatchObject({ version: 4, suspended: null, owner: { kind: "account", accountId: "account-human" } });
  f.advance(60_000); schedules.tick(); await f.backups.drain();
  const [latest] = schedules.executions();
  expect(latest).toMatchObject({ state: "succeeded", binding: null, configuration: { version: 4 } });
  expect(schedules.artifact(latest!)).toMatchObject({ format: 2, owner: { kind: "account", accountId: "account-human" } });
  expect(schedules.schedule(SCHEDULE)!.retention).toBe("succeeded");
  expect(readdirSync(join(f.root, "exports"))).toEqual([`user-export-${latest!.executionId}.json`]);
  expect(schedules.schedule(INSTALLATION_SCHEDULE)!.suspended).toBe("upgraded");
});

it("interrupts the runs the old release left behind and keeps a complete file for recovery", async () => {
  const f = released(2, ({ executions }) => {
    Object.assign(executions[0]!, { state: "queued", hash: null, bytes: 0, finishedAt: null, deadline: null });
    Object.assign(executions[2]!, { state: "running", hash: null, bytes: 0, finishedAt: null });
  });
  const exporter = vi.fn(() => ({})), schedules = f.start({ exportDiscussions: exporter });
  expect(schedules.executions().map(value => [value.state, value.reason])).toEqual([["interrupted", "interrupted"], ["succeeded", null], ["interrupted", "interrupted"]]);
  schedules.tick(); await f.backups.drain(); expect(exporter).not.toHaveBeenCalled();
  expect(existsSync(f.executions[2]!.destination)).toBe(true);
  // The journal had pinned this file before it got its name.
  expect(schedules.recovery.preview(LAST.executionId)).toMatchObject({ state: "interrupted", confirmation: f.entries[2]!.confirmation });
  schedules.recovery.cleanup(LAST.executionId, f.entries[2]!.confirmation, () => {});
  expect(existsSync(f.executions[2]!.destination)).toBe(false);
});

it("migrates once: a second start keeps what was saved since and never rewrites the copy", () => {
  const f = released(2), schedules = f.start(), copy = readFileSync(f.copy), inode = lstatSync(f.copy).ino;
  schedules.saveSchedule({ projectId: "project", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 90, retainCount: 5, retainDays: 30 }, { id: SCHEDULE, expectedVersion: 3 }, () => {});
  schedules.close();
  const again = f.start();
  expect(again.schedule(SCHEDULE)).toMatchObject({ version: 4, intervalSeconds: 90, suspended: null });
  expect(readFileSync(f.copy).equals(copy)).toBe(true); expect(lstatSync(f.copy).ino).toBe(inode);
});

it("repeats the migration after a stop between the copy and the new ledger", () => {
  const f = released(2), before = envelope(f.path);
  writeRecord(f.copy, f.ledger);
  const schedules = f.start();
  expect(schedules.schedules().map(value => value.version)).toEqual([3, 2, 1]); expect(schedules.executions()).toHaveLength(3);
  expect(envelope(f.copy)).toEqual(before); expect(f.stored().format).toBe(3);
});

it("keeps the old ledger when the copy cannot be written", () => {
  const f = released(2), before = readFileSync(f.path);
  // A directory in the place of the copy fails its rename for every user, root included.
  mkdirSync(join(f.copy, "occupied"), { recursive: true });
  expect(() => f.start()).toThrow();
  expect(readFileSync(f.path).equals(before)).toBe(true);
  rmSync(f.copy, { recursive: true });
  expect(f.start().schedules()).toHaveLength(3);
});

const damage: Record<string, (f: ReturnType<typeof released>) => void> = {
  checksum: f => { const envelope = JSON.parse(readFileSync(f.path, "utf8")); envelope.payload.schedules[0].version = 9; writeFileSync(f.path, JSON.stringify(envelope)); },
  truncated: f => writeFileSync(f.path, readFileSync(f.path).subarray(0, 200)),
  "unknown field": f => writeRecord(f.path, { ...f.ledger, extra: true }),
  "unknown format": f => writeRecord(f.path, { ...f.ledger, format: 4 }),
  permissions: f => chmodSync(f.path, 0o644),
  hardlink: f => linkSync(f.path, join(f.root, "second-name.json")),
};
for (const [kind, apply] of Object.entries(damage)) it(`refuses to start on an old ledger with damage: ${kind}`, () => {
  const f = released(2); apply(f);
  const bytes = readFileSync(f.path), names = readdirSync(f.backups.recordDirectory).sort();
  expect(() => f.start()).toThrow();
  expect(readFileSync(f.path).equals(bytes)).toBe(true); expect(readdirSync(f.backups.recordDirectory).sort()).toEqual(names);
  expect(readdirSync(join(f.root, "exports"))).toHaveLength(3);
});
