import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { waitFor } from "./controller-fixture";
import type { WorkerRecoveryAudit, WorkerRecoveryProvenance } from "../../src/server/modules/remote-verification/recovery-contracts";

export const recoveryRepository = resolve(import.meta.dirname, "../..");
const cliEntry = join(recoveryRepository, "dist/cli/index.js");
const DEADLINE = 15_000;
type Exit = { code: number | null; signal: NodeJS.Signals | null };
type OwnedChild = { child: ChildProcess; closed: Promise<Exit>; output: () => string; stdout: () => string; stderr: () => string };
export type ProcessIdentity = { pid: number; start: string };
export type CommandEvent = { role: "launcher" | "descendant"; event: "start" | "exit"; sha: string; boot: string; attemptId: string; process: ProcessIdentity; parent: ProcessIdentity; group: ProcessIdentity; reason?: string };
/** Durable worker recovery evidence, read without any credential while the worker controller is stopped. */
export type RecoveryJournal = { attemptId: string; localRunId: string; workerId: string; lastPhase: string | null; cleanup: string | null;
  reportCount: number; acknowledgedSequence: number; cancellationRequested: boolean; blocked: boolean; code: string;
  recoverable: boolean; reconciled: boolean; provenance: WorkerRecoveryProvenance; audit: WorkerRecoveryAudit | null; journal: unknown; anchorSha256: string };
/** The exact refusals of the recovery CLI, as the JSON line it prints: while a controller holds the lock, and in the boot of the crash. */
const recoveryRefusal = (reason: string, effect: "not_started" | null) => JSON.stringify({ error: { category: "conflict", status: 409, reason, retry: "none", effect } });
export const RECOVERY_INSPECT_RUNNING = recoveryRefusal("worker_recovery_offline_required", null);
export const RECOVERY_RECONCILE_RUNNING = recoveryRefusal("worker_recovery_offline_required", "not_started");
export const RECOVERY_SAME_BOOT = recoveryRefusal("recovery_same_boot_unconfirmed", "not_started");

/**
 * Source modules for the credential-free journal read, the synthetic agent seed and its historical token.
 * They need the `@/` alias of the integration config; fail with a fixture code, never a skip.
 */
async function sourceModules() {
  try {
    const [paths, lock, inspection, host, worker, agents, tokens] = await Promise.all([
      import("../../src/server/paths"), import("../../src/server/controller-lock"),
      import("../../src/server/infrastructure/sqlite/remote-connection-inspection"), import("../../src/server/infrastructure/git/remote-worker-recovery"),
      import("../../src/server/modules/remote-verification/remote-worker"), import("./synthetic-agents"), import("./legacy-agent-tokens")]);
    return { resolveAppPaths: paths.resolveAppPaths, acquireControllerLock: lock.acquireControllerLock, openRemoteRecoveryInspection: inspection.openRemoteRecoveryInspection,
      LinuxWorkerRecoveryHost: host.LinuxWorkerRecoveryHost, hasUnconfirmedRemoteExecution: worker.hasUnconfirmedRemoteExecution, seedSyntheticAgents: agents.seedSyntheticAgents,
      issueLegacyAgentTokens: tokens.issueLegacyAgentTokens };
  } catch { throw new Error("fixture_source_modules_unavailable_check_vitest_alias"); }
}

// Only signal live handles created here. A timeout is a failure even if KILL works.
function owned(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): OwnedChild {
  const child = spawn(executable, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", stdout = "", stderr = "";
  const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_000); };
  child.stdout!.on("data", (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-16_000); capture(chunk); });
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-16_000); capture(chunk); });
  const closed = new Promise<Exit>(resolveExit => {
    child.once("error", () => { output += "\nfixture_spawn_failed"; });
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  return { child, closed, output: () => output, stdout: () => stdout, stderr: () => stderr };
}
async function drain(handle: OwnedChild, signal: NodeJS.Signals): Promise<Exit> {
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill(signal);
  const result = await boundedClose(handle, DEADLINE);
  if (result) return result;
  // Still use the original handle, never an identity read from disk/procfs.
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill("SIGKILL");
  if (!await boundedClose(handle, 5_000)) throw new Error("fixture_kill_unconfirmed_preserve_root");
  throw new Error("fixture_shutdown_deadline_preserve_root");
}
async function boundedClose(handle: OwnedChild, milliseconds: number): Promise<Exit | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([handle.closed, new Promise<null>(resolveTimeout => { timer = setTimeout(() => resolveTimeout(null), milliseconds); })]);
  } finally { clearTimeout(timer); }
}
export async function recoveryCommand(executable: string, args: string[], cwd = recoveryRepository, env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production" }): Promise<{ stdout: string; stderr: string; code: number | null; privateOutput: string }> {
  const handle = owned(executable, args, cwd, env);
  const exit = await boundedClose(handle, DEADLINE);
  if (!exit) { await drain(handle, "SIGKILL"); throw new Error("fixture_command_deadline_preserve_root"); }
  if (exit.signal) throw new Error("fixture_command_signal_preserve_root");
  return { stdout: handle.stdout(), stderr: handle.stderr(), code: exit.code, privateOutput: handle.output() };
}
export async function identityEnded(identity: ProcessIdentity): Promise<boolean> {
  try {
    const fields = (await readFile(`/proc/${identity.pid}/stat`, "utf8")).split(") ").at(-1)!.split(" ");
    return fields[0] === "Z" || fields[19] !== identity.start;
  } catch (error) { if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return true; throw error; }
}

export class RecoveryMcp {
  constructor(private readonly client: Client) {}
  async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const response = await this.client.callTool({ name, arguments: args }, undefined, { timeout: 10_000 });
    const content = response.content;
    if (!Array.isArray(content)) throw new Error("fixture_mcp_json_missing");
    const part = content.find((item: unknown): item is { type: "text"; text: string } =>
      typeof item === "object" && item !== null && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string");
    if (!part) throw new Error("fixture_mcp_json_missing");
    if (response.isError) throw new Error("fixture_mcp_operation_refused");
    return JSON.parse(part.text) as T;
  }
  async refused(name: string, args: Record<string, unknown>, expectedCode: string): Promise<boolean> {
    const response = await this.client.callTool({ name, arguments: args }, undefined, { timeout: 10_000 });
    return response.isError === true && JSON.stringify(response.content).includes(expectedCode);
  }
  close() { return this.client.close(); }
}

export class RecoveryInstallation {
  installationToken = "";
  /** Broker only: the synthetic scoped agent that submits and reads; it holds no installation authority. */
  agentPrincipalId = "";
  private agentToken = "";
  /** The local registration ID, which the remote mapping (`localProjectId`) and the legacy runtime tools address. */
  projectId = "";
  /** The parent project `projects create` made with that registration (D3-3b); never the registration ID. */
  parentProjectId = "";
  private current?: OwnedChild;
  private generation = 0;
  private failures = 0;
  private refusals = 0;
  private stopping?: Promise<void>;
  private clients: RecoveryMcp[] = [];
  constructor(readonly root: string, readonly httpPort: number, readonly mcpPort: number, private readonly fixture: RemoteCliRecoveryFixture) {}
  private environment(): NodeJS.ProcessEnv {
    return { PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, NODE_ENV: "production", LANG: "C.UTF-8", HOME: join(this.root, "home"),
      WORKTREE_CONTROL_DATA_DIR: join(this.root, "data"), WORKTREE_CONTROL_STATE_DIR: join(this.root, "state"),
      // Owner sessions are retired (D3-1a): the retired owner variable is never set.
      WORKTREE_CONTROL_TOKEN: this.installationToken || undefined };
  }
  async cli(args: string[], allowedFailure = false) {
    const result = await recoveryCommand(process.execPath, [cliEntry, ...args], recoveryRepository, this.environment());
    if (result.code !== 0 && !allowedFailure) {
      await this.fixture.save(join(this.root, `cli-failure-${++this.failures}.json`), { args, output: result.privateOutput, code: result.code });
      throw new Error(`fixture_cli_${args[0]}_${args[1] ?? "command"}_failed`);
    }
    return result;
  }
  /** A CLI call expected to fail: exit 1, nothing on stdout and exactly `expected` as the final stderr line. */
  async refusal(args: string[], expected: string): Promise<{ code: number | null; exact: boolean }> {
    const result = await this.cli(args, true);
    // Raw output stays private in the retained root; the assertion sees only the comparison.
    await this.fixture.save(join(this.root, `refusal-${++this.refusals}.json`), { args, code: result.code, output: result.privateOutput });
    const lines = result.stderr.split("\n").map(line => line.trim()).filter(Boolean);
    return { code: result.code, exact: result.stdout === "" && lines.at(-1) === expected };
  }
  /**
   * Token mode with the installation token only (D3-1a). The installation provisions
   * as the already supported installation authority. The broker also gets one
   * synthetic agent, seeded into its fresh store before any other principal, to
   * which provisioning grants only remote submit/read. Its one historical token
   * is written in the same stopped pass, before any controller start, by the
   * broker's current installation actor through the store writer
   * (`legacy-agent-tokens.ts`): the token administration was removed (D3-1c).
   * The worker imports the broker's worker principal without callers.
   */
  async provision(workerPrincipalId?: string) {
    await mkdir(this.root, { mode: 0o700 }); await mkdir(join(this.root, "home"), { mode: 0o700 });
    const generated = JSON.parse((await this.cli(["auth", "token", "generate"])).stdout) as { token?: unknown };
    if (typeof generated.token !== "string" || !generated.token.startsWith("wsi_")) throw new Error("fixture_installation_token_missing");
    this.installationToken = generated.token;
    const mode = JSON.parse((await this.cli(["auth", "mode", "set", "token"])).stdout) as { configuredMode?: unknown };
    if (mode.configuredMode !== "token") throw new Error("fixture_token_mode_required");
    if (!workerPrincipalId) {
      if (this.current) throw new Error("fixture_agent_setup_requires_stopped_controller");
      const { seedSyntheticAgents, issueLegacyAgentTokens } = await sourceModules();
      const directories = { data: join(this.root, "data"), state: join(this.root, "state") };
      const [agentPrincipalId] = seedSyntheticAgents(directories.data, directories.state, 1);
      if (!agentPrincipalId) throw new Error("fixture_agent_seed_failed");
      this.agentPrincipalId = agentPrincipalId;
      // The CLI token issue left in D3-1c and the whole identity command with its last action in D3-3b: it is
      // refused before any path or lock, even for the installation itself.
      const retired = await this.cli(["identity", "issue-agent-token", "--principal-id", this.agentPrincipalId, "--label", "CLI recovery submitter"], true);
      if (retired.code === 0 || retired.stdout !== "" || !retired.stderr.includes("The identity command was removed.")) throw new Error("fixture_retired_token_issue_not_refused");
      // Only this fixture's own fresh directories, under the controller lock, as the installation token generated above.
      const [issued] = issueLegacyAgentTokens(directories, this.installationToken, [{ principalId: this.agentPrincipalId, label: "CLI recovery submitter" }], "remote-recovery");
      if (!issued || issued.principalId !== this.agentPrincipalId || !issued.token.startsWith(`wts_${issued.credentialId}_`)) throw new Error("fixture_agent_token_mismatch");
      this.agentToken = issued.token;
    }
    // The operator's offline `projects create` (project.create with its first registration) under this controller's
    // lock; `project add` was removed without an alias (D3-3b). The `none` preset is never probed or started here.
    const created = JSON.parse((await this.cli(["projects", "create", "--name", "Recovery fixture", "--repository", this.fixture.human,
      "--preset", "none", "--port", String(this.httpPort)])).stdout) as { project?: { projectId?: unknown; status?: unknown }; registration?: { registrationId?: unknown; projectId?: unknown; name?: unknown; port?: unknown } | null };
    const made = created.registration;
    if (!made || typeof made.registrationId !== "string" || typeof created.project?.projectId !== "string" || created.project.status !== "active"
      || made.projectId !== created.project.projectId || made.registrationId === created.project.projectId
      || made.name !== "Recovery fixture" || made.port !== this.httpPort) throw new Error("fixture_registration_mismatch");
    // The `projects list` read (project.list) agrees: one project holding exactly that registration.
    const listed = JSON.parse((await this.cli(["projects", "list"])).stdout) as { items: Array<{ projectId: string | null; registrations: Array<{ registrationId: string; name: string; port: number }> }> };
    const [registration] = listed.items[0]?.registrations ?? [];
    if (listed.items.length !== 1 || listed.items[0]!.projectId !== created.project.projectId || listed.items[0]!.registrations.length !== 1
      || registration?.registrationId !== made.registrationId || registration.name !== "Recovery fixture" || registration.port !== this.httpPort) throw new Error("fixture_registration_mismatch");
    this.projectId = made.registrationId;
    this.parentProjectId = created.project.projectId;
    const input = { project: { id: "recovery-project", name: "Recovery fixture", sourceRemote: "origin" },
      worker: { id: "recovery-worker", name: "Recovery worker", ...(workerPrincipalId ? { principalId: workerPrincipalId } : {}) }, localProjectId: this.projectId,
      presetIds: ["node:test"], callerPrincipalIds: workerPrincipalId ? [] : [this.agentPrincipalId],
      ...(!workerPrincipalId ? { workerTokenFile: join(this.root, "worker.token") } : {}) };
    await this.fixture.save(join(this.root, "provision.json"), input);
    const provisioned = JSON.parse((await this.cli(["remote-verification", "provision", "--file", join(this.root, "provision.json")])).stdout) as { workerPrincipalId: string; credentialId: string | null };
    if (workerPrincipalId ? provisioned.workerPrincipalId !== workerPrincipalId || provisioned.credentialId !== null : !provisioned.credentialId) throw new Error("fixture_provision_mismatch");
    return provisioned;
  }
  async start(remote = true) {
    if (this.fixture.closing) throw new Error("fixture_closing");
    if (this.current) throw new Error("fixture_controller_already_started");
    await this.fixture.releasePorts([this.httpPort, this.mcpPort]);
    if (this === this.fixture.broker) await this.fixture.releasePorts([this.fixture.remotePort]);
    if (this.fixture.closing) throw new Error("fixture_closing");
    // Stale access files are not readiness. Wait for this new process to publish its PID.
    const handle = owned(process.execPath, [cliEntry, "start", "--service-mode", "--host", "127.0.0.1", "--port", String(this.httpPort),
      "--mcp-port", String(this.mcpPort), "--no-open", "--data-dir", join(this.root, "data"), "--state-dir", join(this.root, "state"),
      "--browse-root", this.fixture.root, "--web-root", join(recoveryRepository, "out"),
      ...(remote ? ["--remote-verification-config", join(this.root, "runtime.json")] : [])], recoveryRepository, this.environment());
    this.current = handle; this.generation++;
    try {
    await waitFor(async () => {
      if (this.fixture.closing) throw new Error("fixture_closing");
      if (handle.child.exitCode !== null || handle.child.signalCode !== null) throw new Error("fixture_controller_exited_before_ready");
      try {
        const access = JSON.parse(await readFile(join(this.root, "state/service-access.json"), "utf8"));
        return access.pid === handle.child.pid ? true : null;
      } catch { return null; }
    }, DEADLINE, () => "fixture_controller_readiness_deadline");
    // A real MCP handshake also proves the intended port is serving our credentials.
    await this.mcp();
    if (this.fixture.closing) throw new Error("fixture_closing");
    } catch (error) {
      if (this.fixture.closing) await this.stop();
      throw error;
    }
  }
  /** The installation (its queue is served on the operations listener) or, on the broker, the scoped submitting agent. */
  async mcp(as: "installation" | "agent" = "installation", path: "/mcp" | "/mcp/operations" = "/mcp") {
    if (as === "agent" && !this.agentToken) throw new Error("fixture_agent_unavailable");
    const client = new Client({ name: "full-cli-recovery-fixture", version: "1" });
    const mcp = new RecoveryMcp(client); this.clients.push(mcp);
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${this.mcpPort}${path}`), {
      requestInit: { headers: { Authorization: `Bearer ${as === "agent" ? this.agentToken : this.installationToken}` } },
    }), { timeout: 10_000 });
    const names = (await client.listTools(undefined, { timeout: 10_000 })).tools.map(tool => tool.name);
    const required = path === "/mcp/operations" ? "test_preset_list" : as === "agent" ? "submit_remote_verification" : null;
    if (required && !names.includes(required)) throw new Error("fixture_mcp_tools_missing");
    return mcp;
  }
  /**
   * Safe read-only observation of the durable recovery journal: only while this
   * controller is stopped, under its singleton lock, through the inspection-only
   * opening and the Linux host assessment. No credential, actor or recovery
   * operation is involved, and nothing is written (the anchor is never created).
   */
  async journal(attemptId: string): Promise<RecoveryJournal> {
    if (this.current) throw new Error("fixture_journal_requires_stopped_controller");
    const source = await sourceModules();
    const paths = source.resolveAppPaths(join(this.root, "data"), join(this.root, "state"), { environment: {} });
    const lock = source.acquireControllerLock(paths.controllerLockPath);
    try {
      const inspection = source.openRemoteRecoveryInspection(paths.databasePath);
      try {
        const receipt = inspection.connection.receipts().find(item => item.assignment.attemptId === attemptId);
        if (!receipt) throw new Error("fixture_worker_receipt_missing");
        const assessment = new source.LinuxWorkerRecoveryHost(paths.databasePath).assess(receipt);
        if (!assessment.provenance) throw new Error("fixture_worker_provenance_missing");
        return { attemptId, localRunId: receipt.localRunId, workerId: receipt.assignment.workerId, lastPhase: receipt.lastPhase, cleanup: receipt.cleanup,
          reportCount: receipt.reportCount, acknowledgedSequence: receipt.acknowledgedSequence, cancellationRequested: receipt.cancellationRequested,
          blocked: source.hasUnconfirmedRemoteExecution([receipt], () => null, () => assessment.reconciled), code: assessment.code,
          recoverable: assessment.recoverable, reconciled: assessment.reconciled, provenance: assessment.provenance, audit: assessment.audit,
          journal: receipt.recovery ?? null,
          anchorSha256: createHash("sha256").update(await readFile(`${await realpath(paths.databasePath)}.worker-recovery-key`)).digest("hex") };
      } finally { inspection.close(); }
    } finally { lock.release(); }
  }
  async stop(crash = false) {
    if (this.stopping) return this.stopping;
    this.stopping = this.stopCurrent(crash);
    try { await this.stopping; } finally { this.stopping = undefined; }
  }
  private async stopCurrent(crash: boolean) {
    const clients = await Promise.allSettled(this.clients.splice(0).map(client => client.close()));
    const handle = this.current;
    if (!handle) return;
    const exit = await drain(handle, crash ? "SIGKILL" : "SIGTERM");
    this.current = undefined;
    // Raw output is private; never include it in assertion failures or console diagnostics.
    await this.fixture.save(join(this.root, `controller-${this.generation}.json`), { exit, output: handle.output() });
    if (crash ? exit.signal !== "SIGKILL" : exit.code !== 0 || exit.signal !== null) throw new Error("fixture_unexpected_controller_exit_preserve_root");
    if (clients.some(result => result.status === "rejected")) throw new Error("fixture_mcp_close_failed_preserve_root");
  }
}

export class RemoteCliRecoveryFixture {
  broker!: RecoveryInstallation;
  worker!: RecoveryInstallation;
  sha = "";
  remotePort = 0;
  preserve = false;
  closing = false;
  private leases = new Map<number, Server>();
  get human() { return join(this.root, "human"); }
  get cache() { return join(this.root, "cache"); }
  get workspaces() { return join(this.root, "workspaces"); }
  constructor(readonly root: string) {}
  async save(path: string, value: unknown) { await writeFile(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" }); }
  async releasePorts(ports: number[]) {
    for (const port of ports) {
      const server = this.leases.get(port); if (!server) continue;
      await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())); this.leases.delete(port);
    }
  }
  private async port() {
    const server = createServer();
    await new Promise<void>((resolveListen, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolveListen); });
    const port = (server.address() as { port: number }).port; this.leases.set(port, server); return port;
  }
  static async create(register?: (fixture: RemoteCliRecoveryFixture) => void) {
    const parent = process.env.WTC_RECOVERY_PARENT;
    if (parent) {
      if (!isAbsolute(parent) || resolve(parent) !== parent || await realpath(parent) !== parent) throw new Error("fixture_private_canonical_parent_required");
      for (let path = parent; ; path = dirname(path)) {
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o022) && !(info.mode & 0o1000)
          || path === parent && (info.uid !== process.getuid?.() || (info.mode & 0o077))) throw new Error("fixture_private_canonical_parent_required");
        if (dirname(path) === path) break;
      }
    }
    const fixture = new RemoteCliRecoveryFixture(await mkdtemp(join(parent ?? tmpdir(), "wtc-full-cli-recovery-")));
    // Let teardown own partial setup too if Vitest times out during provisioning.
    register?.(fixture);
    try { await fixture.prepare(); return fixture; }
    catch (error) {
      fixture.preserve = true;
      await fixture.save(join(fixture.root, "setup-failure.json"), { error: error instanceof Error ? error.message : "unknown" });
      await fixture.close(); throw new Error("fixture_setup_failed_preserved");
    }
  }
  private async prepare() {
    const git = async (args: string[], cwd = this.root) => {
      const result = await recoveryCommand("git", args, cwd, { NODE_ENV: "production", PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: this.root, LANG: "C.UTF-8",
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
      if (result.code !== 0) throw new Error("fixture_git_failed"); return result.stdout.trim();
    };
    await mkdir(join(this.root, "seed"), { mode: 0o700 }); await mkdir(this.workspaces, { mode: 0o700 });
    await git(["init", "--bare", "--initial-branch=main", "remote.git"]);
    const seed = join(this.root, "seed");
    await git(["init", "-b", "main"], seed);
    await git(["config", "user.name", "Recovery Fixture"], seed); await git(["config", "user.email", "fixture@example.invalid"], seed);
    await writeFile(join(seed, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    // Every command and descendant has both a release gate and a finite natural deadline.
    // External marker paths are committed, so replays cannot hide a second execution.
    const check = `const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const root = ${JSON.stringify(this.root)};
const identity = pid => { const fields = fs.readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1).split(' '); return {pid,start:fields[19]}; };
const role = process.argv[2] === 'descendant' ? 'descendant' : 'launcher';
const sha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',timeout:5000}).trim();
const group = identity(Number(fs.readFileSync('/proc/self/stat','utf8').split(') ').at(-1).split(' ')[2]));
const record = (event, reason) => fs.appendFileSync(path.join(root,'events.jsonl'),JSON.stringify({role,event,reason,sha,boot:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),attemptId:path.basename(process.cwd()),process:identity(process.pid),parent:identity(process.ppid),group})+'\\n');
record('start');
let descendant;
if(role === 'launcher') descendant = spawn(process.execPath,[__filename,'descendant'],{stdio:'ignore'});
const started = Date.now();
const timer = setInterval(() => {
  const released = fs.existsSync(path.join(root,role+'.release'));
  const expired = Date.now()-started > 60000;
  if (released || expired) {
    if (!expired && descendant && descendant.exitCode === null && descendant.signalCode === null) return;
    clearInterval(timer); record('exit',expired?'deadline':'released'); process.exit(expired?2:0);
  }
},50);
`;
    await writeFile(join(seed, "check.cjs"), check);
    await git(["add", "."], seed); await git(["commit", "-m", "Bounded dependency-free CLI recovery fixture"], seed);
    this.sha = await git(["rev-parse", "HEAD"], seed);
    await git(["remote", "add", "origin", join(this.root, "remote.git")], seed); await git(["push", "-u", "origin", "main"], seed);
    await mkdir(this.cache, { mode: 0o700 });
    await git(["clone", join(this.root, "remote.git"), this.human]); await git(["clone", "--no-checkout", join(this.root, "remote.git"), this.cache]);
    await writeFile(join(this.human, "uncommitted.txt"), "preserve human work\n");
    this.broker = new RecoveryInstallation(join(this.root, "broker"), await this.port(), await this.port(), this);
    this.worker = new RecoveryInstallation(join(this.root, "worker"), await this.port(), await this.port(), this);
    this.remotePort = await this.port();
    const provisioned = await this.broker.provision(); await this.worker.provision(provisioned.workerPrincipalId);
    await writeFile(join(this.worker.root, "worker.token"), await readFile(join(this.broker.root, "worker.token")), { mode: 0o600, flag: "wx" });
    await this.save(join(this.broker.root, "runtime.json"), { version: 1, listener: { host: "127.0.0.1", port: this.remotePort, allowLoopbackHttpFixture: true } });
    await this.save(join(this.worker.root, "runtime.json"), { version: 1, worker: { workerId: "recovery-worker", origin: `http://127.0.0.1:${this.remotePort}`,
      tokenFile: join(this.worker.root, "worker.token"), workspaceRoot: this.workspaces, allowLoopbackHttpFixture: true,
      mappings: [{ projectId: "recovery-project", localProjectId: this.worker.projectId, sourceCachePath: this.cache, sourceRemote: "origin", presetIds: ["node:test"], preparationTimeoutMs: 15_000 }] } });
    await this.save(join(this.root, "source.json"), { fixtureOnly: true, cliEntry, cliSha256: createHash("sha256").update(await readFile(cliEntry)).digest("hex"),
      sourceFingerprint: (await readFile(join(recoveryRepository, "dist/build-source.sha256"), "utf8")).trim(),
      sourceHead: await git(["-C", recoveryRepository, "rev-parse", "HEAD"]), requestedSha: this.sha,
      boot: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() });
    await this.broker.start(); await this.worker.start();
  }
  async events(): Promise<CommandEvent[]> {
    let text: string;
    try { text = await readFile(join(this.root, "events.jsonl"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    return text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as CommandEvent);
  }
  async evidence(caseName: string, identities: Record<string, unknown>) {
    const source = JSON.parse(await readFile(join(this.root, "source.json"), "utf8"));
    console.info("full-cli-recovery-acceptance", JSON.stringify({ case: caseName, ...source, ...identities }));
  }
  async release() { for (const role of ["launcher", "descendant"]) await writeFile(join(this.root, `${role}.release`), "release", { mode: 0o600 }); }
  async waitNaturalExit() {
    await waitFor(async () => {
      const events = await this.events(), starts = events.filter(event => event.event === "start");
      if (!starts.length) return null;
      for (const event of starts) {
        if (!events.some(exit => exit.role === event.role && exit.event === "exit" && exit.process.start === event.process.start && exit.process.pid === event.process.pid)) return null;
        if (!await identityEnded(event.process) || !await identityEnded(event.parent) || !await identityEnded(event.group)) return null;
      }
      return true;
    }, 65_000, () => "fixture_finite_process_exit_unconfirmed_preserve_root");
  }
  async pathIdentity(path: string) {
    const metadata = await stat(path, { bigint: true }); return { path, device: String(metadata.dev), inode: String(metadata.ino), uid: Number(metadata.uid) };
  }
  async close() {
    this.closing = true;
    let failure: unknown;
    try {
      await this.release();
      // Release first, then drain the worker while it still owns its children.
      if ((await this.events()).length) await this.waitNaturalExit();
    } catch (error) { failure = error; this.preserve = true; }
    for (const installation of [this.worker, this.broker]) {
      try { await installation?.stop(); } catch (error) { failure ??= error; this.preserve = true; }
    }
    await this.releasePorts([...this.leases.keys()]);
    if (this.preserve) console.info(`Full CLI recovery fixture retained (private): ${this.root}`);
    else await rm(this.root, { recursive: true, force: true });
    if (failure) throw failure;
  }
}

export async function observeWorkerTicks() { await sleep(2_200); }
