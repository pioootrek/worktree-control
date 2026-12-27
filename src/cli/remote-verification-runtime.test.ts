// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerSetupProblem } from "../server/infrastructure/git";
import type { AuthenticationMode } from "../server/modules/authentication";
import { summarizeReceipt, type WorkerReceipt } from "../server/modules/remote-verification";
import { remoteVerificationConfigSchema } from "./remote-verification";
import { createRemoteVerificationRuntime } from "./remote-verification-runtime";
import { WORKER_LISTENER_EXPOSED } from "./worker-listener-exposure";

const exec = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function directory() { const root = mkdtempSync(join(tmpdir(), "wtc-remote-runtime-")); roots.push(root); return root; }
async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, async () => {
    const server = createServer();
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    return server;
  }));
  const ports = servers.map(server => (server.address() as AddressInfo).port);
  await Promise.all(servers.map(server => new Promise<void>(done => server.close(() => done()))));
  return ports;
}
const refused = (port: number) => new Promise<boolean>(done => {
  const socket = createConnection({ port, host: "127.0.0.1" });
  socket.once("connect", () => { socket.destroy(); done(false); });
  socket.once("error", () => done(true));
});

/** Composes the runtime with an exposed listener whose TLS files do not exist: ENOENT is the step after the exposure check. */
function compose(mode: AuthenticationMode, listener: object = {}) {
  const root = directory(), controller = vi.fn(), configurePathAdmission = vi.fn(), recover = vi.fn();
  const config = remoteVerificationConfigSchema.parse({ version: 1, listener: { host: "0.0.0.0", port: 18_000, keyFile: join(root, "missing.key"), certFile: join(root, "missing.crt"), ...listener } });
  const dependencies = { mode, logs: { controller }, jobs: { configurePathAdmission }, store: { markRemoteVerificationAttemptsUncertain: recover } } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1];
  let error: unknown;
  try { createRemoteVerificationRuntime(config, dependencies); } catch (cause) { error = cause; }
  return { error, events: controller.mock.calls, recovered: recover.mock.calls.length };
}

it("decides on the exposure by the active mode before it reads a key, and records only an acknowledged one, without the address", () => {
  expect(compose("open")).toMatchObject({ error: { code: WORKER_LISTENER_EXPOSED }, events: [], recovered: 0 });
  expect(compose("open", { acknowledgeOpenModeExposure: true })).toMatchObject({ error: { code: "ENOENT" }, events: [["remote_verification.open_mode_exposure_acknowledged"]] });
  expect(compose("open", { host: "127.0.0.1", acknowledgeOpenModeExposure: true })).toMatchObject({ error: { code: "ENOENT" }, events: [] });
  for (const mode of ["token", "better-auth"] as const) for (const acknowledgeOpenModeExposure of [false, true]) {
    expect(compose(mode, { acknowledgeOpenModeExposure }), mode).toMatchObject({ error: { code: "ENOENT" }, events: [] });
  }
});

it("settles the attempts a stopped controller left open at every start, with or without a configuration", () => {
  const recover = vi.fn();
  expect(createRemoteVerificationRuntime(null, { mode: "token", store: { markRemoteVerificationAttemptsUncertain: recover } } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1])).toBeNull();
  expect(recover).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
  expect(compose("token").recovered).toBe(1);
});

it("reads the worker credential again for every request and refuses to start with an unusable file", async () => {
  const root = directory(), tokenFile = join(root, "credential"), authorizations: Array<string | null> = [];
  const controller = vi.fn();
  const compose = (extra: object) => createRemoteVerificationRuntime(remoteVerificationConfigSchema.parse({ version: 1, worker: {
    workerId: "worker", origin: "http://127.0.0.1:9", allowLoopbackHttpFixture: true, workspaceRoot: root, ...extra,
    mappings: [{ projectId: "project", localProjectId: "local", sourceCachePath: root, sourceRemote: "origin", presetIds: ["node:test"] }],
  } }), { mode: "token", logs: { controller }, jobs: { configurePathAdmission() {}, blockAdmission() {} }, store: { remoteConnection: { receipts: () => [] }, markRemoteVerificationAttemptsUncertain() {} }, recovery: {}, inspect: () => [] } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1])!;
  const problem = (correction: object | null) => ["remote_verification.worker_setup_problem", { code: "worker_token_unsafe", projectId: null, path: tokenFile, correction }];
  expect(() => compose({ tokenFile })).toThrow("[worker_token_unsafe]");
  writeFileSync(tokenFile, "first-credential-value\n", { mode: 0o600 }); chmodSync(tokenFile, 0o640);
  expect(() => compose({ tokenFile })).toThrow(`chmod 600 ${tokenFile}`);
  expect(controller.mock.calls.splice(0)).toEqual([problem(null), problem({ command: `chmod 600 ${tokenFile}` })]);
  chmodSync(tokenFile, 0o600);
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    authorizations.push(new Headers(init.headers).get("authorization"));
    return new Response(JSON.stringify({ version: 2, assignments: [], cancellations: [] }));
  });
  vi.useFakeTimers();
  const running = [compose({ tokenFile }), compose({})];
  try {
    await running[0]!.start();
    await vi.advanceTimersByTimeAsync(1000);
    writeFileSync(tokenFile, "second-credential-value\n");
    await vi.advanceTimersByTimeAsync(1000);
    // A file that became unusable stops the exchange, not the process.
    writeFileSync(tokenFile, "short");
    await vi.advanceTimersByTimeAsync(3000);
    await running[0]!.close();
    await running[1]!.start();
    await vi.advanceTimersByTimeAsync(1000);
  } finally { for (const runtime of running) await runtime.close(); vi.useRealTimers(); vi.unstubAllGlobals(); }
  expect(authorizations).toEqual(["Bearer first-credential-value", "Bearer second-credential-value", null]);
  expect(controller.mock.calls).toEqual([["remote_verification.worker_credential_unusable", {}]]);
});

it("writes one controller log line per changed state of the worker's exchange, without the token, the origin or an answer's text", async () => {
  const root = directory(), tokenFile = join(root, "credential"), token = "a-wrong-credential-value", controller = vi.fn(), report = vi.fn();
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const runtime = createRemoteVerificationRuntime(remoteVerificationConfigSchema.parse({ version: 1, worker: {
    workerId: "worker", origin: "http://127.0.0.1:9", allowLoopbackHttpFixture: true, workspaceRoot: root, tokenFile,
    mappings: [{ projectId: "project", localProjectId: "local", sourceCachePath: root, sourceRemote: "origin", presetIds: ["node:test"] }],
  } }), { mode: "token", logs: { controller }, jobs: { configurePathAdmission() {}, blockAdmission() {} }, store: { remoteConnection: { receipts: () => [] }, markRemoteVerificationAttemptsUncertain() {} }, recovery: {}, report, inspect: () => [] } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1])!;
  const refusal = (status: number, category: string, reason: string) => () => new Response(JSON.stringify({ error: { category, status, reason, retry: "none", effect: null } }), { status });
  let answer: (url: string) => Response = refusal(401, "unauthenticated", "invalid_credential");
  const request = vi.fn(async (url: string) => answer(url));
  vi.stubGlobal("fetch", request);
  vi.stubEnv("LC_ALL", "C");
  vi.useFakeTimers();
  try {
    await runtime.start();
    await vi.advanceTimersByTimeAsync(3000);
    answer = refusal(403, "forbidden", "worker_unregistered"); await vi.advanceTimersByTimeAsync(3000);
    answer = () => new Response(`<p>${token}</p>`, { status: 502 }); await vi.advanceTimersByTimeAsync(3000);
    answer = url => { throw new TypeError(`fetch failed ${url} ${token}`); }; await vi.advanceTimersByTimeAsync(3000);
    answer = () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(token), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }) }); }; await vi.advanceTimersByTimeAsync(3000);
    answer = () => new Response(JSON.stringify({ version: 2, assignments: [], cancellations: [] })); await vi.advanceTimersByTimeAsync(3000);
    // The store of this fixture takes no receipt.
    const assignment = { requestId: "request", attemptId: "attempt", projectId: "project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) };
    answer = () => new Response(JSON.stringify({ version: 2, assignments: [assignment], cancellations: [] })); await vi.advanceTimersByTimeAsync(3000);
  } finally { await runtime.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  expect(request).toHaveBeenCalledTimes(21);
  expect(controller.mock.calls).toEqual([
    ["remote_verification.worker_exchange_refused", { status: 401, category: "unauthenticated", reason: "invalid_credential" }],
    ["remote_verification.worker_exchange_refused", { status: 403, category: "forbidden", reason: "worker_unregistered" }],
    ["remote_verification.worker_exchange_refused", { status: 502, category: null, reason: "unrecognized_answer" }],
    ["remote_verification.worker_exchange_unreachable", {}],
    ["remote_verification.worker_exchange_unreachable", { reason: "certificate_not_trusted" }],
    ["remote_verification.worker_exchange_restored", {}],
    ["remote_verification.worker_assignment_not_accepted", { attemptId: "attempt", reason: "receipt_not_stored" }],
  ]);
  for (const text of [token, "127.0.0.1", root]) expect(JSON.stringify(controller.mock.calls)).not.toContain(text);
  // The terminal gets one sentence per change as well, with the broker's address and what to correct.
  const told = report.mock.calls.map(([text]) => String(text));
  expect(told).toEqual(["invalid_credential", "worker_unregistered", "unrecognized_answer", "cannot reach", "NODE_EXTRA_CA_CERTS", "is connected"].map(text => expect.stringContaining(text)));
  for (const text of told) { expect(text).toContain("http://127.0.0.1:9"); expect(text).not.toContain(token); }
});

describe("a worker whose machine is not ready", () => {
  const unsafe: WorkerSetupProblem = { code: "worker_clone_unsafe", projectId: "one", path: "/srv/clone", correction: { command: "chmod go-w /srv/clone" } };
  const start = (problems: WorkerSetupProblem[], withListener = false) => {
    const controller = vi.fn(), report = vi.fn(), root = directory();
    const mapping = (projectId: string) => ({ projectId, localProjectId: "local", sourceCachePath: root, sourceRemote: "origin", presetIds: ["node:test"] });
    const config = remoteVerificationConfigSchema.parse({ version: 1, ...(withListener ? { listener: { host: "127.0.0.1", port: 18_000, allowLoopbackHttpFixture: true } } : {}),
      worker: { workerId: "builder", origin: "http://127.0.0.1:9", allowLoopbackHttpFixture: true, workspaceRoot: `${root}/w/`, mappings: [mapping("one"), mapping("two")] } });
    let error: Error | null = null;
    try {
      createRemoteVerificationRuntime(config, { mode: "token", logs: { controller }, jobs: { configurePathAdmission() {}, blockAdmission() {} }, store: { remoteConnection: { receipts: () => [] }, markRemoteVerificationAttemptsUncertain() {} },
        recovery: {}, report, inspect: () => problems } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1]);
    } catch (cause) { error = cause as Error; }
    return { error, controller, report, workspace: config.worker!.workspaceRoot, root };
  };

  it("starts for the projects that work, and names the others on the terminal and in its own log", () => {
    const f = start([unsafe]);
    expect(f.error).toBeNull();
    expect(f.controller.mock.calls).toEqual([["remote_verification.worker_setup_problem", unsafe]]);
    expect(f.report).toHaveBeenCalledOnce();
    for (const text of ["builder", "[worker_clone_unsafe]", "one", "/srv/clone", "chmod go-w /srv/clone"]) expect(f.report.mock.calls[0]![0]).toContain(text);
    expect(f.report.mock.calls[0]![0]).not.toContain("replace");
    const missing = start([{ ...unsafe, code: "worker_clone_missing", correction: { command: "git clone REPOSITORY_ADDRESS /srv/clone" } }]);
    expect(missing.report.mock.calls[0]![0]).toMatch(/(replace|wstaw).*REPOSITORY_ADDRESS/);
    // The recovery records compare this path by its text.
    expect(f.workspace).toBe(join(f.root, "w"));
  });

  it("does not start when no project could be tested, unless it is the broker of others too", () => {
    const every = [unsafe, { ...unsafe, projectId: "two" }], shared: WorkerSetupProblem = { code: "worker_workspace_unsafe", projectId: null, path: "/srv/\u001b[2Jw", correction: null };
    for (const problems of [every, [shared]]) {
      const f = start(problems);
      expect(f.error?.message).toContain(`[${problems[0]!.code}]`);
      expect(f.error?.message).not.toContain("\u001b");
      expect(f.controller).toHaveBeenCalledTimes(problems.length);
      expect(start(problems, true)).toMatchObject({ error: null });
    }
    expect(start([]).report).not.toHaveBeenCalled();
  });

  it("still sends the results it has saved, and asks for no test", async () => {
    const root = directory(), report = vi.fn(), controller = vi.fn(), bodies: Array<{ report?: { sequence: number } }> = [];
    const assignment = { requestId: "request", attemptId: "attempt", projectId: "one", workerId: "builder", presetId: "node:test", commitSha: "a".repeat(40) };
    const evidence = { attemptId: "attempt", localRunId: "run", logs: [] };
    let saved: WorkerReceipt = { assignment, localRunId: "run", mayHaveStarted: false, cancellationRequested: false, acknowledgedSequence: 1,
      reports: [{ ...evidence, sequence: 1, phase: "preparing" }, { ...evidence, sequence: 2, phase: "failed", failureKind: "setup", errorCode: "preparation_failed" }] };
    const compose = (workerId: string) => createRemoteVerificationRuntime(remoteVerificationConfigSchema.parse({ version: 1, worker: {
      workerId, origin: "http://127.0.0.1:9", allowLoopbackHttpFixture: true, workspaceRoot: root,
      mappings: [{ projectId: "one", localProjectId: "local", sourceCachePath: root, sourceRemote: "origin", presetIds: ["node:test"] }],
    } }), { mode: "token", logs: { controller }, jobs: { configurePathAdmission() {}, blockAdmission() {} }, recovery: { isReconciled: () => false }, report, inspect: () => [unsafe],
      store: { markRemoteVerificationAttemptsUncertain() {}, remoteConnection: { receipts: () => [summarizeReceipt(saved)], receipt: () => structuredClone(saved), saveReceipt: (next: WorkerReceipt) => { saved = structuredClone(next); } } },
    } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1])!;
    vi.stubEnv("LC_ALL", "C");
    // Another worker's results are not this one's to send.
    expect(() => compose("another")).toThrow("[worker_clone_unsafe]");
    let reachable = false;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (!reachable) throw new TypeError("fetch failed");
      const body = JSON.parse(String(init.body)) as { report?: { sequence: number } };
      bodies.push(body);
      return new Response(JSON.stringify(body.report ? { version: 2, acceptedSequence: body.report.sequence } : { version: 2, assignments: [assignment], cancellations: [] }));
    });
    vi.useFakeTimers();
    const runtime = compose("builder");
    try {
      await runtime.start();
      await vi.advanceTimersByTimeAsync(3000);
      reachable = true;
      await vi.advanceTimersByTimeAsync(5000);
    } finally { await runtime.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
    expect(bodies.map(body => body.report?.sequence)).toEqual([2]);
    expect(saved.acknowledgedSequence).toBe(2);
    expect(report.mock.calls.map(([text]) => String(text))).toEqual(["only sends the results", "cannot reach", "is connected"].map(text => expect.stringContaining(text)));
    expect(() => compose("builder")).toThrow("[worker_clone_unsafe]");
  });
});

it("refuses a start in open mode with an exposed worker listener and leaves no listener", async () => {
  const root = directory(), directories = ["--data-dir", join(root, "data"), "--state-dir", join(root, "state")];
  const [port, mcpPort, workerPort] = await freePorts(3), web = join(root, "web"), config = join(root, "remote.json");
  mkdirSync(join(root, "home")); mkdirSync(web);
  writeFileSync(config, JSON.stringify({ version: 1, listener: { host: "0.0.0.0", port: workerPort, keyFile: join(root, "worker.key"), certFile: join(root, "worker.crt") } }));
  const cli = (args: string[]) => exec(process.execPath, ["--import", "tsx", join(repositoryRoot, "src/cli/index.ts"), ...args, ...directories], {
    cwd: repositoryRoot, env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: join(root, "home") }, encoding: "utf8", timeout: 30_000,
  }).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { code?: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
  expect(await cli(["auth", "mode", "set", "open"])).toMatchObject({ code: 0 });
  const result = await cli(["start", "--host", "127.0.0.1", "--port", String(port), "--mcp-port", String(mcpPort), "--no-open", "--web-root", web, "--remote-verification-config", config]);
  expect(result.code, result.stderr).toBe(1);
  expect(result.stderr).toContain(WORKER_LISTENER_EXPOSED);
  expect(result.stderr).toContain("listener.acknowledgeOpenModeExposure");
  expect(`${result.stdout}${result.stderr}`).not.toContain(root);
  expect(await Promise.all([port!, mcpPort!, workerPort!].map(refused))).toEqual([true, true, true]);
}, 60_000);
