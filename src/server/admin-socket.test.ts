import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AdminRequestError, listenAdminSocket, requestAdminSocket } from "./admin-socket";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function directory(): string {
  const root = mkdtempSync(join(tmpdir(), "ws-admin-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("admin socket", () => {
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
      call.end('{"command":"auth-provider","action":"runtime-access-list","input":{"principalId":"owner","principalId":"agent"}}');
    });
    expect(reply).toMatchObject({ status: 400, body: { code: "invalid_input" } });
    expect(dispatched).toBe(false);
  });
  it("accepts larger bodies only for project commands", async () => {
    const root = directory(), path = join(root, "state", "admin.sock");
    const seen: unknown[] = [];
    const admin = await listenAdminSocket(path, (body) => { seen.push((body as { command: string }).command); return { ok: true }; });
    cleanups.push(() => admin.close());
    const config = { padding: "x".repeat(40 * 1024) };
    expect(await requestAdminSocket(path, { command: "project", action: "configure-godot-web", projectId: "p", config })).toEqual({ ok: true });
    await expect(requestAdminSocket(path, { command: "backup", padding: config.padding })).rejects.toMatchObject({ code: "invalid_input" });
    expect(seen).toEqual(["project"]);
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

  it("answers a request it cannot accept with a retryable code", async () => {
    const path = join(directory(), "admin.sock");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    const admin = await listenAdminSocket(path, async () => { started += 1; await held; return "done"; });
    cleanups.push(() => admin.close());
    const accepted = Array.from({ length: 32 }, () => requestAdminSocket(path, {}));
    try {
      await vi.waitFor(() => expect(started).toBe(32));
      await expect(requestAdminSocket(path, {})).rejects.toMatchObject({ code: "admin_unavailable" });
    } finally { release(); }
    expect(await Promise.all(accepted)).toEqual(Array(32).fill("done"));
  });

  it("refuses to replace a regular file at the socket path", async () => {
    const path = join(directory(), "admin.sock");
    writeFileSync(path, "not a socket");
    await expect(listenAdminSocket(path, () => null)).rejects.toThrow("Refusing to replace non-socket file");
  });
});
