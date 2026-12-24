import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupOverview, BackupOperation, RestoreOperation, RestorePreview } from "../../src/shared/contracts/backups";
import type { ProjectListResult } from "../../src/shared/contracts/operations";
import type { CapacityDto } from "../../src/shared/contracts/system-results";
import type { TestRunFullStatus } from "../../src/shared/contracts/test-run-results";
import type { RuntimeReceipt } from "../../src/shared/contracts/runtime-results";
import { startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";

/**
 * D3-1e (#28) removed `GET /api/identity` and `POST /api/runtime/read`. An installation token is checked with
 * `session.describe`, carried in the fixture's own token header only (with Authorization too it would be two
 * credentials). The operations surface refuses every scoped `wts_` token in token mode whether it is live or not,
 * and D3-3b retired the legacy Knowledge route with its last cases, project archive, restore and runtime linking:
 * it answers the same 404 to every credential. So a scoped token is checked by opening a session on the legacy
 * `/mcp` listener, which authenticates it now and serves it no tool: a live credential opens one (the fixture closes
 * it again), an invalid one is refused before any session (401). The probe reads and writes nothing.
 */
const describeSession = (f: ControllerFixture, token: string) => f.requestResult<Record<string, unknown>>("/api/operations/session.describe", { method: "POST", headers: { "x-worktree-control-token": token }, body: "{}" });
const scopedProbe = (f: ControllerFixture, token: string) => f.legacyMcpSession(token);
const installationDescribed = { status: 200, body: { actor: { kind: "installation" }, mode: "token", listener: "api", fullAuthority: true } };
const installationRefused = { status: 401, body: { error: { category: "unauthenticated", reason: "invalid_credential" } } };
const scopedLive = { status: 200, message: null };
const scopedRefused = { status: 401, message: "A valid MCP bearer token is required." };
/** The retired legacy Knowledge route (D3-3b): a 404 before authentication for every credential and body. */
const retiredKnowledge = (f: ControllerFixture, token: string) => f.requestResult<Record<string, unknown>>("/api/knowledge", { method: "POST", headers: { Authorization: `Bearer ${token}`, "x-worktree-control-token": token }, body: JSON.stringify({ operation: "restore_project", input: { projectId: "ungranted-project", expectedRevision: 1_000_000, idempotencyKey: "scoped-probe" } }) });
/** Both removed routes are a 404 before authentication, whatever credential the exact headers carry: no old DTO, no fallback. */
async function expectRetiredClientRoutes(f: ControllerFixture, headers: Record<string, string>, label: string): Promise<void> {
  const probes = [["/api/identity", { method: "GET" }], ["/api/runtime/read", { method: "POST", body: JSON.stringify({ operation: "list-projects" }) }]] as const;
  for (const [path, init] of probes) {
    const result = await f.requestResult<Record<string, unknown>>(path, { ...init, headers });
    expect(result, `${label}: ${path}`).toEqual({ status: 404, ok: false, body: { code: "not_found" } });
  }
}

describe("operational backups in the packaged controller", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });
  it("routes explicit data/state directories and environment paths to the same running backup owner", async () => {
    fixture = await startControllerFixture(0, [], { backups: true });
    const key = "explicit-paths";
    const created = JSON.parse(await fixture.cli(["backup", "now", "--idempotency-key", key], {}, "flags")) as BackupOperation;
    const replay = JSON.parse(await fixture.cli(["backup", "now", "--idempotency-key", key])) as BackupOperation;
    expect(created.operationId).toBe(replay.operationId);
    expect(created.backupId).toBe(replay.backupId);
    await waitFor(async () => {
      const status = JSON.parse(await fixture!.cli(["backup", "status", "--idempotency-key", key], {}, "flags")) as BackupOperation;
      return status.state === "succeeded" ? status : null;
    }, 10000, () => "Explicit-path backup did not finish through the controller.");
    expect(JSON.parse(await fixture.cli(["backup", "list"], {}, "flags"))).toEqual(JSON.parse(await fixture.cli(["backup", "list"])));
  });
  it("restores during a gated start without waiting for readiness timeout or leaving owned processes", async () => {
    fixture = await startControllerFixture(1, [], { backups: true });
    const f = fixture, project = f.projects[0]!;
    const copy = await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: "before-start" }) });
    await waitFor(async () => {
      const status = await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "status", idempotencyKey: "before-start" }) });
      return status.state === "succeeded" ? status : null;
    }, 10000, () => "Backup did not complete.");
    await f.setMode(project, "gate");
    // runtime.start of the installation, unclaimed (D3-5; the legacy project operation route is retired).
    const starting = f.operation<RuntimeReceipt>("runtime.start", { registrationId: project.id, worktreePath: project.main });
    const pids = await waitFor(async () => { const pids = await f.ownedPids(project); return pids.length ? pids : null; }, 10000, () => "Gated start did not spawn its owned fixture.");
    const input = { action: "restore", backupId: copy.backupId, idempotencyKey: "cancel-start", confirmation: "replace-entire-installation" };
    const accepted = await f.request<RestoreOperation>("/api/backups", { method: "POST", body: JSON.stringify(input) });
    await f.recoverRestore();
    const completed=JSON.parse(await readFile(join(f.paths.data,"state.sqlite3.backup-operations","handoff.json"),"utf8")).payload as RestoreOperation;
    expect(completed).toMatchObject({operationId:accepted.operationId,state:"verified"});
    // The restore ends the gated start: never a completed receipt, whether it answers a refusal, a failed launch or nothing.
    const settled = await starting.catch(() => null);
    expect(settled !== null && settled.ok && settled.body.outcome === "completed").toBe(false);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });
  it("backs up live ownership via HTTP and CLI then performs one fenced whole-installation restore", async () => {
    // One synthetic agent seeded before the start, with one historical token written in the same offline pass by
    // the current installation actor (the token administration was removed in D3-1c).
    fixture = await startControllerFixture(1, [], { backups: true, agents: 1, agentTokenLabels: ["restore fixture"] });
    const f = fixture, project = f.projects[0]!, [principalId] = f.agentPrincipalIds, scopedCredential = f.agentTokens[0]!;
    expect(scopedCredential.principalId).toBe(principalId);
    // Positive controls before the copy: the live scoped token and the installation token that will be restored.
    expect(await scopedProbe(f, scopedCredential.token)).toEqual(scopedLive);
    // The retired Knowledge route no longer tells a live scoped token from anything else.
    expect(await retiredKnowledge(f, scopedCredential.token)).toEqual({ status: 404, ok: false, body: { code: "not_found" } });
    expect(await describeSession(f, f.installationToken)).toMatchObject(installationDescribed);
    const key = "live-copy";
    const copy = await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: key }) });
    const complete = await waitFor(async () => {
      const status = await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "status", idempotencyKey: key }) });
      return status.state === "succeeded" ? status : null;
    }, 10000, () => "Live backup did not finish.");
    expect(complete.operationId).toBe(copy.operationId);
    expect((await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: key }) })).operationId).toBe(copy.operationId);
    const cli = JSON.parse(await f.cli(["backup", "now", "--idempotency-key", "local-active"])) as BackupOperation;
    expect(cli.backupId).toMatch(/^backup-/);
    expect((JSON.parse(await f.cli(["backup", "now", "--idempotency-key", "local-active"])) as BackupOperation).operationId).toBe(cli.operationId);
    const preview = await f.request<RestorePreview>("/api/backups", { method: "POST", body: JSON.stringify({ action: "preview", backupId: copy.backupId }) });
    expect(preview.scope).toBe("entire-installation");
    expect((await f.operation("capacity.set", { enabled: true, limit: 1 })).status).toBe(200);
    expect(await f.operation<RuntimeReceipt>("runtime.start", { registrationId: project.id, worktreePath: project.main }))
      .toMatchObject({ status: 200, body: { outcome: "completed", runtime: { phase: "running" } } });
    const pids = await f.ownedPids(project);
    expect(pids.length).toBeGreaterThan(0);
    const mcp = await f.mcp(undefined, "/mcp/operations");
    const run = await mcp.call<TestRunFullStatus>("test_run_enqueue", { registrationId: project.id, worktreePath: project.main, presetId: "node:test:hold", idempotencyKey: "cancel-on-restore" });
    await waitFor(async () => (await f.testEvents(project)).some(event => event.event === "start") || null, 10000, () => "Owned finite fixture did not start.");
    const input = { action: "restore", backupId: copy.backupId, idempotencyKey: "whole-installation", confirmation: "replace-entire-installation" };
    const accepted = await f.request<RestoreOperation>("/api/backups", { method: "POST", body: JSON.stringify(input) });
    const previousToken=f.installationToken;
    await f.recoverRestore();
    const restored=JSON.parse(await readFile(join(f.paths.data,"state.sqlite3.backup-operations","handoff.json"),"utf8")).payload as RestoreOperation;
    expect(restored).toMatchObject({operationId:accepted.operationId,state:"verified"});
    expect(f.installationToken).not.toBe(previousToken);
    expect(await describeSession(f, previousToken)).toMatchObject(installationRefused);
    expect(await describeSession(f, f.installationToken)).toMatchObject(installationDescribed);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    expect((await f.testEvents(project)).some(event => event.event === "cancel")).toBe(true);
    expect(run.runId).toBeTruthy();
    expect(await f.operation<CapacityDto>("capacity.read", {})).toMatchObject({ status: 200, body: { enabled: false } });
    // The restore's quarantine clears every parent and the upgrade gives the registration a new one, so the old
    // project is listed too, empty.
    const listed = await f.operation<ProjectListResult>("project.list", {});
    expect(listed.status).toBe(200);
    expect(listed.body.items.map(item => item.registrations.length).sort()).toEqual([0, 1]);
    expect(listed.body.items.flatMap(item => item.registrations)).toMatchObject([{ registrationId: project.id, phase: "stopped" }]);
    expect(await scopedProbe(f, scopedCredential.token)).toEqual(scopedRefused);
    expect(await retiredKnowledge(f, scopedCredential.token)).toEqual({ status: 404, ok: false, body: { code: "not_found" } });
    // The removed routes answer the same 404 to the fresh, the stale and the revoked scoped credential alike.
    await expectRetiredClientRoutes(f, { "x-worktree-control-token": f.installationToken }, "fresh installation token");
    await expectRetiredClientRoutes(f, { "x-worktree-control-token": previousToken }, "pre-restore installation token");
    await expectRetiredClientRoutes(f, { Authorization: `Bearer ${scopedCredential.token}`, "x-worktree-control-token": scopedCredential.token }, "revoked scoped token");
    const policy = await f.request<BackupOverview>("/api/backups"); expect(policy.policy.uiActions).toEqual(["create", "restore"]); expect(policy.policy.intervalSeconds).toBeNull();
    expect((await f.operation("capacity.set", { enabled: true, limit: 2 })).status).toBe(200);
    const repeated=await f.requestResult("/api/backups",{method:"POST",headers:{Authorization:`Bearer ${previousToken}`,"x-worktree-control-token":previousToken},body:JSON.stringify(input)});expect(repeated.status).toBe(403);expect(repeated.body).toMatchObject({code:"backup_forbidden"});
    expect(await f.operation<CapacityDto>("capacity.read", {})).toMatchObject({ status: 200, body: { enabled: true, limit: 2 } });
    await mcp.close();
  });
  it("fences an offline CLI restore before listeners and resumes only through protected CLI with a fresh token",async()=>{
    fixture=await startControllerFixture(0,[],{backups:true});const f=fixture,old=f.installationToken;
    expect(await describeSession(f,old)).toMatchObject(installationDescribed);
    const copy=JSON.parse(await f.cli(["backup","now","--idempotency-key","offline-copy"])) as BackupOperation;
    await waitFor(async()=>{const result=JSON.parse(await f.cli(["backup","status","--idempotency-key","offline-copy"])) as BackupOperation;return result.state==="succeeded"?true:null;},10000,()=>"Offline fixture backup did not finish.");
    await f.stop();
    await f.cli(["backup","restore",join(f.paths.base,"backups",copy.backupId),"--idempotency-key","offline-restore"]);
    await expect(f.restart()).rejects.toThrow(/security_fence_recovery_required/);
    await f.recoverRestore();
    expect(f.installationToken).not.toBe(old);
    expect(await describeSession(f,old)).toMatchObject(installationRefused);
    expect(await describeSession(f,f.installationToken)).toMatchObject(installationDescribed);
    expect((await f.operation("project.list", {})).status).toBe(200);
  });
  it("defaults to disabled operations and refuses project authority and service-policy mutation", async () => {
    fixture = await startControllerFixture(0);
    const f = fixture;
    expect((await f.request<BackupOverview>("/api/backups")).policy).toMatchObject({ destinationConfigured: false, intervalSeconds: null, uiActions: [] });
    expect((await f.requestResult("/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: "denied" }) })).status).toBe(403);
    expect((await f.requestResult("/api/backups", { method: "PATCH", body: JSON.stringify({ intervalSeconds: 60 }) })).status).toBe(405);
    expect((await f.requestResult("/api/backups", { method: "POST", body: JSON.stringify({ action: "configure", uiActions: ["restore"] }) })).status).toBe(400);
  });
  it("resolves an active CLI relative backup in the operator cwd and returns safe missing restore status", async () => {
    fixture = await startControllerFixture(0, [], { backups: true });
    const f = fixture, cwd = await mkdtemp(join(tmpdir(), "backup-operator-cwd-"));
    try {
      const created = JSON.parse(await f.cli(["backup", "create", "./manual-copy", "--idempotency-key", "relative"], {}, "environment", cwd)) as BackupOperation;
      const completed = await waitFor(async () => {
        const status = JSON.parse(await f.cli(["backup", "status", "--idempotency-key", "relative"])) as BackupOperation;
        return ["succeeded", "failed", "interrupted"].includes(status.state) ? status : null;
      }, 10000, () => "Relative CLI backup did not finish.");
      expect(completed.state).toBe("succeeded");
      expect(JSON.parse(await readFile(join(cwd, "manual-copy", "manifest.json"), "utf8"))).toMatchObject({ formatVersion: 1 });
      await expect(f.cli(["backup", "status", created.backupId, "--idempotency-key", "missing-restore"])).rejects.toThrow("backup_invalid");
      const status = await f.requestResult("/api/backups", { method: "POST", body: JSON.stringify({ action: "status", backupId: created.backupId, idempotencyKey: "missing-restore" }) });
      expect(status.status).toBe(404);
      expect(status.body).toEqual({ code: "backup_invalid", error: "backup_invalid" });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});
