// test-tier: heavy (network listeners)
import { ownedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "./sqlite-store";
import { scopedAgent, tokenModeIdentity } from "./infrastructure/sqlite/fixtures/token-mode-identity";
import { DEFAULT_ATTACHMENT_LIMITS, KnowledgeService } from "./modules/knowledge";
import { LegacyKnowledgeContentService } from "./modules/knowledge/legacy-content-fixture";
import { ControlService } from "./control-service";
import { ProcessManager } from "./process-manager";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { EventStream } from "./events";
import { DirectoryBrowser } from "./directory-browser";
import { listenAdminSocket } from "./admin-socket";
import { AuthenticationRequestBudget } from "./bootstrap/authentication-request-budget";
import { initializeOperationRetention } from "./bootstrap/operation-retention";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { acquireControllerLock } from "./controller-lock";
import { createOperationsHttp } from "./transports/operations-http";
import { createOperationsMcp } from "./transports/operations-mcp";
import { runIdentityCommand } from "../cli/identity-management";
import { runKnowledgeCommand } from "../cli/knowledge-management";
import { runKnowledgeOperationCommand } from "../cli/knowledge-operations";
import { writeServiceAccess } from "../cli/service-access";
import { resolveAppPaths, type AppPaths } from "./paths";
import type { KnowledgePermission } from "./modules/identity";
import type { KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import { knowledgeSchemas, legacyKnowledgeSchemas, type KnowledgeOperation } from "@/shared/contracts/knowledge";
import type { KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";

/**
 * Real Knowledge transports after D3-2c.
 *
 * The legacy `/api/knowledge` route, the legacy `/mcp` tools and the legacy
 * `knowledge` CLI serve only `archive_project`, `restore_project` and
 * `link_runtime` until D3-3, under token-mode installation and scoped agent
 * credentials. A deliberately stale `expectedRevision` is their
 * non-mutating probe: a caller who is authorized reaches the revision check
 * (`revision_conflict`, nothing written), any other is refused before it.
 * The 34 retired names, the five attachment names included, are one
 * authenticated refusal with no effect.
 *
 * The attachment flows these legacy suites used to carry run on the mounted
 * operations: the real composition (`buildOperationsRuntime`) with
 * configured attachment storage over a real SQLite store under strict
 * admission and retention, served by the real operations HTTP adapter (API),
 * the real operations MCP adapter and the real admin socket that the
 * operator CLI (`knowledge <name>`) reaches while the controller lock is
 * held. Agents hold account tokens and project grants (better-auth); token
 * mode accepts the installation token alone. This file reaches the
 * operations module only through the composition's values, never by import.
 * Body ceilings, the shared large-request budget and the built CLI have
 * their own suites.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(clock?: () => string) {
  const directory = mkdtempSync(join(tmpdir(), "knowledge-transports-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "index.html"), "<title>Knowledge</title>");
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  cleanups.push(() => store.close());
  // A token-mode installation: its installation token administers and writes without a grant;
  // the two scoped agents are established through the store, granted and issued through the service.
  const accounts = tokenModeIdentity(store, clock), { identity, authentication, installation, installationToken } = accounts;
  const project = identity.createKnowledgeProject({ name: "Knowledge without runtime" }, installation);
  const privateProject = identity.createKnowledgeProject({ name: "Private" }, installation);
  const agentTokens: string[] = [];
  const agents: string[] = [];
  for (const label of ["first", "second"]) {
    const agent = scopedAgent(store, accounts, { id: `agent-${label}`, projectId: project.id, permissions: ["knowledge:read", "knowledge:write", "attachments:read", "attachments:write"], label });
    agents.push(agent.id);
    agentTokens.push(agent.token);
  }
  const events = new EventStream();
  cleanups.push(() => events.close());
  // D3-2c: no attachment service; the legacy route serves the three project lifecycle writes only.
  const knowledge = new KnowledgeService(store, identity, undefined, undefined, events.publishKnowledge);
  /** Seeds content directly as a released build stored it; never mounted on a transport under test. */
  const seed = new LegacyKnowledgeContentService(store, identity, undefined, undefined, events.publishKnowledge);
  const git = { list: vi.fn(() => { throw new Error("Knowledge must not scan Git"); }) };
  const processes = new ProcessManager();
  const service = new ControlService(store, git as never, processes, undefined, undefined, undefined, undefined, undefined, undefined, undefined, knowledge);
  const web = createControllerServer({ service, identity, authentication, events, directoryBrowser: {} as DirectoryBrowser, webRoot: directory, host: "127.0.0.1", port: 0, accessToken: "pairing", mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
  const mcp = createMcpControllerServer({ service, identity, authentication, port: 0, accessToken: "legacy" });
  for (const controller of [web, mcp]) {
    await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => controller.close());
  }
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  const endpoint = new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`);
  const clients: Client[] = [];
  for (const [index, token] of agentTokens.entries()) {
    const client = new Client({ name: `agent-${index}`, version: "1" });
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    clients.push(client); cleanups.push(() => client.close());
  }
  const http = (operation: string, input: unknown, token = installationToken, origin?: string) => fetch(`${base}/api/knowledge`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify({ operation, input }) });
  const call = async (index: number, operation: string, input: Record<string, unknown>) => {
    const result = await clients[index].callTool({ name: `knowledge_${operation}`, arguments: input });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { result, value: JSON.parse(text) };
  };
  const paths = { serviceAccessPath: join(directory, "access.json"), databasePath: join(directory, "never-open.sqlite3") } as AppPaths;
  writeServiceAccess(paths.serviceAccessPath, { pid: process.pid, startedAt: new Date().toISOString(), version: "test", dashboardEndpoint: base, mcpEndpoint: endpoint.href, accessUrl: base, logDirectory: directory });
  // Historical agent tokens by the installation actor, on the setup clock (D3-1c removed the identity service's writers).
  const tokens = accounts.agentTokens;
  /**
   * The non-mutating probe of the remaining writes: the current revision plus
   * seven under a fresh key. An authorized caller gets `revision_conflict`
   * and the store rolls back; every other caller is refused first.
   */
  let probes = 0;
  const stale = (projectId = project.id) => ({ projectId, expectedRevision: store.getKnowledgeProject(projectId)!.revision + 7, idempotencyKey: `stale-${++probes}` });
  return { store, identity, knowledge, seed, installationToken, installation, project, privateProject, agents, agentTokens, tokens, clients, base, http, call, paths, git, service, events, stale, legacy: legacyKnowledgeAccess(store, clock), databasePath: join(directory, "state.sqlite3") };
}

/**
 * Test-only writers for the legacy Knowledge grant and role rows that the
 * legacy Knowledge router still reads until D3-3. Their administration was
 * removed (D3-1b: `role.grant` replaced it), so these write through the
 * store's own writers, never raw SQL, with the removed writers' revision and
 * active-row preconditions. They prove nothing about how a grant is issued.
 */
function legacyKnowledgeAccess(store: SqliteStateStore, clock: () => string = () => new Date().toISOString()) {
  const actor = "knowledge-transports-fixture";
  return {
    grant(principalId: string, projectId: string, permissions: KnowledgePermission[]): void {
      store.saveKnowledgeProjectGrant({ principalId, projectId, permissions, revokedAt: null }, actor);
    },
    revokeGrant(principalId: string, projectId: string): void {
      const current = store.getKnowledgeProjectGrant(principalId, projectId);
      if (!current || current.revokedAt !== null) throw new Error("No active synthetic grant.");
      store.saveKnowledgeProjectGrant({ ...current, revokedAt: clock() }, actor);
    },
    role(principalId: string, projectId: string, role: KnowledgeRoleBinding["role"], expectedRevision: number): void {
      const binding = { principalId, projectId, role, revision: expectedRevision + 1, updatedAt: clock(), revokedAt: null };
      if (!store.saveKnowledgeRoleBinding(binding, expectedRevision, actor)) throw new Error("Stale synthetic role revision.");
    },
    revokeRole(principalId: string, projectId: string, expectedRevision: number): void {
      const current = store.getKnowledgeRoleBinding(principalId, projectId);
      if (!current || current.revokedAt !== null || current.revision !== expectedRevision) throw new Error("Stale synthetic role revision.");
      const now = clock();
      if (!store.saveKnowledgeRoleBinding({ ...current, revision: expectedRevision + 1, updatedAt: now, revokedAt: now }, expectedRevision, actor)) {
        throw new Error("Stale synthetic role revision.");
      }
    },
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

/**
 * A task to name in retired attachment envelopes. The legacy routes no
 * longer create content (D3-2b), so the fixture writes it through the
 * test-only legacy content fixture as the installation, never through a
 * transport under test.
 */
function seedTask(f: Fixture, title: string) {
  return f.seed.createTask(f.project.id, { title, description: title }, { idempotencyKey: `seed-${title}` }, f.installation).value;
}

/** The five attachment names D3-2c retires from the legacy routes (dispositions rows 7.33 to 7.37), declared here by hand. */
const RETIRED_ATTACHMENTS = ["attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"] as const;
/** The three names the legacy routes still serve until D3-3 (rows 7.30 to 7.32), in registration order. */
const REMAINING = ["archive_project", "restore_project", "link_runtime"] as const;
/** Rows 7.1–7.29 and 7.33–7.37: 26 content operations, thread creation, the two project reads and the attachment family. */
const RETIRED = ["create_thread", "project", "projects", ...knowledgeContentNames, ...RETIRED_ATTACHMENTS] as const;

describe("real knowledge HTTP, MCP and CLI", () => {
  it("serves exactly the three remaining operations and refuses every retired one, the attachment family included, after authentication with no effect", async () => {
    const f = await setup(), projectId = f.project.id;
    const thread = f.seed.createThread(projectId, { title: "Seed", body: "Seed" }, { idempotencyKey: "seed-thread" }, f.installation).value;
    const task = seedTask(f, "Retired");
    expect(RETIRED).toHaveLength(34);
    expect(new Set(RETIRED).size).toBe(34);
    expect(Object.keys(legacyKnowledgeSchemas)).toEqual([...REMAINING]);
    expect(new Set([...RETIRED, ...REMAINING])).toEqual(new Set(Object.keys(knowledgeSchemas)));
    // Envelopes the full contract still accepts: the refusal below is the allowlist, not input validation.
    const valid: Partial<Record<string, Record<string, unknown>>> = {
      projects: {}, project: { projectId },
      create_thread: { projectId, title: "New", body: "Body", idempotencyKey: "retired-thread" },
      create_task: { projectId, title: "New", description: "Body", idempotencyKey: "retired-task" },
      create_reply: { projectId, threadId: thread.id, body: "Body", idempotencyKey: "retired-reply" },
      task_from_thread: { projectId, threadId: thread.id, title: "New", description: "Body", idempotencyKey: "retired-derived" },
      update_task: { projectId, taskId: task.id, title: "Changed", description: "Changed", priority: "now", status: "done", expectedRevision: task.revision, idempotencyKey: "retired-update" },
      threads: { projectId }, thread: { projectId, threadId: thread.id }, tasks: { projectId }, task: { projectId, taskId: task.id },
      relations: { projectId, recordKind: "task", recordId: task.id }, history: { projectId, recordKind: "task", recordId: task.id },
      task_state: { projectId, taskId: task.id },
      attachments: { projectId, recordKind: "task", recordId: task.id }, attachment_policy: { projectId },
      check_attachment_batch: { projectId, recordKind: "task", recordId: task.id, files: [{ filename: "proof.txt", size: 5, sha256: "a".repeat(64) }] },
      attachment: { projectId, attachmentId: "retired-attachment" },
      create_attachment: { projectId, recordKind: "task", recordId: task.id, filename: "proof.txt", mediaType: "text/plain", dataBase64: Buffer.from("proof").toString("base64"), idempotencyKey: "retired-upload" },
    };
    for (const [name, input] of Object.entries(valid)) expect(knowledgeSchemas[name as KnowledgeOperation].safeParse(input).success, name).toBe(true);
    const snapshot = () => {
      const db = ownedFixtureDatabase(f.store);
      try {
        return {
          history: db.prepare("SELECT count(*) AS count FROM knowledge_history").get(),
          idempotency: db.prepare("SELECT count(*) AS count FROM knowledge_idempotency").get(),
          attachments: db.prepare("SELECT count(*) AS count FROM knowledge_attachments").get(),
          tasks: f.store.listTasks(projectId, 100, 0, {}).items, threads: f.store.listThreads(projectId, 100, 0, {}).items,
          replies: f.store.listReplies(projectId, thread.id, 100, 0).items, project: f.store.getKnowledgeProject(projectId),
        };
      } finally { db.close(); }
    };
    const before = snapshot();
    expect(before.attachments).toEqual({ count: 0 });
    const authorize = vi.spyOn(f.identity, "authorizeKnowledge");
    const anonymous = (name: string, input: unknown) => fetch(`${f.base}/api/knowledge`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operation: name, input }) });
    for (const name of RETIRED) {
      const input = valid[name] ?? { projectId };
      // Authenticated as the installation or a scoped agent: one fixed refusal, no dispatch.
      for (const token of [f.installationToken, f.agentTokens[0]]) {
        const response = await f.http(name, input, token);
        expect(response.status, name).toBe(400);
        expect(await response.json(), name).toEqual({ code: "invalid_request", error: "Invalid knowledge operation." });
      }
      // The boundary refusals keep their order: origin, then authentication, before the allowlist.
      expect((await f.http(name, input, "legacy")).status, name).toBe(401);
      expect((await anonymous(name, input)).status, name).toBe(401);
      expect((await f.http(name, input, f.agentTokens[0], "https://foreign.test")).status, name).toBe(403);
      expect(await f.clients[0].callTool({ name: `knowledge_${name}`, arguments: input }), name)
        .toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool knowledge_${name} not found` }] });
    }
    // The legacy CLI refuses the attachment names before any request: they run on the operations surface (D3-2c).
    for (const name of RETIRED_ATTACHMENTS) {
      await expect(runKnowledgeCommand([name, "--json", JSON.stringify(valid[name])], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: () => undefined }), name)
        .rejects.toThrow(`knowledge ${name} runs on the operations surface`);
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    for (const client of f.clients) {
      const names = (await client.listTools()).tools.map(tool => tool.name).filter(name => name.startsWith("knowledge_"));
      expect(names).toEqual(REMAINING.map(name => `knowledge_${name}`));
    }
    // Positive control for the same spy: a remaining write is dispatched and authorized on both transports. The stale
    // revision stops it at the revision check, so nothing is written.
    const revision = before.project!.revision;
    const viaHttp = await f.http("archive_project", f.stale(), f.agentTokens[0]);
    expect(viaHttp.status).toBe(409);
    expect(await viaHttp.json()).toMatchObject({ code: "revision_conflict", currentRevision: revision });
    expect((await f.call(1, "restore_project", f.stale())).value).toMatchObject({ code: "revision_conflict", currentRevision: revision });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ principalId: f.agents[0] }), projectId, "knowledge:write", { allowArchived: true });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ principalId: f.agents[1] }), projectId, "knowledge:write", { allowArchived: true });
    authorize.mockRestore();
    expect(snapshot()).toEqual(before);
    expect(f.store.listProjects()).toEqual([]);
    expect(f.git.list).not.toHaveBeenCalled();
    expect((await f.clients[0].listTools()).tools.some(tool => tool.name === "claim_project")).toBe(false);
  });

  it("applies stored legacy roles and grants to the remaining writes and their retries across HTTP, MCP and online CLI", async () => {
    const f = await setup(), projectId = f.project.id, principalId = f.agents[0];
    const cli = { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: () => undefined };
    const viaCli = (operation: string, input: unknown) => runKnowledgeCommand([operation, "--json", JSON.stringify(input)], f.paths, cli);
    // The grant carries knowledge:write: authorized on every transport, stopped at the stale revision.
    expect((await f.http("archive_project", f.stale(), f.agentTokens[0])).status).toBe(409);
    expect((await f.call(0, "restore_project", f.stale())).value.code).toBe("revision_conflict");
    await expect(viaCli("archive_project", f.stale())).rejects.toThrow("revision_conflict");
    // Two real writes to retry later: an archive on HTTP and the restore on MCP.
    const revision = f.store.getKnowledgeProject(projectId)!.revision;
    const archive = { projectId, expectedRevision: revision, idempotencyKey: "role-archive" };
    const restore = { projectId, expectedRevision: revision + 1, idempotencyKey: "role-restore" };
    expect((await f.http("archive_project", archive, f.agentTokens[0])).status).toBe(200);
    expect((await f.call(0, "restore_project", restore)).value).toMatchObject({ replayed: false, value: { status: "active", revision: revision + 2 } });
    expect((await f.call(0, "archive_project", archive)).value).toMatchObject({ replayed: true });
    const admin = (body: unknown, token = f.installationToken) => fetch(`${f.base}/api/identity/admin`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const role = { action: "set-knowledge-role", principalId, projectId, role: "reader", expectedRevision: 0 };
    // The legacy role administration was removed (D3-1b): unsupported for the agent and the installation alike, writing nothing.
    for (const token of [f.agentTokens[0], f.installationToken]) {
      for (const body of [role, { ...role, permissions: ["knowledge:approve"] }, { action: "revoke-knowledge-role", principalId, projectId, expectedRevision: 1 },
        { action: "list-knowledge-roles", principalId }]) expect((await admin(body, token)).status, body.action).toBe(400);
    }
    expect(f.store.getKnowledgeRoleBinding(principalId, projectId)).toBeNull();
    // The stored role the legacy Knowledge router still reads, written by the test-only store writer.
    f.legacy.role(principalId, projectId, "reader", 0);
    expect(() => f.legacy.role(principalId, projectId, "reader", 0)).toThrow("Stale");
    // The reader role drops knowledge:write: refused before the revision check, and an identical retry is refused, never replayed.
    expect((await f.http("archive_project", f.stale(), f.agentTokens[0])).status).toBe(403);
    expect((await f.call(0, "restore_project", f.stale())).value.code).toBe("knowledge_forbidden");
    await expect(viaCli("archive_project", f.stale())).rejects.toThrow("knowledge_forbidden");
    expect((await f.http("archive_project", archive, f.agentTokens[0])).status).toBe(403);
    expect((await f.call(0, "restore_project", restore)).value.code).toBe("knowledge_forbidden");
    await expect(viaCli("restore_project", restore)).rejects.toThrow("knowledge_forbidden");
    // The removed CLI command is unknown before any request; the binding stays until the test writer revokes it.
    await expect(runIdentityCommand(["revoke-knowledge-role", "--principal-id", principalId, "--project-id", projectId, "--expected-revision", "1"], f.paths,
      { environment: { WORKTREE_CONTROL_TOKEN: f.installationToken }, write: () => {} })).rejects.toThrow("Available identity commands");
    expect(f.store.getKnowledgeRoleBinding(principalId, projectId)).toMatchObject({ role: "reader", revision: 1, revokedAt: null });
    // A revoked binding leaves no access on that project.
    f.legacy.revokeRole(principalId, projectId, 1);
    expect((await f.call(0, "restore_project", f.stale())).value.code).toBe("knowledge_forbidden");
    expect((await f.http("archive_project", f.stale(), f.agentTokens[0])).status).toBe(403);
    await expect(viaCli("archive_project", f.stale())).rejects.toThrow("knowledge_forbidden");
    // A grant on the private project authorizes the same agent there, and only there.
    expect((await f.call(0, "archive_project", f.stale(f.privateProject.id))).value.code).toBe("knowledge_forbidden");
    f.legacy.grant(principalId, f.privateProject.id, ["knowledge:write"]);
    expect((await f.call(0, "archive_project", f.stale(f.privateProject.id))).value).toMatchObject({ code: "revision_conflict" });
    // Another caller's authority and existing MCP session are unaffected.
    expect((await f.call(1, "restore_project", f.stale())).value.code).toBe("revision_conflict");
    expect(f.store.getKnowledgeProject(projectId)).toMatchObject({ status: "active", revision: revision + 2 });
    expect((await f.clients[0].listTools()).tools.some(t => t.name.includes("knowledge_role"))).toBe(false);
  });

  it.each(["grant", "role", "credential", "expiry"] as const)("filters SSE with current %s state without recording passive credential usage", async kind => {
    let now = "2026-01-01T12:00:00.000Z";
    const f = await setup(() => now);
    f.legacy.grant(f.agents[0], f.privateProject.id, ["knowledge:read"]);
    const eventCredential = f.tokens.issue({ principalId: f.agents[0], label: "SSE", ...(kind === "expiry" ? { expiresAt: "2026-01-01T13:00:00.000Z" } : {}) });
    const eventToken = eventCredential.token;
    const used = vi.spyOn(f.store, "recordCredentialUsed");
    const abort = new AbortController();
    const response = await fetch(`${f.base}/api/events`, { headers: { "X-Worktree-Control-Token": f.installationToken, Authorization: `Bearer ${eventToken}` }, signal: abort.signal });
    expect(response.status).toBe(200);
    expect(used.mock.calls.filter(([id]) => id === eventCredential.credential.id)).toHaveLength(1);
    used.mockClear();
    const reader = response.body!.getReader();
    let frames = "";
    const read = (async () => {
      try { while (true) { const chunk = await reader.read(); if (chunk.done) break; frames += new TextDecoder().decode(chunk.value); } }
      catch { if (!abort.signal.aborted) throw new Error("Unexpected stream failure"); }
      finally { reader.releaseLock(); }
    })();
    try {
      f.events.publishKnowledge(f.project.id); f.events.publishKnowledge(f.privateProject.id);
      await vi.waitFor(() => expect(frames).toContain(`"projectIds":["${f.project.id}","${f.privateProject.id}"]`));
      expect(used.mock.calls.filter(([id]) => id === eventCredential.credential.id)).toHaveLength(0);
      if (kind === "grant") f.legacy.revokeGrant(f.agents[0], f.project.id);
      else if (kind === "role") {
        f.legacy.role(f.agents[0], f.project.id, "reader", 0);
        f.legacy.revokeRole(f.agents[0], f.project.id, 1);
      }
      else if (kind === "credential") f.tokens.revoke(eventCredential.credential.id);
      else now = "2100-01-01T00:00:00.000Z";
      frames = "";
      f.events.publishKnowledge(f.project.id); f.events.publishKnowledge(f.privateProject.id);
      f.events.publish({ kinds: ["runtime"] });
      await vi.waitFor(() => expect(frames).toContain("event: changed"));
      if (kind === "grant" || kind === "role") {
        expect(frames).toContain(`"projectIds":["${f.privateProject.id}"]`);
        expect(frames).not.toContain(f.project.id);
      } else expect(frames).not.toContain("knowledge-changed");
      expect(used.mock.calls.filter(([id]) => id === eventCredential.credential.id)).toHaveLength(0);
    } finally { abort.abort(); await read; used.mockRestore(); }
  });

  it("enforces project scope, current grants, conflicts, strict input and byte limits on the remaining operations", async () => {
    const f = await setup(), projectId = f.project.id, task = seedTask(f, "Scope");
    // Scope and boundary refusals, each before the revision check the stale probe would reach.
    expect((await f.http("archive_project", f.stale(), f.agentTokens[0])).status).toBe(409);
    expect((await f.http("archive_project", f.stale(f.privateProject.id), f.agentTokens[0])).status).toBe(403);
    expect((await f.http("archive_project", f.stale(), "legacy")).status).toBe(401);
    expect((await f.http("archive_project", f.stale(), f.agentTokens[0], "https://foreign.test")).status).toBe(403);
    const revision = f.store.getKnowledgeProject(projectId)!.revision;
    const archive = { projectId, expectedRevision: revision, idempotencyKey: "archive" };
    const archived = await f.http("archive_project", archive, f.agentTokens[0]);
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ replayed: false, value: { id: projectId, status: "archived", revision: revision + 1 } });
    expect(await (await f.http("archive_project", archive, f.agentTokens[0])).json()).toMatchObject({ replayed: true });
    expect((await f.call(0, "archive_project", archive)).value).toMatchObject({ replayed: true, value: { status: "archived", revision: revision + 1 } });
    expect((await f.http("archive_project", { ...archive, expectedRevision: revision + 1 }, f.agentTokens[0])).status).toBe(409);
    const stale = await f.call(1, "restore_project", { projectId, expectedRevision: revision, idempotencyKey: "stale" });
    expect(stale.value).toMatchObject({ code: "revision_conflict", currentRevision: revision + 1 });
    expect((await f.call(0, "restore_project", { projectId, expectedRevision: revision + 1, idempotencyKey: "restore" })).value.value).toMatchObject({ status: "active", revision: revision + 2 });
    // Runtime linking stays the installation's alone; an agent with knowledge:write is refused before any lookup.
    const link = { projectId, expectedRevision: revision + 2, runtimeProjectId: "missing-runtime", idempotencyKey: "link" };
    expect((await f.call(0, "link_runtime", link)).value.code).toBe("knowledge_forbidden");
    expect((await f.http("link_runtime", link)).status).toBe(404);
    expect(f.store.getKnowledgeProject(projectId)!.revision).toBe(revision + 2);
    expect((await f.http("archive_project", { projectId, idempotencyKey: "no-revision" })).status).toBe(400);
    expect((await f.http("restore_project", { ...f.stale(), author: "human:owner" })).status).toBe(400);
    expect((await f.http("restore_project", { ...f.stale(), projectId: "x".repeat(70_000) })).status).toBe(413);
    // No attachment allowance is left on the legacy route: a former upload or manifest above its 64 KiB body is refused
    // by size, before the name is read, for the installation and an agent alike.
    const upload = { projectId, recordKind: "task", recordId: task.id, filename: "large.bin", mediaType: "application/octet-stream",
      dataBase64: Buffer.alloc(96 * 1024, 7).toString("base64"), idempotencyKey: "large" };
    const manifest = { projectId, recordKind: "task", recordId: task.id,
      files: Array.from({ length: 1000 }, (_, index) => ({ filename: `proof-${index}.txt`, size: 1, sha256: "a".repeat(64) })) };
    for (const [name, input] of [["create_attachment", upload], ["check_attachment_batch", manifest]] as const) {
      expect(Buffer.byteLength(JSON.stringify({ operation: name, input }))).toBeGreaterThan(65_536);
      for (const token of [f.installationToken, f.agentTokens[0]]) {
        const response = await f.http(name, input, token);
        expect(response.status, name).toBe(413);
        expect(await response.json(), name).toMatchObject({ code: "limit_exceeded" });
      }
    }
    const database = ownedFixtureDatabase(f.store);
    expect(database.prepare("SELECT count(*) AS count FROM knowledge_attachments").get()).toEqual({ count: 0 });
    // A revoked grant refuses the cached retry and every new write, on every transport.
    f.legacy.revokeGrant(f.agents[0], projectId);
    const replay = await f.call(0, "archive_project", archive);
    expect(replay.result.isError).toBe(true); expect(replay.value.code).toBe("knowledge_forbidden");
    expect((await f.call(0, "restore_project", f.stale())).value.code).toBe("knowledge_forbidden");
    expect((await f.http("archive_project", f.stale(), f.agentTokens[0])).status).toBe(403);
    await expect(runKnowledgeCommand(["archive_project", "--json", JSON.stringify(f.stale())], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: () => undefined })).rejects.toThrow("knowledge_forbidden");
    expect(f.store.getKnowledgeProject(projectId)!.revision).toBe(revision + 2);
  });
});

// The mounted attachment operations (D3-2c) -----------------------------------

const P = "project-a", Q = "project-b";
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
type Row = Record<string, unknown>;
type Reply = { status: number; body: Row };
/** One transport's answer: the released DTO, or the five public fields of its refusal. */
type Answer = { ok: true; value: unknown } | { ok: false; error: unknown };
const refusal = (category: string, status: number, reason: string, retry: string, effect: string | null): Answer =>
  ({ ok: false, error: { category, status, reason, retry, effect } });
const concealedRead = refusal("not_found", 404, "resource_not_found", "none", null);
const concealedWrite = refusal("not_found", 404, "resource_not_found", "none", "not_started");
const forbiddenRead = refusal("forbidden", 403, "permission_denied", "none", null);
const forbiddenWrite = refusal("forbidden", 403, "permission_denied", "none", "not_started");
/** The upload refusal over a policy limit, with nothing started; its retry hint is the domain's. */
const overLimit = { ok: false, error: { category: "payload_too_large", status: 413, reason: "limit_exceeded", effect: "not_started" } };

/** The released DTO of a success; anything else fails with the refusal. */
function value(released: Answer): Row {
  if (!released.ok) throw new Error(`expected a release, got ${JSON.stringify(released.error)}`);
  return released.value as Row;
}
/** The stored attachment of a released upload: exactly `{ value }`. */
function written(released: Answer): Row {
  const body = value(released);
  expect(Object.keys(body)).toEqual(["value"]);
  return body.value as Row;
}

/**
 * The real composition with attachment storage in its own temporary data,
 * state, key and object paths, two Knowledge projects (P and Q) and nothing
 * else, mounted on the operations API, the operations MCP listener and the
 * admin socket behind the held controller lock.
 */
async function operationsWorld(mode: "token" | "better-auth" = "better-auth", limits: KnowledgeAttachmentLimits = DEFAULT_ATTACHMENT_LIMITS) {
  const root = mkdtempSync(join(tmpdir(), "knowledge-attachment-transports-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const objects = join(root, "objects");
  const logs = { lines: [] as Array<{ message: string; details: unknown }>, controller(message: string, details?: unknown) { logs.lines.push({ message, details }); } };
  const store = new SqliteStateStore(paths.databasePath);
  cleanups.push(() => { try { store.close(); } catch { /* already closed */ } });
  const retention = await initializeOperationRetention({ store, now: () => NOW, logs, excludedRoots: [objects] });
  if (!retention) throw new Error("retention unavailable");
  // From here every statement needs an admitted operation of the real gate, as in the controller.
  store.requireAdmission();
  const admitted = <T>(work: () => T) => store.admission.run(work);
  const database = ownedFixtureDatabase(store);
  const installationToken = `wsi_${randomUUID()}_${randomBytes(32).toString("hex")}`;
  await admitted(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode,
      token: { id: installationToken.slice(4, 40), prefix: installationToken.slice(0, 40), verifierHash: sha(installationToken), createdAt: AT } }, "fixture", "fixture");
    for (const id of [P, Q]) store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: AT, updatedAt: AT }, "fixture");
  });
  // Project grant rows, written directly: no release command grants a project role yet.
  const insertGrant = (account: string, role: string, projectId: string) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, AT);
  /** An agent account with one active token and optional project grants; returns its bearer secret. */
  const agent = async (id: string, grants: ReadonlyArray<[role: string, projectId: string]> = []) => {
    const credentialId = randomUUID(), secret = `wts_${credentialId}_${randomBytes(32).toString("hex")}`;
    await admitted(() => {
      store.savePrincipal({ id, kind: "agent", status: "active" }, "fixture");
      store.saveCredential({ id: credentialId, principalId: id, kind: "agent_token", label: "fixture", tokenPrefix: `wts_${credentialId}`,
        verifierHash: sha(secret), status: "active", expiresAt: null, createdAt: AT, revokedAt: null, lastUsedAt: null }, "fixture");
      for (const [role, projectId] of grants) insertGrant(id, role, projectId);
    });
    return secret;
  };
  const grant = (account: string, role: string, projectId: string) => admitted(() => { insertGrant(account, role, projectId); });
  const revoke = (account: string) => admitted(() => { database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account); });

  const published: string[] = [];
  const composed = buildOperationsRuntime({
    store, activeMode: mode, now: () => NOW, logs,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped" as const, worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    provider: null, retention,
    knowledge: { changed: (projectId: string) => { published.push(projectId); } },
    attachments: { objectDirectory: objects, limits },
  } as Parameters<typeof buildOperationsRuntime>[0]);
  if (!composed.supported) throw new Error(`expected ${mode} to be supported`);

  const ports = {} as Record<"api" | "mcp", number>;
  const listen = async (name: keyof typeof ports, handler: (request: IncomingMessage, response: ServerResponse) => void) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    ports[name] = (server.address() as AddressInfo).port;
  };
  const httpAdapter = createOperationsHttp({ runtime: composed, listener: "api" });
  await listen("api", (request, response) => { void httpAdapter.handle(request, response); });
  cleanups.push(async () => { httpAdapter.stop(); await httpAdapter.drain(); });
  const mcpAdapter = createOperationsMcp({ runtime: composed });
  await listen("mcp", (request, response) => { void mcpAdapter.handle(request, response); });
  cleanups.push(async () => { mcpAdapter.stop(); await mcpAdapter.drain(); });
  // The controller's lock and private socket at the installation's own paths: the CLI finds a running owner.
  const lock = acquireControllerLock(paths.controllerLockPath);
  cleanups.push(() => lock.release());
  const adminSocket = await listenAdminSocket(paths.adminSocketPath, vi.fn(), composed);
  cleanups.push(() => adminSocket.close());

  const send = (port: number, path: string, body: string, headers: Record<string, string>) => new Promise<Reply>((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Row }); } catch (cause) { reject(cause); }
      });
    });
    request.on("error", reject); request.end(body);
  });
  /** One operation on the API listener as the bearer `secret`; `key` is the Idempotency-Key header. */
  const http = async (name: string, input: Row, secret: string, key?: string): Promise<Answer> => {
    const reply = await send(ports.api, `/api/operations/knowledge.${name}`, JSON.stringify(input),
      { "Content-Type": "application/json", Authorization: `Bearer ${secret}`, ...(key === undefined ? {} : { "Idempotency-Key": key }) });
    if (reply.status === 200) return { ok: true, value: reply.body };
    expect((reply.body.error as Row | undefined)?.status).toBe(reply.status);
    return { ok: false, error: reply.body.error };
  };
  let rpcId = 0;
  /** One `tools/call` of `knowledge_<name>`; `key` is the reserved idempotencyKey argument. */
  const mcp = async (name: string, input: Row, secret: string, key?: string): Promise<Answer> => {
    const message = { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: `knowledge_${name}`, arguments: key === undefined ? input : { ...input, idempotencyKey: key } } };
    const reply = await send(ports.mcp, "/mcp/operations", JSON.stringify(message),
      { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${secret}` });
    if (reply.status !== 200) return { ok: false, error: reply.body.error };
    const body = reply.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: Row } };
    if (body.error) return { ok: false, error: body.error.data };
    if (body.result?.isError) return { ok: false, error: body.result.structuredContent?.error };
    return { ok: true, value: body.result?.structuredContent };
  };
  /** `knowledge <name> --json INPUT` as the operator: exactly one printed DTO or one refusal. */
  const cli = async (name: string, input: Row, key?: string): Promise<Answer> => {
    const lines: string[] = [], errors: string[] = [];
    const args = [name, "--json", JSON.stringify(input), ...(key === undefined ? [] : ["--idempotency-key", key]),
      "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
    let thrown: unknown;
    try { await runKnowledgeOperationCommand(args, { write: line => { lines.push(line); }, reportError: line => { errors.push(line); } }); }
    catch (error) { thrown = error; }
    if (thrown === undefined && errors.length === 0) {
      expect(lines, name).toHaveLength(1);
      return { ok: true, value: JSON.parse(lines[0]!) };
    }
    expect(lines, name).toEqual([]);
    const refusals = [...errors.map(line => (JSON.parse(line) as { error: unknown }).error),
      ...(thrown === undefined ? [] : [(thrown as { error?: unknown }).error ?? thrown])];
    expect(refusals, name).toHaveLength(1);
    return { ok: false, error: refusals[0] };
  };
  /** The same request on API and MCP as `secret`, and on the CLI as the operator: one answer. */
  const everywhere = async (name: string, input: Row, secret: string): Promise<Answer> => {
    const viaHttp = await http(name, input, secret);
    expect(await mcp(name, input, secret), `${name} on MCP`).toEqual(viaHttp);
    expect(await cli(name, input), `${name} on the CLI`).toEqual(viaHttp);
    return viaHttp;
  };
  const client = async (secret: string) => {
    const c = new Client({ name: "knowledge-attachments", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ports.mcp}/mcp/operations`), { requestInit: { headers: { Authorization: `Bearer ${secret}` } } }));
    return c;
  };
  /** A task in project P to attach to, through the mounted content operation, unkeyed (no retained record). */
  const task = async (secret: string, title = "Collect evidence") =>
    written(await http("create_task", { projectId: P, title, description: "Attach the proof." }, secret)).id as string;
  const count = (sql: string) => admitted(() => (database.prepare(sql).get() as { n: number }).n);
  const attachmentRows = () => count("SELECT count(*) AS n FROM knowledge_attachments");
  const legacyIdempotency = () => count("SELECT count(*) AS n FROM knowledge_idempotency");
  const records = () => admitted(() => (database.prepare("SELECT idempotency_key,principal,state FROM operation_idempotency ORDER BY idempotency_key").all() as Row[])
    .map(row => `${String(row.idempotency_key)} ${String(row.principal)} ${String(row.state)}`));
  return { installationToken, published, agent, grant, revoke, http, mcp, cli, everywhere, client, task, attachmentRows, legacyIdempotency, records };
}

/** A text upload to task `recordId` of project P, without the transport's key. */
const textUpload = (recordId: string, filename: string, content: string) =>
  ({ projectId: P, recordKind: "task", recordId, filename, mediaType: "text/plain", dataBase64: Buffer.from(content).toString("base64") });

describe("Knowledge attachment operations on HTTP, MCP and the operator CLI (D3-2c)", () => {
  it("uploads, replays, lists and downloads through real HTTP, MCP and CLI transports, and conceals another project", async () => {
    const w = await operationsWorld();
    const bot = await w.agent("bot", [["operator", P]]), peer = await w.agent("peer", [["operator", P]]);
    const stranger = await w.agent("stranger", [["operator", Q]]);
    const T = await w.task(bot);
    w.published.length = 0;
    const bytes = Buffer.alloc(64 * 1024, 7);
    const input = { projectId: P, recordKind: "task", recordId: T, filename: "evidence.bin", mediaType: "application/octet-stream", dataBase64: bytes.toString("base64"), sha256: sha(bytes) };
    const first = await w.http("create_attachment", input, bot, "u-http");
    const saved = written(first);
    expect(saved).toMatchObject({ projectId: P, recordKind: "task", recordId: T, filename: "evidence.bin", mediaType: "application/octet-stream",
      size: 64 * 1024, sha256: sha(bytes), createdBy: "bot", createdAt: AT });
    // The same key on MCP replays the retained answer; the operator uploads its own file through the socket.
    expect(await w.mcp("create_attachment", input, bot, "u-http")).toEqual(first);
    const operator = written(await w.cli("create_attachment", { ...input, filename: "cli.bin" }, "u-cli"));
    expect(operator).toMatchObject({ filename: "cli.bin", size: 64 * 1024, createdBy: OPERATOR_PRINCIPAL_ID });
    // One list, one download and one policy for another agent on API and MCP and for the operator on the CLI.
    const listed = value(await w.everywhere("attachments", { projectId: P, recordKind: "task", recordId: T }, peer));
    expect((listed.items as Row[]).map(item => item.filename).sort()).toEqual(["cli.bin", "evidence.bin"]);
    expect(listed.nextOffset).toBeNull();
    expect(value(await w.everywhere("attachment", { projectId: P, attachmentId: saved.id as string }, peer)))
      .toEqual({ attachment: saved, dataBase64: input.dataBase64, disposition: "attachment" });
    expect(value(await w.everywhere("attachment_policy", { projectId: P }, peer))).toMatchObject({ projectId: P, used: { bytes: 128 * 1024, files: 2 } });
    // Project B: concealed from an agent without a grant there; for its own operator the attachment of P is a missing one.
    expect(await w.http("attachment", { projectId: Q, attachmentId: saved.id as string }, bot)).toEqual(concealedRead);
    expect(await w.mcp("attachment_policy", { projectId: Q }, bot)).toEqual(concealedRead);
    for (const attachmentId of [saved.id as string, "missing-attachment"]) {
      expect(await w.http("attachment", { projectId: Q, attachmentId }, stranger), attachmentId).toEqual(concealedRead);
      expect(await w.mcp("attachment", { projectId: Q, attachmentId }, stranger), attachmentId).toEqual(concealedRead);
    }
    expect(await w.http("create_attachment", { ...input, projectId: Q, filename: "moved.bin" }, stranger)).toEqual(concealedWrite);
    // Every fresh upload once, attributed to its caller; the replay wrote and published nothing.
    expect(await w.attachmentRows()).toBe(2);
    expect(w.published).toEqual([P, P]);
    expect(await w.records()).toEqual(["u-cli operator completed", "u-http account:bot completed"]);
    expect(await w.legacyIdempotency()).toBe(0);
  });

  it("applies grant changes to reads, writes and retained retries on HTTP and MCP, never to the operator", async () => {
    const w = await operationsWorld();
    const bot = await w.agent("bot", [["operator", P]]), peer = await w.agent("peer", [["operator", P]]);
    const T = await w.task(peer);
    w.published.length = 0;
    const input = textUpload(T, "role.txt", "role");
    const first = await w.mcp("create_attachment", input, bot, "r-1");
    expect(written(first)).toMatchObject({ size: 4, createdBy: "bot" });
    expect(await w.http("create_attachment", input, bot, "r-1")).toEqual(first);
    const policy = value(await w.http("attachment_policy", { projectId: P }, bot));
    expect(policy).toMatchObject({ used: { bytes: 4, files: 1 } });
    const manifest = { projectId: P, recordKind: "task", recordId: T, files: [{ filename: "next.txt", size: 1, sha256: sha("n") }] };
    expect(value(await w.mcp("check_attachment_batch", manifest, bot))).toMatchObject({ accepted: true });
    // Reduced to a reader: reads stay; the identical retry and the preflight, which needs both permissions, are refused, never replayed.
    await w.revoke("bot"); await w.grant("bot", "reader", P);
    expect(value(await w.mcp("attachment_policy", { projectId: P }, bot))).toEqual(policy);
    expect(await w.http("create_attachment", input, bot, "r-1")).toEqual(forbiddenWrite);
    expect(await w.mcp("create_attachment", input, bot, "r-1")).toEqual(forbiddenWrite);
    expect(await w.http("check_attachment_batch", manifest, bot)).toEqual(forbiddenRead);
    // Revoked: concealed on both transports, the retained retry included.
    await w.revoke("bot");
    expect(await w.http("attachment_policy", { projectId: P }, bot)).toEqual(concealedRead);
    expect(await w.mcp("attachments", { projectId: P, recordKind: "task", recordId: T }, bot)).toEqual(concealedRead);
    expect(await w.mcp("create_attachment", input, bot, "r-1")).toEqual(concealedWrite);
    // A read grant on project B answers there only.
    await w.grant("bot", "reader", Q);
    expect(value(await w.mcp("attachment_policy", { projectId: Q }, bot))).toMatchObject({ projectId: Q, used: { bytes: 0, files: 0 } });
    expect(await w.http("attachment_policy", { projectId: P }, bot)).toEqual(concealedRead);
    // Another account and the operator are unaffected.
    expect(value(await w.mcp("attachment_policy", { projectId: P }, peer))).toEqual(policy);
    expect(value(await w.cli("attachment_policy", { projectId: P }))).toEqual(policy);
    // Restored: the retained answer again, with no second effect.
    await w.grant("bot", "operator", P);
    expect(await w.http("create_attachment", input, bot, "r-1")).toEqual(first);
    expect(await w.records()).toEqual(["r-1 account:bot completed"]);
    expect(await w.attachmentRows()).toBe(1);
    expect(w.published).toEqual([P]);
  });

  it("preflights a whole manifest above 1 MiB with one answer on HTTP, MCP and the CLI, writing nothing", async () => {
    const w = await operationsWorld();
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task(bot);
    const manifest = { projectId: P, recordKind: "task", recordId: T,
      files: Array.from({ length: 5001 }, (_, index) => ({ filename: `${"proof".repeat(35)}-${index}.txt`, size: 1, sha256: "a".repeat(64) })) };
    expect(Buffer.byteLength(JSON.stringify(manifest))).toBeGreaterThan(1024 * 1024);
    const checked = value(await w.everywhere("check_attachment_batch", manifest, bot));
    expect(checked).toMatchObject({ accepted: false, incoming: { bytes: 5001, files: 5001 }, replayedFiles: [], reservesCapacity: false, atomicUpload: false,
      violations: [expect.objectContaining({ constraint: "projectFiles" })] });
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.records()).toEqual([]);
  }, 30_000);

  it("admits one of two concurrent HTTP uploads after non-reserving preflights and replays the winner", async () => {
    const w = await operationsWorld("better-auth", { fileBytes: 10, projectBytes: 10, projectFiles: 1 });
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task(bot);
    const data = Buffer.alloc(10);
    const keys = ["left", "right"];
    const uploads = keys.map(key => ({ projectId: P, recordKind: "task", recordId: T, filename: `${key}.bin`, mediaType: "application/octet-stream", dataBase64: data.toString("base64") }));
    for (const upload of uploads) {
      const files = [{ filename: upload.filename, size: 10, sha256: sha(data) }];
      expect(value(await w.mcp("check_attachment_batch", { projectId: P, recordKind: "task", recordId: T, files }, bot)).accepted).toBe(true);
    }
    const answers = await Promise.all(uploads.map((upload, index) => w.http("create_attachment", upload, bot, keys[index])));
    expect(answers.map(answer => answer.ok).sort()).toEqual([false, true]);
    const winner = answers.findIndex(answer => answer.ok);
    expect(answers[1 - winner]).toMatchObject(overLimit);
    expect(await w.http("create_attachment", uploads[winner], bot, keys[winner])).toEqual(answers[winner]);
    expect(value(await w.mcp("attachment_policy", { projectId: P }, bot))).toMatchObject({ used: { bytes: 10, files: 1 } });
    expect(await w.attachmentRows()).toBe(1);
  });

  it("carries the advertised 10 MiB file boundary through MCP and refuses one extra decoded byte", async () => {
    const w = await operationsWorld();
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task(bot);
    const input = { projectId: P, recordKind: "task", recordId: T, filename: "boundary.bin", mediaType: "application/octet-stream", dataBase64: Buffer.alloc(10 * 1024 * 1024, 7).toString("base64") };
    const saved = await w.mcp("create_attachment", input, bot, "boundary");
    expect(written(saved)).toMatchObject({ size: 10 * 1024 * 1024 });
    expect(await w.mcp("create_attachment", input, bot, "boundary")).toEqual(saved);
    expect(await w.mcp("create_attachment", { ...input, dataBase64: Buffer.alloc(10 * 1024 * 1024 + 1, 7).toString("base64") }, bot, "over-file")).toMatchObject(overLimit);
    expect(await w.attachmentRows()).toBe(1);
  }, 30_000);

  it("shares capacity and preflight across HTTP, MCP and the CLI, refuses invalid content and documents preparation", async () => {
    const w = await operationsWorld("better-auth", { fileBytes: 10, projectBytes: 10, projectFiles: 1 });
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task(bot);
    const policy = value(await w.everywhere("attachment_policy", { projectId: P }, bot));
    expect(policy).toMatchObject({ projectId: P, limits: { fileBytes: 10, projectBytes: 10, projectFiles: 1 }, used: { bytes: 0, files: 0 } });
    const manifest = { projectId: P, recordKind: "task", recordId: T, files: [{ filename: "proof.txt", size: 1, sha256: "a".repeat(64) }] };
    expect(value(await w.everywhere("check_attachment_batch", manifest, bot))).toMatchObject({ accepted: true, violations: [] });
    const exceeded = { ...manifest, files: [{ ...manifest.files[0], size: 11 }] };
    expect(value(await w.mcp("check_attachment_batch", exceeded, bot)))
      .toMatchObject({ accepted: false, violations: [expect.objectContaining({ constraint: "fileBytes" }), expect.objectContaining({ constraint: "projectBytes" })] });
    expect(await w.http("attachment_policy", { projectId: Q }, bot)).toEqual(concealedRead);
    // The catalogue documents the preparation: canonical base64 and the preflight of the whole set.
    const tools = (await (await w.client(bot)).listTools()).tools;
    const upload = tools.find(tool => tool.name === "knowledge_create_attachment");
    expect(upload?.description).toContain("canonical padded base64");
    expect(upload?.description).toContain("check_attachment_batch");
    expect(upload?.inputSchema.properties).toHaveProperty("idempotencyKey");
    expect(tools.find(tool => tool.name === "knowledge_check_attachment_batch")?.inputSchema.properties).not.toHaveProperty("idempotencyKey");
    // Invalid content, refused before anything is written: empty data, and a digest that does not match the content.
    const empty = { projectId: P, recordKind: "task", recordId: T, filename: "empty", mediaType: "text/plain", dataBase64: "" };
    const invalid = await w.http("create_attachment", empty, bot, "empty");
    expect(invalid).toMatchObject({ ok: false, error: { category: "invalid_request", status: 400 } });
    expect(await w.mcp("create_attachment", empty, bot, "empty-mcp")).toEqual(invalid);
    const data = Buffer.alloc(10);
    const mismatch = await w.http("create_attachment", { ...empty, filename: "digest", dataBase64: data.toString("base64"), sha256: "0".repeat(64) }, bot, "digest");
    expect(mismatch).toMatchObject({ ok: false, error: { category: "invalid_request", status: 400, reason: "invalid_input", effect: "not_started" } });
    expect(await w.attachmentRows()).toBe(0);
    // One upload fills the project; the next one is the same refusal on every transport.
    const proof = { ...empty, filename: "proof", dataBase64: data.toString("base64") };
    expect(written(await w.http("create_attachment", proof, bot, "proof"))).toMatchObject({ size: 10 });
    const rejected = { ...proof, filename: "second" };
    const refused = await w.http("create_attachment", rejected, bot, "over");
    expect(refused).toMatchObject(overLimit);
    expect(await w.mcp("create_attachment", rejected, bot, "over-mcp")).toEqual(refused);
    expect(await w.cli("create_attachment", rejected, "over-cli")).toEqual(refused);
    expect(value(await w.everywhere("attachment_policy", { projectId: P }, bot))).toMatchObject({ used: { bytes: 10, files: 1 }, remaining: { bytes: 0, files: 0 } });
    // Grant loss conceals the policy and the preflight.
    await w.revoke("bot");
    expect(await w.mcp("attachment_policy", { projectId: P }, bot)).toEqual(concealedRead);
    expect(await w.mcp("check_attachment_batch", manifest, bot)).toEqual(concealedRead);
    expect(await w.attachmentRows()).toBe(1);
  });

  it("token mode accepts the installation token alone on the attachment operations, never an agent token", async () => {
    const w = await operationsWorld("token");
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task(w.installationToken);
    const policy = await w.http("attachment_policy", { projectId: P }, w.installationToken);
    expect(value(policy)).toMatchObject({ projectId: P, used: { bytes: 0, files: 0 } });
    expect(await w.mcp("attachment_policy", { projectId: P }, w.installationToken)).toEqual(policy);
    const saved = written(await w.mcp("create_attachment", textUpload(T, "installation.txt", "installation"), w.installationToken, "t-1"));
    expect(saved).toMatchObject({ size: 12, createdBy: "installation" });
    // The agent token, granted on the project, is no credential in this mode: refused before any operation runs.
    const unauthenticated = { ok: false, error: { category: "unauthenticated", status: 401 } };
    expect(await w.http("attachment_policy", { projectId: P }, bot)).toMatchObject(unauthenticated);
    expect(await w.mcp("attachment_policy", { projectId: P }, bot)).toMatchObject(unauthenticated);
    expect(await w.http("attachment", { projectId: P, attachmentId: saved.id as string }, bot)).toMatchObject(unauthenticated);
    expect(await w.http("create_attachment", textUpload(T, "agent.txt", "agent"), bot, "t-2")).toMatchObject(unauthenticated);
    expect(await w.mcp("create_attachment", textUpload(T, "agent.txt", "agent"), bot, "t-3")).toMatchObject(unauthenticated);
    expect(await w.attachmentRows()).toBe(1);
    expect(await w.records()).toEqual(["t-1 installation completed"]);
  });
});
