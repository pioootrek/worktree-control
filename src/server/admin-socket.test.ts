import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalAgent, request, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AdminRequestError, listenAdminSocket, requestAdminSocket } from "./admin-socket";
import { claimOperationIds } from "../shared/contracts/claims";
import { runtimeOperationIds } from "../shared/contracts/runtime-operations";
import { testRunMutationIds, testRunOperationIds } from "../shared/contracts/test-run-operations";
import type { OperationsHttpRuntime } from "./transports/operations-http";
import { parseProviderAdminCommand } from "./modules/authentication";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function directory(): string {
  const root = mkdtempSync(join(tmpdir(), "ws-admin-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("admin socket", () => {
  it("routes the claim, runtime and test-run commands to the unix operations listener, never the legacy handler", async () => {
    const path = join(directory(), "state", "admin.sock");
    const legacy = vi.fn();
    const ids = [...claimOperationIds, ...runtimeOperationIds, ...testRunOperationIds];
    // The kinds the registry gives them; only the wait is a stream and only the lookup a query.
    const kind = (id: string) => id === "test_run.wait" ? "stream" : id === "test_run.lookup_intent" ? "query"
      : id.startsWith("claim.") || (id.startsWith("runtime.") && id !== "runtime.metrics") || testRunMutationIds.some(write => write === id) ? "mutation" : "read";
    const release = (operation: { id: string }, _context: unknown, _input: unknown, options: { commit(value: object): void }) => {
      options.commit({ operation: operation.id });
      return { status: "committed" };
    };
    const runtime = {
      supported: true, eligible: () => true, runtime: { now: Date.now },
      mint: async (listener: string) => ({ ok: listener === "unix", context: {} }),
      registry: { idsOn: () => ids, get: (id: string) => ({ id, kind: kind(id) }) },
      runner: { readRelease: vi.fn(release), queryRelease: vi.fn(release), mutationRelease: vi.fn(release), waitRelease: vi.fn(release) },
    };
    const admin = await listenAdminSocket(path, legacy, runtime as unknown as OperationsHttpRuntime);
    cleanups.push(() => admin.close());
    for (const id of ids) {
      const result = await requestAdminSocket(path, {}, 5_000, 1024, {
        path: `/api/operations/${id}`, decode: (status, body) => ({ status, body }),
      });
      expect(result, id).toEqual({ status: 200, body: { operation: id } });
    }
    const released = (method: ReturnType<typeof vi.fn>) => method.mock.calls.map(([operation]) => (operation as { id: string }).id);
    expect(released(runtime.runner.waitRelease)).toEqual(["test_run.wait"]);
    expect(released(runtime.runner.queryRelease)).toEqual(["test_run.lookup_intent"]);
    expect(released(runtime.runner.mutationRelease)).toEqual(ids.filter(id => kind(id) === "mutation"));
    expect(released(runtime.runner.readRelease)).toEqual(ids.filter(id => kind(id) === "read"));
    expect(legacy).not.toHaveBeenCalled();
  });

  it("refuses duplicate protected provider JSON keys before application dispatch", async () => {
    const root = directory(), path = join(root, "state", "admin.sock");
    let dispatched = false;
    const admin = await listenAdminSocket(path, () => { dispatched = true; return {}; });
    cleanups.push(() => admin.close());
    const reply = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const call = request({ socketPath: path, path: "/auth", method: "POST" }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      call.on("error", reject);
      call.end('{"command":"auth-provider","action":"status","principalId":"owner","principalId":"agent"}');
    });
    expect(reply).toMatchObject({ status: 400, body: { code: "invalid_input" } });
    expect(dispatched).toBe(false);
  });
  it("refuses the retired provider access bodies (D3-1b) as invalid input at the shared parser, before any effect", async () => {
    const root = directory(), path = join(root, "state", "admin.sock");
    const effects: unknown[] = [];
    // The controller's provider handler parses with the same shared parser before admission or any write.
    const admin = await listenAdminSocket(path, (body) => { const command = parseProviderAdminCommand(body); effects.push(command.action); return { ok: true }; });
    cleanups.push(() => admin.close());
    const knowledge = { kind: "knowledge-project", id: "k" }, runtime = { kind: "runtime-project", id: "r" };
    for (const body of [
      { action: "knowledge-access-list", input: { principalId: "p", limit: 20 } },
      { action: "knowledge-access-set", input: { principalId: "p", scope: knowledge, role: "reader", permissions: ["knowledge:read"], expectedRevision: 0 } },
      { action: "knowledge-access-revoke", input: { principalId: "p", scope: knowledge, expectedRevision: 1 } },
      { action: "runtime-access-list", input: { principalId: "p", limit: 20 } },
      { action: "runtime-access-set", input: { principalId: "p", scope: runtime, role: "reader", permissions: ["projects:read"], expectedRevision: 0 } },
      { action: "runtime-access-revoke", input: { principalId: "p", scope: runtime, expectedRevision: 1 } },
      { action: "role-grant", input: { principalId: "p", scope: runtime, role: "reader", permissions: ["projects:read"], expectedRevision: 0 } },
    ]) {
      await expect(requestAdminSocket(path, { command: "auth-provider", ...body })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(effects).toEqual([]);
    // Positive control: the same listener and parser still dispatch a retained provider action.
    expect(await requestAdminSocket(path, { command: "auth-provider", action: "status" })).toEqual({ ok: true });
    expect(effects).toEqual(["status"]);
  });
  it("refuses the retired provider enroll and recover bodies (D3-1d) as invalid input before any effect", async () => {
    const root = directory(), path = join(root, "state", "admin.sock");
    const effects: string[] = [];
    // The controller hands every auth-provider body to the provider administration, which parses it with the
    // shared parser before admission, any read or a provider load.
    const admin = await listenAdminSocket(path, (body) => {
      const command = parseProviderAdminCommand(body); effects.push(command.action); return { ok: true };
    });
    cleanups.push(() => admin.close());
    const enrollment = { email: "owner@fixture.invalid", name: "Owner", password: "password-sentinel-123" };
    const recovery = { newPassword: "fixture-private-recovery-password" };
    for (const body of [
      { action: "enroll", principalId: "p", input: enrollment },
      { action: "recover", principalId: "p", input: recovery },
      { action: "recover", principalId: "p", input: { ...recovery, factors: "reset" } },
      { action: "enroll", principalId: "p" },
      { action: "account.enroll", input: { accountId: "p", ...enrollment } },
      { action: "account.recover", input: { accountId: "p", ...recovery } },
    ]) {
      const refusal = await requestAdminSocket(path, { command: "auth-provider", ...body }).then(() => null, (error: unknown) => error);
      expect(refusal).toBeInstanceOf(AdminRequestError);
      expect(refusal).toMatchObject({ code: "invalid_input", message: "Invalid protected provider administration input." });
      // No supplied secret is echoed back.
      expect(JSON.stringify(refusal) + String((refusal as Error).message)).not.toMatch(/sentinel|fixture-private/);
    }
    expect(effects).toEqual([]);
    // Positive controls: the same listener and parser still dispatch the retained actions.
    expect(await requestAdminSocket(path, { command: "auth-provider", action: "status", principalId: "p" })).toEqual({ ok: true });
    expect(await requestAdminSocket(path, { command: "auth-provider", action: "configure",
      input: { module: "/opt/provider/better-auth.mjs", origin: "https://controller.test", signingSecret: { kind: "generate" } } })).toEqual({ ok: true });
    expect(effects).toEqual(["status", "configure"]);
  });
  it("refuses the removed owner-only identity-admin command before any handler, whatever its credential or shape", async () => {
    const root = directory(), path = join(root, "state", "admin.sock");
    const seen: unknown[] = [];
    const admin = await listenAdminSocket(path, (body) => { seen.push(body); return { ok: true }; });
    cleanups.push(() => admin.close());
    for (const body of [
      { command: "identity-admin", token: `wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`, input: { action: "create-agent" } },
      { command: "identity-admin", token: "", input: { action: "renew-owner" } },
      { command: "identity-admin" },
    ]) {
      await expect(requestAdminSocket(path, body)).rejects.toEqual(new AdminRequestError(undefined, "Unknown admin operation."));
    }
    expect(seen).toEqual([]);
    // Positive control: the same listener still dispatches its other commands.
    expect(await requestAdminSocket(path, { command: "status" })).toEqual({ ok: true });
    expect(seen).toEqual([{ command: "status" }]);
  });

  it("refuses the removed test-run-admin (D3-7), mcp-diagnostics (D3-8a), project (D3-8b) and backup (D3-11) commands before any handler", async () => {
    const path = join(directory(), "state", "admin.sock");
    const execute = vi.fn(() => ({ ok: true }));
    const admin = await listenAdminSocket(path, execute);
    cleanups.push(() => admin.close());
    const runId = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21";
    for (const body of [
      { command: "test-run-admin", action: "inspect", runId },
      { command: "test-run-admin", action: "stop", runId, reason: "stuck run", waitMs: 0, requestId: "request-0001" },
      { command: "test-run-admin" },
      { command: "mcp-diagnostics" },
      { command: "project", action: "dashboard" },
      { command: "project", action: "start", projectId: "project-1" },
      { command: "backup", action: "create", idempotencyKey: "nightly" },
      { command: "backup", action: "restore", backupId: "backup-11111111-1111-4111-8111-111111111111", idempotencyKey: "restore", confirmation: "replace-entire-installation" },
      { command: "backup" },
      { command: "backup-remote", action: "status" },
      { command: "backup-monitor" },
    ]) {
      await expect(requestAdminSocket(path, body)).rejects.toEqual(new AdminRequestError(undefined, "Unknown admin operation."));
    }
    expect(execute).not.toHaveBeenCalled();
    expect(await requestAdminSocket(path, { command: "status" })).toEqual({ ok: true });
  });

  it("refuses a body over 16 KiB for every command", async () => {
    const root = directory(), path = join(root, "state", "admin.sock");
    const seen: unknown[] = [];
    const admin = await listenAdminSocket(path, (body) => { seen.push((body as { command: string }).command); return { ok: true }; });
    cleanups.push(() => admin.close());
    expect(await requestAdminSocket(path, { command: "diagnostics", padding: "x".repeat(15 * 1024) })).toEqual({ ok: true });
    for (const command of ["status", "diagnostics"]) {
      await expect(requestAdminSocket(path, { command, padding: "x".repeat(17 * 1024) }), command).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(seen).toEqual(["diagnostics"]);
  });

  it("opens one unpooled connection per request, closed after a large reply, even across sequential calls and an immediate teardown", async () => {
    const root = directory(), path = join(root, "state", "admin.sock");
    const blob = "y".repeat(2 * 1024 * 1024);
    const admin = await listenAdminSocket(path, () => ({ blob }));
    cleanups.push(() => admin.close());
    // `addRequest` is how a request reaches an agent pool; @types/node does not declare it.
    const pooled = vi.spyOn(globalAgent as unknown as { addRequest(...args: unknown[]): void }, "addRequest");
    cleanups.push(() => pooled.mockRestore());
    const sockets: Socket[] = [], closes: Promise<void>[] = [], connectionHeaders: unknown[] = [];
    admin.server.on("connection", (socket: Socket) => {
      sockets.push(socket);
      closes.push(new Promise(resolve => socket.once("close", () => resolve())));
    });
    admin.server.on("request", (incoming: IncomingMessage) => { connectionHeaders.push(incoming.headers.connection); });
    // Near the body limit.
    const padding = "x".repeat(15 * 1024);
    for (let call = 0; call < 3; call += 1) {
      const result = await requestAdminSocket(path, { command: "diagnostics", padding }) as { blob: string };
      expect(result.blob.length).toBe(blob.length);
    }
    // The owner goes right after the last reply.
    await admin.close();
    await Promise.all(closes);
    expect(sockets).toHaveLength(3);
    expect(connectionHeaders).toEqual(["close", "close", "close"]);
    expect(pooled).not.toHaveBeenCalled();
    const poolNames = [...Object.keys(globalAgent.sockets), ...Object.keys(globalAgent.freeSockets)];
    expect(poolNames.filter(name => name.includes(path))).toEqual([]);
  });

  it("is reachable only through an owner-only socket and replaces a stale one", async () => {
    const root = directory();
    const path = join(root, "state", "admin.sock");
    const first = await listenAdminSocket(path, (body) => ({ echo: body }));
    // Simulate a crashed controller: the socket file stays behind without a listener.
    await new Promise<void>((resolve) => first.server.close(() => resolve()));

    const admin = await listenAdminSocket(path, (body) => {
      if ((body as { fail?: boolean }).fail) throw Object.assign(new Error("Refused."), { code: "auth_mode_unavailable" });
      return { echo: body };
    });
    cleanups.push(() => admin.close());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "state")).mode & 0o777).toBe(0o700);
    expect(await requestAdminSocket(path, { command: "status" })).toEqual({ echo: { command: "status" } });
    await expect(requestAdminSocket(path, { fail: true })).rejects.toEqual(new AdminRequestError("auth_mode_unavailable", "Refused."));
  });

  it("refuses to replace a regular file at the socket path", async () => {
    const path = join(directory(), "admin.sock");
    writeFileSync(path, "not a socket");
    await expect(listenAdminSocket(path, () => null)).rejects.toThrow("Refusing to replace non-socket file");
  });
});
