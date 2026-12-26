import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupJobDto, BackupResult, RestoreJobDto } from "../../src/shared/contracts/backup-results";
import type { ProjectListResult } from "../../src/shared/contracts/operations";
import type { CapacityDto } from "../../src/shared/contracts/system-results";
import type { TestRunFullStatus } from "../../src/shared/contracts/test-run-results";
import type { RuntimeReceipt } from "../../src/shared/contracts/runtime-results";
import { ACCOUNT_ORIGIN, accountBrowser, completedCopy, emitAuthenticationProvider, requestRestore, restoreHandoff, startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";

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
/** The removed routes are a 404 before authentication, whatever credential the exact headers carry: no old DTO, no fallback. */
async function expectRetiredClientRoutes(f: ControllerFixture, headers: Record<string, string>, label: string): Promise<void> {
  const probes = [["/api/backups", { method: "GET" }], ["/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: "retired" }) }], ["/api/identity", { method: "GET" }], ["/api/runtime/read", { method: "POST", body: JSON.stringify({ operation: "list-projects" }) }]] as const;
  for (const [path, init] of probes) {
    const result = await f.requestResult<Record<string, unknown>>(path, { ...init, headers });
    expect(result, `${label}: ${path}`).toEqual({ status: 404, ok: false, body: { code: "not_found" } });
  }
}

const CONFIRMED = ["--confirm", "replace-entire-installation"];
const refused = (status: number, reason: string) => ({ status, ok: false, body: { error: { reason } } });
/** A refused CLI command: exit 1, nothing on stdout, and the public error as the last line of stderr. */
async function cliRefusal(f: ControllerFixture, args: string[]) {
  const result = await f.cliResult(["backup", ...args]);
  expect({ code: result.code, stdout: result.stdout }, args.join(" ")).toEqual({ code: 1, stdout: "" });
  return (JSON.parse(result.stderr.trim().split("\n").at(-1)!) as { error: Record<string, unknown> }).error;
}

describe("operational backups in the packaged controller", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });
  it("routes explicit data/state directories and environment paths to the same running backup owner", async () => {
    fixture = await startControllerFixture(0, [], { backups: true });
    const key = "explicit-paths";
    const created = JSON.parse(await fixture.cli(["backup", "create", "--idempotency-key", key], {}, "flags")) as BackupJobDto;
    const replay = JSON.parse(await fixture.cli(["backup", "create", "--idempotency-key", key])) as BackupJobDto;
    expect(created.operationId).toBe(replay.operationId);
    expect(created.backupId).toBe(replay.backupId);
    await waitFor(async () => {
      const status = JSON.parse(await fixture!.cli(["backup", "status", "--idempotency-key", key, "--request", "create"], {}, "flags")) as BackupJobDto;
      return status.state === "succeeded" ? status : null;
    }, 10000, () => "Explicit-path backup did not finish through the controller.");
    expect(JSON.parse(await fixture.cli(["backup", "overview"], {}, "flags"))).toEqual(JSON.parse(await fixture.cli(["backup", "overview"])));
  });
  it("restores during a gated start without waiting for readiness timeout or leaving owned processes", async () => {
    fixture = await startControllerFixture(1, [], { backups: true });
    const f = fixture, project = f.projects[0]!;
    const copy = await completedCopy(f, "before-start");
    await f.setMode(project, "gate");
    // runtime.start of the installation, unclaimed (D3-5; the legacy project operation route is retired).
    const starting = f.operation<RuntimeReceipt>("runtime.start", { registrationId: project.id, worktreePath: project.main });
    const pids = await waitFor(async () => { const pids = await f.ownedPids(project); return pids.length ? pids : null; }, 10000, () => "Gated start did not spawn its owned fixture.");
    const accepted = await requestRestore(f, copy.backupId, "cancel-start");
    expect(accepted.status).toBe(200);
    await f.recoverRestore();
    expect(await restoreHandoff(f)).toMatchObject({ operationId: accepted.body.operationId, state: "verified" });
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
    const copy = await completedCopy(f, key);
    expect((await f.operation<BackupJobDto>("backup.create", {}, { key })).body.operationId).toBe(copy.operationId);
    const byKey = await f.operation<BackupResult<"backup.status">>("backup.status", { idempotencyKey: key, request: "create" });
    expect(byKey).toMatchObject({ status: 200, body: { kind: "create", operationId: copy.operationId, backupId: copy.backupId, state: "succeeded" } });
    // The same key given to a restore names no request.
    expect(await f.operation("backup.status", { idempotencyKey: key, request: "restore" })).toMatchObject(refused(404, "backup_not_found"));
    const cli = JSON.parse(await f.cli(["backup", "create", "--idempotency-key", "local-active"])) as BackupJobDto;
    expect(cli.backupId).toMatch(/^backup-/);
    expect((JSON.parse(await f.cli(["backup", "create", "--idempotency-key", "local-active"])) as BackupJobDto).operationId).toBe(cli.operationId);
    const preview = await f.operation<BackupResult<"backup.preview">>("backup.preview", { backupId: copy.backupId });
    expect(preview).toMatchObject({ status: 200, body: { backup: { id: copy.backupId, verification: "verified" }, scope: "entire-installation", attachments: 0,
      invalidatesCredentials: true, stopsManagedProcessesAndTests: true, needsOperatorOnHost: true } });
    expect(JSON.stringify(preview.body)).not.toContain(f.paths.base);
    expect((await f.operation("capacity.set", { enabled: true, limit: 1 })).status).toBe(200);
    expect(await f.operation<RuntimeReceipt>("runtime.start", { registrationId: project.id, worktreePath: project.main }))
      .toMatchObject({ status: 200, body: { outcome: "completed", runtime: { phase: "running" } } });
    const pids = await f.ownedPids(project);
    expect(pids.length).toBeGreaterThan(0);
    const mcp = await f.mcp(undefined, "/mcp/operations");
    const run = await mcp.call<TestRunFullStatus>("test_run_enqueue", { registrationId: project.id, worktreePath: project.main, presetId: "node:test:hold", idempotencyKey: "cancel-on-restore" });
    await waitFor(async () => (await f.testEvents(project)).some(event => event.event === "start") || null, 10000, () => "Owned finite fixture did not start.");
    // Neither a wrong confirmation nor a path of the host starts anything over HTTP.
    expect(await f.operation("backup.restore", { backupId: copy.backupId, confirmation: "yes" }, { key: "wrong" })).toMatchObject(refused(400, "invalid_backup_input"));
    expect(await f.operation("backup.restore", { path: join(f.paths.base, "backups", copy.backupId), confirmation: "replace-entire-installation" }, { key: "path" })).toMatchObject(refused(403, "backup_path_not_permitted"));
    // The answer is delivered in full before the controller drains; it then exits at the fence of the restored database.
    const accepted = await requestRestore(f, copy.backupId, "whole-installation");
    expect(accepted).toEqual({ status: 200, ok: true, body: { operationId: expect.any(String), backupId: copy.backupId, state: "requested", createdAt: expect.any(String) } });
    const { operationId } = accepted.body, previousToken = f.installationToken;
    await f.recoverRestore();
    expect(await restoreHandoff(f)).toMatchObject({ format: 3, principal: { kind: "installation" }, operationId, state: "verified" });
    // The outcome is readable afterwards by its ID and by the key: the new token is the same installation.
    for (const request of [{ operationId }, { idempotencyKey: "whole-installation", request: "restore" }]) {
      expect(await f.operation("backup.status", request)).toEqual({ status: 200, ok: true, body: { kind: "restore", operationId, backupId: copy.backupId, state: "verified", createdAt: accepted.body.createdAt } });
    }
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
    const overview = await f.operation<BackupResult<"backup.overview">>("backup.overview", {});
    expect(overview).toMatchObject({ status: 200, body: { policy: { destinations: [{ id: "default" }], networkActions: ["create", "restore"], intervalSeconds: null } } });
    expect(overview.body.copies.map(item => item.id)).toContain(copy.backupId); expect(JSON.stringify(overview.body)).not.toContain(f.paths.base);
    expect((await f.operation("capacity.set", { enabled: true, limit: 2 })).status).toBe(200);
    // Repeating the request restores nothing again: the old token is refused, the new one reads the finished restore.
    expect(await requestRestore(f, copy.backupId, "whole-installation", previousToken)).toMatchObject(refused(401, "invalid_credential"));
    expect(await requestRestore(f, copy.backupId, "whole-installation")).toMatchObject({ status: 200, body: { operationId, state: "verified" } });
    expect(await f.operation<CapacityDto>("capacity.read", {})).toMatchObject({ status: 200, body: { enabled: true, limit: 2 } });
    await mcp.close();
  });
  it("fences an offline CLI restore before listeners and resumes only through protected CLI with a fresh token",async()=>{
    fixture=await startControllerFixture(0,[],{backups:true});const f=fixture,old=f.installationToken;
    expect(await describeSession(f,old)).toMatchObject(installationDescribed);
    const copy=JSON.parse(await f.cli(["backup","create","--idempotency-key","offline-copy"])) as BackupJobDto;
    await waitFor(async()=>{const result=JSON.parse(await f.cli(["backup","status","--idempotency-key","offline-copy","--request","create"])) as BackupJobDto;return result.state==="succeeded"?true:null;},10000,()=>"Offline fixture backup did not finish.");
    await f.stop();
    await f.cli(["backup","restore",join(f.paths.base,"backups",copy.backupId),...CONFIRMED,"--idempotency-key","offline-restore"]);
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
    const overview = await f.operation<BackupResult<"backup.overview">>("backup.overview", {});
    expect(overview).toMatchObject({ status: 200, body: { policy: { destinations: [], intervalSeconds: null, networkActions: [] }, copies: [], operations: [] } });
    expect(await f.operation("backup.create", {}, { key: "denied" })).toMatchObject(refused(409, "backup_policy"));
    const absent = "backup-00000000-0000-4000-8000-000000000000";
    expect(await requestRestore(f, absent, "denied")).toMatchObject(refused(409, "backup_policy"));
    // The local operator is not limited by the network policy, but has no destination here either.
    expect(await cliRefusal(f, ["create", "--idempotency-key", "denied-locally"])).toMatchObject({ category: "conflict", reason: "backup_destination_not_configured", effect: "not_started" });
    // No input carries a policy, and the retired route answers every method and body alike.
    expect(await f.operation("backup.overview", { intervalSeconds: 60 })).toMatchObject(refused(400, "invalid_backup_input"));
    expect(await f.operation("backup.create", { uiActions: ["restore"] }, { key: "configure" })).toMatchObject(refused(400, "invalid_backup_input"));
    for (const init of [{ method: "GET" }, { method: "PATCH", body: JSON.stringify({ intervalSeconds: 60 }) }, { method: "POST", body: JSON.stringify({ action: "configure", uiActions: ["restore"] }) }]) {
      expect(await f.requestResult("/api/backups", init), init.method).toEqual({ status: 404, ok: false, body: { code: "not_found" } });
    }
    expect((await f.operation<BackupResult<"backup.overview">>("backup.overview", {})).body).toEqual(overview.body);
  });
  it("resolves an active CLI relative backup in the operator cwd and returns safe missing restore status", async () => {
    fixture = await startControllerFixture(0, [], { backups: true });
    const f = fixture, cwd = await mkdtemp(join(tmpdir(), "backup-operator-cwd-"));
    try {
      const created = JSON.parse(await f.cli(["backup", "create", "./manual-copy", "--idempotency-key", "relative"], {}, "environment", cwd)) as BackupJobDto;
      const completed = await waitFor(async () => {
        const status = JSON.parse(await f.cli(["backup", "status", "--idempotency-key", "relative", "--request", "create"])) as BackupJobDto;
        return ["succeeded", "failed", "interrupted"].includes(status.state) ? status : null;
      }, 10000, () => "Relative CLI backup did not finish.");
      expect(completed.state).toBe("succeeded");
      expect(JSON.parse(await readFile(join(cwd, "manual-copy", "manifest.json"), "utf8"))).toMatchObject({ formatVersion: 1 });
      // A copy written to the operator's path has no catalogue entry.
      expect((await f.operation<BackupResult<"backup.overview">>("backup.overview", {})).body.copies.map(copy => copy.id)).not.toContain(created.backupId);
      expect(await cliRefusal(f, ["status", "--idempotency-key", "missing-restore", "--request", "restore"])).toMatchObject({ category: "not_found", reason: "backup_not_found" });
      for (const request of [{ idempotencyKey: "missing-restore", request: "restore" }, { operationId: "00000000-0000-4000-8000-000000000000" }]) {
        expect(await f.operation("backup.status", request)).toMatchObject(refused(404, "backup_not_found"));
      }
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
interface Marked { before: string; copy: BackupJobDto; current: string[]; copied: string[]; attachments: Record<"before" | "after", { id: string; bytes: Buffer }> }
/**
 * A copy between two sets of writes. Each side holds a project and an attachment of its own, so every later state is
 * the copy's, the current one, or a mix of both, which no crash may leave.
 */
async function markedCopy(f: ControllerFixture): Promise<Marked> {
  const { projectId: before } = await f.createProject("Before the copy");
  const task = await f.operation<{ value: { id: string } }>("knowledge.create_task", { projectId: before, title: "Evidence", description: "Holds the files" }, { key: "marker-task" });
  expect(task.status).toBe(200);
  const attach = async (name: "before" | "after") => {
    const bytes = Buffer.from(`attachment written ${name} the copy`);
    const saved = await f.operation<{ value: { id: string } }>("knowledge.create_attachment", { projectId: before, recordKind: "task", recordId: task.body.value.id,
      filename: `${name}.txt`, mediaType: "text/plain", dataBase64: bytes.toString("base64"), sha256: sha256(bytes) }, { key: `marker-${name}` });
    expect(saved.status).toBe(200);
    return { id: saved.body.value.id, bytes };
  };
  const first = await attach("before"), copy = await completedCopy(f, "marker-copy");
  await f.createProject("After the copy");
  return { before, copy, copied: ["Before the copy"], current: ["After the copy", "Before the copy"], attachments: { before: first, after: await attach("after") } };
}
/** The projects, the attachment records and the attachment bytes are all the copy's, or all the current ones. */
async function expectData(f: ControllerFixture, marked: Marked, from: "copy" | "current") {
  const listed = await f.operation<ProjectListResult>("project.list", {});
  expect(listed.body.items.map(item => item.name).sort()).toEqual(from === "copy" ? marked.copied : marked.current);
  const download = (attachmentId: string) => f.operation<{ dataBase64: string }>("knowledge.attachment", { projectId: marked.before, attachmentId });
  const kept = await download(marked.attachments.before.id);
  expect(kept.status).toBe(200); expect(Buffer.from(kept.body.dataBase64, "base64").equals(marked.attachments.before.bytes)).toBe(true);
  const later = await download(marked.attachments.after.id);
  expect(later.status).toBe(from === "copy" ? 404 : 200);
  if (from === "current") expect(Buffer.from(later.body.dataBase64, "base64").equals(marked.attachments.after.bytes)).toBe(true);
  const files = await readdir(join(f.paths.data, "knowledge-attachments"), { recursive: true });
  expect(files.some(name => name.includes(sha256(marked.attachments.before.bytes)))).toBe(true);
  expect(files.some(name => name.includes(sha256(marked.attachments.after.bytes)))).toBe(from === "current");
}

describe("a controller killed during a restore", () => {
  let fixture: ControllerFixture | undefined, hooks: string;
  beforeAll(async () => { hooks = await mkdtemp(join(tmpdir(), "backup-crash-hook-")); });
  afterEach(async () => { const current = fixture; fixture = undefined; await current?.terminateFailedController(); await current?.close(); await rm(join(hooks, "armed"), { force: true }); });
  afterAll(async () => { if (hooks) await rm(hooks, { recursive: true, force: true }); });
  /** A controller that kills itself right after it published the armed record state. */
  async function start() {
    const hook = join(hooks, "crash.mjs");
    await writeFile(hook, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
const rename = fs.renameSync, armed = ${JSON.stringify(join(hooks, "armed"))};
fs.renameSync = (from, to) => {
  rename(from, to);
  if (!fs.existsSync(armed)) return;
  const { file, field, value } = JSON.parse(fs.readFileSync(armed, "utf8"));
  if (basename(String(to)) !== file || JSON.parse(fs.readFileSync(to, "utf8")).payload[field] !== value) return;
  fs.rmSync(armed); process.kill(process.pid, "SIGKILL");
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
};
syncBuiltinESMExports();
`, { mode: 0o600 });
    return fixture = await startControllerFixture(0, [], { backups: true, nodeArguments: ["--import", hook] });
  }
  const killed = async (f: ControllerFixture) => {
    await waitFor(() => f.processState().signal, 15_000, () => "The controller was not killed at the armed state.");
    expect(f.processState()).toMatchObject({ code: null, signal: "SIGKILL" });
    await f.terminateFailedController();
  };
  /** The next start serves the untouched installation, says that the restore was cut off, and can restore again. */
  async function expectInterrupted(f: ControllerFixture, marked: Marked, key: string, operationId?: string) {
    const status = await f.operation<RestoreJobDto>("backup.status", { idempotencyKey: key, request: "restore" });
    expect(status).toMatchObject({ status: 200, body: { kind: "restore", backupId: marked.copy.backupId, state: "interrupted", ...(operationId ? { operationId } : {}) } });
    expect(await f.operation("backup.status", { operationId: status.body.operationId })).toEqual(status);
    expect(await describeSession(f, f.installationToken)).toMatchObject(installationDescribed);
    await expectData(f, marked, "current");
  }
  /** The next start finishes the replacement and stops at the fence; only the operator's ceremony serves it. */
  async function expectCompleted(f: ControllerFixture, marked: Marked, operationId: string) {
    const old = f.installationToken;
    await f.recoverRestore();
    expect(await f.operation("backup.status", { operationId })).toMatchObject({ status: 200, body: { kind: "restore", backupId: marked.copy.backupId, state: "verified" } });
    expect(await describeSession(f, old)).toMatchObject(installationRefused);
    await expectData(f, marked, "copy");
  }

  it.each([
    // The caller never got an answer and finds the request by its key.
    { point: "the durable request, before the answer", value: "requested", answered: false },
    { point: "the decision to stop, after the answer", value: "maintenance", answered: true },
  ])("keeps the current installation when it dies at $point", async ({ value, answered }) => {
    const f = await start(), marked = await markedCopy(f);
    await writeFile(join(hooks, "armed"), JSON.stringify({ file: "handoff.json", field: "state", value }));
    const answer = await requestRestore(f, marked.copy.backupId, "cut-off").catch(() => null);
    if (answered) expect(answer).toMatchObject({ status: 200, body: { state: "requested" } }); else expect(answer).toBeNull();
    await killed(f); await f.restart();
    await expectInterrupted(f, marked, "cut-off", answer?.body.operationId);
    // A new request is a new restore, and it completes.
    const again = await requestRestore(f, marked.copy.backupId, "after-the-crash");
    expect(again).toMatchObject({ status: 200, body: { state: "requested" } }); expect(again.body.operationId).not.toBe(answer?.body.operationId);
    await expectCompleted(f, marked, again.body.operationId);
  });

  it.each([
    { point: "after the drain, before any file moved", armed: { file: "handoff.json", field: "state", value: "executing" } },
    { point: "with the old database half moved away", armed: { file: "journal.json", field: "completed", value: 3 } },
    { point: "between the new database and the new attachments", armed: { file: "journal.json", field: "completed", value: 7 } },
  ])("finishes the restore on the next start when it dies $point", async ({ armed }) => {
    const f = await start(), marked = await markedCopy(f);
    await writeFile(join(hooks, "armed"), JSON.stringify(armed));
    const answer = await requestRestore(f, marked.copy.backupId, "resumed");
    expect(answer).toMatchObject({ status: 200, body: { state: "requested" } });
    await killed(f); expect(existsSync(join(hooks, "armed"))).toBe(false);
    // No listener serves the half-restored installation: the start completes the files and stops at the fence.
    await expect(f.restart()).rejects.toThrow(/security_fence_recovery_required/);
    expect((await restoreHandoff(f)).operationId).toBe(answer.body.operationId);
    await expectCompleted(f, marked, answer.body.operationId);
  });

  it("keeps the current installation when the copy is gone before anything was replaced", async () => {
    const f = await start(), marked = await markedCopy(f);
    await writeFile(join(hooks, "armed"), JSON.stringify({ file: "handoff.json", field: "state", value: "executing" }));
    const answer = await requestRestore(f, marked.copy.backupId, "copy-lost");
    expect(answer).toMatchObject({ status: 200, body: { state: "requested" } });
    await killed(f); await rm(join(f.paths.base, "backups", marked.copy.backupId), { recursive: true });
    await f.restart();
    expect(await f.operation("backup.status", { operationId: answer.body.operationId })).toMatchObject({ status: 200, body: { kind: "restore", state: "failed" } });
    expect(await describeSession(f, f.installationToken)).toMatchObject(installationDescribed);
    await expectData(f, marked, "current");
  });

  it("is interrupted or completed, never a mix, when it is killed right after the accepted answer", async () => {
    const f = await start(), marked = await markedCopy(f);
    const answer = await requestRestore(f, marked.copy.backupId, "killed");
    f.signal("SIGKILL");
    expect(answer).toMatchObject({ status: 200, body: { state: "requested" } });
    await killed(f);
    const { state } = await restoreHandoff(f), started = await f.restart().then(() => null, (error: Error) => error);
    if (state === "requested" || state === "maintenance") { expect(started).toBeNull(); await expectInterrupted(f, marked, "killed", answer.body.operationId); }
    else { expect(state).toBe("executing"); expect(started?.message).toContain("security_fence_recovery_required"); await expectCompleted(f, marked, answer.body.operationId); }
  });
});

describe("restores of accounts", () => {
  const EMAIL = "backup-admin@fixture.invalid", PASSWORD = "fixture-private-backup-password-123", RECOVERED = "fixture-private-backup-recovered-456";
  let provider: { directory: string; entry: string }, fixture: ControllerFixture | undefined;
  beforeAll(async () => { provider = await emitAuthenticationProvider("backup-operations-provider-"); });
  afterEach(async () => { const current = fixture; fixture = undefined; await current?.terminateFailedController(); await current?.close(); });
  afterAll(async () => { if (provider) await rm(provider.directory, { recursive: true, force: true }); });
  /** One operator command; its input goes on standard input only. */
  async function operator<T>(f: ControllerFixture, args: string[], input?: unknown): Promise<T> {
    const result = await f.cliResult(args, input);
    expect(result.code, `${args.slice(0, 2).join(" ")} exit code`).toBe(0);
    return JSON.parse(result.stdout) as T;
  }
  const accountMode = async (f: ControllerFixture) => { await operator(f, ["auth", "mode", "set", "better-auth"]); await f.restart(["--public-url", ACCOUNT_ORIGIN]); };
  const adminRevision = async (f: ControllerFixture, id: string) => (await operator<{ account: { adminRevision: string } }>(f, ["account", "get", id])).account.adminRevision;
  const human = async (f: ControllerFixture, email: string) => {
    const { account } = await operator<{ account: { accountId: string } }>(f, ["account", "create", "human"]);
    await operator(f, ["account", "enroll", account.accountId, "--input-stdin"], { email, name: "Fixture human", password: PASSWORD });
    return account.accountId;
  };
  const signedIn = async (f: ControllerFixture, email: string, password = PASSWORD) => {
    const browser = accountBrowser(f);
    expect((await browser.call("/api/auth/sign-in/email", { email, password })).status).toBe(200);
    return browser;
  };
  /** Active better-auth with one signed-in installation administrator, whose role alone gives `backups:manage`. */
  async function administrator(f: ControllerFixture) {
    await operator(f, ["auth", "provider", "configure", "--input-stdin"], { module: provider.entry, origin: ACCOUNT_ORIGIN, signingSecret: { kind: "generate" } });
    await accountMode(f);
    const accountId = await human(f, EMAIL);
    await operator(f, ["admin-role", "grant", accountId, "--expected-revision", "0"]);
    return { accountId, browser: await signedIn(f, EMAIL) };
  }
  type Browser = ReturnType<typeof accountBrowser>;
  async function copyOf(browser: Browser, key: string) {
    const created = await browser.operation<BackupJobDto>("backup.create", {}, key);
    expect(created.status).toBe(200);
    await waitFor(async () => (await browser.operation<BackupJobDto>("backup.status", { operationId: created.body.operationId })).body.state === "succeeded" || null, 10_000, () => "The account's copy did not finish.");
    return created.body.backupId;
  }
  const restore = (browser: Browser, backupId: string, key: string) => browser.operation<RestoreJobDto>("backup.restore", { backupId, confirmation: "replace-entire-installation" }, key);

  it("restores for an account with backups:manage, and serves nobody of before until the operator recovered the installation", async () => {
    const f = fixture = await startControllerFixture(0, [], { backups: true });
    await f.createProject("Before the copy");
    const { accountId, browser } = await administrator(f);
    // An account without the permission reads and changes nothing.
    await human(f, "reader@fixture.invalid");
    const reader = await signedIn(f, "reader@fixture.invalid"), backupId = await copyOf(browser, "account-copy");
    for (const [operation, input, key] of [["backup.overview", {}], ["backup.preview", { backupId }], ["backup.monitor", {}], ["backup.remote_status", {}], ["backup.status", { idempotencyKey: "account-copy", request: "create" }],
      ["backup.create", {}, "reader-copy"], ["backup.restore", { backupId, confirmation: "replace-entire-installation" }, "reader-restore"]] as const) {
      expect((await reader.operation(operation, input, key)).status, operation).toBe(403);
    }
    await operator(f, ["projects", "create", "--name", "After the copy"]);
    const accepted = await restore(browser, backupId, "account-restore"), { operationId } = accepted.body;
    expect(accepted).toEqual({ status: 200, body: { operationId: expect.any(String), backupId, state: "requested", createdAt: expect.any(String) } });
    // The operator resumes in token mode: the data are the copy's, and the installation reads the outcome by its ID.
    await f.recoverRestore();
    expect(await restoreHandoff(f)).toMatchObject({ format: 3, principal: { kind: "account", accountId }, operationId, state: "verified" });
    expect((await f.operation<ProjectListResult>("project.list", {})).body.items.map(item => item.name)).toEqual(["Before the copy"]);
    expect(await f.operation("backup.status", { operationId })).toMatchObject({ status: 200, body: { kind: "restore", backupId, state: "verified" } });
    // A key belongs to whoever gave it, and this one is the account's.
    expect(await f.operation("backup.status", { idempotencyKey: "account-restore", request: "restore" })).toMatchObject(refused(404, "backup_not_found"));
    // Back in account mode neither the old session nor the old password works, and the role is gone.
    await accountMode(f);
    expect((await browser.operation("backup.overview", {})).status).toBe(401);
    expect((await accountBrowser(f).call("/api/auth/sign-in/email", { email: EMAIL, password: PASSWORD })).status).not.toBe(200);
    await operator(f, ["account", "recover", accountId, "--input-stdin"], { newPassword: RECOVERED });
    const recovered = await signedIn(f, EMAIL, RECOVERED);
    expect((await recovered.operation("backup.status", { operationId })).status).toBe(403);
    await operator(f, ["admin-role", "grant", accountId, "--expected-revision", await adminRevision(f, accountId)]);
    for (const request of [{ operationId }, { idempotencyKey: "account-restore", request: "restore" }]) {
      expect(await recovered.operation("backup.status", request)).toMatchObject({ status: 200, body: { kind: "restore", operationId, state: "verified" } });
    }
  }, 120_000);

  it("refuses the launch when the account lost its role after the acceptance, and stops nothing", async () => {
    // The window between the delivered answer and the launch is held open: the answer's end is reported late.
    const held = join(provider.directory, "hold"), hook = join(provider.directory, "hold.mjs");
    await writeFile(hook, `import { existsSync } from "node:fs";
import { ServerResponse } from "node:http";
const emit = ServerResponse.prototype.emit;
ServerResponse.prototype.emit = function (event, ...values) {
  if ((event !== "finish" && event !== "close") || !this.req?.url?.endsWith("/backup.restore") || !existsSync(${JSON.stringify(held)})) return emit.call(this, event, ...values);
  const wait = () => { if (existsSync(${JSON.stringify(held)})) setTimeout(wait, 20); else emit.call(this, event, ...values); };
  wait(); return true;
};
`, { mode: 0o600 });
    const f = fixture = await startControllerFixture(0, [], { backups: true, nodeArguments: ["--import", hook] });
    const { accountId, browser } = await administrator(f), backupId = await copyOf(browser, "account-copy"), { pid } = f.processState();
    await writeFile(held, "");
    const accepted = await restore(browser, backupId, "revoked-restore");
    expect(accepted).toMatchObject({ status: 200, body: { state: "requested" } });
    expect((await restoreHandoff(f)).state).toBe("requested");
    await operator(f, ["admin-role", "revoke", accountId, "--expected-revision", await adminRevision(f, accountId)]);
    await rm(held);
    const status = () => operator<BackupResult<"backup.status">>(f, ["backup", "status", accepted.body.operationId]);
    await waitFor(async () => (await status()).state === "failed" || null, 10_000, () => "The refused launch did not end the request.");
    expect(await restoreHandoff(f)).toMatchObject({ operationId: accepted.body.operationId, state: "failed" });
    expect(await readFile(join(f.paths.state, "logs", "controller.log"), "utf8")).toContain("backup.restore_refused");
    // The same process still serves, with the same session, and takes the operator's next copy.
    expect(f.processState()).toEqual({ pid, code: null, signal: null });
    expect((await browser.operation("session.describe", {})).status).toBe(200);
    expect((await browser.operation("backup.overview", {})).status).toBe(403);
    expect(await operator(f, ["backup", "create", "--idempotency-key", "after-refusal"])).toMatchObject({ backupId: expect.stringMatching(/^backup-/) });
  }, 120_000);
});

describe("offline backups of the operator", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { const current = fixture; fixture = undefined; await current?.terminateFailedController(); await current?.close(); });
  it("copies and restores by path only while the controller is stopped, and reads only while it runs", async () => {
    const f = fixture = await startControllerFixture(0, [], { backups: true });
    await f.createProject("Before the copy");
    const directory = join(f.paths.base, "offline-copy"), target = join(f.paths.base, "target.json");
    const rebind = ["remote", "rebind", "--from", "0".repeat(64), "--target-config", target, "--generation", "1"];
    await writeFile(target, "{}", { mode: 0o600 });
    // While the controller runs these need it stopped, and the retired commands name their successors.
    const cataloged = await completedCopy(f, "catalogued"), running = join(f.paths.base, "backups", cataloged.backupId);
    for (const args of [["restore", running, ...CONFIRMED, "--idempotency-key", "online-path"], rebind]) {
      expect(await cliRefusal(f, args)).toMatchObject({ category: "conflict", reason: "backup_offline_required", effect: "not_started" });
    }
    expect((await f.cliResult(["backup", "now"])).stderr).toContain("backup now was removed. Use: backup create");
    expect((await f.cliResult(["backup", "list"])).stderr).toContain("backup list was removed. Use: backup overview");
    expect((await f.operation<ProjectListResult>("project.list", {})).body.items).toHaveLength(1);

    await f.stop();
    for (const args of [["overview"], ["preview", cataloged.backupId], ["status", cataloged.operationId], ["remote", "status"]]) expect(await cliRefusal(f, args)).toMatchObject({ category: "unavailable" });
    // The catalogue and the destination are options of the running controller.
    for (const args of [["create"], ["restore", cataloged.backupId, ...CONFIRMED]]) expect(await cliRefusal(f, args)).toMatchObject({ category: "conflict", reason: "backup_destination_not_configured", effect: "not_started" });
    expect(await cliRefusal(f, ["restore", directory])).toMatchObject({ category: "invalid_request", reason: "invalid_backup_input" });

    // Without a key the command says which one it chose, on stderr only.
    const created = await f.cliResult(["backup", "create", directory]);
    expect(created).toMatchObject({ code: 0, stderr: expect.stringMatching(/^Idempotency key: [0-9a-f-]{36}\n$/) });
    expect(JSON.parse(created.stdout)).toMatchObject({ operationId: expect.any(String), backupId: expect.stringMatching(/^backup-/), state: "succeeded", error: null });
    expect(JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"))).toMatchObject({ formatVersion: 1 });
    // A copy that was not made is a failed command, so a script does not go on without it.
    const manifest = await readFile(join(directory, "manifest.json"));
    expect(await cliRefusal(f, ["create", directory, "--idempotency-key", "occupied"])).toMatchObject({ category: "unavailable", reason: "backup_failed" });
    expect(await readFile(join(directory, "manifest.json"))).toEqual(manifest);
    await f.restart(); await f.createProject("After the copy"); await f.stop();
    const args = ["backup", "restore", directory, ...CONFIRMED, "--idempotency-key", "offline-path"];
    const restored = await f.cliResult(args);
    expect(restored).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(restored.stdout)).toEqual({ operationId: expect.any(String), backupId: null, state: "verified", createdAt: expect.any(String) });
    // The same key finds the finished restore instead of replacing the installation again.
    expect(JSON.parse(await f.cli(args))).toEqual(JSON.parse(restored.stdout));
    // Another copy under that key is another request.
    expect(await cliRefusal(f, ["restore", running, ...CONFIRMED, "--idempotency-key", "offline-path"])).toMatchObject({ category: "conflict", reason: "backup_request_conflict" });
    await expect(f.restart()).rejects.toThrow(/security_fence_recovery_required/);
    await f.recoverRestore();
    expect((await f.operation<ProjectListResult>("project.list", {})).body.items.map(item => item.name)).toEqual(["Before the copy"]);
    const { operationId } = JSON.parse(restored.stdout) as RestoreJobDto;
    expect(await f.operation("backup.status", { operationId })).toMatchObject({ status: 200, body: { kind: "restore", backupId: null, state: "verified" } });
  }, 120_000);
});
