// test-tier: heavy (durable SQLite stores)
import { resumeFixtureSecurity } from "../../infrastructure/sqlite/fixtures/protected-security";
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { legacyAgentTokens } from "@/server/legacy-agent-token-fixture";
import type { AuthenticatedPrincipal } from "@/server/modules/identity";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import { userScheduleMutationKey, type UserSchedule, type UserScheduleCommand } from "@/shared/contracts/user-backups";
import { BackupOperations, backupPolicySchema, UserSchedules, userBackupPolicySchema } from "./index";
import { legacyKnowledgeAccess } from "../../infrastructure/sqlite/fixtures/token-mode-identity";
import { disableAgentAccount, issueAgent, scopedAgent, tokenModeInstallation } from "./fixtures/backup-accounts";
import { readRecord, recordHash, writeRecord } from "./records";
import { z } from "zod";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture(userOptions: Record<string, unknown> = {}, serviceOptions: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "user-schedules-"));
  // Fresh token-mode installation: the installation actor administers projects, grants and tokens; the schedule owners
  // are two real agent accounts (owner sessions are retired, D3-1a). Alice may read, write and export; Bob may read and export.
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  const { identity, actor: installation, authentication, token: installationToken, legacy, tokens } = tokenModeInstallation(store);
  const project = identity.createKnowledgeProject({ name: "Allowed discussions" }, installation);
  const aliceAgent = scopedAgent(store, identity, installation, { projectId: project.id, permissions: ["knowledge:read", "knowledge:write", "knowledge:export"], label: "schedule owner" });
  const bobAgent = scopedAgent(store, identity, installation, { projectId: project.id, permissions: ["knowledge:read", "knowledge:export"], label: "other user" });
  const alice = aliceAgent.actor, bob = bobAgent.actor;
  const knowledge = new LegacyKnowledgeContentService(store, identity);
  const thread = knowledge.createThread(project.id, { title: "Visible topic", body: "Visible content" }, { idempotencyKey: "thread" }, alice);
  let now = Date.now(), maintenance = false, failExport = false;
  const backups = new BackupOperations(backupPolicySchema.parse({ directory: join(root, "service"), ...serviceOptions }), { source: store, databasePath: join(root, "state.sqlite3"), attachmentDirectory: join(root, "attachments"), applicationVersion: "test", estimateBytes: () => store.backupEstimateBytes(), authorize: () => true, maintenance: () => maintenance, clock: () => now });
  const policy = userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: [project.id], targets: [{ id: "local", directory: join(root, "exports") }], minIntervalSeconds: 60, ...userOptions });
  const deps = { authorize: (actor: AuthenticatedPrincipal, id?: string) => { identity.describeIdentity(actor); if (id) { identity.authorizeKnowledge(actor, id, "knowledge:read"); identity.authorizeKnowledge(actor, id, "knowledge:export"); } }, projectName: (id: string) => store.getKnowledgeProject(id)?.name ?? null, exportDiscussions: (id: string, budget: number) => { if (failExport) throw new Error("injected failure"); return store.exportUserDiscussions(id, budget); }, clock: () => now };
  const schedules = new UserSchedules(policy, backups, deps);
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => store.close(), () => backups.close(), () => schedules.close());
  const generation = schedules.overview(alice).mutationGeneration;
  const input = (id: string = randomUUID(), version = 0): Extract<UserScheduleCommand, { action: "save" }> => ({ action: "save", id, version, idempotencyKey: userScheduleMutationKey(generation, id, version, randomUUID()), configuration: { projectId: project.id, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 } });
  const save = (command = input(), actor: AuthenticatedPrincipal = alice) => schedules.command(actor, command) as UserSchedule;
  return { root, store, identity, authentication, installation, installationToken, legacy, tokens, alice, bob, aliceAgent, bobAgent, project, thread, knowledge, backups, schedules, policy, deps, input, save, advance: (ms = 60_000) => { now += ms; }, maintain: () => { maintenance = true; }, fail: () => { failExport = true; } };
}
describe("independent user export schedules", () => {
  it("defaults off without enabling service automation", async () => {
    const f = fixture({ enabled: false }); expect(f.schedules.overview(f.alice).policy.enabled).toBe(false);
    expect(() => f.save()).toThrow("policy"); f.advance(); f.schedules.tick(); await f.backups.drain();
    expect(f.schedules.overview(f.alice).artifacts).toEqual([]);
    expect(f.backups.overview("local-admin").schedule.nextAt).toBeNull();
  });
  it("runs user exports with the service schedule disabled and disabling users leaves service deadlines alone", async () => {
    const f = fixture({}, { intervalSeconds: 60 }); const before = f.backups.overview("local-admin").schedule.nextAt;
    const command = f.input(); f.save(command); f.save({ ...command, version: 1, idempotencyKey: f.input(command.id, 1).idempotencyKey, configuration: { ...command.configuration, enabled: false } });
    expect(f.backups.overview("local-admin").schedule.nextAt).toBe(before);
    const g = fixture(); g.save(); g.advance(); g.schedules.tick(); await g.backups.drain();
    expect(g.schedules.overview(g.alice).artifacts[0].state).toBe("succeeded");
    expect(g.backups.overview("local-admin").schedule.lastOperation).toBeNull();
  });
  it("derives ownership, rejects foreign IDs, unknown projects/targets and injected policy fields", async () => {
    const f = fixture(); const command = f.input(), saved = f.save(command);
    expect(saved.ownerId).toBe(f.alice.principalId); expect(f.schedules.overview(f.bob).schedules).toEqual([]);
    expect(() => f.save({ ...command, version: 1, idempotencyKey: f.input(command.id, 1).idempotencyKey }, f.bob)).toThrow("forbidden");
    for (const patch of [{ projectId: "foreign" }, { targetId: "foreign" }, { intervalSeconds: 59 }, { retainCount: 11 }]) expect(() => f.save({ ...f.input(), configuration: { ...command.configuration, ...patch } })).toThrow();
    expect(() => f.schedules.command(f.alice, { ...f.input(), ownerId: "foreign" } as UserScheduleCommand)).toThrow("invalid");
    expect(() => f.schedules.command(f.alice, { ...f.input(), maxBytes: 1 } as UserScheduleCommand)).toThrow("invalid");
    f.advance(); f.schedules.tick(); await f.backups.drain();
    const run = f.schedules.overview(f.alice).artifacts[0];
    expect(() => f.schedules.command(f.bob, { action: "artifact", executionId: run.executionId })).toThrow("forbidden");
    expect(() => f.schedules.command(f.bob, { action: "status", idempotencyKey: command.idempotencyKey })).toThrow("invalid");
  });
  it("exports only allowlisted discussion fields, excluding raw history, identities, secrets and another project", async () => {
    const f = fixture(); const otherProject = f.identity.createKnowledgeProject({ name: "OTHER TENANT" }, f.installation);
    f.legacy.grant(f.alice.principalId, otherProject.id, ["knowledge:write"]);
    f.knowledge.createThread(otherProject.id, { title: "OTHER SECRET", body: "OTHER CONTENT" }, { idempotencyKey: "other" }, f.alice);
    f.save(); f.advance(); f.schedules.tick(); await f.backups.drain();
    const run = f.schedules.overview(f.alice).artifacts[0], artifact = f.schedules.command(f.alice, { action: "artifact", executionId: run.executionId });
    const serialized = JSON.stringify(artifact);
    expect(serialized).toContain("Visible content");
    for (const forbidden of ["OTHER TENANT", "OTHER CONTENT", "verifierHash", "created_by", "importSources", "history", "requiredPrincipals", "attachments", "actor", "credentialId"]) expect(serialized).not.toContain(forbidden);
    expect(Object.keys((artifact as { data: Record<string, unknown> }).data).sort()).toEqual(["project", "replies", "threads"]);
  });
  it("requires both export/read grants and blocks revoked principals and installation identities", () => {
    const f = fixture(); f.legacy.grant(f.bob.principalId, f.project.id, ["knowledge:export"]);
    expect(() => f.save(f.input(), f.bob)).toThrow("forbidden");
    // Neither a forged installation claim nor the real installation actor owns user schedules.
    expect(() => f.schedules.overview({ ...f.alice, principalKind: "installation", authenticationMethod: "installation_token" })).toThrow("forbidden");
    expect(() => f.schedules.overview(f.installation)).toThrow("forbidden");
    expect(() => f.save(f.input(), f.installation)).toThrow("forbidden");
    // A disabled account: its token is revoked with it, it is refused, and no new token can be issued to it.
    expect(disableAgentAccount(f.store, f.bob.principalId)).toMatchObject({ kind: "agent", changed: true, revokedTokens: 1 });
    expect(() => f.schedules.overview(f.bob)).toThrow("forbidden");
    expect(() => f.identity.authenticateBearer(f.bobAgent.token)).toThrow();
    expect(() => issueAgent(f.store, f.identity, f.installation, f.bob.principalId)).toThrow(expect.objectContaining({ code: "principal_forbidden" }));
    expect(f.store.listPrincipalCredentials(f.bob.principalId).filter(credential => credential.status === "active")).toEqual([]);
    // Another agent's account is untouched.
    expect(f.schedules.overview(f.alice).projects).toEqual([{ id: f.project.id, name: "Allowed discussions" }]);
  });
  it("rechecks grants after queuing and prevents artifact reads after grant removal", async () => {
    const f = fixture(); let release!: () => void;
    f.backups.enqueueExport("blocking", 1, () => new Promise<void>(resolve => { release = resolve; }), () => {});
    await Promise.resolve(); f.save(); f.advance(); f.schedules.tick();
    f.legacy.revokeGrant(f.alice.principalId, f.project.id);
    release(); await f.backups.drain();
    expect(f.schedules.overview(f.alice).schedules[0].reason).toBe("forbidden");
    const ledger = JSON.parse(readFileSync(join(f.backups.recordDirectory, "user-schedules.json"), "utf8")).payload;
    expect(ledger.executions[0]).toMatchObject({ state: "failed", reason: "forbidden" }); expect(existsSync(ledger.executions[0].destination)).toBe(false);
  });
  it("chooses a queued service backup before user work, preserves active work and enforces per-user capacity", async () => {
    const f = fixture({ queueLimit: 1 }, { intervalSeconds: 60, queueLimit: 4 }); const order: string[] = []; let release!: () => void;
    f.backups.enqueueExport("blocking", 1, () => { order.push("active"); return new Promise<void>(resolve => { release = resolve; }); }, () => {});
    await Promise.resolve(); f.save(); f.save(); f.advance(); f.schedules.tick(); f.backups.tick();
    const original = f.deps.exportDiscussions; f.deps.exportDiscussions = (...args) => { order.push("user"); expect(f.backups.overview("local-admin").schedule.lastOperation?.state).toBe("succeeded"); return original(...args); };
    release(); await f.backups.drain();
    expect(order).toEqual(["active", "user"]);
    expect(f.schedules.overview(f.alice).schedules.map(value => value.lastResult?.state).sort()).toEqual(["denied", "succeeded"]);
  });
  it("retains mutation keys across restart, rejects conflicting payloads and advances one overdue slot", async () => {
    const f = fixture(); const command = f.input(); const before = f.save(command); expect(f.save(command).version).toBe(before.version);
    expect(() => f.save({ ...command, configuration: { ...command.configuration, retainCount: 1 } })).toThrow("changed");
    f.advance(86400_000); f.schedules.tick(); await f.backups.drain(); f.schedules.close();
    const restarted = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => restarted.close());
    expect((restarted.command(f.alice, command) as UserSchedule).version).toBe(1); restarted.tick(); await f.backups.drain();
    expect(restarted.overview(f.alice).artifacts).toHaveLength(1);
    f.advance(86400_000); restarted.tick(); await f.backups.drain(); expect(restarted.overview(f.alice).artifacts).toHaveLength(2);
  });
  it("configuration edits invalidate queued versions and reset the future deadline", async () => {
    const f = fixture(); let release!: () => void;
    f.backups.enqueueExport("block", 1, () => new Promise<void>(resolve => { release = resolve; }), () => {}); await Promise.resolve();
    const command = f.input(); f.save(command); f.advance(); f.schedules.tick();
    const changed = f.save({ ...command, version: 1, idempotencyKey: f.input(command.id, 1).idempotencyKey, configuration: { ...command.configuration, intervalSeconds: 120 } });
    release(); await f.backups.drain(); expect(changed.nextAt).toBe(new Date(f.deps.clock() + 120_000).toISOString());
    expect(f.schedules.overview(f.alice).artifacts[0]).toMatchObject({ state: "failed", reason: "changed" });
  });
  it("retention deletes only matching schedule artifacts and disabling retains every copy", async () => {
    const f = fixture(); const a = f.input(), b = f.input(); a.configuration.retainCount = 1; f.save(a); f.save(b, f.bob);
    f.advance(); f.schedules.tick(); await f.backups.drain();
    const first = f.schedules.overview(f.alice).artifacts[0]; const other = f.schedules.overview(f.bob).artifacts[0];
    const unknown = join(f.root, "exports", "pre-migration-v1-protected.json"); writeFileSync(unknown, "protected", { mode: 0o600 });
    f.advance(); f.schedules.tick(); await f.backups.drain();
    expect(existsSync(join(f.root, "exports", `user-export-${first.executionId}.json`))).toBe(false);
    expect(existsSync(join(f.root, "exports", `user-export-${other.executionId}.json`))).toBe(true); expect(readFileSync(unknown, "utf8")).toBe("protected");
    f.save({ ...a, version: 1, idempotencyKey: f.input(a.id, 1).idempotencyKey, configuration: { ...a.configuration, enabled: false } });
    const latest = f.schedules.overview(f.alice).artifacts.find(value => value.artifactAvailable)!;
    f.advance(86400_000 * 60); f.schedules.tick(); await f.backups.drain(); expect(existsSync(join(f.root, "exports", `user-export-${latest.executionId}.json`))).toBe(true);
  });
  it("restore-era credential invalidation requires reactivation without replaying prior deadlines", async () => {
    const f = fixture(); const command = f.input(); f.save(command); f.advance(); f.schedules.tick(); await f.backups.drain();
    // The historical token ends through the test-only writer, by the installation actor (D3-1c removed the identity service's revocation).
    f.tokens.revoke(f.alice.credentialId); f.advance(); f.schedules.tick(); await f.backups.drain();
    expect(() => f.schedules.overview(f.alice)).toThrow("forbidden");
    // A token reissued to the same account by the installation actor; the schedule stays bound to the revoked one.
    const fresh = issueAgent(f.store, f.identity, f.installation, f.alice.principalId, "reissued").actor;
    expect(fresh.credentialId).not.toBe(f.alice.credentialId);
    expect(f.schedules.overview(fresh).schedules[0].reason).toBe("forbidden");
    // Another agent cannot reactivate it.
    expect(() => f.save({ ...command, version: 1, idempotencyKey: f.input(command.id, 1).idempotencyKey }, f.bob)).toThrow("forbidden");
    const reactivated = f.save({ ...command, version: 1, idempotencyKey: f.input(command.id, 1).idempotencyKey }, fresh);
    expect(reactivated.version).toBe(2); expect(reactivated.nextAt).toBe(new Date(f.deps.clock() + 60_000).toISOString());
    expect(f.schedules.overview(fresh).artifacts.filter(value => value.state === "succeeded")).toHaveLength(1);
  });
  it("records export failure and maintenance denial without a complete artifact", async () => {
    const f = fixture(); f.save(); f.fail(); f.advance(); f.schedules.tick(); await f.backups.drain();
    expect(f.schedules.overview(f.alice).artifacts[0]).toMatchObject({ state: "failed", artifactAvailable: false });
    f.maintain(); expect(() => f.save()).toThrow("busy"); f.advance(); f.schedules.tick(); expect(f.schedules.overview(f.alice).artifacts).toHaveLength(1);
  });
  it("restart interrupts queued receipts and does not reconstruct the queue", async () => {
    const f = fixture(); const command = f.input(); f.save(command);
    const path = join(f.backups.recordDirectory, "user-schedules.json");
    const ledger = readRecord(path, z.any())!; const schedule = ledger.schedules[0];
    ledger.executions.push({ executionId: randomUUID(), configuration: schedule, dueAt: schedule.nextAt, deadline: null, state: "queued", reason: null, finishedAt: null, destination: join(f.root, "exports", "missing.json"), hash: null, bytes: 0 });
    writeRecord(path, ledger); f.schedules.close();
    const restarted = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => restarted.close());
    expect(restarted.overview(f.alice).artifacts[0]).toMatchObject({ state: "interrupted", reason: "interrupted" });
    expect(recordHash(ledger)).toMatch(/^[a-f0-9]{64}$/);
  });
  it("refuses an offline restore generation even if old credentials are active again", async () => {
    const f = fixture(); f.save(); f.schedules.close();
    const restored = new UserSchedules(f.policy, f.backups, { ...f.deps, restoreGeneration: () => "restored" }); cleanup.push(() => restored.close());
    expect(restored.overview(f.alice).schedules[0].reason).toBe("forbidden");
    f.advance(); restored.tick(); await f.backups.drain();
    expect(restored.overview(f.alice).artifacts[0]).toMatchObject({ state: "denied", reason: "forbidden" });
    const input = f.input(restored.overview(f.alice).schedules[0].id, 1);
    expect((restored.command(f.alice, input) as UserSchedule).reason).toBeNull();
  });
  it("checks storage and cooperative time limits before publication", async () => {
    for (const failure of ["bytes", "time"] as const) {
      const f = fixture({ maxBytes: 1024 ** 2 }); f.save();
      f.deps.exportDiscussions = () => { if (failure === "time") f.advance(31_000); return { body: "x".repeat(failure === "bytes" ? 1024 ** 2 : 1) }; };
      f.advance(); f.schedules.tick(); await f.backups.drain();
      expect(f.schedules.overview(f.alice).artifacts[0]).toMatchObject({ state: "failed", reason: "limit", artifactAvailable: false });
    }
  });
  it("preserves foreign/corrupt publication material and refuses overwrite or download", async () => {
    const f = fixture(); let release!: () => void;
    f.backups.enqueueExport("block", 1, () => new Promise<void>(resolve => { release = resolve; }), () => {}); await Promise.resolve();
    f.save(); f.advance(); f.schedules.tick();
    const ledger = JSON.parse(readFileSync(join(f.backups.recordDirectory, "user-schedules.json"), "utf8")).payload;
    const destination = ledger.executions[0].destination;
    // Create the exact path as operator fixture material before the queued export runs.
    const { mkdirSync } = await import("node:fs"); mkdirSync(join(f.root, "exports"), { mode: 0o700 }); writeFileSync(destination, "foreign evidence", { mode: 0o600 });
    release(); await f.backups.drain();
    expect(readFileSync(destination, "utf8")).toBe("foreign evidence");
    expect(f.schedules.overview(f.alice).artifacts[0]).toMatchObject({ state: "failed", artifactAvailable: false });
    expect(() => f.schedules.command(f.alice, { action: "artifact", executionId: ledger.executions[0].executionId })).toThrow("forbidden");
  });
  it("reconciles an interrupted receipt only for its complete exact artifact", async () => {
    const f = fixture(); f.save(); f.advance(); f.schedules.tick(); await f.backups.drain(); f.schedules.close();
    const path = join(f.backups.recordDirectory, "user-schedules.json"), ledger = readRecord(path, z.any())!;
    ledger.executions[0].state = "running"; ledger.executions[0].finishedAt = null; writeRecord(path, ledger);
    const restarted = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => restarted.close());
    expect(restarted.overview(f.alice).artifacts[0]).toMatchObject({ state: "succeeded", artifactAvailable: true });
    writeFileSync(ledger.executions[0].destination, "corrupt", { mode: 0o600 });
    expect(() => restarted.command(f.alice, { action: "artifact", executionId: ledger.executions[0].executionId })).toThrow();
  });
  it("fails closed after uncertain mutation persistence instead of confirming an in-memory retry", () => {
    const f = fixture(); const command = f.input();
    chmodSync(f.backups.recordDirectory, 0o500);
    try {
      expect(() => f.save(command)).toThrow();
      expect(() => f.save(command)).toThrow("busy");
      expect(f.schedules.overview(f.alice).maintenance).toBe(true);
      expect(f.schedules.overview(f.alice).schedules[0].reason).toBe("busy");
    } finally { chmodSync(f.backups.recordDirectory, 0o700); }
  });
  it("enforces per-principal schedule limits and refuses oversize discussion sets without truncation", () => {
    const f = fixture({ maxSchedules: 1 }); f.save(); expect(() => f.save()).toThrow("limit"); f.save(f.input(), f.bob);
    expect(() => f.store.exportUserDiscussions(f.project.id, 1)).toThrow("limits");
  });
  it("allows another principal and owner disable at the exhausted legacy receipt bound", () => {
    const f = fixture(), initial = f.input(); f.save(initial); f.schedules.close();
    const command = { ...initial, idempotencyKey: "legacy-original" };
    const path = join(f.backups.recordDirectory, "user-schedules.json"), ledger = readRecord(path, z.any())!;
    // Isolated fixture of an exhausted ledger, never an operator reset procedure.
    ledger.format = 1; delete ledger.mutationGeneration;
    ledger.mutations[0] = { ...ledger.mutations[0], key: command.idempotencyKey, hash: recordHash(command) };
    const first = ledger.mutations[0];
    for (let i = 1; i < 1024; i++) ledger.mutations.push({ ...first, key: `retained-${i}`, hash: recordHash({ ...command, version: i, idempotencyKey: `retained-${i}` }), response: { ...first.response, version: i + 1 } });
    ledger.schedules[0].version = 1024;
    writeRecord(path, ledger);
    const restarted = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => restarted.close());
    expect(() => restarted.command(f.alice, command)).toThrow("expired");
    const retained = { ...command, version: 1023, idempotencyKey: "retained-1023" };
    expect((restarted.command(f.alice, retained) as UserSchedule).version).toBe(1024);
    expect(() => restarted.command(f.alice, { ...retained, configuration: { ...command.configuration, enabled: false } })).toThrow("changed");
    const generation = restarted.overview(f.alice).mutationGeneration;
    expect((restarted.command(f.alice, { ...command, version: 1024, idempotencyKey: userScheduleMutationKey(generation, command.id, 1024, randomUUID()), configuration: { ...command.configuration, enabled: false } }) as UserSchedule).enabled).toBe(false);
    const other = f.input(); other.idempotencyKey = userScheduleMutationKey(generation, other.id, 0, randomUUID());
    expect((restarted.command(f.bob, other) as UserSchedule).ownerId).toBe(f.bob.principalId);
    expect(readRecord(path, z.any())!.format).toBe(2);
    expect(readRecord(path, z.any())!.mutations).toHaveLength(5);
    expect(readRecord(path, z.any())!.mutations.length).toBeLessThanOrEqual(1024);
  });
  it("bounds each schedule's receipts while another principal keeps its reserved history and can edit", () => {
    const f = fixture(), a = f.input(), b = f.input();
    f.save(a); f.save(b, f.bob);
    const path = join(f.backups.recordDirectory, "user-schedules.json");
    const otherReceipt = readRecord(path, z.any())!.mutations.find((value: { ownerId: string }) => value.ownerId === f.bob.principalId);
    for (let version = 1; version < 20; version++) f.save(f.input(a.id, version));
    const before = readRecord(path, z.any())!;
    expect(before.mutations.filter((value: { ownerId: string }) => value.ownerId === f.alice.principalId)).toHaveLength(4);
    expect(before.mutations.find((value: { ownerId: string }) => value.ownerId === f.bob.principalId)).toEqual(otherReceipt);
    expect(f.save(f.input(b.id, 1), f.bob).version).toBe(2);
    expect(f.schedules.overview(f.alice).schedules[0].version).toBe(20);
    expect(f.save(b, f.bob).version).toBe(1);
  });
  it("never reexecutes compacted keys or rebinds them to other IDs/versions", () => {
    const f = fixture(), first = f.input(); f.save(first);
    for (let version = 1; version <= 4; version++) f.save(f.input(first.id, version));
    const path = join(f.backups.recordDirectory, "user-schedules.json"), before = readFileSync(path);
    expect(() => f.save(first)).toThrowError(expect.objectContaining({ code: "expired", status: 410 }));
    expect(() => f.schedules.command(f.alice, { action: "status", idempotencyKey: first.idempotencyKey })).toThrow("expired");
    expect(() => f.save({ ...first, version: 5 })).toThrow("changed");
    expect(() => f.save({ ...first, id: randomUUID() })).toThrow("changed");
    expect(() => f.save({ ...f.input(first.id, 5), idempotencyKey: "unknown-opaque-key" })).toThrow("expired");
    const missing = f.input(first.id, 5);
    expect(() => f.schedules.command(f.alice, { action: "status", idempotencyKey: missing.idempotencyKey })).toThrowError(expect.objectContaining({ status: 404 }));
    expect(readFileSync(path).equals(before)).toBe(true);
    const accepted = f.save(missing); expect(f.save(missing)).toEqual(accepted);
    expect(() => f.save({ ...missing, configuration: { ...missing.configuration, enabled: false } })).toThrow("changed");
  });
  it("allows disable at the full 1024-slot bound without altering foreign schedules or receipts", () => {
    const f = fixture(), command = f.input(); f.save(command); f.schedules.close();
    const path = join(f.backups.recordDirectory, "user-schedules.json"), ledger = readRecord(path, z.any())!;
    const template = ledger.schedules[0]; ledger.schedules = []; ledger.mutations = [];
    for (let index = 0; index < 256; index++) {
      const id = index === 0 ? command.id : randomUUID(), ownerId = index === 0 ? f.alice.principalId : index === 1 ? f.bob.principalId : `fixture-owner-${index}`;
      const schedule = { ...template, id, ownerId, version: 4, actor: { ...template.actor, principalId: ownerId } }; ledger.schedules.push(schedule);
      for (let version = 0; version < 4; version++) {
        const input = { ...command, id, version, idempotencyKey: userScheduleMutationKey(ledger.mutationGeneration, id, version, randomUUID()) };
        ledger.mutations.push({ ownerId, key: input.idempotencyKey, hash: recordHash(input), response: { ...schedule, version: version + 1 } });
      }
    }
    writeRecord(path, ledger);
    const restarted = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => restarted.close());
    const disable = { ...command, version: 4, idempotencyKey: userScheduleMutationKey(ledger.mutationGeneration, command.id, 4, randomUUID()), configuration: { ...command.configuration, enabled: false } };
    expect((restarted.command(f.alice, disable) as UserSchedule)).toMatchObject({ enabled: false, version: 5, nextAt: null });
    expect((restarted.command(f.alice, disable) as UserSchedule).version).toBe(5);
    const after = readRecord(path, z.any())!; expect(after.mutations).toHaveLength(1024);
    expect(after.schedules.slice(1)).toEqual(ledger.schedules.slice(1));
    expect(after.mutations.filter((value: { ownerId: string }) => value.ownerId !== f.alice.principalId)).toEqual(ledger.mutations.filter((value: { ownerId: string }) => value.ownerId !== f.alice.principalId));
    const foreign = { ...disable, id: ledger.schedules[1].id, idempotencyKey: userScheduleMutationKey(ledger.mutationGeneration, ledger.schedules[1].id, 4, randomUUID()) };
    expect(() => restarted.command(f.alice, foreign)).toThrow("forbidden");
    expect(readRecord(path, z.any())).toEqual(after);
    expect(readFileSync(path).length).toBeLessThan(4 * 1024 ** 2);
  });
  it("preserves the external fence through restart and an older SQLite snapshot", async () => {
    const f = fixture(), first = f.input();
    const snapshot = join(f.root, "before.sqlite3"); await f.store.backup(snapshot);
    const laterProject = f.identity.createKnowledgeProject({ name: "After snapshot" }, f.installation);
    f.save(first); for (let version = 1; version <= 5; version++) f.save(f.input(first.id, version)); f.schedules.close();
    await resumeFixtureSecurity(snapshot);
    const restoredStore = new SqliteStateStore(snapshot); cleanup.push(() => restoredStore.close());
    expect(restoredStore.getKnowledgeProject(laterProject.id)).toBeNull();
    // The restored installation: every restored token is revoked, its installation token is gone, and grants confer nothing.
    const restored = tokenModeInstallation(restoredStore), restoredIdentity = restored.identity;
    expect(restored.authentication.authenticateInstallation(f.installationToken)).toBeNull();
    for (const old of [f.alice, f.bob]) expect(() => restoredIdentity.describeIdentity(old)).toThrow();
    for (const token of [f.aliceAgent.token, f.bobAgent.token]) expect(() => restoredIdentity.authenticateBearer(token)).toThrow();
    // The pre-restore installation actor is not current in the restored installation and seeds no credential there.
    const credentialsBefore = restoredStore.listPrincipalCredentials(f.alice.principalId);
    expect(() => legacyAgentTokens(restoredStore, restoredIdentity, f.installation).issue({ principalId: f.alice.principalId, label: "stale installation" }))
      .toThrow(expect.objectContaining({ code: "invalid_credential" }));
    expect(() => issueAgent(restoredStore, restoredIdentity, f.installation, f.alice.principalId, "stale installation")).toThrow(expect.objectContaining({ code: "invalid_credential" }));
    expect(restoredStore.listPrincipalCredentials(f.alice.principalId)).toEqual(credentialsBefore);
    // The same account gets a new token from the new installation token; the grant is a separate explicit act.
    const reissued = issueAgent(restoredStore, restoredIdentity, restored.actor, f.alice.principalId, "after restore").actor;
    const deps = { ...f.deps, authorize: (actor: AuthenticatedPrincipal, projectId?: string) => { restoredIdentity.describeIdentity(actor); if (projectId) { restoredIdentity.authorizeKnowledge(actor, projectId, "knowledge:read"); restoredIdentity.authorizeKnowledge(actor, projectId, "knowledge:export"); } }, projectName: (id: string) => restoredStore.getKnowledgeProject(id)?.name ?? null, restoreGeneration: () => "sqlite-rollback" };
    const restarted = new UserSchedules(f.policy, f.backups, deps); cleanup.push(() => restarted.close());
    expect(restarted.overview(reissued).mutationGeneration).toBe(f.schedules.overview(f.alice).mutationGeneration);
    expect(restarted.overview(reissued).schedules[0].version).toBe(6);
    expect(restarted.overview(reissued).projects).toEqual([]);
    expect(() => restarted.overview(f.bob)).toThrow("forbidden");
    const path = join(f.backups.recordDirectory, "user-schedules.json"), before = readFileSync(path);
    expect(() => restarted.command(reissued, first)).toThrow("expired");
    expect(() => restarted.command(reissued, { ...first, version: 6 })).toThrow("changed");
    // Without a grant the restored schedule cannot be reactivated, and nothing is written.
    const reactivate = f.input(first.id, 6);
    expect(() => restarted.command(reissued, reactivate)).toThrow("forbidden");
    expect(readFileSync(path).equals(before)).toBe(true);
    // An explicit new grant: the same account reactivates its schedule under the restore generation.
    // The pre-restore installation actor is not current in the restored installation and writes no grant there; its new actor does.
    expect(() => legacyKnowledgeAccess(restoredStore, restoredIdentity, f.installation).grant(f.alice.principalId, f.project.id, ["knowledge:read", "knowledge:export"])).toThrow();
    expect(restarted.overview(reissued).projects).toEqual([]);
    restored.legacy.grant(f.alice.principalId, f.project.id, ["knowledge:read", "knowledge:export"]);
    expect(restarted.overview(reissued).projects).toEqual([{ id: f.project.id, name: "Allowed discussions" }]);
    expect(restarted.command(reissued, f.input(first.id, 6))).toMatchObject({ version: 7, reason: null });
  });
  it("fails closed if eviction and configuration cannot be durably committed", () => {
    const f = fixture(), first = f.input(); f.save(first);
    for (let version = 1; version < 4; version++) f.save(f.input(first.id, version));
    const path = join(f.backups.recordDirectory, "user-schedules.json"), before = readFileSync(path), next = f.input(first.id, 4);
    chmodSync(f.backups.recordDirectory, 0o500);
    try { expect(() => f.save(next)).toThrow(); expect(() => f.save(next)).toThrow("busy"); expect(() => f.save(first)).toThrow("busy"); }
    finally { chmodSync(f.backups.recordDirectory, 0o700); }
    expect(readFileSync(path).equals(before)).toBe(true); f.schedules.close();
    const restarted = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => restarted.close());
    expect((restarted.command(f.alice, first) as UserSchedule).version).toBe(1);
    expect((restarted.command(f.alice, next) as UserSchedule).version).toBe(5);
    expect(() => restarted.command(f.alice, first)).toThrow("expired");
  });
  it("preserves a checksummed legacy ledger on migration write failure and migrates on restart", () => {
    const f = fixture(), command = f.input(); f.save(command); f.schedules.close();
    const path = join(f.backups.recordDirectory, "user-schedules.json"), ledger = readRecord(path, z.any())!;
    ledger.format = 1; delete ledger.mutationGeneration;
    const legacy = { ...command, idempotencyKey: "legacy-key" }; ledger.mutations[0].key = legacy.idempotencyKey; ledger.mutations[0].hash = recordHash(legacy); writeRecord(path, ledger);
    const before = readFileSync(path); chmodSync(f.backups.recordDirectory, 0o500);
    try { expect(() => new UserSchedules(f.policy, f.backups, f.deps)).toThrow(); }
    finally { chmodSync(f.backups.recordDirectory, 0o700); }
    expect(readFileSync(path).equals(before)).toBe(true);
    const migrated = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => migrated.close());
    expect((migrated.command(f.alice, legacy) as UserSchedule).version).toBe(1);
    expect(() => migrated.command(f.alice, { ...legacy, configuration: { ...legacy.configuration, enabled: false } })).toThrow("changed");
    expect(() => migrated.command(f.alice, command)).toThrow("expired");
    const generation = migrated.overview(f.alice).mutationGeneration;
    migrated.close(); const again = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => again.close());
    expect(again.overview(f.alice).mutationGeneration).toBe(generation);
    expect(() => again.command(f.alice, { ...legacy, idempotencyKey: "never-seen-legacy-key", version: 1 })).toThrow("expired");
  });
  it("keeps expired complete publication as interrupted evidence and charges only its owner's quota", async () => {
    const f = fixture({ maxBytes: 1024 ** 2 });
    f.deps.exportDiscussions = () => ({ threads: [{ body: "x".repeat(700_000) }], replies: [] });
    f.save(); f.advance(); f.schedules.tick(); await f.backups.drain(); f.schedules.close();
    const path = join(f.backups.recordDirectory, "user-schedules.json"), ledger = readRecord(path, z.any())!;
    const file = ledger.executions[0].destination, before = readFileSync(file);
    ledger.executions[0].state = "running"; ledger.executions[0].hash = null; ledger.executions[0].bytes = 0; ledger.executions[0].finishedAt = null;
    writeRecord(path, ledger); f.advance(600_000);
    const restarted = new UserSchedules(f.policy, f.backups, f.deps); cleanup.push(() => restarted.close());
    expect(restarted.overview(f.alice).artifacts[0]).toMatchObject({ state: "interrupted", artifactAvailable: false });
    expect(() => restarted.command(f.alice, { action: "artifact", executionId: ledger.executions[0].executionId })).toThrow("forbidden");
    restarted.tick(); await f.backups.drain();
    expect(restarted.overview(f.alice).artifacts[0]).toMatchObject({ state: "failed", reason: "limit" });
    restarted.command(f.bob, f.input()); f.advance(); restarted.tick(); await f.backups.drain();
    expect(restarted.overview(f.bob).artifacts[0].state).toBe("succeeded");
    expect(readFileSync(file).equals(before)).toBe(true);
  });
});
