// test-tier: heavy (child processes, network listeners)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createGodotWebRuntime } from "@/cli/godot-web-runtime";
import { webWorktreeKey } from "./launch-command";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { ControlService } from "./control-service";
import { runtimeStep, sessionClaimFixture, type RuntimeFixtureAction } from "./control-service-runtime-fixture";
import { DirectoryBrowser } from "./directory-browser";
import { EventStream } from "./events";
import { SystemGitWorktreeReader } from "./git-worktrees";
import { createControllerServer } from "./http-server";
import { nullLogWriter } from "./log-writer";
import { ProjectLifecycle } from "./modules/lifecycle";
import { localPortInUse, ProcessManager } from "./process-manager";
import { projectRegistrationFixture } from "./project-registration-fixture";
import { SqliteStateStore } from "./sqlite-store";
import { TestJobManager } from "./test-job-manager";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function git(repository: string, ...args: string[]) {
  execFileSync("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
}

/** `strict` wires database admission as the controller does and refuses any unadmitted store call. */
async function fixture(options: { strict?: boolean; reports?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wtc-godot-web-app-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "repo");
  mkdirSync(join(repository, "game"), { recursive: true });
  execFileSync("git", ["init", "--quiet", repository]);
  writeFileSync(join(repository, "project.godot"), "config_version=5\n");
  writeFileSync(join(repository, ".gitignore"), "/exports/\n/.godot/\n" + (options.reports ? "/reports/\n*.log\n" : ""));
  writeFileSync(join(repository, "game/main.gd"), "v1");
  // Project-owned exporter: writes a flat Web export into a Git-ignored directory.
  writeFileSync(join(repository, "export.mjs"), `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
${options.reports ? 'mkdirSync("reports", { recursive: true }); writeFileSync("reports/export.log", "report"); writeFileSync("export.log", "log");' : ""}
mkdirSync("exports/web", { recursive: true });
writeFileSync("exports/web/index.html", "<html><head></head><body>" + readFileSync("game/main.gd", "utf8") + "</body></html>");
writeFileSync("exports/web/index.wasm", "wasm");
writeFileSync("exports/web/index.pck", "pck");
`);
  git(repository, "add", ".");
  git(repository, "commit", "--quiet", "-m", "fixture");
  const state = join(root, "state");
  const store = new SqliteStateStore(join(root, "state.sqlite3")); cleanup.push(() => store.close());
  const admission = options.strict ? store.admission : undefined;
  const events = new EventStream(admission);
  let runtimeChanged: (projectId: string) => void = () => undefined;
  const processes = new ProcessManager((projectId) => runtimeChanged(projectId), nullLogWriter, { admission });
  const gitReader = new SystemGitWorktreeReader();
  const lifecycle = new ProjectLifecycle(store, processes);
  const tests = new TestJobManager(store, nullLogWriter);
  const { commands, godotWeb } = createGodotWebRuntime(state, { store, git: gitReader, processes, jobs: tests, lifecycle, logs: nullLogWriter, notify: () => undefined });
  runtimeChanged = (projectId) => godotWeb.runtimeChanged(projectId);
  const controllerEvents: Array<{ event: string; details?: Record<string, unknown> }> = [];
  const logs = { ...nullLogWriter, controller: (event: string, details?: Record<string, unknown>) => { controllerEvents.push({ event, details }); } };
  const service = new ControlService(store, gitReader, processes, logs, commands, undefined, undefined, undefined, tests, lifecycle, undefined, undefined, undefined, godotWeb);
  cleanup.push(() => service.shutdown().catch(() => undefined));
  // project.create and registration.detach as the offline operator runs them, over this service's hold, settlement and cleanup.
  const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store, service, git: gitReader, commands, godotWeb });
  /** The detach cleanup's one log entry for the registration, once it ran. */
  const detached = async (id: string) => {
    let entry: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      entry = controllerEvents.find(({ event, details }) => event === "registration.detached" && details?.registrationId === id)?.details;
      expect(entry).toBeDefined();
    }, { timeout: 20_000 });
    return entry;
  };
  /** The service's own settlement answer, read in admission as the detach reads it. */
  const settled = (id: string) => store.admission.run(() => service.registrationSettled(id));
  // Bootstrap construction above predates admission, as in the controller.
  if (options.strict) store.requireAdmission();
  const http = createControllerServer({ service, directoryBrowser: new DirectoryBrowser(root), events, webRoot: root, host: "127.0.0.1", port: 0, accessToken: "fixture-token", admission,
    mcpStatus: () => ({ phase: "running", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
  cleanup.push(() => http.close());
  await new Promise<void>((resolve) => http.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(http.server.address() as AddressInfo).port}`;
  const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "fixture-token" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  // Runtime steps as the runtime operations take them: the service's effects with the real Git reader and port probe, under the registration hold.
  const effects = service.runtimeEffects({ git: gitReader, processes, portInUse: localPortInUse });
  const runtime = (id: string, action: RuntimeFixtureAction, worktreePath?: string) => runtimeStep(service, store, effects, id, action, worktreePath);
  return { root, repository, store, service, processes, tests, call, gitReader, commands, lifecycle, godotWeb, registrations, detached, settled, runtime, port: await freePort() };
}

const config = { exporter: { kind: "command", command: ["node", "export.mjs"], outputDirectory: "exports/web" }, watch: { paths: ["game"], debounceMs: 100 } };
const refused = (reason: string) => ({ ok: false, error: { category: "conflict", reason } });
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** A Godot Web registration created by `project.create`. */
const game = (f: Fixture, name = "Game", godotWeb: unknown = config) =>
  f.registrations.register(name, { repositoryPath: f.repository, port: f.port, launchPreset: "godot-web", godotWeb: godotWeb as never });

describe("godot-web application workflow", () => {
  it("commits a detach whose owned export cleanup fails, reports the step and leaves the generations to Godot Web", async () => {
    const f = await fixture();
    const id = await f.registrations.register("Cached preview", { repositoryPath: f.repository, port: f.port, launchPreset: "none" });
    const exportStore = join(f.root, "state/godot-web", id);
    mkdirSync(exportStore, { recursive: true });
    vi.spyOn(f.godotWeb, "forget").mockRejectedValueOnce(new Error("owned export cleanup refused"));
    // The cleanup runs after the commit point: its failure never reaches the caller or restores the registration.
    expect(await f.registrations.detach(id)).toEqual({ ok: true, value: { registrationId: id, projectId: expect.any(String), detached: true } });
    expect(f.store.getProject(id)).toBeNull();
    expect(await f.detached(id)).toEqual({ registrationId: id, cleanup: "incomplete", failedSteps: ["godot_web"] });
    expect(existsSync(exportStore)).toBe(true);
    // The generations stay removable by Godot Web's own cleanup.
    await f.godotWeb.forget(id);
    expect(existsSync(exportStore)).toBe(false);
  });

  it("refuses to detach a disabled preview until its cancelled preflight settles, then removes its owned export store", async () => {
    const f = await fixture();
    const project = { id: await game(f) };
    let enteredPreflight!: () => void;
    let releasePreflight!: () => void;
    const preflight = new Promise<void>((resolve) => { enteredPreflight = resolve; });
    const release = new Promise<void>((resolve) => { releasePreflight = resolve; });
    const observe = f.gitReader.observe.bind(f.gitReader);
    let observations = 0;
    vi.spyOn(f.gitReader, "observe").mockImplementation(async (...args) => {
      // Enqueue observes first; the shared queue's preflight observes second.
      if (++observations === 2) { enteredPreflight(); await release; }
      return observe(...args);
    });
    try {
      await f.runtime(project.id, "start", f.repository);
      await preflight;
      const runId = f.store.listTestRuns(project.id)[0].id;
      await f.runtime(project.id, "stop");
      await vi.waitFor(() => expect(f.store.getTestRun(runId)).toMatchObject({ phase: "cancelled", telemetry: { finalizedAt: null } }));
      expect(f.store.countTestRuns(["queued", "running"], project.id)).toBe(0);
      await f.godotWeb.configure(project.id, null);
      const exportStore = join(f.root, "state/godot-web", project.id);
      expect(existsSync(exportStore)).toBe(true);
      // The cancelled export's preflight still runs: the detach is refused and deletes nothing.
      expect(await f.settled(project.id)).toBe(false);
      expect(await f.registrations.detach(project.id)).toEqual(refused("tests_pending"));
      expect(f.store.getProject(project.id)).not.toBeNull();
      expect(f.store.getTestRun(runId)).toMatchObject({ phase: "cancelled", telemetry: { finalizedAt: null } });
      expect(existsSync(exportStore)).toBe(true);
      releasePreflight();
      // Settled only with the queue's finalization receipt, not the terminal phase alone.
      await vi.waitFor(async () => expect(await f.settled(project.id)).toBe(true), { timeout: 20_000 });
      expect(f.store.getTestRun(runId)?.telemetry?.finalizedAt).toEqual(expect.any(String));
      expect(await f.registrations.detach(project.id)).toMatchObject({ ok: true, value: { registrationId: project.id, detached: true } });
      expect(f.store.getProject(project.id)).toBeNull();
      expect(await f.detached(project.id)).toEqual({ registrationId: project.id, cleanup: "completed" });
      expect(existsSync(exportStore)).toBe(false);
      await f.godotWeb.close();
      expect(existsSync(exportStore)).toBe(false);
    } finally {
      releasePreflight();
    }
  }, 60_000);

  it("registers explicitly, serves the owned static runtime, exports through the queue and live-publishes edits", async () => {
    const f = await fixture();
    // A Godot Web configuration needs the explicit preset.
    expect(await f.registrations.create({ name: "Game", registration: { repositoryPath: f.repository, port: f.port, launchPreset: "none", godotWeb: config as never } }))
      .toEqual({ ok: false, error: { category: "invalid_request", reason: "invalid_input" } });
    expect(f.store.listProjects()).toEqual([]);
    const added = await f.registrations.create({ name: "Game", registration: { repositoryPath: f.repository, port: f.port, launchPreset: "godot-web", godotWeb: config as never } });
    expect(added).toMatchObject({ ok: true, value: { registration: { name: "Game", port: f.port } } });
    const projectId = added.ok ? added.value.registration!.registrationId : "";
    expect(f.store.getProject(projectId)).toMatchObject({ launchPreset: "godot-web", godotWeb: { exporter: { kind: "command" } } });
    await expect(f.service.setProjectTls(projectId, { mode: "generated", keyPath: null, certPath: null, caPath: null })).rejects.toThrow("not supported for the godot-web preset");

    await f.runtime(projectId, "start", f.repository);
    const preview = `http://127.0.0.1:${f.port}`;
    expect(await (await fetch(`${preview}/`)).text()).toContain("Waiting for the first complete Web export");
    await vi.waitFor(async () => expect((await f.call(`/api/projects/${projectId}/godot-web`)).body.webExport).toMatchObject({ state: "ready" }), { timeout: 20_000, interval: 200 });
    // The separate server observes the atomic pointer through fs.watch or its bounded poll.
    let entry!: Response;
    await vi.waitFor(async () => { entry = await fetch(`${preview}/`, { redirect: "manual" }); expect(entry.status).toBe(302); }, { timeout: 5_000, interval: 100 });
    const page = await fetch(new URL(entry.headers.get("location")!, preview));
    expect(await page.text()).toContain("<body>v1</body>");
    // Clean committed source: the export passes with observed-match attribution.
    const firstRun = f.store.listTestRuns(projectId)[0];
    expect(firstRun).toMatchObject({ presetId: "godot:web-export", phase: "passed", source: { attribution: "observed_match" } });

    writeFileSync(join(f.repository, "game/main.gd"), "v2");
    await vi.waitFor(async () => {
      const response = await fetch(`${preview}/`, { redirect: "manual" });
      const location = response.headers.get("location");
      expect(location && await (await fetch(new URL(location, preview))).text()).toContain("<body>v2</body>");
    }, { timeout: 20_000, interval: 200 });
    // Dirty dev source is served but not certified.
    expect(f.store.listTestRuns(projectId)[0]).toMatchObject({ phase: "failed", source: { processOutcome: "passed", attribution: "uncertain" } });

    const rebuild = await f.call(`/api/projects/${projectId}/godot-web/rebuild`, {});
    expect(rebuild.status).toBe(202);
    const snapshot = await f.service.projectSnapshot(projectId);
    expect(snapshot.webExport).toMatchObject({ worktreePath: f.repository, watcher: "watching" });
    expect((await f.call(`/api/projects/${projectId}/godot-web`, { config: null })).status).toBe(400); // running server

    await f.runtime(projectId, "stop");
    await vi.waitFor(() => expect(f.store.countTestRuns(["queued", "running"], projectId)).toBe(0), { timeout: 20_000 });
    expect(f.service.webExportStatus(projectId)).toMatchObject({ state: "stopped", watcher: "stopped" });
    await expect(fetch(`${preview}/`)).rejects.toThrow();
    const disabled = await f.call(`/api/projects/${projectId}/godot-web`, { config: null });
    expect(disabled.body.project).toMatchObject({ launchPreset: "none", godotWeb: null });
    const exportStore = join(f.root, "state/godot-web", projectId);
    expect(existsSync(exportStore)).toBe(true);
    await vi.waitFor(async () => expect(await f.settled(projectId)).toBe(true), { timeout: 20_000 });
    expect(await f.registrations.detach(projectId)).toMatchObject({ ok: true, value: { registrationId: projectId, detached: true } });
    expect(await f.detached(projectId)).toEqual({ registrationId: projectId, cleanup: "completed" });
    expect(existsSync(exportStore)).toBe(false);
  }, 60_000);

  it("publishes exports that create ignored report paths after the watcher starts", async () => {
    const f = await fixture({ reports: true });
    const project = { id: await game(f, "Ignored reports", { ...config, watch: { paths: ["."], debounceMs: 100 } }) };
    expect(existsSync(join(f.repository, "reports"))).toBe(false);
    await f.runtime(project.id, "start", f.repository);
    for (let iteration = 1; iteration <= 4; iteration += 1) {
      if (iteration > 1) await f.call(`/api/projects/${project.id}/godot-web/rebuild`, {});
      await vi.waitFor(() => {
        expect(f.service.webExportStatus(project.id)).toMatchObject({ state: "ready", watcher: "watching", pendingRebuild: false });
        expect(f.store.listTestRuns(project.id)).toHaveLength(iteration);
        expect(f.store.listTestRuns(project.id)[0]).toMatchObject({ phase: "passed", source: { attribution: "observed_match" } });
      }, { timeout: 20_000 });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(f.store.listTestRuns(project.id)).toHaveLength(iteration);
    }
    expect(f.service.webExportStatus(project.id)?.lastFailure).toBeNull();
    await f.runtime(project.id, "stop");
  }, 60_000);

  it("refuses to detach a running preview or unsettled verification without stopping, cancelling or draining either", async () => {
    const f = await fixture();
    const project = { id: await game(f) };
    await f.runtime(project.id, "start", f.repository);
    await vi.waitFor(() => expect(f.service.webExportStatus(project.id)?.state).toBe("ready"), { timeout: 20_000 });
    await vi.waitFor(() => expect(f.store.countTestRuns(["queued", "running"], project.id)).toBe(0));
    const before = f.processes.snapshot(project.id);
    f.tests.setLimit(1);
    const worktree = (await f.gitReader.list(f.repository))[0];
    const userRun = f.tests.enqueue({ projectId: project.id, worktree,
      command: { preset: { id: "node:test", name: "test", adapter: "node", timeoutMs: 20_000 }, executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: f.repository },
      environment: { environment: {}, mode: "clean", profile: "unit", inheritedServerProfile: null, variableNames: [] }, actor: "local-user" });
    await vi.waitFor(() => expect(f.store.getTestRun(userRun.id)?.phase).toBe("running"));
    await f.service.rebuildWebExport(project.id);
    await vi.waitFor(() => expect(f.service.webExportStatus(project.id)?.activeRunId).toBeTruthy());
    const exportRunId = f.service.webExportStatus(project.id)!.activeRunId!;
    expect(f.store.getTestRun(exportRunId)?.phase).toBe("queued");
    // The running preview blocks the detach: nothing is stopped, cancelled or drained.
    expect(await f.registrations.detach(project.id)).toEqual(refused("registration_busy"));
    expect(f.processes.snapshot(project.id)).toMatchObject({ phase: "running", pid: before.pid });
    expect(f.store.getTestRun(exportRunId)?.phase).toBe("queued");
    expect(f.store.getTestRun(userRun.id)?.phase).toBe("running");
    expect(f.service.webExportStatus(project.id)?.watcher).toBe("watching");
    expect((await fetch(`http://127.0.0.1:${f.port}/`)).status).toBe(200);

    // The operator stops the preview separately; its own export ends with it, the unrelated run keeps running.
    await f.runtime(project.id, "stop");
    await vi.waitFor(() => expect(f.store.getTestRun(exportRunId)?.phase).toBe("cancelled"), { timeout: 20_000 });
    expect(f.store.getTestRun(userRun.id)?.phase).toBe("running");
    expect(await f.registrations.detach(project.id)).toEqual(refused("tests_pending"));
    expect(f.store.getTestRun(userRun.id)?.phase).toBe("running");
    expect(f.store.getProject(project.id)).not.toBeNull();

    await f.service.cancelTest(userRun.id);
    await vi.waitFor(() => expect(f.store.getTestRun(userRun.id)?.phase).toBe("cancelled"));
    await vi.waitFor(async () => expect(await f.settled(project.id)).toBe(true), { timeout: 20_000 });
    expect(await f.registrations.detach(project.id)).toMatchObject({ ok: true, value: { registrationId: project.id, detached: true } });
    expect(f.store.getProject(project.id)).toBeNull();
    expect(await f.detached(project.id)).toEqual({ registrationId: project.id, cleanup: "completed" });
    expect(existsSync(join(f.root, "state/godot-web", project.id))).toBe(false);
  }, 60_000);

  it("binds a claimed switch to the claimed worktree and never serves the previous worktree's build", async () => {
    const f = await fixture();
    const linked = join(f.root, "linked");
    git(f.repository, "worktree", "add", "--quiet", "-b", "feature", linked);
    writeFileSync(join(linked, "game/main.gd"), "feature");
    const project = { id: await game(f) };
    await f.runtime(project.id, "start", f.repository);
    await vi.waitFor(() => expect(f.service.webExportStatus(project.id)?.state).toBe("ready"), { timeout: 20_000, interval: 200 });
    // A session claim moves with the switch to the destination worktree.
    const claimId = sessionClaimFixture(f.store, project.id, f.repository);
    expect(await f.runtime(project.id, "switch", linked)).toMatchObject({ outcome: "completed", claim: { claimId, worktreePath: linked } });
    const args = f.store.getProject(project.id)!.args;
    expect(args[args.indexOf("--worktree-key") + 1]).toBe(webWorktreeKey(linked));
    const preview = `http://127.0.0.1:${f.port}`;
    // Until the claimed worktree exports, the old generation is not served for it.
    const first = await fetch(`${preview}/`, { redirect: "manual" });
    if (first.status === 302) expect(await (await fetch(new URL(first.headers.get("location")!, preview))).text()).toContain("feature");
    await vi.waitFor(async () => {
      const response = await fetch(`${preview}/`, { redirect: "manual" });
      expect(response.status).toBe(302);
      expect(await (await fetch(new URL(response.headers.get("location")!, preview))).text()).toContain("<body>feature</body>");
    }, { timeout: 20_000, interval: 200 });
    expect(f.service.webExportStatus(project.id)).toMatchObject({ worktreePath: linked, state: "ready" });
    expect(f.store.claimSlots().forceRelease({ registrationId: project.id, claimId, now: Date.now(), by: "operator" })).toMatchObject({ outcome: "released" });
    await f.runtime(project.id, "stop");
  }, 60_000);

  it("binds a claimed start to the claimed worktree like a switch", async () => {
    const f = await fixture();
    const linked = join(f.root, "linked");
    git(f.repository, "worktree", "add", "--quiet", "-b", "feature", linked);
    writeFileSync(join(linked, "game/main.gd"), "scoped");
    const project = { id: await game(f) };
    // A start under a session claim places the server on the claim's worktree.
    sessionClaimFixture(f.store, project.id, linked);
    expect(await f.runtime(project.id, "start", linked)).toMatchObject({ outcome: "completed", spawned: true });
    const args = f.store.getProject(project.id)!.args;
    expect(args).toContain("--root");
    expect(args[args.indexOf("--worktree-key") + 1]).toBe(webWorktreeKey(linked));
    const preview = `http://127.0.0.1:${f.port}`;
    await vi.waitFor(async () => {
      const response = await fetch(`${preview}/`, { redirect: "manual" });
      expect(response.status).toBe(302);
      expect(await (await fetch(new URL(response.headers.get("location")!, preview))).text()).toContain("<body>scoped</body>");
    }, { timeout: 20_000, interval: 200 });
    expect(f.service.webExportStatus(project.id)).toMatchObject({ worktreePath: linked, state: "ready" });
    await f.runtime(project.id, "stop");
  }, 60_000);

  it("runs creation, runtime events, watcher exports, queue settlement and detach under strict database admission", async () => {
    const f = await fixture({ strict: true });
    const run = <T>(operation: () => T) => f.store.admission.run(operation);
    const projectId = await game(f);
    expect(await f.runtime(projectId, "start", f.repository)).toMatchObject({ outcome: "completed" });
    const status = async () => (await f.call(`/api/projects/${projectId}/godot-web`)).body.webExport as { state: string; lastFailure: unknown; current: { runId: string } | null } | null;
    // The session starts from a runtime event and its export settles outside any request.
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: "ready", lastFailure: null }), { timeout: 20_000, interval: 200 });
    const first = (await status())!.current!.runId;

    // A watcher timer enqueues the follow-up; settlement records publication with its own admission.
    writeFileSync(join(f.repository, "game/main.gd"), "v2");
    await vi.waitFor(async () => {
      const current = await status();
      expect(current).toMatchObject({ state: "ready", lastFailure: null });
      expect(current!.current!.runId).not.toBe(first);
    }, { timeout: 20_000, interval: 200 });
    const runs = await run(() => f.store.listTestRuns(projectId));
    expect(runs.map((testRun) => testRun.source.processOutcome)).toEqual(["passed", "passed"]);

    expect(await f.runtime(projectId, "stop")).toMatchObject({ outcome: "completed" });
    await vi.waitFor(async () => expect(await run(() => f.store.countTestRuns(["queued", "running"], projectId))).toBe(0), { timeout: 20_000 });
    await vi.waitFor(async () => expect(await f.settled(projectId)).toBe(true), { timeout: 20_000 });
    expect(await f.registrations.detach(projectId)).toMatchObject({ ok: true, value: { registrationId: projectId, detached: true } });
    expect(await run(() => f.store.getProject(projectId))).toBeNull();
    // Its cleanup completes under strict admission too.
    expect(await f.detached(projectId)).toEqual({ registrationId: projectId, cleanup: "completed" });
  }, 60_000);
});
