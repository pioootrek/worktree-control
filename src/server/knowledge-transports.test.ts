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
import type { KnowledgeTask, KnowledgeThread, KnowledgePage } from "@/shared/contracts/knowledge";
import { importedRecordId } from "./infrastructure/sqlite/knowledge-thread-presentation";
import type { KnowledgeTaskContext } from "@/shared/contracts/knowledge-memory";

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
  return { store, identity, installationToken, installation, project, privateProject, agents, agentTokens, tokens, clients, base, http, call, paths, git, service, events, legacy: legacyKnowledgeAccess(store, clock), databasePath: join(directory, "state.sqlite3") };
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

describe("real knowledge HTTP, MCP and CLI", () => {
  it("applies role changes to discovery, writes and cached retries across HTTP, MCP and online CLI", async () => {
    const f = await setup(), projectId = f.project.id, principalId = f.agents[0];
    const input = { projectId, title: "Before downgrade", description: "test", idempotencyKey: "role-retry" };
    expect((await f.call(0, "create_task", input)).value.value.title).toBe(input.title);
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
    expect((await f.http("projects", {}, f.agentTokens[0])).status).toBe(200);
    // The stored role the legacy Knowledge router still reads, written by the test-only store writer.
    f.legacy.role(principalId, projectId, "reader", 0);
    expect(() => f.legacy.role(principalId, projectId, "reader", 0)).toThrow("Stale");
    const projects = await (await f.http("projects", {}, f.agentTokens[0])).json();
    expect(projects.items).toEqual([expect.objectContaining({ id: projectId, writable: false })]);
    expect((await f.call(0, "projects", {})).value).toEqual(projects);
    const lines: string[] = [];
    const cli = { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: (line: string) => lines.push(line) };
    await runKnowledgeCommand(["projects", "--json", "{}"], f.paths, cli);
    expect(JSON.parse(lines.pop()!)).toEqual(projects);
    expect((await f.http("create_task", input, f.agentTokens[0])).status).toBe(403);
    expect((await f.call(0, "create_task", input)).value.code).toBe("knowledge_forbidden");
    await expect(runKnowledgeCommand(["create_task", "--json", JSON.stringify(input)], f.paths, cli)).rejects.toThrow();
    expect((await f.call(0, "project", { projectId: f.privateProject.id })).value.code).toBe("knowledge_forbidden");
    // The removed CLI command is unknown before any request; the binding stays until the test writer revokes it.
    await expect(runIdentityCommand(["revoke-knowledge-role", "--principal-id", principalId, "--project-id", projectId, "--expected-revision", "1"], f.paths,
      { environment: { WORKTREE_CONTROL_TOKEN: f.installationToken }, write: () => {} })).rejects.toThrow("Available identity commands");
    expect(f.store.getKnowledgeRoleBinding(principalId, projectId)).toMatchObject({ role: "reader", revision: 1, revokedAt: null });
    f.legacy.revokeRole(principalId, projectId, 1);
    expect((await f.call(0, "projects", {})).value.items).toEqual([]);
    expect((await f.http("project", { projectId }, f.agentTokens[0])).status).toBe(403);
    await expect(runKnowledgeCommand(["project", "--json", JSON.stringify({ projectId })], f.paths, cli)).rejects.toThrow();
    f.legacy.grant(principalId, f.privateProject.id, ["knowledge:read"]);
    const page = (await f.call(0, "projects", { limit: 1 })).value;
    expect(page).toMatchObject({ items: [expect.objectContaining({ id: f.privateProject.id, writable: false })], nextOffset: null });
    // Another caller's authority and existing MCP session are unaffected.
    expect((await f.call(1, "projects", {})).value.items).toEqual([expect.objectContaining({ id: projectId, writable: true })]);
    expect((await f.clients[0].listTools()).tools.some(t => t.name.includes("knowledge_role"))).toBe(false);
  });

  it("shares exact provenance filtering, pagination and authorization across HTTP, MCP and CLI", async () => {
    const f = await setup(), projectId = f.project.id, sourceId = "fixture", sourcePath = "docs/backlog/feature/A.json";
    const threadId = importedRecordId(projectId, sourceId, sourcePath, "thread");
    const taskId = importedRecordId(projectId, sourceId, sourcePath, "task");
    const ids = [threadId, taskId, importedRecordId(projectId, sourceId, sourcePath, "task-thread")];
    const knowledge = new KnowledgeService(f.store, f.identity, () => "2026-10-27T09:00:00.000Z", () => ids.shift()!);
    knowledge.createThread(projectId, { title: "Discussion", body: "Context" }, { idempotencyKey: "legacy-thread" }, f.installation);
    knowledge.createTaskFromThread(projectId, threadId, { title: "Task", description: "Deliver" }, { idempotencyKey: "legacy-task" }, f.installation);
    const db = ownedFixtureDatabase(f.store);
    db.prepare(`INSERT INTO knowledge_import_sources
      (id,project_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,created_at,target_revision)
      VALUES ('legacy-source',?,?, '/source',?,?, 'A',?,2,'task',?,?,1)`)
      .run(projectId, sourceId, "d".repeat(40), sourcePath, "a".repeat(64), taskId, "2026-10-27T09:00:00.000Z");
    db.close();
    const search = async (input: Record<string, unknown>) => {
      const http = await (await f.http("search", input, f.agentTokens[0])).json();
      expect((await f.call(0, "search", input)).value).toEqual(http);
      const lines: string[] = [];
      await runKnowledgeCommand(["search", "--json", JSON.stringify(input)], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: line => lines.push(line) });
      expect(JSON.parse(lines[0])).toEqual(http);
      return http;
    };
    expect(await search({ projectId, legacyId: "A", limit: 1 })).toMatchObject({ items: [{ id: taskId, kind: "task" }], nextOffset: 1 });
    expect(await search({ projectId, legacyId: "A", limit: 1, offset: 1 })).toMatchObject({ items: [{ id: threadId, kind: "thread" }], nextOffset: null });
    expect(await search({ projectId, legacyId: "missing" })).toEqual({ items: [], nextOffset: null });
    const input = { projectId: f.privateProject.id, legacyId: "A", includeInactive: true };
    expect((await f.http("search", input, f.agentTokens[0])).status).toBe(403);
    expect((await f.call(0, "search", input)).value.code).toBe("knowledge_forbidden");
    await expect(runKnowledgeCommand(["search", "--json", JSON.stringify(input)], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] } })).rejects.toThrow();
    const project = f.store.getKnowledgeProject(projectId)!;
    knowledge.archiveProject(projectId, project.revision, { idempotencyKey: "archive-legacy-project" }, f.installation);
    expect(await search({ projectId, legacyId: "A" })).toMatchObject({ items: [{ id: taskId }, { id: threadId }] });
  });

  it("shares opt-in supersession history and fingerprint checks across HTTP, MCP and CLI", async () => {
    const f = await setup(), projectId = f.project.id;
    f.legacy.grant(f.agents[0], projectId, ["knowledge:read", "knowledge:write", "knowledge:export"]);
    const task = (await f.call(0, "create_task", { projectId, title: "Task", description: "History", idempotencyKey: "history-task" })).value.value;
    const memory = { projectId, body: "Decision body", category: "decision", tags: [], legacyId: null, sources: [{ kind: "task", id: task.id, revision: task.revision }] };
    const a = (await f.call(0, "create_memory", { ...memory, title: "A", idempotencyKey: "a" })).value.value;
    const b = (await f.call(0, "create_memory", { ...memory, title: "B", idempotencyKey: "b" })).value.value;
    await f.call(0, "supersede_memory", { projectId, memoryId: a.id, expectedRevision: a.revision, replacementId: b.id, replacementRevision: b.revision, idempotencyKey: "replace" });
    expect((await f.http("approve_memory", { projectId, memoryId: b.id, expectedRevision: b.revision, idempotencyKey: "approve" })).status).toBe(200);
    const input = { projectId, taskId: task.id, limit: 1, offset: 0, includeSuperseded: true };
    const context = await (await f.http("task_context", input)).json() as KnowledgeTaskContext;
    expect(context.supersessionHistory?.chains[0]).toMatchObject({ decisionId: b.id, predecessors: [expect.objectContaining({ id: a.id, status: "superseded" })], truncated: false });
    const mcp = await f.call(0, "export_context", { ...input, format: "json" });
    expect(JSON.parse(mcp.value.content).supersessionHistory).toEqual(context.supersessionHistory);
    expect(mcp.value.fingerprint).toBe(context.fingerprint);
    const lines: string[] = [];
    await runKnowledgeCommand(["export_context", "--json", JSON.stringify({ ...input, format: "markdown" })], f.paths,
      { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: line => lines.push(line) });
    expect(JSON.parse(lines[0])).toMatchObject({ fingerprint: context.fingerprint, content: expect.stringContaining("## Superseded history") });
    expect((await f.call(0, "check_context_export", { ...input, fingerprint: context.fingerprint })).value.current).toBe(true);
    const tools = (await f.clients[0].listTools()).tools;
    for (const name of ["knowledge_task_context", "knowledge_export_context", "knowledge_check_context_export"]) {
      expect(tools.find(tool => tool.name === name)?.description).toContain("includeSuperseded");
      expect(tools.find(tool => tool.name === name)?.inputSchema.properties).toHaveProperty("includeSuperseded");
    }
    expect((await f.http("task_context", { ...input, includeSuperseded: "true" })).status).toBe(400);
    expect((await f.call(0, "task_context", { ...input, projectId: f.privateProject.id })).value.code).toBe("knowledge_forbidden");
    expect((await f.call(1, "export_context", { ...input, format: "json" })).value.code).toBe("knowledge_forbidden");
    f.legacy.revokeGrant(f.agents[0], projectId);
    expect((await f.call(0, "task_context", input)).value.code).toBe("knowledge_forbidden");
  });

  it("preflights a whole manifest above 1 MiB consistently across transports", async () => {
    const f = await setup(), projectId = f.project.id;
    const task = (await f.call(0, "create_task", { projectId, title: "Manifest", description: "Manifest", idempotencyKey: "manifest-task" })).value.value;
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
    const task = (await f.call(0, "create_task", { projectId, title: "Race", description: "Race", idempotencyKey: "race-task" })).value.value;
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
    const task = (await f.call(0, "create_task", { projectId, title: "Boundary", description: "Boundary", idempotencyKey: "boundary-task" })).value.value;
    const input = { projectId, recordKind: "task", recordId: task.id, filename: "boundary.bin", mediaType: "application/octet-stream", dataBase64: Buffer.alloc(10 * 1024 * 1024, 7).toString("base64"), idempotencyKey: "boundary" };
    const saved = await f.call(0, "create_attachment", input);
    expect(saved.result.isError).not.toBe(true); expect(saved.value.value.size).toBe(10 * 1024 * 1024);
    expect((await f.call(0, "create_attachment", input)).value.replayed).toBe(true);
    expect((await f.call(0, "create_attachment", { ...input, dataBase64: Buffer.alloc(10 * 1024 * 1024 + 1, 7).toString("base64"), idempotencyKey: "over-file" })).value).toMatchObject({ code: "limit_exceeded", details: { violations: [expect.objectContaining({ constraint: "fileBytes", incoming: 10 * 1024 * 1024 + 1 })] } });
  }, 20000);
  it("shares capacity/preflight across HTTP, MCP and CLI, checks grants and documents preparation", async () => {
    const f = await setup(undefined, { fileBytes: 10, projectBytes: 10, projectFiles: 1 }), projectId = f.project.id;
    const task = (await (await f.http("create_task", { projectId, title: "Proof", description: "Proof", idempotencyKey: "proof-task" })).json()).value;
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
  it("accepts a bounded attachment through real HTTP and CLI transports", async () => {
    const f=await setup(); const taskResponse=await f.http("create_task",{projectId:f.project.id,title:"Target",description:"Target",idempotencyKey:"target"});
    const task=(await taskResponse.json() as {value:{id:string}}).value;
    const input={projectId:f.project.id,recordKind:"task",recordId:task.id,filename:"evidence.bin",mediaType:"application/octet-stream",dataBase64:Buffer.alloc(64*1024,7).toString("base64"),idempotencyKey:"http-file"};
    const uploaded=await f.http("create_attachment",input); expect(uploaded.status).toBe(200);
    await runKnowledgeCommand(["create_attachment","--json",JSON.stringify({...input,idempotencyKey:"cli-file",filename:"cli.bin"})],f.paths,{environment:{WORKTREE_CONTROL_KNOWLEDGE_TOKEN:f.agentTokens[0]},write:()=>{}});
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

  it("shares the installation token and two agent sessions, retries once and leaves runtime untouched", async () => {
    const f = await setup();
    const projectId = f.project.id;
    const threadInput = { projectId, title: "Finding", body: "Evidence", idempotencyKey: "thread-key" };
    const created = await (await f.http("create_thread", threadInput)).json() as { value: KnowledgeThread };
    const listed = await f.call(0, "threads", { projectId });
    expect(listed.value.items).toHaveLength(1);
    expect(listed.value.items[0]).not.toHaveProperty("body");
    await f.call(0, "create_reply", { projectId, threadId: created.value.id, body: "Agent A confirms", idempotencyKey: "reply-A" });
    const input = { projectId, threadId: created.value.id, title: "Fix", description: "Details", idempotencyKey: "task-B" };
    const first = await f.call(1, "task_from_thread", input);
    const retry = await f.call(1, "task_from_thread", input);
    expect(retry.value).toEqual({ ...first.value, replayed: true });
    const lines: string[] = [];
    await runKnowledgeCommand(["tasks", "--json", JSON.stringify({ projectId })], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: line => lines.push(line) });
    expect((JSON.parse(lines[0]) as KnowledgePage<KnowledgeTask>).items).toHaveLength(1);
    await runKnowledgeCommand(["create_reply", "--json", JSON.stringify({ projectId, threadId: created.value.id, body: "CLI confirms", idempotencyKey: "cli" })], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[1] }, write: () => undefined });
    expect((await (await f.http("replies", { projectId, threadId: created.value.id })).json()).items).toHaveLength(2);
    const relation = await f.call(0, "relations", { projectId, recordKind: "task", recordId: first.value.value.task.id });
    expect(relation.value.items[0].targetId).toBe(created.value.id);
    expect(f.store.listProjects()).toEqual([]);
    expect(f.git.list).not.toHaveBeenCalled();
    expect((await f.clients[0].listTools()).tools.some(tool => tool.name === "claim_project")).toBe(false);
  });

  it("enforces project scope, current grants, conflicts, strict input and byte limits", async () => {
    const f = await setup(); const projectId = f.project.id;
    const input = { projectId, title: "Task", description: "Original", idempotencyKey: "create" };
    const task = (await f.call(0, "create_task", input)).value.value as KnowledgeTask;
    expect((await f.call(0, "projects", {})).value.items.map((p: { id: string }) => p.id)).toEqual([projectId]);
    expect((await f.http("tasks", { projectId: f.privateProject.id }, f.agentTokens[0])).status).toBe(403);
    expect((await f.http("tasks", { projectId }, "legacy")).status).toBe(401);
    expect((await f.http("tasks", { projectId }, f.agentTokens[0], "https://foreign.test")).status).toBe(403);
    const edit = { projectId, taskId: task.id, title: "Task", description: "Second", priority: "now", status: "in_progress", expectedRevision: 1, idempotencyKey: "edit" };
    expect((await f.http("update_task", edit)).status).toBe(200);
    const conflict = await f.call(1, "update_task", { ...edit, description: "Stale", idempotencyKey: "other" });
    expect(conflict.value).toMatchObject({ code: "revision_conflict", currentRevision: 2 });
    expect((await f.http("create_task", { ...input, title: "Different" }, f.agentTokens[0])).status).toBe(409);
    expect((await f.http("update_task", { ...edit, expectedRevision: undefined })).status).toBe(400);
    expect((await f.http("tasks", { projectId, author: "human:owner" })).status).toBe(400);
    expect((await f.http("create_task", { ...input, description: "ą".repeat(33000) })).status).toBe(413);
    f.legacy.revokeGrant(f.agents[0], projectId);
    const replay = await f.call(0, "create_task", input);
    expect(replay.result.isError).toBe(true); expect(replay.value.code).toBe("knowledge_forbidden");
    expect((await f.call(0, "projects", {})).value.items).toEqual([]);
    await expect(runKnowledgeCommand(["tasks", "--json", JSON.stringify({ projectId })], f.paths, { environment: { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentTokens[0] }, write: () => undefined })).rejects.toThrow("knowledge_forbidden");
  });
});
