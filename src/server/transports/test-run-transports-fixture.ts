import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import type { PublicOperationError } from "@/shared/contracts/operations";
import type { TestRunInput, TestRunOperationId } from "@/shared/contracts/test-run-operations";
import type { TestRunResult } from "@/shared/contracts/test-run-results";
import type { TestRunOperationPorts } from "../modules/operations";
import { resolveRun } from "../modules/verification";
import { ControlService } from "../control-service";
import { SystemGitWorktreeReader } from "../git-worktrees";
import { nullLogWriter } from "../log-writer";
import { ProcessManager } from "../process-manager";
import { projectRegistrationFixture } from "../project-registration-fixture";
import type { SqliteStateStore } from "../sqlite-store";
import { PresetArgumentsError, type ProjectTestCommandResolver, type TestCommand } from "../test-command";
import { TestJobManager } from "../test-job-manager";
import { createOperationsHttp, type OperationsHttpRuntime } from "./operations-http";
import { createOperationsMcp, MCP_SESSION_HEADER } from "./operations-mcp";

/**
 * Test support (D3-7): the fourteen test-run operations on real loopback
 * listeners, `/api/operations/<id>` and `/mcp/operations`, through the real
 * composition over one real SQLite store, Git repository, process group owner
 * and finite-job manager, wired as controller start wires them
 * (`src/cli/index.ts`). Everything lives under the store fixture's own
 * temporary directory.
 *
 * Only test files may import the composition, so each suite passes
 * `buildOperationsRuntime` and `testRunPorts` in; the store fixture
 * (`knowledgeFixture`) is structural for the same reason. This file grants
 * nothing: a suite writes its agents' roles itself.
 */
export interface TestRunStoreFixture {
  readonly root: string;
  readonly store: SqliteStateStore;
  readonly logs: { controller(event: string, details?: unknown): void };
  admitted<T>(work: () => T): Promise<T>;
  runtimeOptions(): { projectReads: object };
}

type Commands = Pick<ProjectTestCommandResolver, "discover" | "resolve">;
type Close = () => unknown | Promise<unknown>;
export interface TestRunTransportOptions {
  /** `buildOperationsRuntime`, passed in by the test file. */
  build: (options: never) => unknown;
  /** `testRunPorts`, passed in by the test file. */
  ports: (store: SqliteStateStore, options: never) => TestRunOperationPorts;
  /** Registers a cleanup; the suite runs them in reverse order before it closes the store. */
  defer: (close: Close) => void;
  /** The repository's files; a README otherwise. */
  files?: Readonly<Record<string, string>>;
  /** Defaults to the scripted presets below; pass the real resolver to discover the repository's own. */
  commands?: Commands;
}

/** In every scripted run's output, which no operation but `test_run.logs` may release. */
export const OUTPUT_SENTINEL = "output-sentinel-7f1c";
/** In every scripted run's argv, which no operation but a granted inspection may release. */
export const COMMAND_SENTINEL = "command-sentinel-7f1c";
export const QUICK = "node:test";
export const HELD = "node:test:held";
export const FAILING = "node:test:failing";

export interface Refused { readonly ok: false; readonly operation: string; readonly status: number; readonly text: string; readonly error: PublicOperationError }
export interface Answered<T> { readonly ok: true; readonly status: number; readonly text: string; readonly value: T }
export type Outcome<T> = Answered<T> | Refused;
export interface Pending<T> {
  readonly outcome: Promise<Outcome<T>>;
  /** The caller leaves: its connection is destroyed. */
  disconnect(): void;
  /** MCP `notifications/cancelled` for this request; HTTP has no such message. */
  cancel(): Promise<void>;
}
/** One credential on one transport, bound to a coordination session unless opened without one. */
export interface Caller {
  readonly transport: "api" | "mcp";
  readonly credential: string;
  /** Sends one operation; `key` travels as that transport carries it. */
  send<N extends TestRunOperationId>(operation: N, input: unknown, key?: string): Pending<TestRunResult<N>>;
  call<N extends TestRunOperationId>(operation: N, input: unknown, key?: string): Promise<Outcome<TestRunResult<N>>>;
  /** Any other operation of the catalogue, such as `claim.acquire`. */
  invoke(operation: string, input: unknown, key?: string): Promise<Outcome<Record<string, unknown>>>;
  /** Closes the coordination session. */
  close(): Promise<void>;
}
export interface RawReply { readonly status: number; readonly headers: IncomingMessage["headers"]; readonly text: string; readonly body: unknown }

/** The value of a successful answer; a refusal fails the test with its body. */
export function released<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(`refused: ${outcome.text}`);
  return outcome.value;
}

export async function eventually<T>(read: () => Promise<T | null | undefined | false> | T | null | undefined | false, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export async function testRunTransports(f: TestRunStoreFixture, options: TestRunTransportOptions) {
  const { defer } = options;
  const { store } = f;
  const repository = join(f.root, "repository");
  for (const [name, content] of Object.entries(options.files ?? { README: "fixture\n" })) {
    mkdirSync(dirname(join(repository, name)), { recursive: true });
    writeFileSync(join(repository, name), content);
  }
  const gitCommand = (...args: string[]) => execFileSync("git", ["-C", repository, ...args], { stdio: "pipe" });
  gitCommand("init", "--quiet");
  gitCommand("add", ".");
  gitCommand("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture");

  /** One line per started process: a refused or replayed enqueue adds none. */
  const spawnLog = join(f.root, "spawned");
  const gate = join(f.root, "gate");
  const spawned = () => existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").trimEnd().split("\n") : [];
  const begin = `const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(spawnLog)},JSON.stringify(process.argv.slice(1))+"\\n");console.log(${JSON.stringify(OUTPUT_SENTINEL)});`;
  const scripts: Record<string, string> = {
    [QUICK]: begin,
    [HELD]: `${begin}setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)}))process.exit(0)},20);`,
    [FAILING]: `${begin}process.exit(3);`,
  };
  const presets = Object.keys(scripts).map(id => ({ id, name: id.slice("node:".length), adapter: "node" as const, timeoutMs: 60_000 }));
  /**
   * The controller resolves a run's command again before it starts it and refuses a changed argv. It recovers the
   * caller's arguments from a package manager's `run <preset>` command only; these scripts run Node directly, so the
   * resolver repeats the preset's last arguments when it is asked without any.
   */
  const lastArguments = new Map<string, readonly string[]>();
  const scripted: Commands = {
    discover: () => presets,
    resolve(worktreePath, presetId, args = []): TestCommand {
      const preset = presets.find(each => each.id === presetId);
      if (!preset) throw new Error(`unknown preset in ${worktreePath}`);
      if (args.includes("--refused")) throw new PresetArgumentsError("unknown_flag");
      if (args.length) lastArguments.set(presetId, [...args]);
      const effective = args.length ? args : lastArguments.get(presetId) ?? [];
      return { preset, executable: process.execPath, args: ["-e", scripts[presetId]!, "--", COMMAND_SENTINEL, ...effective], cwd: worktreePath };
    },
  };
  const commands = options.commands ?? scripted;

  const processes = new ProcessManager(); defer(() => processes.stopAll());
  const git = new SystemGitWorktreeReader();
  const jobs = await f.admitted(() => new TestJobManager(store, nullLogWriter)); defer(() => jobs.shutdown());
  const service = await f.admitted(() => new ControlService(store, git, processes, undefined, undefined, undefined, undefined,
    commands as ProjectTestCommandResolver, jobs));
  defer(() => service.statusWaitPool().close());
  const registrations = projectRegistrationFixture({ build: options.build, store, service, git });
  const registrationId = await registrations.register("Verification", { repositoryPath: repository, port: 3210, launchPreset: "none" });
  const projectId = await f.admitted(() => store.projectDirectoryReader().registration(registrationId as never)?.projectId);
  if (!projectId) throw new Error("the registration has no project");

  const composed = f.runtimeOptions();
  const runtime = options.build({
    ...composed, projectReads: { ...composed.projectReads, waitPool: service.statusWaitPool() },
    testRuns: options.ports(store, { jobs, git, service, logs: f.logs, commands } as never),
    runtimeLifecycle: { service, git, processes, changed: () => undefined },
  } as never) as OperationsHttpRuntime;
  if (!runtime.supported) throw new Error("the stored mode has no operations runtime");

  const listen = async (adapter: { handle(request: IncomingMessage, response: ServerResponse): Promise<void>; stop(): void; drain(): Promise<void> }) => {
    const pending = new Set<Promise<void>>();
    const server = createServer((request, response) => {
      const work = adapter.handle(request, response);
      pending.add(work);
      const forget = () => { pending.delete(work); }; work.then(forget, forget);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    defer(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    defer(async () => { adapter.stop(); await adapter.drain(); await Promise.allSettled([...pending]); });
    return { port: (server.address() as AddressInfo).port, idle: () => Promise.allSettled([...pending]) };
  };
  const listeners = {
    api: await listen(createOperationsHttp({ runtime, listener: "api" })),
    mcp: await listen(createOperationsMcp({ runtime })),
  };

  const raw = (listener: "api" | "mcp", path: string, body: string | undefined, headers: OutgoingHttpHeaders, method = "POST") => {
    let request!: ClientRequest;
    const reply = new Promise<RawReply>((resolve, reject) => {
      request = httpRequest({ host: "127.0.0.1", port: listeners[listener].port, path, method, headers, agent: false }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try { resolve({ status: response.statusCode!, headers: response.headers, text, body: text ? JSON.parse(text) : null }); } catch (error) { reject(error); }
        });
      });
      request.on("error", reject);
      request.end(body);
    });
    void reply.catch(() => undefined);
    return { request, reply };
  };

  let ids = 0;
  /** One JSON-RPC request on the MCP listener. */
  const message = (credential: string, body: object, handle: string | undefined) => raw("mcp", "/mcp/operations", JSON.stringify({ jsonrpc: "2.0", ...body }), {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${credential}`,
    ...(handle === undefined ? {} : { "Mcp-Session-Id": handle }),
  });
  const rpc = (credential: string, method: string, params: object, handle?: string) => {
    const id = ++ids;
    const cancel = async () => {
      const reply = await message(credential, { method: "notifications/cancelled", params: { requestId: id, reason: "test" } }, handle).reply;
      if (reply.status !== 202) throw new Error(`cancellation refused: ${reply.text}`);
    };
    return { ...message(credential, { id, method, params }, handle), cancel };
  };
  /** One operation route on the API listener. */
  const post = (credential: string, operation: string, body: string, headers: OutgoingHttpHeaders = {}) =>
    raw("api", `/api/operations/${operation}`, body, { "Content-Type": "application/json", Authorization: `Bearer ${credential}`, ...headers });

  const fromHttp = (operation: string, reply: RawReply): Outcome<never> => {
    const body = reply.body as { error?: PublicOperationError };
    return reply.status === 200 ? { ok: true, status: 200, text: reply.text, value: body as never }
      : { ok: false, operation, status: reply.status, text: reply.text, error: body.error! };
  };
  /** A refused read is an `isError` result; a refused mutation or wait is a JSON-RPC error with the same fields. */
  const fromMcp = (operation: string, reply: RawReply): Outcome<never> => {
    const body = reply.body as { error?: { data?: PublicOperationError }; result?: { structuredContent?: never; isError?: boolean } };
    const refused = body.result?.structuredContent as { error?: PublicOperationError } | undefined;
    if (body.result && !body.result.isError) return { ok: true, status: reply.status, text: reply.text, value: body.result.structuredContent as never };
    return { ok: false, operation, status: reply.status, text: reply.text, error: (body.error?.data ?? refused?.error) as PublicOperationError };
  };
  const caller = (transport: "api" | "mcp", credential: string,
    transmit: (operation: string, input: unknown, key?: string) => { request: ClientRequest; reply: Promise<RawReply>; cancel?: () => Promise<void> }, close: () => Promise<void>): Caller => {
    const send = (operation: string, input: unknown, key?: string): Pending<never> => {
      const { request, reply, cancel } = transmit(operation, input, key);
      const outcome = reply.then(answered => (transport === "api" ? fromHttp : fromMcp)(operation, answered));
      void outcome.catch(() => undefined);
      return { outcome, disconnect: () => { request.destroy(); }, cancel: cancel ?? (() => Promise.reject(new Error("HTTP has no cancellation message"))) };
    };
    return { transport, credential, send, call: (operation, input, key) => send(operation, input, key).outcome,
      invoke: (operation, input, key) => send(operation, input, key).outcome, close };
  };
  const api = (credential: string, secret?: string): Caller => {
    const headers = secret === undefined ? {} : { "Coordination-Session": secret };
    return caller("api", credential, (operation, input, key) => post(credential, operation, JSON.stringify(input),
      { ...headers, ...(key === undefined ? {} : { "Idempotency-Key": key }) }), async () => {
      const reply = await post(credential, "coordination.close", "{}", headers).reply;
      if (reply.status !== 200) throw new Error(`close refused: ${reply.text}`);
    });
  };
  const mcp = (credential: string, handle?: string): Caller => caller("mcp", credential,
    (operation, input, key) => rpc(credential, "tools/call", { name: operation.replace(".", "_"),
      arguments: { ...(input as object), ...(key === undefined ? {} : { idempotencyKey: key }) } }, handle), async () => {
      const reply = await raw("mcp", "/mcp/operations", undefined, { Authorization: `Bearer ${credential}`, "Mcp-Session-Id": handle }, "DELETE").reply;
      if (reply.status !== 200) throw new Error(`close refused: ${reply.text}`);
    });
  /** A caller bound to a fresh coordination session. */
  const open = async (transport: "api" | "mcp", credential: string): Promise<Caller> => {
    if (transport === "api") {
      const reply = await post(credential, "coordination.open", "{}").reply;
      if (reply.status !== 200) throw new Error(`open refused: ${reply.text}`);
      return api(credential, (reply.body as { secret: string }).secret);
    }
    const reply = await rpc(credential, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-runs", version: "1" } }).reply;
    const handle = reply.headers[MCP_SESSION_HEADER];
    if (typeof handle !== "string") throw new Error(`initialize refused: ${reply.text}`);
    return mcp(credential, handle);
  };
  /** A caller without a coordination session. */
  const unbound = (transport: "api" | "mcp", credential: string): Caller => transport === "api" ? api(credential) : mcp(credential);

  const input = (presetId: string = QUICK, more: Partial<TestRunInput<"test_run.enqueue">> = {}) => ({ registrationId, worktreePath: repository, presetId, ...more });
  const stored = (runId: string) => f.admitted(() => store.getTestRun(runId));
  /** The stored run once its owner finished with it: record final and nothing of it pending, so a read no longer changes. */
  const finished = (runId: string) => eventually(() => f.admitted(() => {
    const run = store.getTestRun(runId);
    return run?.telemetry?.finalizedAt && resolveRun(jobs.administrativeEvidence(runId)).state !== "pending" ? run : null;
  }), `run ${runId} to finish`);
  const running = (runId: string) => eventually(async () => (await stored(runId))?.phase === "running" && spawned().length > 0, `run ${runId} to start`);
  const runs = () => f.admitted(() => store.listTestRuns());

  return {
    repository, registrationId, projectId, service, jobs, processes, registrations, runtime,
    open, unbound, post, rpc, input, stored, finished, running, runs, spawned,
    /** Lets every held run exit with 0. */
    releaseHeld: () => { writeFileSync(gate, ""); },
    /** Every request handler so far has settled. */
    idle: async () => { await listeners.api.idle(); await listeners.mcp.idle(); },
  };
}
export type TestRunTransports = Awaited<ReturnType<typeof testRunTransports>>;
