// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { AuthenticationMode } from "../server/modules/authentication";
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

it("marks attempts a stopped controller left open as uncertain at every start, with or without a configuration", () => {
  const recover = vi.fn();
  expect(createRemoteVerificationRuntime(null, { mode: "token", store: { markRemoteVerificationAttemptsUncertain: recover } } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1])).toBeNull();
  expect(recover).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
  expect(compose("token").recovered).toBe(1);
});

it("reads the worker credential again for every request and refuses to start with an unusable file", async () => {
  const root = directory(), tokenFile = join(root, "credential"), authorizations: Array<string | null> = [];
  const compose = (extra: object) => createRemoteVerificationRuntime(remoteVerificationConfigSchema.parse({ version: 1, worker: {
    workerId: "worker", origin: "http://127.0.0.1:9", allowLoopbackHttpFixture: true, workspaceRoot: root, ...extra,
    mappings: [{ projectId: "project", localProjectId: "local", sourceCachePath: root, sourceRemote: "origin", presetIds: ["node:test"] }],
  } }), { mode: "token", logs: { controller() {} }, jobs: { configurePathAdmission() {}, blockAdmission() {} }, store: { remoteConnection: { receipts: () => [] }, markRemoteVerificationAttemptsUncertain() {} }, recovery: {} } as unknown as Parameters<typeof createRemoteVerificationRuntime>[1])!;
  expect(() => compose({ tokenFile })).toThrow("Worker token file could not be opened as a regular file.");
  writeFileSync(tokenFile, "first-credential-value\n", { mode: 0o600 });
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
    await vi.advanceTimersByTimeAsync(1000);
    await running[0]!.close();
    await running[1]!.start();
    await vi.advanceTimersByTimeAsync(1000);
  } finally { for (const runtime of running) await runtime.close(); vi.useRealTimers(); vi.unstubAllGlobals(); }
  expect(authorizations).toEqual(["Bearer first-credential-value", "Bearer second-credential-value", null]);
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
