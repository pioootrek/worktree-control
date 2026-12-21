import { afterEach, describe, expect, it } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readFile, stat, writeFile } from "node:fs/promises";
import { userScheduleMutationKey, type UserExportResult, type UserSchedule, type UserScheduleOverview } from "../../src/shared/contracts/user-backups";
import type { BackupOperation, RestoreOperation } from "../../src/shared/contracts/backups";
import { startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";
import { issueLegacyAgentTokens } from "../support/legacy-agent-tokens";
import { writeLegacyKnowledgeGrants } from "../support/legacy-knowledge-grants";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
/**
 * Boot headroom of an export deadline set while the controller is stopped. In token mode a restarted controller
 * authorizes the owner actor stored in the ledger only after the owner presented its token to that process (OPEN-19),
 * so a positive export after a restart needs the owner's first request between readiness and the deadline. Restarts
 * of this fixture took 1 to 2 s in the integration runs; 6 s leaves margin under load. No fixture budget changes.
 */
const BOOT_HEADROOM_MS = 6_000;
/** The export budget, counted from the deadline: the 10 s the overdue variant counted from startup. */
const EXPORT_BUDGET_MS = 10_000;
interface LedgerExecution { executionId: string; state: string; reason: string | null; finishedAt: string | null; destination: string; hash: string | null; bytes: number; configuration: { id: string; actor: { credentialId: string } } }
interface LedgerPayload { schedules: Array<{ id: string; nextAt: number | null; reason: string | null }>; executions: LedgerExecution[] }
async function readLedger(path: string): Promise<LedgerPayload> { return (JSON.parse(await readFile(path, "utf8")) as { payload: LedgerPayload }).payload; }
/** Controlled offline ledger edit: only while the single controller is stopped, with the checksum the reader verifies. */
async function rewriteLedger(path: string, mutate: (payload: LedgerPayload) => void): Promise<void> {
  const ledger = JSON.parse(await readFile(path, "utf8")) as { payload: LedgerPayload; sha256: string }; mutate(ledger.payload);
  ledger.sha256 = createHash("sha256").update(JSON.stringify(canonical(ledger.payload))).digest("hex"); await writeFile(path, JSON.stringify(ledger), { mode: 0o600 });
}
/**
 * The owner's first request to the restarted controller, proven to precede the deadline, then the export it allows.
 * A denied or failed result stops the wait at once with its reason instead of running out the budget.
 */
async function exportAfterReauthentication(overview: () => Promise<UserScheduleOverview>, dueAt: number): Promise<UserExportResult> {
  const before = await overview();
  const answeredAt = Date.now();
  if (answeredAt >= dueAt) throw new Error(`The owner first authenticated ${answeredAt - dueAt} ms after the export deadline: the ${BOOT_HEADROOM_MS} ms boot headroom was exhausted.`);
  // Not yet due, nothing denied at startup, and the stored owner actor passes the current check in this process.
  expect(before.artifacts).toEqual([]);
  expect(before.schedules[0]).toMatchObject({ nextAt: new Date(dueAt).toISOString(), reason: null });
  let last = "no execution";
  return waitFor(async () => {
    const data = await overview(), latest = data.artifacts[0];
    last = latest ? `${latest.state} (${latest.reason ?? "no reason"})` : "no execution";
    if (!latest || latest.state === "queued" || latest.state === "running") return null;
    if (latest.state === "succeeded") return latest;
    throw new Error(`User export ended ${last}; schedule reason ${data.schedules[0]?.reason ?? "none"}.`);
  }, dueAt - Date.now() + EXPORT_BUDGET_MS, () => `User export did not finish; last observed ${last}.`);
}
/** Exact unauthenticated S4u answer: 403 with the safe code only, never schedule data (handleUserBackupHttp null actor). */
async function expectUserBackupsForbidden(f: ControllerFixture, token: string): Promise<void> {
  const result = await f.requestResult("/api/user-backups", { headers: { Authorization: `Bearer ${token}` } });
  expect(result.status).toBe(403);
  expect(result.body).toEqual({ code: "forbidden", error: "forbidden" });
}
/**
 * D3-1e (#28) removed `GET /api/identity` and `POST /api/runtime/read`. An installation token is checked with
 * `session.describe`, carried in the fixture's own token header only (with Authorization too it would be two
 * credentials). The operations surface refuses every scoped `wts_` token in token mode whether it is live or not,
 * and D3-3b retired the legacy Knowledge route with its last cases (project archive, restore and runtime linking):
 * a 404 for every credential. Two read-only probes replace its stale `restore_project`:
 *
 * - The credential: a session on the legacy `/mcp` listener, which authenticates a scoped token now and serves it
 *   no tool. A live token opens one (the fixture closes it again); an invalid one is refused before any session.
 * - The grant: its one remaining consumer, the S4u route, whose overview lists each policy project the owner may
 *   read and export. A live owner without the grant sees none; a granted one sees the scheduled project. A request
 *   without an authenticated actor gets the uniform 403, so that answer alone never tells the two causes apart.
 */
const describeSession = (f: ControllerFixture, token: string) => f.requestResult<Record<string, unknown>>("/api/operations/session.describe", { method: "POST", headers: { "x-worktree-control-token": token }, body: "{}" });
const installationDescribed = { status: 200, body: { actor: { kind: "installation" }, mode: "token", listener: "api", fullAuthority: true } };
const installationRefused = { status: 401, body: { error: { category: "unauthenticated", reason: "invalid_credential" } } };
const credentialLive = { status: 200, message: null };
const credentialRefused = { status: 401, message: "A valid MCP bearer token is required." };
const grantOverview = (f: ControllerFixture, token: string) => f.requestResult<UserScheduleOverview>("/api/user-backups", { headers: { Authorization: `Bearer ${token}` } });
/** The overview of an authenticated owner without the grant: no exportable project and so no target. */
const ungranted = { status: 200, ok: true, body: expect.objectContaining({ projects: [], targets: [] }) };
const grantedOverview = (projectId: string) => ({ status: 200, ok: true, body: expect.objectContaining({ projects: [{ id: projectId, name: "Scheduled discussions" }], targets: ["local"] }) });
/** Both removed routes are a 404 before authentication, whatever credential the exact headers carry: no old DTO, no fallback. */
async function expectRetiredClientRoutes(f: ControllerFixture, headers: Record<string, string>, label: string): Promise<void> {
  const probes = [["/api/identity", { method: "GET" }], ["/api/runtime/read", { method: "POST", body: JSON.stringify({ operation: "list-projects" }) }]] as const;
  for (const [path, init] of probes) {
    const result = await f.requestResult<Record<string, unknown>>(path, { ...init, headers });
    expect(result, `${label}: ${path}`).toEqual({ status: 404, ok: false, body: { code: "not_found" } });
  }
}
describe("S4u in built controller", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });
  it("defaults off and installation credentials cannot become a schedule owner", async () => {
    // The agent's historical token is written before the start by the current installation actor (D3-1c).
    fixture = await startControllerFixture(0, [], { agents: 1, agentTokenLabels: ["default-off owner"] });
    const f = fixture, [principalId] = f.agentPrincipalIds, owner = f.agentTokens[0]!;
    expect(owner.principalId).toBe(principalId);
    expect((await f.requestResult("/api/user-backups", { headers: { Authorization: `Bearer ${f.installationToken}` } })).status).toBe(403);
    const overview = await f.request<UserScheduleOverview>("/api/user-backups", { headers: { Authorization: `Bearer ${owner.token}` } });
    expect(overview.policy.enabled).toBe(false); expect(overview.targets).toEqual([]);
  });
  it("exports through the shared executor across restart and revalidates after actual SQLite rollback", async () => {
    // The schedule owner is a synthetic agent seeded before the start, so every backup below contains it. Its
    // historical token is written in the same offline pass by the current installation actor (D3-1c removed the
    // token administration); later tokens come only from the fresh installation token of each recovery.
    fixture = await startControllerFixture(0, [], { userBackups: true, backups: true, agents: 1, agentTokenLabels: ["schedule owner"] });
    const f = fixture, projectId = f.userBackupProjectId!, principal = { id: f.agentPrincipalIds[0]! }, issued = f.agentTokens[0]!;
    expect(issued.principalId).toBe(principal.id);
    const retiredAdmin = (body: unknown) => f.requestResult<Record<string, unknown>>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${f.installationToken}` }, body: JSON.stringify(body) });
    // The grant administration was removed (D3-1b): the legacy grant the S4u consumer reads (`knowledge:read` and
    // `knowledge:export`) is written offline by the current installation actor through the store writer, on the
    // stopped fixture only. The grant row keeps the released permission set, `knowledge:write` included.
    const grant = { principalId: principal.id, projectId, permissions: ["knowledge:read", "knowledge:write", "knowledge:export"] as const };
    const grantProbe = (token: string) => grantOverview(f, token);
    const granted = grantedOverview(projectId);
    // The restored grant row as the fenced resume leaves it: still stored, revoked.
    const quarantinedGrant = { principalId: principal.id, projectId, permissions: ["knowledge:export", "knowledge:read", "knowledge:write"], revokedAt: expect.any(String) };
    // Negative control: the issued token is live but alone exports nothing; positive control after the offline grant.
    expect(await f.legacyMcpSession(issued.token)).toEqual(credentialLive);
    expect(await grantProbe(issued.token)).toMatchObject(ungranted);
    await f.stop(); await f.writeLegacyKnowledgeGrants([grant]); await f.restart();
    const firstGranted = await grantProbe(issued.token);
    expect(firstGranted).toMatchObject(granted);
    // The probe writes nothing: a repeat reads the same overview.
    expect((await grantProbe(issued.token)).body).toEqual(firstGranted.body);
    const api = <T>(input?: unknown, token = issued.token) => f.request<T>("/api/user-backups", { headers: { Authorization: `Bearer ${token}` }, ...(input ? { method: "POST", body: JSON.stringify(input) } : {}) });
    // Content runs on the operations surface (D3-2b), where token mode accepts only the installation token; the
    // export below still runs as the schedule owner under its legacy grant.
    const content = await f.requestResult<{ thread: { projectId: string } }>("/api/operations/knowledge.create_thread", { method: "POST", headers: { "x-worktree-control-token": f.installationToken, "Idempotency-Key": "content" }, body: JSON.stringify({ projectId, title: "Exported discussion", body: "S4u content" }) });
    expect(content).toMatchObject({ status: 200, body: { thread: { projectId } } });
    const copy = await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: "before-schedule" }) });
    await waitFor(async () => (await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "status", idempotencyKey: "before-schedule" }) })).state === "succeeded" ? true : null, 10000, () => "Service backup did not finish.");
    const generation = (await api<UserScheduleOverview>()).mutationGeneration, id = randomUUID();
    const input = { action: "save", id, version: 0, idempotencyKey: userScheduleMutationKey(generation, id, 0, randomUUID()), configuration: { projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 } };
    const saved = await api<UserSchedule>(input); expect(saved.ownerId).toBe(principal.id);
    expect((await api<UserSchedule>(input)).id).toBe(saved.id);
    // Consume the first key's version and compact its receipt before real restores.
    for (let version = 1; version <= 4; version++) await api<UserSchedule>({ ...input, version, idempotencyKey: userScheduleMutationKey(generation, id, version, randomUUID()) });
    // Controlled fixture deadline setup while the single controller is stopped. The deadline lies just after the
    // restart: the owner reauthenticates to the new process first, as token mode requires (an overdue start is denied,
    // proven in its own test below).
    const databasePath = (await f.cli(["config", "path"])).trim();
    await f.stop();
    const path = `${databasePath}.backup-operations/user-schedules.json`;
    const dueAt = Date.now() + BOOT_HEADROOM_MS;
    await rewriteLedger(path, payload => { payload.schedules[0]!.nextAt = dueAt; });
    await f.restart();
    const run = await exportAfterReauthentication(() => api<UserScheduleOverview>(), dueAt);
    expect((await api<UserScheduleOverview>()).artifacts).toHaveLength(1);
    expect(JSON.stringify(await api({ action: "artifact", executionId: run.executionId }))).toContain("S4u content");
    const restore = { action: "restore", backupId: copy.backupId, idempotencyKey: "rollback-before-schedule", confirmation: "replace-entire-installation" };
    const preRestoreInstallationToken = f.installationToken;
    const accepted = await f.request<RestoreOperation>("/api/backups", { method: "POST", body: JSON.stringify(restore) });
    // The restore fences the controller; only the protected offline ceremony resumes it. Its stopped window, after
    // the fresh installation token exists, is the only place the post-restore token is issued.
    const [fresh] = await f.recoverRestore({ agentTokens: [{ principalId: principal.id, label: "post-restore" }] });
    if (!fresh) throw new Error("The recovery issued no post-restore token.");
    expect(fresh.principalId).toBe(principal.id);
    expect(fresh.credentialId).not.toBe(issued.credentialId);
    const handoff = JSON.parse(await readFile(join(f.paths.data, "state.sqlite3.backup-operations", "handoff.json"), "utf8")).payload as RestoreOperation;
    expect(handoff).toMatchObject({ operationId: accepted.operationId, state: "verified" });
    // The fenced resume revoked every credential and grant: the legacy MCP listener rejects the old token as a credential (401).
    expect(await f.legacyMcpSession(issued.token)).toEqual(credentialRefused);
    // The token issued in the ceremony authenticates: it reaches the grant check and exports nothing before the regrant below.
    expect(await f.legacyMcpSession(fresh.token)).toEqual(credentialLive);
    expect(await grantProbe(fresh.token)).toMatchObject(ungranted);
    // The S4u route answers every request without an authenticated actor with one uniform safe 403.
    await expectUserBackupsForbidden(f, issued.token);
    // The restored installation verifier is quarantined too; only the token generated after the ceremony works.
    expect(f.installationToken).not.toBe(preRestoreInstallationToken);
    // The current installation token is the positive control.
    expect(await describeSession(f, f.installationToken)).toMatchObject(installationDescribed);
    expect(await describeSession(f, preRestoreInstallationToken)).toMatchObject(installationRefused);
    // The removed routes answer the same 404 to the current, the stale and the revoked credential alike.
    await expectRetiredClientRoutes(f, { "x-worktree-control-token": f.installationToken }, "current installation token");
    await expectRetiredClientRoutes(f, { "x-worktree-control-token": preRestoreInstallationToken }, "pre-restore installation token");
    await expectRetiredClientRoutes(f, { Authorization: `Bearer ${issued.token}`, "x-worktree-control-token": issued.token }, "revoked scoped token");
    // Regrant and reissue are explicit protected acts after a resume. The retired HTTP grant and token actions stay
    // refused even for the current installation: the whole route is a 404 before authentication (D3-3b). The
    // restored agent is still active and got a token in the ceremony, but exports nothing until the current
    // installation grants it again.
    for (const body of [{ action: "grant-knowledge", ...grant }, { action: "issue-agent-token", principalId: principal.id, label: "retired" }, { action: "revoke-token", credentialId: fresh.credentialId }]) {
      expect(await retiredAdmin(body), body.action).toEqual({ status: 404, ok: false, body: { code: "not_found" } });
    }
    expect(await f.legacyMcpSession(fresh.token)).toEqual(credentialLive);
    expect(await grantProbe(fresh.token)).toMatchObject(ungranted);
    // Offline, on the stopped fixture: the quarantine revoked the restored grant and token, and the pre-restore
    // installation token can author neither a new grant nor a new token; only the current installation actor does.
    await f.stop();
    const tokenStates = async () => (await f.legacyAgentCredentials(principal.id)).map(({ id, status, revokedAt }) => ({ id, status, revoked: revokedAt !== null }))
      .sort((left, right) => left.id.localeCompare(right.id));
    const afterServiceRestore = [{ id: issued.credentialId, status: "revoked", revoked: true }, { id: fresh.credentialId, status: "active", revoked: false }]
      .sort((left, right) => left.id.localeCompare(right.id));
    expect(await f.legacyKnowledgeGrants(principal.id)).toEqual([quarantinedGrant]);
    expect(await tokenStates()).toEqual(afterServiceRestore);
    expect(() => writeLegacyKnowledgeGrants(f.paths, preRestoreInstallationToken, [grant])).toThrow("Only the current installation token");
    expect(() => issueLegacyAgentTokens(f.paths, preRestoreInstallationToken, [{ principalId: principal.id, label: "stale" }])).toThrow("Only the current installation token");
    expect(await f.legacyKnowledgeGrants(principal.id)).toEqual([quarantinedGrant]);
    expect(await tokenStates()).toEqual(afterServiceRestore);
    await f.writeLegacyKnowledgeGrants([grant]);
    await f.restart();
    expect(await grantProbe(fresh.token)).toMatchObject(granted);
    const after = await api<UserScheduleOverview>(undefined, fresh.token);
    expect(after.schedules[0]).toMatchObject({ id: saved.id, version: 5, reason: "forbidden" });
    expect(after.mutationGeneration).toBe(generation);
    const expired = await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${fresh.token}` }, body: JSON.stringify(input) });
    expect(expired.status).toBe(410); expect(expired.body).toMatchObject({ code: "expired" });
    expect(after.artifacts).toHaveLength(1); expect(after.artifacts[0].executionId).toBe(run.executionId);
    const updated = await api<UserSchedule>({ ...input, version: 5, idempotencyKey: userScheduleMutationKey(generation, id, 5, randomUUID()) }, fresh.token);
    expect(updated.version).toBe(6); expect(updated.reason).toBeNull();
    const invalid = await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${fresh.token}` }, body: JSON.stringify({ ...input, ownerId: "foreign" }) });
    expect(invalid.status).toBe(400);
    const result: UserExportResult = (await api<UserScheduleOverview>(undefined, fresh.token)).artifacts[0]; expect(result.executionId).toBe(run.executionId);
    await f.stop();
    await f.cli(["backup", "restore", join(dirname(dirname(databasePath)), "backups", copy.backupId), "--idempotency-key", "offline-rollback"]);
    // The offline restore fences the controller at startup; the protected ceremony resumes it.
    const postServiceInstallationToken = f.installationToken;
    await expect(f.restart()).rejects.toThrow(/security_fence_recovery_required/);
    // Exactly the fail-closed exit of the fenced startup, not a crash or a signal.
    expect(f.processState()).toMatchObject({ code: 1, signal: null });
    // Nothing authors a token into the fenced, restored store before the ceremony generates a fresh installation
    // token: the fenced opening or, failing that, the installation check refuses the pre-restore token (whose
    // verifier the copy holds) and the post-service one, both before any write.
    for (const stale of [preRestoreInstallationToken, postServiceInstallationToken]) {
      expect(() => issueLegacyAgentTokens(f.paths, stale, [{ principalId: principal.id, label: "stale" }])).toThrow(/security_fence_recovery_required|Only the current installation token/);
    }
    const [postOffline] = await f.recoverRestore({ agentTokens: [{ principalId: principal.id, label: "post-offline-restore" }] });
    if (!postOffline) throw new Error("The recovery issued no post-offline-restore token.");
    expect(postOffline.credentialId).not.toBe(fresh.credentialId);
    // Offline restore resurrected the old database credential, but the fenced resume revoked it again.
    expect(await f.legacyMcpSession(issued.token)).toEqual(credentialRefused);
    // The post-service-restore token is absent from the rolled-back database; the legacy MCP listener proves it, S4u stays uniform.
    expect(await f.legacyMcpSession(fresh.token)).toEqual(credentialRefused);
    expect(await f.legacyMcpSession(postOffline.token)).toEqual(credentialLive);
    expect(await grantProbe(postOffline.token)).toMatchObject(ungranted);
    await expectUserBackupsForbidden(f, issued.token);
    await expectUserBackupsForbidden(f, fresh.token);
    expect(await describeSession(f, f.installationToken)).toMatchObject(installationDescribed);
    for (const stale of [preRestoreInstallationToken, postServiceInstallationToken]) {
      expect(await describeSession(f, stale)).toMatchObject(installationRefused);
      await expectRetiredClientRoutes(f, { "x-worktree-control-token": stale }, "stale installation token after the offline restore");
    }
    // The token issued in this ceremony, before any regrant, exports nothing.
    expect(await grantProbe(postOffline.token)).toMatchObject(ungranted);
    await f.stop();
    expect(await f.legacyKnowledgeGrants(principal.id)).toEqual([quarantinedGrant]);
    // The rolled-back store never held the post-service-restore token; the restored one is revoked again.
    expect(await tokenStates()).toEqual([{ id: issued.credentialId, status: "revoked", revoked: true }, { id: postOffline.credentialId, status: "active", revoked: false }]
      .sort((left, right) => left.id.localeCompare(right.id)));
    for (const stale of [preRestoreInstallationToken, postServiceInstallationToken]) {
      expect(() => writeLegacyKnowledgeGrants(f.paths, stale, [grant])).toThrow("Only the current installation token");
      expect(() => issueLegacyAgentTokens(f.paths, stale, [{ principalId: principal.id, label: "stale" }])).toThrow("Only the current installation token");
    }
    await f.writeLegacyKnowledgeGrants([grant]);
    await f.restart();
    const offlineOverview = await api<UserScheduleOverview>(undefined, postOffline.token);
    expect(offlineOverview.schedules[0]).toMatchObject({ id: saved.id, version: 6, reason: "forbidden" });
    expect(offlineOverview.mutationGeneration).toBe(generation);
    const expiredOffline = await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${postOffline.token}` }, body: JSON.stringify(input) });
    expect(expiredOffline.status).toBe(410); expect(expiredOffline.body).toMatchObject({ code: "expired" });
    expect(offlineOverview.artifacts[0].executionId).toBe(run.executionId);
    expect((await api<UserSchedule>({ ...input, version: 6, idempotencyKey: userScheduleMutationKey(generation, id, 6, randomUUID()) }, postOffline.token)).version).toBe(7);
  });
  it("denies an export overdue at a token-mode restart, before the owner presents its token again, and runs nothing in its place", async () => {
    fixture = await startControllerFixture(0, [], { userBackups: true, agents: 1, agentTokenLabels: ["overdue owner"] });
    const f = fixture, projectId = f.userBackupProjectId!, owner = f.agentTokens[0]!;
    expect(owner.principalId).toBe(f.agentPrincipalIds[0]);
    await f.stop();
    await f.writeLegacyKnowledgeGrants([{ principalId: owner.principalId, projectId, permissions: ["knowledge:read", "knowledge:write", "knowledge:export"] }]);
    await f.restart();
    const api = <T>(input?: unknown) => f.request<T>("/api/user-backups", { headers: { Authorization: `Bearer ${owner.token}` }, ...(input ? { method: "POST", body: JSON.stringify(input) } : {}) });
    const id = randomUUID(), generation = (await api<UserScheduleOverview>()).mutationGeneration;
    const saved = await api<UserSchedule>({ action: "save", id, version: 0, idempotencyKey: userScheduleMutationKey(generation, id, 0, randomUUID()), configuration: { projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 } });
    // Positive control in the process the owner authenticated to: grant, policy and stored actor all pass.
    expect(saved).toMatchObject({ id, ownerId: owner.principalId, version: 1, reason: null });
    const databasePath = (await f.cli(["config", "path"])).trim(), path = `${databasePath}.backup-operations/user-schedules.json`;
    await f.stop();
    await rewriteLedger(path, payload => { payload.schedules[0]!.nextAt = Date.now() - 86400_000; });
    await f.restart();
    // Observed in the ledger only, never with the owner's token, so nothing reauthenticates the owner before the
    // startup tick. A success here would be the retained actor authorizing by its ID alone.
    const denied = await waitFor(async () => {
      const execution = (await readLedger(path)).executions.find(value => value.configuration.id === id);
      return execution && execution.state !== "queued" && execution.state !== "running" ? execution : null;
    }, EXPORT_BUDGET_MS, () => "The overdue startup tick recorded no outcome.");
    expect(denied).toMatchObject({ state: "denied", reason: "forbidden", hash: null, bytes: 0, configuration: { id, actor: { credentialId: owner.credentialId } } });
    await expect(stat(denied.destination)).rejects.toMatchObject({ code: "ENOENT" });
    // The denial moved the deadline a whole interval on: no retry can run on the stale actor within this test.
    const schedule = (await readLedger(path)).schedules.find(value => value.id === id)!;
    expect(schedule.reason).toBe("forbidden");
    expect(schedule.nextAt! - Date.parse(denied.finishedAt!)).toBeGreaterThan(59_000);
    // Presenting the token again shows the owner the same denial, and only it; no export took its place.
    const after = await api<UserScheduleOverview>();
    expect(after.artifacts).toEqual([expect.objectContaining({ executionId: denied.executionId, state: "denied", reason: "forbidden", artifactAvailable: false })]);
    expect(after.schedules[0]).toMatchObject({ id, version: 1, reason: "forbidden", lastResult: { executionId: denied.executionId, state: "denied" } });
    const artifact = await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${owner.token}` }, body: JSON.stringify({ action: "artifact", executionId: denied.executionId }) });
    expect(artifact).toMatchObject({ status: 403, body: { code: "forbidden", error: "forbidden" } });
    expect((await readLedger(path)).executions.map(value => value.executionId)).toEqual([denied.executionId]);
  });
});
