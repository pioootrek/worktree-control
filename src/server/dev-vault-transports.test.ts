import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vaultFixture } from "./modules/dev-vault/test-fixture";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { ControlService } from "./control-service";
import { nullLogWriter } from "./log-writer";
import { projectRegistrationFixture } from "./project-registration-fixture";
import { ProcessManager } from "./process-manager";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { EventStream } from "./events";
import type { DirectoryBrowser } from "./directory-browser";
import { runDevVaultCommand } from "../cli/dev-vault";
import { DevVaultError, DevVaultOperations } from "./modules/dev-vault";
import { devVaultFailure } from "./transports/dev-vault";
import { ProjectLifecycle } from "./modules/lifecycle";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
/**
 * The controller's HTTP and MCP routes over the fixture's real identity and
 * token-mode installation (or open mode). Owner sessions were retired (D3-1a):
 * no bearer reaches the Vault's owner path here, so these routes serve
 * `f.productVault`, the Vault as the controller composes it.
 */
async function setup(mode: "token" | "open" = "token") {
  const f = vaultFixture(); cleanups.push(() => f.close());
  const authentication = f.authentication, installationToken = f.installationToken;
  if (mode === "open") authentication.setMode(mode, "fixture");
  const events = new EventStream(); cleanups.push(() => events.close());
  const diagnostics: unknown[] = [];
  const processes = new ProcessManager(), lifecycle = new ProjectLifecycle(f.store, processes);
  const service = new ControlService(f.store, { list: vi.fn(() => { throw new Error("Vault must not inspect or run source"); }) } as never,
    processes, undefined, undefined, undefined, undefined, undefined, undefined, lifecycle);
  const vault = new DevVaultOperations(f.productVault, lifecycle);
  const web = createControllerServer({ service, identity: f.identity, authentication, devVault: vault, events,
    directoryBrowser: {} as DirectoryBrowser, webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "legacy-pairing",
    mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
  const mcp = createMcpControllerServer({ service, identity: f.identity, authentication, devVault: vault, port: 0, accessToken: "legacy-mcp",
    onDiagnostic: (message, details) => diagnostics.push({ message, details }) });
  for (const controller of [web, mcp]) { await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve)); cleanups.push(() => controller.close()); }
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  const endpoint = new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`);
  const call = (body: unknown, token?: string) => fetch(`${base}/api/dev-vault`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { f, authentication, installationToken, base, endpoint, call, diagnostics };
}

describe("vault HTTP, MCP and CLI", () => {
  it("serializes first import behind a held detach, while another project's vault remains available", async () => {
    const f = vaultFixture(); cleanups.push(() => f.close());
    const processes = new ProcessManager(), lifecycle = new ProjectLifecycle(f.store, processes);
    const controller = vi.fn();
    const service = new ControlService(f.store, {} as never, processes, { ...nullLogWriter, controller }, undefined, undefined, undefined, undefined, undefined, lifecycle);
    const vault = new DevVaultOperations(f.vault, lifecycle);
    let entered!: () => void, release!: () => void;
    const holding = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    // The detach takes the service's own registration hold, then waits before its admitted commit.
    const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store: f.store, service, git: {} as never,
      acquireRegistration: async id => { const hold = service.tryAcquireRegistration(id); entered(); await gate; return hold; } });
    const detaching = registrations.detach(f.otherProject.id);
    await holding;
    const command = f.command({ operation: "import", projectId: f.otherProject.id, dotenv: "FAKE_KEY=fake" });
    const importing = vault.execute({ command, proof: f.proof(command) }, f.owner);
    const outcomes = Promise.allSettled([detaching, importing]);
    try {
      const list = f.command({ operation: "list" });
      await expect(vault.execute({ command: list, proof: f.proof(list) }, f.owner)).resolves.toHaveProperty("result.profiles");
      expect(f.store.devVault.load(f.otherProject.id)).toBeNull();
    } finally { release(); await outcomes; }
    const [detached, imported] = await outcomes;
    expect(detached).toEqual({ status: "fulfilled", value: { ok: true, value: { registrationId: f.otherProject.id, projectId: null, detached: true } } });
    expect(imported).toMatchObject({ status: "rejected", reason: { code: "vault_denied" } });
    expect(f.store.getProject(f.otherProject.id)).toBeNull();
    expect(f.store.devVault.load(f.otherProject.id)).toBeNull();
    // The detach's cleanup settles before the fixture closes its store.
    await vi.waitFor(() => expect(controller).toHaveBeenCalledWith("registration.detached", { registrationId: f.otherProject.id, cleanup: "completed" }));
  });

  it("refuses to detach a running or Vault registration after its first import, never stopping the runtime", async () => {
    const f = vaultFixture(); cleanups.push(() => f.close());
    const processes = new ProcessManager(), lifecycle = new ProjectLifecycle(f.store, processes);
    const stop = vi.spyOn(processes, "stop");
    const service = new ControlService(f.store, {} as never, processes, undefined, undefined, undefined, undefined, undefined, undefined, lifecycle);
    const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store: f.store, service, git: {} as never });
    const vault = new DevVaultOperations(f.vault, lifecycle);
    const command = f.command({ operation: "import", projectId: f.otherProject.id, dotenv: "FAKE_KEY=fake" });
    await expect(vault.execute({ command, proof: f.proof(command) }, f.owner)).resolves.toBeDefined();
    const running = vi.spyOn(processes, "statusSummary").mockReturnValue({
      phase: "running", worktreePath: f.otherProject.repositoryPath, startedAt: null, failureCode: null, ownsProcess: true,
    });
    expect(await registrations.detach(f.otherProject.id)).toEqual({ ok: false, error: { category: "conflict", reason: "registration_busy" } });
    running.mockRestore();
    expect(await registrations.detach(f.otherProject.id)).toEqual({ ok: false, error: { category: "conflict", reason: "vault_present" } });
    expect(stop).not.toHaveBeenCalled();
    expect(f.store.getProject(f.otherProject.id)).not.toBeNull();
    expect(f.store.devVault.load(f.otherProject.id)).not.toBeNull();
  });

  it("rechecks proof freshness after lifecycle admission and keeps admission errors safe", async () => {
    const f = vaultFixture(); cleanups.push(() => f.close());
    const lifecycle = new ProjectLifecycle(f.store, new ProcessManager());
    const vault = new DevVaultOperations(f.vault, lifecycle);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holding = lifecycle.serialized(f.project.id, async () => gate);
    const command = f.command({ operation: "list" });
    const pending = vault.execute({ command, proof: f.proof(command) }, f.owner);
    const outcome = Promise.allSettled([pending]);
    f.advance(61_000);
    release(); await holding;
    expect(await outcome).toMatchObject([{ status: "rejected", reason: { code: "vault_proof_expired" } }]);
    await expect(vault.execute({ command, proof: f.proof(command) }, f.owner)).resolves.toHaveProperty("result.profiles");
    lifecycle.closeAdmission();
    await expect(vault.execute({ command, proof: f.proof(command) }, f.owner)).rejects.toThrow("vault_unavailable");
    await expect(vault.execute({ command: { ...command, FAKE_SECRET: "fake" } }, f.owner)).rejects.toThrow("vault_invalid_request");
  });

  it("refuses to detach an existing vault registration, running or stopped, without stopping its runtime", async () => {
    const f = vaultFixture(); cleanups.push(() => f.close());
    const processes = new ProcessManager();
    const stop = vi.spyOn(processes, "stop");
    const running = vi.spyOn(processes, "statusSummary").mockReturnValue({
      phase: "running", worktreePath: f.root, startedAt: null, failureCode: null, ownsProcess: true,
    });
    const service = new ControlService(f.store, {} as never, processes);
    const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store: f.store, service, git: {} as never });
    const ciphertext = f.store.devVault.load(f.project.id);
    expect(ciphertext).not.toBeNull();
    // A running server blocks the detach before the Vault check; nothing is stopped.
    expect(await registrations.detach(f.project.id)).toEqual({ ok: false, error: { category: "conflict", reason: "registration_busy" } });
    running.mockRestore();
    expect(await registrations.detach(f.project.id)).toEqual({ ok: false, error: { category: "conflict", reason: "vault_present" } });
    expect(stop).not.toHaveBeenCalled();
    expect(f.store.getProject(f.project.id)).not.toBeNull();
    expect(f.store.devVault.load(f.project.id)).toEqual(ciphertext);
    expect(() => f.store.removeProject(f.project.id, "fixture")).toThrow("encrypted DEV vault");
  });

  it("never logs malformed JSON input fragments in MCP diagnostics", async () => {
    const { f, endpoint, diagnostics } = await setup();
    const response = await fetch(endpoint, { method: "POST", headers: { Authorization: `Bearer ${f.first.token}`, "Content-Type": "application/json" }, body: "FAKE_MALFORMED_DEV_PAYLOAD" });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("FAKE_MALFORMED_DEV_PAYLOAD");
    expect(JSON.stringify(diagnostics)).not.toContain("FAKE_MALFORMED_DEV_PAYLOAD");
    expect(JSON.stringify(diagnostics)).toContain("MCP request JSON is invalid.");
  });
  it("denies installation/open authority, signed or not, and requester role claims", async () => {
    const { f, call, installationToken } = await setup();
    const cmd = f.command({ operation: "list" });
    for (const [token, proof] of [[installationToken, f.proof(cmd, f.installation)], [installationToken, undefined], [undefined, undefined], [f.first.token, f.proof(cmd, f.first.actor)]] as const) {
      const response = await call({ command: cmd, ...(proof ? { proof } : {}) }, token); expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const spoof = await call({ command: { ...cmd, role: "owner" } }, f.first.token);
    expect(spoof.status).toBe(400);
    const open = await setup("open"), openCommand = open.f.command({ operation: "list" });
    const openActor = { principalId: "installation", credentialId: "open" };
    expect((await open.call({ command: openCommand, proof: open.f.proof(openCommand, openActor) })).status).toBe(403);
  });
  it("refuses an authentic or expired historical owner proof over HTTP without executing the import or echoing values", async () => {
    const { f, call } = await setup();
    const command = f.command({ operation: "import", dotenv: "FAKE_EXPIRY_NAME=fake" });
    const before = f.store.devVault.load(f.project.id), fresh = f.proof(command);
    // No current bearer is an owner session: the historical proof is refused, never accepted or reported as retryable.
    for (const token of [f.first.token, f.installationToken, undefined]) {
      const response = await call({ command, proof: fresh }, token);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).not.toContain("FAKE_EXPIRY_NAME");
    }
    f.advance(60_001);
    const expired = await call({ command, proof: fresh }, f.first.token);
    expect(expired.status).toBe(403);
    expect(await expired.json()).toMatchObject({ code: "vault_denied" });
    expect(f.store.devVault.load(f.project.id)).toEqual(before);
    // The retryable expiry code keeps its fixed transport mapping for the Vault paths that can still raise it.
    expect(devVaultFailure(new DevVaultError("vault_proof_expired"))).toMatchObject({ status: 409, body: { code: "vault_proof_expired" } });
  });
  it("returns plaintext only for signed owner reads or the exact authorized agent read, with no cache", async () => {
    const { f, call } = await setup();
    const grant = f.approve(f.request("read"));
    const cmd = f.command({ operation: "read", ...f.imported, grantId: grant.id });
    const denied = await call({ command: cmd }, f.second.token);
    expect(denied.status).toBe(403); expect(await denied.text()).not.toContain("FAKE_DEV_KEY_NAME");
    const allowed = await call({ command: cmd }, f.first.token);
    expect(allowed.status).toBe(200); expect(allowed.headers.get("cache-control")).toBe("no-store");
    expect(await allowed.json()).toMatchObject({ result: { environment: { FAKE_DEV_KEY_NAME: "FAKE_DEV_ONLY_VALUE_987654321" } } });
    const malformed = await call({ command: { ...cmd, operation: "FAKE_SECRET_IN_OPERATION" } }, f.first.token);
    expect(malformed.status).toBe(400); expect(await malformed.text()).not.toContain("FAKE_SECRET_IN_OPERATION");
  });
  it("shares request/write/owner denial through MCP without exposing stored values", async () => {
    const { f, endpoint } = await setup();
    const client = new Client({ name: "vault-fixture", version: "1" });
    const cacheHeaders: Array<string | null> = [];
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${f.first.token}` } },
      fetch: async (input, init) => { const response = await fetch(input, init); if (response.headers.get("content-type")?.includes("application/json")) cacheHeaders.push(response.headers.get("cache-control")); return response; } }));
    cleanups.push(() => client.close());
    expect((await client.listTools()).tools.some(t => t.name === "dev_vault")).toBe(true);
    const request = f.command({ operation: "request", ...f.imported, permission: "write", source: "inline-dotenv", dotenv: "NEW_FAKE_NAME=NEW_FAKE_VALUE" });
    const response = await client.callTool({ name: "dev_vault", arguments: { command: request } });
    expect(response.isError).not.toBe(true);
    expect(JSON.stringify(response)).not.toContain("NEW_FAKE_NAME");
    const content = response.content as Array<{ text: string }>;
    const r = JSON.parse(content[0].text).result as { id: string; revision: number };
    const selfApproval = await client.callTool({ name: "dev_vault", arguments: { command: f.command({ operation: "approve", requestId: r.id, revision: 1, lifetime: "once" }) } });
    expect(selfApproval.isError).toBe(true);
    const grant = f.approve(r);
    const written = await client.callTool({ name: "dev_vault", arguments: { command: f.command({ operation: "write", grantId: grant.id }) } });
    expect(written.isError).not.toBe(true); expect(JSON.stringify(written)).not.toContain("FAKE_DEV_ONLY_VALUE");
    expect(JSON.stringify(written)).not.toContain("NEW_FAKE");
    const malformed = await client.callTool({ name: "dev_vault", arguments: { command: { ...request, FAKE_SECRET_FIELD: "fake" } } });
    expect(malformed.isError).toBe(true); expect(JSON.stringify(malformed)).not.toContain("FAKE_SECRET_FIELD");
    expect(cacheHeaders.length).toBeGreaterThan(0);
    expect(cacheHeaders.every(value => value === "no-store")).toBe(true);
  });
  it("serves an agent's CLI requests over the same application boundary and refuses owner signing before any request", async () => {
    const { f, base, installationToken } = await setup();
    const output: string[] = [], warnings: string[] = [], paths: string[] = [];
    const keyDirectory = mkdtempSync(join(f.root, "cli-key-")), keyPath = join(keyDirectory, "fake-signing-key");
    writeFileSync(keyPath, f.pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const observed: typeof fetch = async (input, init) => { paths.push(new URL(String(input)).pathname); return fetch(input, init); };
    const dependencies = (token: string, input: unknown, signing = false) => ({
      environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: token, ...(signing ? { WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE: keyPath } : {}) },
      input: (async function* () { yield JSON.stringify(input); })(), fetch: observed, write: (line: string) => output.push(line), warn: (line: string) => warnings.push(line) });
    const pending = f.request("read");
    await runDevVaultCommand(["--endpoint", base], dependencies(f.first.token, { command: f.command({ operation: "requests" }) }));
    expect(JSON.parse(output[0]).result).toMatchObject({ requests: [expect.objectContaining({ id: pending.id })] });
    expect(warnings[0]).toContain("DEV credentials only");
    expect(paths).toEqual(["/api/dev-vault"]);
    const before = f.store.devVault.load(f.project.id);
    const list = f.command({ operation: "list" });
    for (const token of [f.first.token, installationToken]) {
      paths.length = 0;
      // Owner signing was retired (D3-1a): the CLI refuses it itself, with no identity lookup, key read or Vault call.
      await expect(runDevVaultCommand(["--endpoint", base], dependencies(token, { command: list }, true))).rejects.toThrow("owner signing is retired");
      // A proof made with the fixture's historical owner key is not forwarded either.
      await expect(runDevVaultCommand(["--endpoint", base], dependencies(token, { command: list, proof: f.proof(list) }))).rejects.toThrow("owner signing is retired");
      expect(paths).toEqual([]);
    }
    // Unsigned, the controller still refuses an owner command from a current agent.
    await expect(runDevVaultCommand(["--endpoint", base], dependencies(f.first.token, { command: list }))).rejects.toThrow("DEV vault request failed");
    expect(paths).toEqual(["/api/dev-vault"]);
    expect(f.store.devVault.load(f.project.id)).toEqual(before);
    expect(output).toHaveLength(1);
  });
});
