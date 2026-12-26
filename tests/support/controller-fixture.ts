import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { RESTORE_CONFIRMATION } from "../../src/shared/contracts/backup-operations";
import type { BackupJobDto, RestoreJobDto } from "../../src/shared/contracts/backup-results";
import type { ProjectMutationResults, ProjectMutationSummary } from "../../src/shared/contracts/project-mutations";
import type { RuntimeReceipt } from "../../src/shared/contracts/runtime-results";
import type { LegacyAgentCredential, LegacyAgentToken, LegacyAgentTokenInput } from "./legacy-agent-tokens";
import type { LegacyKnowledgeGrant, LegacyKnowledgeGrantInput } from "./legacy-knowledge-grants";

const exec = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const WAIT_MS = 15_000;
export type ServerMode = "normal" | "gate" | "early-exit" | "timeout" | "stubborn-descendant";
export type FixtureProjectKind = "node" | "django";
/**
 * One fixture repository, registered with `project.create` (D3-3b) under a parent project of the same name.
 *
 * - `id` is the registration ID. The claim and runtime operations (`registrationId`), the remaining
 *   `/api/projects/<id>/...` settings routes and test runs address it.
 * - `projectId` is the parent project: Knowledge, roles, `project.status` and the project mutations address it.
 *   It is never the registration ID.
 * - `mappingVersion` is the registration's mapping version as `project.create` answered it. A detach or move takes
 *   the version observed at that time, which a move advances.
 */
export interface FixtureProject { id: string; projectId: string; mappingVersion: number; name: string; port: number; main: string; alternate: string; kind: FixtureProjectKind }
export interface FixtureTestEvent { event: "start" | "finish" | "cancel"; identity: string; mode: string; pid: number; at: number }
export interface HttpResult<T> { status: number; ok: boolean; body: T & { error?: string } }
export interface FixtureMcpClient { call<T>(name: string, args?: Record<string, unknown>): Promise<T>; close(): Promise<void> }
export interface FixtureCliResult { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
/** The answer to one legacy `/mcp` initialize: 200 once a session opened (the fixture closes it again), otherwise the listener's status and message. */
export interface FixtureLegacyMcpSession { status: number; message: string | null }
export interface ControllerFixture {
  endpoint: string; accessUrl: string; projects: FixtureProject[];
  paths: { base: string; data: string; state: string };
  processState(): { pid: number | undefined; code: number | null; signal: NodeJS.Signals | null };
  signal(signal: NodeJS.Signals): void;
  /** Explicit cleanup for a finite fixture intentionally retaining failed ownership. */
  terminateFailedController(): Promise<void>;
  cliResult(args: string[], input?: unknown): Promise<FixtureCliResult>;
  /** New installations run in token mode; this installation token authorizes every transport. */
  installationToken: string;
  /** The project created offline with `projects create --name "Scheduled discussions"` before the first start when `userBackups` is set. */
  userBackupProjectId?: string;
  /** Active agents seeded before the first start when `agents` is set; they hold no grant, and a credential only through `agentTokenLabels`. */
  agentPrincipalIds: readonly string[];
  /**
   * Test-only historical agent tokens issued before the first start, one per
   * seeded agent in order, when `agentTokenLabels` is set (otherwise empty).
   * Agent token administration was removed from token mode (D3-1c), so they
   * are written offline by the current installation actor through the store
   * writer (`legacy-agent-tokens.ts`), in the same stopped pass as the seed.
   */
  agentTokens: readonly LegacyAgentToken[];
  /**
   * Further historical tokens for the seeded agents, through the same offline
   * writer, as the current installation actor, only while this controller is
   * stopped; the caller restarts it.
   */
  issueLegacyAgentTokens(requests: readonly LegacyAgentTokenInput[]): Promise<LegacyAgentToken[]>;
  /** The stored credential metadata of one seeded agent, read offline under the same lock; never a verifier. */
  legacyAgentCredentials(principalId: string): Promise<LegacyAgentCredential[]>;
  /**
   * Test-only legacy Knowledge grant rows of the seeded agents, which the legacy
   * Knowledge consumers read until D3-2 while their administration is removed
   * (D3-1b). Written by the current installation actor through the store
   * writers (`legacy-knowledge-grants.ts`), only while this controller is
   * stopped; the caller restarts it.
   */
  writeLegacyKnowledgeGrants(grants: readonly LegacyKnowledgeGrantInput[]): Promise<LegacyKnowledgeGrant[]>;
  revokeLegacyKnowledgeGrant(principalId: string, projectId: string): Promise<LegacyKnowledgeGrant>;
  legacyKnowledgeGrants(principalId: string): Promise<LegacyKnowledgeGrant[]>;
  request<T>(path: string, init?: RequestInit): Promise<T>;
  requestResult<T>(path: string, init?: RequestInit): Promise<HttpResult<T>>;
  /**
   * One `POST /api/operations/<operationId>` with `input` as its body, the token (by default the installation
   * token) in the fixture's own token header only, and an optional key in `Idempotency-Key`.
   */
  operation<T>(operationId: string, input: unknown, options?: { token?: string; key?: string }): Promise<HttpResult<T>>;
  /**
   * A project without a registration, through `project.create` on the operations surface as the installation
   * (installation permission `projects:create`); `/api/identity/admin` and its `create-knowledge-project` were
   * retired (D3-3b). Throws unless the answer is one active project of that name and no registration.
   */
  createProject(name: string, key?: string): Promise<ProjectMutationSummary>;
  /**
   * One runtime mutation of the installation on `/api/operations` (D3-5; the legacy `/api/projects/<id>/operation`
   * route is retired): `start` and `switch` name `worktreePath`, `restart` and `stop` act on the server's own.
   * Unclaimed, so the permission alone decides. Throws unless the receipt is `completed` (or a `noop` stop).
   */
  runtime(action: "start" | "restart" | "stop" | "switch", registrationId: string, worktreePath?: string): Promise<RuntimeReceipt>;
  /**
   * Whether `token` opens a session on the legacy `/mcp` listener now: a credential check without any tool,
   * read or write. A live scoped agent token opens one even with nothing registered (its tool methods are then
   * unknown); a revoked or unknown one is refused before any session.
   */
  legacyMcpSession(token: string): Promise<FixtureLegacyMcpSession>;
  /**
   * An MCP session on the fixture's MCP listener: the legacy `/mcp` catalogue by default, or the operations
   * catalogue at `/mcp/operations` (D3-2b Knowledge content, project reads, D3-3b project mutations). A tool refusal with a structured
   * public error, as `/mcp/operations` answers a read, throws with that error as JSON.
   */
  mcp(token?: string, path?: "/mcp" | "/mcp/operations"): Promise<FixtureMcpClient>;
  cli(args: string[], environment?: Record<string, string>, pathMode?: "environment" | "flags", currentDirectory?: string): Promise<string>;
  setMode(project: FixtureProject, mode: ServerMode, worktreePath?: string): Promise<void>;
  releaseGate(project: FixtureProject, worktreePath?: string): Promise<void>;
  releaseTestGate(project: FixtureProject, worktreePath?: string): Promise<void>;
  testEvents(project: FixtureProject): Promise<FixtureTestEvent[]>;
  ownedPids(project: FixtureProject, worktreePath?: string): Promise<number[]>;
  restart(extraArguments?: string[]): Promise<void>;
  /**
   * The protected ceremony after a restore fence: inspect, resume with
   * quarantine, the explicit upgrade, a fresh installation token, then start.
   * `agentTokens` are issued to seeded agents in the stopped window right
   * before the start, by the fresh installation token only, and returned in order.
   */
  recoverRestore(options?: { agentTokens?: readonly LegacyAgentTokenInput[] }): Promise<LegacyAgentToken[]>;
  stop(): Promise<void>; close(): Promise<void>;
  diagnostics(): string;
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("Could not allocate fixture port."));
      server.close((error) => error ? reject(error) : resolvePort(address.port));
    });
  });
}
async function git(cwd: string, ...args: string[]): Promise<void> {
  await exec("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" } });
}
async function createRepository(base: string, name: string, kind: FixtureProjectKind): Promise<{ main: string; alternate: string }> {
  const main = join(base, name), alternate = join(base, `${name}-alternate`);
  const testControl = join(base, "test-control");
  await mkdir(testControl, { recursive: true });
  await mkdir(main); await git(main, "init", "-b", "main");
  await writeFile(join(main, "package.json"), JSON.stringify({
    packageManager: "npm@11.0.0",
    scripts: { dev: "node server.mjs", test: "node test-runner.mjs pass", "test:hold": "node test-runner.mjs hold", "test:fail": "node test-runner.mjs fail" },
  }));
  await writeFile(join(main, "identity.txt"), `${name}:main`); await writeFile(join(main, "mode.txt"), "normal");
  await writeFile(join(main, "server.mjs"), [
    'import { appendFileSync, existsSync, readFileSync } from "node:fs";', 'import { spawn } from "node:child_process";', 'import { createServer } from "node:http";', 'import { randomUUID } from "node:crypto";',
    'const identity = readFileSync(new URL("./identity.txt", import.meta.url), "utf8").trim();',
    'const mode = readFileSync(new URL("./mode.txt", import.meta.url), "utf8").trim();', 'const boot = randomUUID();',
    'appendFileSync(new URL("./process-evidence.log", import.meta.url), `parent ${process.pid}\n`);',
    'if (mode === "early-exit") process.exit(7);',
    'if (mode === "stubborn-descendant") { const child = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\",()=>{});setInterval(()=>{},1000)"], { detached: false, stdio: "ignore" }); appendFileSync(new URL("./process-evidence.log", import.meta.url), `descendant ${child.pid}\n`); }',
    'if (mode === "gate") while (!existsSync(new URL("./release.txt", import.meta.url))) await new Promise(r => setTimeout(r, 25));',
    'const server = createServer((request, response) => { if (mode === "timeout") { response.statusCode = 503; response.end("not ready"); return; } response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ identity, boot, pid: process.pid })); });',
    'if (mode === "timeout") process.on("SIGTERM", () => {});', 'server.listen(Number(process.env.PORT), "127.0.0.1");',
  ].join("\n"));
  await writeFile(join(main, "test-runner.mjs"), [
    'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
    `const control = ${JSON.stringify(testControl)};`,
    `const evidence = ${JSON.stringify(join(testControl, `${name}.jsonl`))};`,
    'const identity = readFileSync(new URL("./identity.txt", import.meta.url), "utf8").trim();',
    'const mode = process.argv[2] ?? "pass";',
    'const record = (event) => appendFileSync(evidence, `${JSON.stringify({ event, identity, mode, pid: process.pid, at: Date.now() })}\\n`);',
    'record("start"); console.log(`verification ${identity} ${mode}`);',
    'process.on("SIGTERM", () => { record("cancel"); process.exit(0); });',
    'if (mode === "hold") { const release = `${control}/${identity}.release`; while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 25)); }',
    'if (mode === "fail") { console.error(`verification failed ${identity}`); process.exitCode = 9; }',
    'record("finish");',
  ].join("\n"));
  if (kind === "django") {
    await writeFile(join(main, "manage.py"), [
      "import json", "import os", "import pathlib", "import sys", "import time",
      `evidence = pathlib.Path(${JSON.stringify(join(testControl, `${name}.jsonl`))})`,
      "identity = pathlib.Path(__file__).with_name('identity.txt').read_text().strip()",
      "if len(sys.argv) < 2 or sys.argv[1] != 'test': raise SystemExit(2)",
      "evidence.open('a').write(json.dumps({'event': 'start', 'identity': identity, 'mode': 'django', 'pid': os.getpid(), 'at': int(time.time() * 1000)}) + '\\n')",
      "print(f'django verification {identity}')",
      "evidence.open('a').write(json.dumps({'event': 'finish', 'identity': identity, 'mode': 'django', 'pid': os.getpid(), 'at': int(time.time() * 1000)}) + '\\n')",
    ].join("\n"));
  }
  await git(main, "add", "."); await git(main, "commit", "-m", "fixture main");
  await git(main, "worktree", "add", "-b", "alternate", alternate);
  await writeFile(join(alternate, "identity.txt"), `${name}:alternate`); await git(alternate, "add", "identity.txt"); await git(alternate, "commit", "-m", "fixture alternate");
  return { main, alternate };
}

export async function startControllerFixture(projectCount = 3, projectKinds: FixtureProjectKind[] = [], options: { backups?: boolean; userBackups?: boolean; startupArguments?: string[]; nodeArguments?: string[]; restoredInstallation?: { data: string; state: string; token: string }; artifact?: { cli: string; webRoot: string }; agents?: number; agentTokenLabels?: readonly string[] } = {}): Promise<ControllerFixture> {
  // Seeding opens the source store, so it needs the database this tree's build creates in fresh directories.
  if (options.agents !== undefined && (options.restoredInstallation || options.artifact)) throw new Error("Synthetic agents need a fresh installation of the built tree.");
  if (options.agentTokenLabels !== undefined && options.agentTokenLabels.length !== options.agents) throw new Error("Give one legacy agent token label per seeded agent.");
  const artifactCli = options.artifact?.cli ?? join(repositoryRoot, "dist/cli/index.js");
  const artifactWeb = options.artifact?.webRoot ?? join(repositoryRoot, "out");
  const runtimeEnvironment = options.artifact ? { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production" as const, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } : process.env;
  const base = await mkdtemp(join(tmpdir(), "worktree-control-integration-"));
  const data = options.restoredInstallation?.data ?? join(base, "data"), state = options.restoredInstallation?.state ?? join(base, "state");
  await Promise.all([mkdir(data, { mode: 0o700, recursive: true }), mkdir(state, { mode: 0o700, recursive: true })]);
  const kinds = Array.from({ length: projectCount }, (_, index) => projectKinds[index] ?? "node");
  const repositories = await Promise.all(Array.from({ length: projectCount }, (_, index) => createRepository(base, `project-${String.fromCharCode(97 + index)}`, kinds[index]!)));
  const ports = await Promise.all(Array.from({ length: projectCount + 2 }, () => freePort()));
  const controllerPort = ports.pop()!, mcpPort = ports.pop()!;
  let child: ChildProcess | undefined, endpoint = `http://127.0.0.1:${controllerPort}`, accessUrl = "", controllerOutput = "";
  let lastProcess: ChildProcess | undefined;
  const generated = options.restoredInstallation ? undefined : await exec(process.execPath, [artifactCli, "auth", "token", "generate"], {
    cwd: repositoryRoot, env: { ...runtimeEnvironment, WORKTREE_CONTROL_DATA_DIR: data, WORKTREE_CONTROL_STATE_DIR: state }, timeout: 30000,
  });
  let token = options.restoredInstallation?.token ?? (JSON.parse(generated!.stdout) as { token: string }).token;
  const tokenHistory=new Set([token]);
  let userBackupProjectId: string | undefined;
  if (options.userBackups) {
    // Before the first start, so its ID can be named in the startup policy: the operator's offline `projects create`
    // (project.create without a registration) under the controller lock, with no credential and no key. The retired
    // `identity create-knowledge-project` is refused before any path or lock (D3-3b).
    try {
      const created = await exec(process.execPath, [artifactCli, "projects", "create", "--name", "Scheduled discussions", "--data-dir", data, "--state-dir", state], {
        cwd: repositoryRoot, env: { ...runtimeEnvironment, WORKTREE_CONTROL_TOKEN: token }, timeout: 30000,
      });
      const answer = JSON.parse(created.stdout) as ProjectMutationResults["project.create"];
      if (answer.registration !== null || answer.project?.name !== "Scheduled discussions" || answer.project.status !== "active" || typeof answer.project.projectId !== "string") {
        throw new Error("The offline projects create did not answer one active project without a registration.");
      }
      userBackupProjectId = answer.project.projectId;
    } catch (error) { await rm(base, { recursive: true, force: true }); throw error; }
  }
  let agentPrincipalIds: readonly string[] = [], agentTokens: readonly LegacyAgentToken[] = [];
  if (options.agents !== undefined) {
    try {
      const { seedSyntheticAgents } = await import("./synthetic-agents");
      agentPrincipalIds = Object.freeze(seedSyntheticAgents(data, state, options.agents));
      // Still before the first start: the same stopped pass issues the requested historical tokens.
      const labels = options.agentTokenLabels;
      if (labels) {
        const { issueLegacyAgentTokens } = await import("./legacy-agent-tokens");
        agentTokens = Object.freeze(issueLegacyAgentTokens({ data, state }, token, agentPrincipalIds.map((principalId, index) => ({ principalId, label: labels[index]! }))));
      }
    } catch (error) { await rm(base, { recursive: true, force: true }); throw error; }
  }
  const start = async (extraArguments: string[] = []) => {
    let output = "";
    child = spawn(process.execPath, [...(options.nodeArguments ?? []), artifactCli, "start", "--service-mode", "--host", "127.0.0.1", "--port", String(controllerPort), "--mcp-port", String(mcpPort), "--no-open", "--data-dir", data, "--state-dir", state, "--browse-root", base, "--web-root", artifactWeb, ...(options.backups ? ["--backup-dir", join(base, "backups"), "--backup-ui-actions", "create,restore"] : []), ...(options.userBackups ? ["--user-backup-enabled", "--user-backup-scopes", "knowledge-discussions", "--user-backup-projects", userBackupProjectId!, "--user-backup-target", `local=${join(base, "user-exports")}`, "--user-backup-min-interval-seconds", "60"] : []), ...(options.startupArguments ?? []), ...extraArguments], { cwd: repositoryRoot, env: runtimeEnvironment, stdio: ["ignore", "pipe", "pipe"] });
    const starting = child;
    lastProcess = child;
    const capture = (chunk: Buffer) => { output += chunk.toString(); controllerOutput = (controllerOutput + chunk.toString()).slice(-8000); };
    child.stdout?.on("data", capture); child.stderr?.on("data", capture);
    let access: { accessUrl: string; localDashboardEndpoint?: string };
    try {
      access = await waitFor(async () => {
        if (starting.exitCode !== null || starting.signalCode !== null) throw new Error(`Controller startup failed.\n${output}`);
        try {
          // A restart must not accept the previous run's record; the controller publishes after it listens.
          const record = JSON.parse(await readFile(join(state, "service-access.json"), "utf8")) as { accessUrl: string; localDashboardEndpoint?: string; pid?: number };
          return record.pid === starting.pid ? record : null;
        } catch { return null; }
      }, WAIT_MS, () => `Controller did not publish service access.\n${output}`);
    } catch (error) {
      // Confirm exit even for deliberately failed listener starts before handing paths back.
      const failed = starting;
      if (failed.exitCode === null && failed.signalCode === null) await closeFixtureChild(failed);
      if (child === starting) child = undefined;
      throw error;
    }
    // With --public-url the advertised access URL is public; fixture transports stay local.
    endpoint = new URL(access.localDashboardEndpoint ?? access.accessUrl).origin; accessUrl = `${endpoint}/#token=${encodeURIComponent(token)}`;
  };
  const stop = async () => {
    if (!child) return;
    const current = child;
    try { await closeFixtureChild(current); }
    finally { child = undefined; }
  };
  const requestResult = async <T>(path: string, init: RequestInit = {}): Promise<HttpResult<T>> => {
    const response = await fetch(`${endpoint}${path}`, { ...init, headers: { "content-type": "application/json", origin: endpoint, "x-worktree-control-token": token, ...init.headers } });
    return { status: response.status, ok: response.ok, body: await response.json() as T & { error?: string } };
  };
  // Legacy grant and token rows are edited offline only: no controller of this fixture runs, and the helper holds the controller lock.
  const legacyGrants = async (principalIds: readonly string[]) => {
    if (child) throw new Error("Stop the fixture controller before editing its legacy grants.");
    if (options.restoredInstallation || options.artifact) throw new Error("Legacy grants need a fresh installation of the built tree.");
    if (principalIds.some(id => !agentPrincipalIds.includes(id))) throw new Error("Legacy grants go only to this fixture's seeded agents.");
    return import("./legacy-knowledge-grants");
  };
  const legacyTokens = async (principalIds: readonly string[]) => {
    if (child) throw new Error("Stop the fixture controller before issuing its legacy agent tokens.");
    if (options.restoredInstallation || options.artifact) throw new Error("Legacy agent tokens need a fresh installation of the built tree.");
    if (principalIds.some(id => !agentPrincipalIds.includes(id))) throw new Error("Legacy agent tokens go only to this fixture's seeded agents.");
    return import("./legacy-agent-tokens");
  };
  const issueTokens = async (requests: readonly LegacyAgentTokenInput[]) =>
    (await legacyTokens(requests.map(request => request.principalId))).issueLegacyAgentTokens({ data, state }, token, requests);
  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => { const result = await requestResult<T>(path, init); if (!result.ok) throw new Error(result.body.error ?? `HTTP ${result.status}`); return result.body; };
  const operation = <T>(operationId: string, input: unknown, operationOptions: { token?: string; key?: string } = {}) => requestResult<T>(`/api/operations/${operationId}`, {
    method: "POST", body: JSON.stringify(input),
    headers: { "x-worktree-control-token": operationOptions.token ?? token, ...(operationOptions.key !== undefined ? { "Idempotency-Key": operationOptions.key } : {}) },
  });
  /** The safe part of an operations refusal for a fixture error: category and reason only, never the input. */
  const refusalOf = (result: HttpResult<unknown>) => {
    const error = (result.body as { error?: unknown }).error;
    const { category, reason } = typeof error === "object" && error !== null ? error as { category?: unknown; reason?: unknown } : {};
    return `${result.status} ${String(category)}/${String(reason)}`;
  };
  const createProject = async (name: string, key?: string): Promise<ProjectMutationSummary> => {
    const created = await operation<ProjectMutationResults["project.create"]>("project.create", { name }, { key });
    const { project, registration } = created.body;
    if (created.status !== 200 || registration !== null || project?.name !== name || project.status !== "active" || typeof project.projectId !== "string") {
      throw new Error(`Fixture project ${name} was not created: ${refusalOf(created)}.`);
    }
    return project;
  };
  const runtime = async (action: "start" | "restart" | "stop" | "switch", registrationId: string, worktreePath?: string): Promise<RuntimeReceipt> => {
    const targeted = action === "start" || action === "switch";
    if (targeted !== (worktreePath !== undefined)) throw new Error(`runtime.${action} ${targeted ? "needs" : "takes no"} worktree path.`);
    const result = await operation<RuntimeReceipt>(`runtime.${action}`, targeted ? { registrationId, worktreePath } : { registrationId });
    const receipt = result.body as RuntimeReceipt, outcome = result.status === 200 ? receipt.outcome : undefined;
    if (outcome !== "completed" && !(action === "stop" && outcome === "noop")) {
      throw new Error(`runtime.${action} did not complete: ${outcome === "failed" ? `failed/${String(receipt.error?.code)}` : refusalOf(result)}.`);
    }
    return receipt;
  };
  try {
    await start(); const projects: FixtureProject[] = [];
    for (let index = 0; index < repositories.length; index += 1) {
      const name = `project-${String.fromCharCode(97 + index)}`, port = ports[index]!;
      // project.create with its first registration (D3-3b; POST /api/projects is retired), as the installation.
      // The registration and its parent project carry the same name and distinct IDs.
      const created = await operation<ProjectMutationResults["project.create"]>("project.create",
        { name, registration: { repositoryPath: repositories[index]!.main, port, launchPreset: kinds[index] } });
      const { project, registration } = created.body;
      if (created.status !== 200 || !registration || project?.name !== name || project.status !== "active" || registration.projectId !== project.projectId
        || registration.registrationId === project.projectId || registration.name !== name || registration.port !== port
        || !Number.isSafeInteger(registration.mappingVersion) || registration.mappingVersion < 1) {
        throw new Error(`Fixture registration ${name} was not created: ${refusalOf(created)}.`);
      }
      projects.push({ id: registration.registrationId, projectId: project.projectId, mappingVersion: registration.mappingVersion, name, port, kind: kinds[index]!, ...repositories[index]! });
    }
    const fixture: ControllerFixture = { endpoint, accessUrl, projects, request, requestResult, operation, createProject, runtime, installationToken: token, userBackupProjectId, agentPrincipalIds, agentTokens,
      paths: { base, data, state },
      processState: () => ({ pid: lastProcess?.pid, code: lastProcess?.exitCode ?? null, signal: lastProcess?.signalCode ?? null }),
      signal(signal) { if (!child?.kill(signal)) throw new Error("Fixture controller signal was not delivered."); },
      async terminateFailedController() {
        if (!child) return;
        const current = child;
        if (current.exitCode === null && current.signalCode === null) current.kill("SIGKILL");
        await waitFor(() => current.exitCode !== null || current.signalCode !== null ? true : null, 5_000, () => "Failed fixture cleanup remained unconfirmed.");
        child = undefined;
      },
      cliResult(args, input) {
        return new Promise((accept, reject) => {
          const command = spawn(process.execPath, [artifactCli, ...args, "--data-dir", data, "--state-dir", state], {
            cwd: repositoryRoot, env: { ...runtimeEnvironment, WORKTREE_CONTROL_TOKEN: token }, stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "", stderr = "", failed = false;
          const deadline = setTimeout(() => { failed = true; command.kill("SIGKILL"); }, 20_000);
          const capture = (target: "stdout" | "stderr", chunk: Buffer) => {
            if (target === "stdout") stdout += chunk.toString(); else stderr += chunk.toString();
            if (stdout.length + stderr.length > 65536) { failed = true; command.kill("SIGKILL"); }
          };
          command.stdout.on("data", chunk => capture("stdout", chunk)); command.stderr.on("data", chunk => capture("stderr", chunk));
          command.once("error", error => { clearTimeout(deadline); reject(error); });
          command.once("close", (code, signal) => {
            clearTimeout(deadline);
            if (failed) reject(new Error("Finite fixture CLI exceeded its time or output limit; child exit confirmed."));
            else accept({ code, signal, stdout, stderr });
          });
          command.stdin.on("error", () => {});
          command.stdin.end(input === undefined ? undefined : JSON.stringify(input));
        });
      },
      async mcp(scopedToken?: string, path: "/mcp" | "/mcp/operations" = "/mcp") {
        const mcpToken = scopedToken ?? token; const client = new Client({ name: `capacity-${randomUUID()}`, version: "1" });
        // A refused initialize (for example a scoped token on /mcp/operations in token mode) rejects with the listener's answer.
        try { await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}${path}`), { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } })); }
        catch (error) { await client.close().catch(() => undefined); throw error; }
        return { async call<T>(name: string, args: Record<string, unknown> = {}) {
          const result = await client.callTool({ name, arguments: args });
          const content = (result as { content?: unknown }).content;
          if (!Array.isArray(content)) throw new Error(`${name} returned no content`);
          const part = content.find((item: unknown): item is { type: "text"; text: string } =>
            typeof item === "object" && item !== null && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string");
          if (!part) throw new Error(`${name} returned no JSON`);
          if ((result as { isError?: boolean }).isError) {
            try {
              const value = JSON.parse(part.text) as { error?: unknown };
              throw new Error(typeof value.error === "string" ? value.error : value.error !== undefined ? JSON.stringify(value.error) : `${name} failed`);
            } catch (error) {
              if (error instanceof SyntaxError) throw new Error(part.text);
              throw error;
            }
          }
          const value = JSON.parse(part.text) as T & { error?: string };
          return value;
        }, close: () => client.close() };
      },
      async legacyMcpSession(probeToken) {
        const client = new Client({ name: `credential-probe-${randomUUID()}`, version: "1" });
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${probeToken}` } } });
        try { await client.connect(transport); }
        catch (error) {
          await client.close().catch(() => undefined);
          if (!(error instanceof StreamableHTTPError) || typeof error.code !== "number") throw error;
          // The listener's JSON-RPC error body follows the transport's own prefix; only its message is kept.
          let message: string | null = null;
          try {
            const parsed = JSON.parse(error.message.slice(error.message.indexOf("{"))) as { error?: { message?: unknown } };
            message = typeof parsed.error?.message === "string" ? parsed.error.message : null;
          } catch { /* A body that is no JSON carries no message. */ }
          return { status: error.code, message };
        }
        // The probe leaves no session behind: the DELETE ends it on the listener before the client closes.
        try { await transport.terminateSession(); } finally { await client.close(); }
        return { status: 200, message: null };
      },
      async cli(args, environment = {}, pathMode = "environment", currentDirectory = repositoryRoot) {
        const pathArgs = pathMode === "flags" ? ["--data-dir", data, "--state-dir", state] : [];
        const result = await exec(process.execPath, [artifactCli, ...args, ...pathArgs], {
          cwd: currentDirectory, env: { ...runtimeEnvironment, WORKTREE_CONTROL_TOKEN: token, ...environment, WORKTREE_CONTROL_DATA_DIR: pathMode === "flags" ? undefined : data, WORKTREE_CONTROL_STATE_DIR: pathMode === "flags" ? undefined : state }, timeout: 30000,
        });
        return result.stdout;
      },
      async setMode(project, mode, worktreePath = project.main) { await writeFile(join(worktreePath, "mode.txt"), mode); await unlink(join(worktreePath, "release.txt")).catch(() => undefined); },
      async releaseGate(project, worktreePath = project.main) { await writeFile(join(worktreePath, "release.txt"), "go"); },
      async releaseTestGate(project, worktreePath = project.main) {
        const identity = (await readFile(join(worktreePath, "identity.txt"), "utf8")).trim();
        await writeFile(join(base, "test-control", `${identity}.release`), "go");
      },
      async testEvents(project) {
        const contents = await readFile(join(base, "test-control", `${project.name}.jsonl`), "utf8").catch(() => "");
        return contents.split("\n").filter(Boolean).map((line) => JSON.parse(line) as FixtureTestEvent);
      },
      async ownedPids(project, worktreePath = project.main) {
        const evidence = await readFile(join(worktreePath, "process-evidence.log"), "utf8").catch(() => "");
        return evidence.split("\n").flatMap((line) => { const pid = Number(line.split(" ")[1]); return Number.isInteger(pid) && pid > 0 ? [pid] : []; });
      },
      async writeLegacyKnowledgeGrants(grants) {
        const legacy = await legacyGrants(grants.map(grant => grant.principalId));
        return legacy.writeLegacyKnowledgeGrants({ data, state }, token, grants);
      },
      async revokeLegacyKnowledgeGrant(principalId, projectId) {
        const legacy = await legacyGrants([principalId]);
        return legacy.revokeLegacyKnowledgeGrant({ data, state }, token, principalId, projectId);
      },
      async legacyKnowledgeGrants(principalId) { return (await legacyGrants([principalId])).readLegacyKnowledgeGrants({ data, state }, principalId); },
      issueLegacyAgentTokens: issueTokens,
      async legacyAgentCredentials(principalId) { return (await legacyTokens([principalId])).readLegacyAgentCredentials({ data, state }, principalId); },
      async restart(extraArguments: string[] = []) { await stop(); await start(extraArguments); fixture.endpoint = endpoint; fixture.accessUrl = accessUrl; },
      async recoverRestore(recovery = {}) {
        if(child) {
          const restoredOwner=child;
          await waitFor(()=>restoredOwner.exitCode!==null || restoredOwner.signalCode!==null ? true:null,10000,()=>"Restored fixture did not stop at its security fence.");
          if(restoredOwner.exitCode!==1 || !controllerOutput.includes("security_fence_recovery_required")) throw new Error("Fixture did not fail at the expected restore fence.");
          child=undefined;
        }
        const before=JSON.parse(await fixture.cli(["auth","fence","inspect"])) as {preflight:string;trusted:boolean};
        if(before.trusted)throw new Error("Restored fixture unexpectedly trusted old SQLite authority.");
        const receipt=JSON.parse(await fixture.cli(["auth","fence","resume","--expect",before.preflight,"--mode","token"])) as {trusted:boolean;quarantined:boolean};
        if(!receipt.trusted || !receipt.quarantined)throw new Error("Protected fixture quarantine did not complete.");
        // After a restore: resume, then the explicit upgrade, then credentials.
        const upgrade=JSON.parse(await fixture.cli(["upgrade","inspect"])) as {state:string;planHash?:string};
        if(upgrade.state!=="upgrade_needed" || !upgrade.planHash)throw new Error("Resumed fixture does not need the upgrade.");
        await fixture.cli(["upgrade","apply","--expect",upgrade.planHash,"--backup-dir",join(base,"maintenance-backups")]);
        token=(JSON.parse(await fixture.cli(["auth","token","generate"])) as {token:string}).token;tokenHistory.add(token);fixture.installationToken=token;
        // Still stopped: only the installation token generated just above can author these.
        const issued=recovery.agentTokens?.length ? await issueTokens(recovery.agentTokens) : [];
        await start();fixture.endpoint=endpoint;fixture.accessUrl=accessUrl;
        return issued;
      }, stop,
      diagnostics: () => [...tokenHistory].reduce((value,secret)=>value.replaceAll(secret,"[REDACTED]"),controllerOutput).replaceAll(base, "[FIXTURE]") + `\nexit=${child?.exitCode} signal=${child?.signalCode}`,
      async close() { try { await stop(); } finally { await rm(base, { recursive: true, force: true }); } },
    }; return fixture;
  } catch (error) { await stop().catch(() => undefined); await rm(base, { recursive: true, force: true }); throw error; }
}

export async function endpointIdentity(project: FixtureProject, expectedIdentity?: string): Promise<{ identity: string; boot: string; pid: number }> {
  return waitFor(async () => { try { const response = await fetch(`http://127.0.0.1:${project.port}`); if (!response.ok) return null; const identity = await response.json() as { identity: string; boot: string; pid: number }; return expectedIdentity && identity.identity !== expectedIdentity ? null : identity; } catch { return null; } }, 10_000, () => `Project ${project.name} did not become ready${expectedIdentity ? ` as ${expectedIdentity}` : ""}.`);
}
export async function endpointUnavailable(project: Pick<FixtureProject, "port" | "name">, timeoutMs = 10_000): Promise<void> {
  await waitFor(() => connectionRefused(project.port), timeoutMs, () => `Project ${project.name} listener closure remained unconfirmed.`);
}
async function connectionRefused(port: number): Promise<true | null> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (value: true | null) => { socket.destroy(); resolveProbe(value); };
    socket.setTimeout(500, () => finish(null));
    socket.once("connect", () => finish(null));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED" ? true : null));
  });
}
export async function closeFixtureChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    if (child.exitCode !== 0) throw new Error(`Fixture controller exited uncleanly (${child.exitCode ?? child.signalCode}).`);
    return;
  }
  child.kill("SIGTERM");
  try {
    await waitFor(() => child.exitCode !== null || child.signalCode !== null ? true : null, WAIT_MS, () => "Fixture controller did not shut down cleanly.");
  } catch (error) {
    child.kill("SIGKILL");
    await waitFor(() => child.exitCode !== null || child.signalCode !== null ? true : null, 5_000, () => "Fixture controller survived SIGKILL.");
    throw error;
  }
  if (child.exitCode !== 0) throw new Error(`Fixture controller exited uncleanly (${child.exitCode ?? child.signalCode}).`);
}
export async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs: number, error: () => string): Promise<T> { const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { const value = await read(); if (value !== null) return value; await new Promise((resolveWait) => setTimeout(resolveWait, 50)); } throw new Error(error()); }

/** One copy of the whole installation through `backup.create`, as `token` (by default the installation), once it is complete. */
export async function completedCopy(f: ControllerFixture, key: string, token?: string): Promise<BackupJobDto> {
  const created = await f.operation<BackupJobDto>("backup.create", {}, { key, token });
  if (created.status !== 200) throw new Error(`Fixture copy was not accepted: ${JSON.stringify(created.body)}`);
  return waitFor(async () => {
    const { status, body } = await f.operation<BackupJobDto>("backup.status", { operationId: created.body.operationId }, { token });
    if (status !== 200 || ["failed", "interrupted"].includes(body.state)) throw new Error(`Fixture copy ended as ${status} ${body.state}.`);
    if (body.state !== "succeeded") return null;
    const { operationId, backupId, state, createdAt, finishedAt, error } = body;
    return { operationId, backupId, state, createdAt, finishedAt, error };
  }, 10_000, () => "Fixture copy did not finish.");
}
/** `backup.restore` of one catalogue copy, with the exact confirmation. */
export const requestRestore = (f: ControllerFixture, backupId: string, key: string, token?: string) =>
  f.operation<RestoreJobDto>("backup.restore", { backupId, confirmation: RESTORE_CONFIRMATION }, { key, token });
/** The durable handoff of the last restore requested online. Read-only observation of the fixture's own directory. */
export async function restoreHandoff(f: ControllerFixture): Promise<RestoreJobDto & { format: number; principal?: unknown }> {
  return (JSON.parse(await readFile(join(f.paths.data, "state.sqlite3.backup-operations", "handoff.json"), "utf8")) as { payload: RestoreJobDto & { format: number; principal?: unknown } }).payload;
}

/** The provider module of this tree, bundled into a directory of its own. The caller removes the directory. */
export async function emitAuthenticationProvider(prefix: string): Promise<{ directory: string; entry: string }> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    await symlink(join(repositoryRoot, "packages/auth-provider-better-auth-proof/node_modules"), join(directory, "node_modules"), "dir");
    await exec(process.execPath, ["node_modules/tsup/dist/cli-default.js", "packages/auth-provider-better-auth-proof/src/index.ts",
      "--format", "esm", "--platform", "node", "--target", "node22", "--out-dir", directory,
      "--external", "better-auth", "--external", "@better-auth/core", "--external", "kysely",
      "--external", "@better-auth/passkey", "--external", "@better-auth/utils"], { cwd: repositoryRoot, timeout: 20_000 });
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  return { directory, entry: join(directory, "index.js") };
}
/** The canonical HTTPS origin of every better-auth fixture. */
export const ACCOUNT_ORIGIN = "https://controller.test";
export interface AccountBrowser {
  /** One request as the reverse proxy forwards it, with this browser's cookies. fetch cannot set the canonical Host. */
  call<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T }>;
  operation<T>(operationId: string, input: unknown, key?: string): Promise<{ status: number; body: T }>;
}
export function accountBrowser(f: ControllerFixture): AccountBrowser {
  const cookies = new Map<string, string>();
  const call = async <T>(path: string, body: unknown, headers: Record<string, string> = {}) => new Promise<{ status: number; body: T }>((accept, reject) => {
    const request = httpRequest(f.endpoint + path, { method: "POST", headers: { Host: new URL(ACCOUNT_ORIGIN).host, Origin: ACCOUNT_ORIGIN, "Content-Type": "application/json",
      ...(cookies.size ? { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") } : {}), ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk)); response.once("error", reject);
      response.once("end", () => {
        for (const line of response.headers["set-cookie"] ?? []) {
          const pair = line.split(";")[0]!, index = pair.indexOf("=");
          if (/Max-Age=0/i.test(line)) cookies.delete(pair.slice(0, index)); else cookies.set(pair.slice(0, index), pair.slice(index + 1));
        }
        try { accept({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as T }); } catch { reject(new Error("Fixture answer is no JSON.")); }
      });
    });
    request.setTimeout(15_000, () => request.destroy(new Error("Fixture request deadline.")));
    request.once("error", reject); request.end(JSON.stringify(body));
  });
  return { call, operation: (operationId, input, key) => call(`/api/operations/${operationId}`, input, key === undefined ? {} : { "Idempotency-Key": key }) };
}
