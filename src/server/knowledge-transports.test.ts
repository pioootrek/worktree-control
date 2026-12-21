// test-tier: heavy (network listeners)
import { ownedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "./sqlite-store";
import { scopedAgent, tokenModeIdentity } from "./infrastructure/sqlite/fixtures/token-mode-identity";
import { KnowledgeAttachmentService, KnowledgeService } from "./modules/knowledge";
import { LegacyKnowledgeContentService } from "./modules/knowledge/legacy-content-fixture";
import { ControlService } from "./control-service";
import { ProcessManager } from "./process-manager";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { EventStream } from "./events";
import { DirectoryBrowser } from "./directory-browser";
import { runIdentityCommand } from "../cli/identity-management";
import { runKnowledgeCommand } from "../cli/knowledge-management";
import { writeServiceAccess } from "../cli/service-access";
import type { AppPaths } from "./paths";
import type { KnowledgePermission } from "./modules/identity";
import type { KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import { knowledgeSchemas, legacyKnowledgeSchemas, type KnowledgeOperation } from "@/shared/contracts/knowledge";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(clock?: () => string, limits?: import("@/shared/contracts/knowledge-attachments").KnowledgeAttachmentLimits) {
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
  const attachmentDirectory=join(directory,"attachments"); const attachmentService=new KnowledgeAttachmentService(store,identity,attachmentDirectory,limits);
  const knowledge = new KnowledgeService(store, identity, undefined, undefined, events.publishKnowledge,attachmentService);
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
  return { store, identity, knowledge, seed, installationToken, installation, project, privateProject, agents, agentTokens, tokens, clients, base, http, call, paths, git, service, events, legacy: legacyKnowledgeAccess(store, clock), databasePath: join(directory, "state.sqlite3") };
}

/**
 * Test-only writers for the legacy Knowledge grant and role rows that the
 * legacy Knowledge router still reads until D3-2. Their administration was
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
 * A task to attach files to. The legacy routes no longer create content
 * (D3-2b), so the fixture writes it through the test-only legacy content
 * fixture as the installation, never through a transport under test.
 */
function seedTask(f: Fixture, title: string) {
  return f.seed.createTask(f.project.id, { title, description: title }, { idempotencyKey: `seed-${title}` }, f.installation).value;
}

const textUpload = (projectId: string, recordId: string, filename: string, content: string, idempotencyKey: string) =>
  ({ projectId, recordKind: "task", recordId, filename, mediaType: "text/plain", dataBase64: Buffer.from(content).toString("base64"), idempotencyKey });

/** Rows 7.1–7.29 less the attachment family and project lifecycle: 26 content operations, thread creation and the two project reads. */
const RETIRED = ["create_thread", "project", "projects", ...knowledgeContentNames] as const;

describe("real knowledge HTTP, MCP and CLI", () => {
  it("serves exactly the eight remaining operations and refuses every retired one after authentication with no effect", async () => {
    const f = await setup(), projectId = f.project.id;
    const thread = f.seed.createThread(projectId, { title: "Seed", body: "Seed" }, { idempotencyKey: "seed-thread" }, f.installation).value;
    const task = seedTask(f, "Retired");
    expect(RETIRED).toHaveLength(29);
    expect(Object.keys(legacyKnowledgeSchemas)).toHaveLength(8);
    expect(new Set([...RETIRED, ...Object.keys(legacyKnowledgeSchemas)])).toEqual(new Set(Object.keys(knowledgeSchemas)));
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
    };
    for (const [name, input] of Object.entries(valid)) expect(knowledgeSchemas[name as KnowledgeOperation].safeParse(input).success, name).toBe(true);
    const snapshot = () => {
      const db = ownedFixtureDatabase(f.store);
      try {
        return {
          history: db.prepare("SELECT count(*) AS count FROM knowledge_history").get(),
          tasks: f.store.listTasks(projectId, 100, 0, {}).items, threads: f.store.listThreads(projectId, 100, 0, {}).items,
          replies: f.store.listReplies(projectId, thread.id, 100, 0).items, project: f.store.getKnowledgeProject(projectId),
        };
      } finally { db.close(); }
    };
    const before = snapshot();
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
    expect(authorize).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    for (const client of f.clients) {
      const names = (await client.listTools()).tools.map(tool => tool.name).filter(name => name.startsWith("knowledge_")).sort();
      expect(names).toEqual(Object.keys(legacyKnowledgeSchemas).map(name => `knowledge_${name}`).sort());
    }
    // Positive control for the same spy: a remaining operation is dispatched on both transports.
    expect((await f.http("attachment_policy", { projectId }, f.agentTokens[0])).status).toBe(200);
    expect((await f.call(1, "attachment_policy", { projectId })).value).toHaveProperty("limits");
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ principalId: f.agents[0] }), projectId, "attachments:read", { allowArchived: true });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ principalId: f.agents[1] }), projectId, "attachments:read", { allowArchived: true });
    authorize.mockRestore();
    expect(f.store.listProjects()).toEqual([]);
    expect(f.git.list).not.toHaveBeenCalled();
    expect((await f.clients[0].listTools()).tools.some(tool => tool.name === "claim_project")).toBe(false);
  });

  it("applies role changes to attachment reads, writes and cached retries across HTTP, MCP and online CLI", async () => {
    const f = await setup(), projectId = f.project.id, principalId = f.agents[0];
    const task = seedTask(f, "Role");
    const input = textUpload(projectId, task.id, "role.txt", "role", "role-retry");
    expect((await f.call(0, "create_attachment", input)).value).toMatchObject({ replayed: false, value: { size: 4 } });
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
    const policy = { projectId };
    expect((await f.http("attachment_policy", policy, f.agentTokens[0])).status).toBe(200);
    // The stored role the legacy Knowledge router still reads, written by the test-only store writer.
    f.legacy.role(principalId, projectId, "reader", 0);
    expect(() => f.legacy.role(principalId, projectId, "reader", 0)).toThrow("Stale");
    const read = await (await f.http("attachment_policy", policy, f.agentTokens[0])).json();
    expect(read).toMatchObject({ used: { bytes: 4, files: 1 } });
    expect((await f.call(0, "attachment_policy", policy)).value).toEqual(read);
    const lines: string[] = [];
    const cli = { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: (line: string) => lines.push(line) };
    await runKnowledgeCommand(["attachment_policy", "--json", JSON.stringify(policy)], f.paths, cli);
    expect(JSON.parse(lines.pop()!)).toEqual(read);
    // The reader role keeps attachments:read and drops attachments:write: the identical retry is refused, never replayed.
    expect((await f.http("create_attachment", input, f.agentTokens[0])).status).toBe(403);
    expect((await f.call(0, "create_attachment", input)).value.code).toBe("knowledge_forbidden");
    await expect(runKnowledgeCommand(["create_attachment", "--json", JSON.stringify(input)], f.paths, cli)).rejects.toThrow("knowledge_forbidden");
    expect((await f.call(0, "attachment_policy", { projectId: f.privateProject.id })).value.code).toBe("knowledge_forbidden");
    // The removed CLI command is unknown before any request; the binding stays until the test writer revokes it.
    await expect(runIdentityCommand(["revoke-knowledge-role", "--principal-id", principalId, "--project-id", projectId, "--expected-revision", "1"], f.paths,
      { environment: { WORKTREE_CONTROL_TOKEN: f.installationToken }, write: () => {} })).rejects.toThrow("Available identity commands");
    expect(f.store.getKnowledgeRoleBinding(principalId, projectId)).toMatchObject({ role: "reader", revision: 1, revokedAt: null });
    f.legacy.revokeRole(principalId, projectId, 1);
    expect((await f.call(0, "attachment_policy", policy)).value.code).toBe("knowledge_forbidden");
    expect((await f.http("attachment_policy", policy, f.agentTokens[0])).status).toBe(403);
    await expect(runKnowledgeCommand(["attachment_policy", "--json", JSON.stringify(policy)], f.paths, cli)).rejects.toThrow("knowledge_forbidden");
    f.legacy.grant(principalId, f.privateProject.id, ["attachments:read"]);
    expect((await f.call(0, "attachment_policy", { projectId: f.privateProject.id })).value).toMatchObject({ used: { bytes: 0, files: 0 } });
    // Another caller's authority and existing MCP session are unaffected.
    expect((await f.call(1, "attachment_policy", policy)).value).toEqual(read);
    expect((await f.clients[0].listTools()).tools.some(t => t.name.includes("knowledge_role"))).toBe(false);
  });

  it("preflights a whole manifest above 1 MiB consistently across transports", async () => {
    const f = await setup(), projectId = f.project.id;
    const task = seedTask(f, "Manifest");
    const input = { projectId, recordKind: "task", recordId: task.id,
      files: Array.from({ length: 5001 }, (_, index) => ({ filename: `${"proof".repeat(35)}-${index}.txt`, size: 1, sha256: "a".repeat(64) })) };
    expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(1024 * 1024);
    const http = await (await f.http("check_attachment_batch", input)).json();
    expect(http).toMatchObject({ incoming: { bytes: 5001, files: 5001 }, accepted: false, violations: [expect.objectContaining({ constraint: "projectFiles" })] });
    expect((await f.call(0, "check_attachment_batch", input)).value).toEqual(http);
    const lines: string[] = [];
    await runKnowledgeCommand(["check_attachment_batch", "--json", JSON.stringify(input)], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: line => lines.push(line) });
    expect(JSON.parse(lines[0])).toEqual(http);
  });

  it("admits one of two concurrent HTTP writes after non-reserving preflights and replays the winner", async () => {
    const f = await setup(undefined, { fileBytes: 10, projectBytes: 10, projectFiles: 1 }), projectId = f.project.id;
    const task = seedTask(f, "Race");
    const uploads = ["left", "right"].map(key => ({ projectId, recordKind: "task", recordId: task.id, filename: `${key}.bin`, mediaType: "application/octet-stream", dataBase64: Buffer.alloc(10).toString("base64"), idempotencyKey: key }));
    for (const upload of uploads) {
      expect((await f.call(0, "check_attachment_batch", { projectId, recordKind: "task", recordId: task.id, files: [{ filename: upload.filename, size: 10, sha256: "a".repeat(64) }] })).value.accepted).toBe(true);
    }
    const responses = await Promise.all(uploads.map(upload => f.http("create_attachment", upload)));
    expect(responses.map(response => response.status).sort()).toEqual([200, 413]);
    const winner = responses.findIndex(response => response.status === 200);
    expect((await (await f.http("create_attachment", uploads[winner])).json()).replayed).toBe(true);
    expect((await f.call(1, "attachment_policy", { projectId })).value.used).toEqual({ bytes: 10, files: 1 });
  });
  it("carries the advertised 10 MiB file boundary through MCP and rejects one extra decoded byte", async () => {
    const f = await setup(), projectId = f.project.id;
    const task = seedTask(f, "Boundary");
    const input = { projectId, recordKind: "task", recordId: task.id, filename: "boundary.bin", mediaType: "application/octet-stream", dataBase64: Buffer.alloc(10 * 1024 * 1024, 7).toString("base64"), idempotencyKey: "boundary" };
    const saved = await f.call(0, "create_attachment", input);
    expect(saved.result.isError).not.toBe(true); expect(saved.value.value.size).toBe(10 * 1024 * 1024);
    expect((await f.call(0, "create_attachment", input)).value.replayed).toBe(true);
    expect((await f.call(0, "create_attachment", { ...input, dataBase64: Buffer.alloc(10 * 1024 * 1024 + 1, 7).toString("base64"), idempotencyKey: "over-file" })).value).toMatchObject({ code: "limit_exceeded", details: { violations: [expect.objectContaining({ constraint: "fileBytes", incoming: 10 * 1024 * 1024 + 1 })] } });
  }, 20000);
  it("shares capacity/preflight across HTTP, MCP and CLI, checks grants and documents preparation", async () => {
    const f = await setup(undefined, { fileBytes: 10, projectBytes: 10, projectFiles: 1 }), projectId = f.project.id;
    const task = seedTask(f, "Proof");
    const policy = await (await f.http("attachment_policy", { projectId })).json();
    expect((await f.call(0, "attachment_policy", { projectId })).value).toEqual(policy);
    const lines: string[] = [];
    await runKnowledgeCommand(["attachment_policy", "--json", JSON.stringify({ projectId })], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: line => lines.push(line) });
    expect(JSON.parse(lines[0])).toEqual(policy);
    const input = { projectId, recordKind: "task", recordId: task.id, files: [{ filename: "proof.txt", size: 1, sha256: "a".repeat(64) }] };
    const checked = await (await f.http("check_attachment_batch", input)).json();
    expect((await f.call(1, "check_attachment_batch", input)).value).toEqual(checked);
    await runKnowledgeCommand(["check_attachment_batch", "--json", JSON.stringify(input)], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: line => lines.push(line) });
    expect(JSON.parse(lines[1])).toEqual(checked);
    const exceeded = { ...input, files: [{ ...input.files[0], size: policy.limits.projectBytes + 1 }] };
    expect((await f.call(0, "check_attachment_batch", exceeded)).value).toMatchObject({ accepted: false, violations: [expect.objectContaining({ constraint: "fileBytes" }), expect.objectContaining({ constraint: "projectBytes" })] });
    expect((await f.http("attachment_policy", { projectId: f.privateProject.id }, f.agentTokens[0])).status).toBe(403);
    const tools = (await f.clients[0].listTools()).tools;
    expect(tools.find(tool => tool.name === "knowledge_create_attachment")?.description).toContain("canonical padded RFC 4648 base64");
    expect(tools.find(tool => tool.name === "knowledge_check_attachment_batch")?.annotations?.readOnlyHint).toBe(true);
    const empty = { projectId, recordKind: "task", recordId: task.id, filename: "empty", mediaType: "text/plain", dataBase64: "", idempotencyKey: "empty" };
    expect((await f.call(0, "create_attachment", empty)).value.code).toBe("invalid_request");
    expect((await f.http("create_attachment", empty)).status).toBe(400);
    const upload = { ...empty, filename: "proof", dataBase64: Buffer.alloc(10).toString("base64"), idempotencyKey: "proof" };
    expect((await f.http("create_attachment", upload)).status).toBe(200);
    const rejected = { ...upload, idempotencyKey: "over" };
    const response = await f.http("create_attachment", rejected), failure = await response.json();
    expect(response.status).toBe(413);
    expect((await f.call(0, "create_attachment", rejected)).value).toEqual(failure);
    await expect(runKnowledgeCommand(["create_attachment", "--json", JSON.stringify(rejected)], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] } })).rejects.toThrow(JSON.stringify(failure));
    expect(failure.details.violations.map((item: { constraint: string }) => item.constraint)).toEqual(["projectBytes", "projectFiles"]);
    f.legacy.revokeGrant(f.agents[0], projectId);
    expect((await f.call(0, "attachment_policy", { projectId })).value.code).toBe("knowledge_forbidden");
    expect((await f.call(0, "check_attachment_batch", input)).value.code).toBe("knowledge_forbidden");
  });
  it("accepts, lists and downloads a bounded attachment through real HTTP, MCP and CLI transports", async () => {
    const f = await setup(), projectId = f.project.id, task = seedTask(f, "Target");
    const input = { projectId, recordKind: "task", recordId: task.id, filename: "evidence.bin", mediaType: "application/octet-stream", dataBase64: Buffer.alloc(64 * 1024, 7).toString("base64"), idempotencyKey: "http-file" };
    const uploaded = await f.http("create_attachment", input); expect(uploaded.status).toBe(200);
    const saved = (await uploaded.json()).value as { id: string; size: number };
    expect(saved.size).toBe(64 * 1024);
    await runKnowledgeCommand(["create_attachment", "--json", JSON.stringify({ ...input, idempotencyKey: "cli-file", filename: "cli.bin" })], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: () => {} });
    const list = { projectId, recordKind: "task", recordId: task.id };
    const listed = await (await f.http("attachments", list, f.agentTokens[1])).json();
    expect(listed.items.map((item: { filename: string }) => item.filename).sort()).toEqual(["cli.bin", "evidence.bin"]);
    expect((await f.call(0, "attachments", list)).value).toEqual(listed);
    const download = await f.call(1, "attachment", { projectId, attachmentId: saved.id });
    expect(download.value).toMatchObject({ attachment: { id: saved.id }, dataBase64: input.dataBase64 });
    expect(await (await f.http("attachment", { projectId, attachmentId: saved.id })).json()).toEqual(download.value);
    expect((await f.http("attachment", { projectId: f.privateProject.id, attachmentId: saved.id }, f.agentTokens[0])).status).toBe(403);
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
    const policy = { projectId };
    expect((await f.http("attachment_policy", { projectId: f.privateProject.id }, f.agentTokens[0])).status).toBe(403);
    expect((await f.http("attachment_policy", policy, "legacy")).status).toBe(401);
    expect((await f.http("attachment_policy", policy, f.agentTokens[0], "https://foreign.test")).status).toBe(403);
    const file = textUpload(projectId, task.id, "scope.txt", "scope", "scope-file");
    expect((await f.call(0, "create_attachment", file)).value.replayed).toBe(false);
    const revision = f.store.getKnowledgeProject(projectId)!.revision;
    const archive = { projectId, expectedRevision: revision, idempotencyKey: "archive" };
    const archived = await f.http("archive_project", archive, f.agentTokens[0]);
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ replayed: false, value: { id: projectId, status: "archived", revision: revision + 1 } });
    expect(await (await f.http("archive_project", archive, f.agentTokens[0])).json()).toMatchObject({ replayed: true });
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
    expect((await f.http("attachment_policy", { projectId, author: "human:owner" })).status).toBe(400);
    expect((await f.http("attachment_policy", { projectId: "x".repeat(70_000) })).status).toBe(413);
    f.legacy.revokeGrant(f.agents[0], projectId);
    const replay = await f.call(0, "create_attachment", file);
    expect(replay.result.isError).toBe(true); expect(replay.value.code).toBe("knowledge_forbidden");
    expect((await f.call(0, "attachment_policy", policy)).value.code).toBe("knowledge_forbidden");
    await expect(runKnowledgeCommand(["attachment_policy", "--json", JSON.stringify(policy)], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: () => undefined })).rejects.toThrow("knowledge_forbidden");
  });
});
