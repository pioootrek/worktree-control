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
import { DEFAULT_ATTACHMENT_LIMITS } from "./modules/knowledge";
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
import { buildOperationsRuntime, type ConfiguredProjectMutationOptions } from "./bootstrap/operations-runtime";
import { acquireControllerLock } from "./controller-lock";
import { createOperationsHttp } from "./transports/operations-http";
import { createOperationsMcp } from "./transports/operations-mcp";
import { runKnowledgeCommand } from "../cli/knowledge-management";
import { runKnowledgeOperationCommand } from "../cli/knowledge-operations";
import { runProjectsMutationCommand } from "../cli/project-mutations";
import { writeServiceAccess } from "../cli/service-access";
import { resolveAppPaths, type AppPaths } from "./paths";
import type { KnowledgePermission } from "./modules/identity";
import type { KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import { knowledgeSchemas, type KnowledgeOperation } from "@/shared/contracts/knowledge";
import type { KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";

/**
 * Real Knowledge transports after D3-3b.
 *
 * The legacy `/api/knowledge` route, the legacy `/mcp` Knowledge tools and
 * the legacy `knowledge` CLI names are retired with their last operations,
 * `archive_project`, `restore_project` and `link_runtime`: every one of the
 * 37 names is a terminal refusal with no authentication, authorization or
 * effect, under token-mode installation and scoped agent credentials alike.
 * The stored legacy grants and roles remain for the SSE Knowledge filter.
 *
 * The flows these legacy suites used to carry run on the mounted operations:
 * the real composition (`buildOperationsRuntime`) with configured attachment
 * storage and project mutations over a real SQLite store under strict
 * admission and retention, served by the real operations HTTP adapter (API),
 * the real operations MCP adapter and the real admin socket that the
 * operator CLI (`knowledge <name>`, `projects <write>`) reaches while the
 * controller lock is held. Agents hold account tokens and project grants
 * (better-auth); token mode accepts the installation token alone. This file
 * reaches the operations module only through the composition's values,
 * never by import. Body ceilings, the shared large-request budget, the
 * registration writes and the built CLI have their own suites.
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
  /** Seeds content directly as a released build stored it; never mounted on a transport under test. */
  const seed = new LegacyKnowledgeContentService(store, identity, undefined, undefined, events.publishKnowledge);
  const git = { list: vi.fn(() => { throw new Error("Knowledge must not scan Git"); }) };
  const processes = new ProcessManager();
  // D3-3b: no Knowledge application; the legacy routes and tools serve no Knowledge operation.
  const service = new ControlService(store, git as never, processes);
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
  /** The retired envelope (D3-3b), as its clients sent it; `token` null sends no credential. */
  const http = (operation: string, input: unknown, token: string | null = installationToken, origin?: string) => fetch(`${base}/api/knowledge`, {
    method: "POST", headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ operation, input }),
  });
  const paths = { serviceAccessPath: join(directory, "access.json"), databasePath: join(directory, "never-open.sqlite3") } as AppPaths;
  writeServiceAccess(paths.serviceAccessPath, { pid: process.pid, startedAt: new Date().toISOString(), version: "test", dashboardEndpoint: base, mcpEndpoint: endpoint.href, accessUrl: base, logDirectory: directory });
  // Historical agent tokens by the installation actor, on the setup clock (D3-1c removed the identity service's writers).
  const tokens = accounts.agentTokens;
  return { store, identity, seed, installationToken, installation, project, privateProject, agents, agentTokens, tokens, clients, base, http, paths, git, service, events, legacy: legacyKnowledgeAccess(store, clock), databasePath: join(directory, "state.sqlite3") };
}

/**
 * Test-only writers for the legacy Knowledge grant and role rows that the
 * SSE Knowledge filter still reads. Their administration was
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

/** The five attachment names D3-2c retired from the legacy routes (dispositions rows 7.33 to 7.37), declared here by hand. */
const RETIRED_ATTACHMENTS = ["attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"] as const;
/**
 * The three project lifecycle names retired with the legacy routes in D3-3b (rows 7.30 to 7.32), declared here by hand:
 * the shared contract no longer names them. `project.archive`, `project.restore`, `registration.attach` and
 * `registration.move` replace them.
 */
const RETIRED_LIFECYCLE = ["archive_project", "restore_project", "link_runtime"] as const;
/** Rows 7.1–7.29: 26 content operations, thread creation and the two project reads (D3-2b). */
const RETIRED_CONTENT = ["create_thread", "project", "projects", ...knowledgeContentNames] as const;
const RETIRED = [...RETIRED_CONTENT, ...RETIRED_ATTACHMENTS, ...RETIRED_LIFECYCLE] as const;
/** The CLI names the operations command removed with their replacement; the others run on the operations surface. */
const REMOVED_CLI_NAMES: ReadonlySet<string> = new Set(["project", "projects", ...RETIRED_LIFECYCLE]);

describe("retired legacy Knowledge HTTP, MCP and CLI (D3-3b)", () => {
  it("refuses every one of the 37 legacy Knowledge names on the legacy route, the legacy /mcp listener and the local command, before authentication and with no effect", async () => {
    const f = await setup(), projectId = f.project.id;
    const thread = f.seed.createThread(projectId, { title: "Seed", body: "Seed" }, { idempotencyKey: "seed-thread" }, f.installation).value;
    const task = seedTask(f, "Retired");
    expect(RETIRED).toHaveLength(37);
    expect(new Set(RETIRED).size).toBe(37);
    // The shared contract keeps the input contract the operations schemas extend; the lifecycle names left it.
    expect(new Set(Object.keys(knowledgeSchemas))).toEqual(new Set([...RETIRED_CONTENT, ...RETIRED_ATTACHMENTS]));
    for (const name of RETIRED_LIFECYCLE) expect(Object.prototype.hasOwnProperty.call(knowledgeSchemas, name), name).toBe(false);
    const revision = f.store.getKnowledgeProject(projectId)!.revision;
    // Envelopes their old handlers accepted: the refusal below is the route, not input validation.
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
      archive_project: { projectId, expectedRevision: revision, idempotencyKey: "retired-archive" },
      restore_project: { projectId, expectedRevision: revision, idempotencyKey: "retired-restore" },
      link_runtime: { projectId, expectedRevision: revision, runtimeProjectId: null, idempotencyKey: "retired-link" },
    };
    for (const [name, input] of Object.entries(valid)) {
      if (Object.prototype.hasOwnProperty.call(knowledgeSchemas, name)) expect(knowledgeSchemas[name as KnowledgeOperation].safeParse(input).success, name).toBe(true);
    }
    const snapshot = () => {
      const db = ownedFixtureDatabase(f.store);
      try {
        return {
          history: db.prepare("SELECT count(*) AS count FROM knowledge_history").get(),
          idempotency: db.prepare("SELECT count(*) AS count FROM knowledge_idempotency").get(),
          attachments: db.prepare("SELECT count(*) AS count FROM knowledge_attachments").get(),
          tasks: f.store.listTasks(projectId, 100, 0, {}).items, threads: f.store.listThreads(projectId, 100, 0, {}).items,
          replies: f.store.listReplies(projectId, thread.id, 100, 0).items, project: f.store.getKnowledgeProject(projectId),
          projects: f.store.listKnowledgeProjects(null, 100, 0).items,
        };
      } finally { db.close(); }
    };
    const before = snapshot();
    expect(before.attachments).toEqual({ count: 0 });
    const authorize = vi.spyOn(f.identity, "authorizeKnowledge");
    const fetches = vi.spyOn(globalThis, "fetch");
    for (const name of RETIRED) {
      const input = valid[name] ?? { projectId };
      // The installation, a scoped agent, an invalid secret, no credential and a foreign origin: one terminal 404.
      for (const [token, origin] of [[f.installationToken], [f.agentTokens[0]], ["legacy"], [null], [f.agentTokens[0], "https://foreign.test"]] as Array<[string | null, string?]>) {
        const response = await f.http(name, input, token, origin);
        expect(response.status, name).toBe(404);
        expect(await response.json(), name).toEqual({ code: "not_found" });
      }
      // No /mcp session lists a Knowledge tool, so the tool methods themselves are unknown there.
      for (const client of f.clients) await expect(client.callTool({ name: `knowledge_${name}`, arguments: input }), name).rejects.toMatchObject({ code: -32601 });
      // The local command names the replacement before any credential, file, lock or request.
      const fetchesBefore = fetches.mock.calls.length;
      await expect(runKnowledgeCommand([name, "--json", JSON.stringify(input)], f.paths, { write: () => undefined }), name)
        .rejects.toThrow(REMOVED_CLI_NAMES.has(name) ? `knowledge ${name} was removed. Use: projects ` : `knowledge ${name} runs on the operations surface`);
      expect(fetches.mock.calls.length, name).toBe(fetchesBefore);
    }
    // The identity administration route left with its last action, create-knowledge-project (D3-3b), after the role
    // administration (D3-1b): one terminal 404 for the agent and the installation alike.
    const principalId = f.agents[0];
    const role = { action: "set-knowledge-role", principalId, projectId, role: "reader", expectedRevision: 0 };
    for (const token of [f.agentTokens[0], f.installationToken]) {
      for (const body of [role, { ...role, permissions: ["knowledge:approve"] }, { action: "revoke-knowledge-role", principalId, projectId, expectedRevision: 1 },
        { action: "list-knowledge-roles", principalId }, { action: "create-knowledge-project", name: "Escalation" }]) {
        const response = await fetch(`${f.base}/api/identity/admin`, {
          method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        expect(response.status, body.action).toBe(404);
        expect(await response.json(), body.action).toEqual({ code: "not_found" });
      }
    }
    fetches.mockRestore();
    expect(authorize).not.toHaveBeenCalled();
    authorize.mockRestore();
    expect(f.store.getKnowledgeRoleBinding(principalId, projectId)).toBeNull();
    expect(snapshot()).toEqual(before);
    expect(f.store.listProjects()).toEqual([]);
    expect(f.git.list).not.toHaveBeenCalled();
    // The agents' sessions stay open and authenticated, with nothing registered for them on this listener.
    for (const client of f.clients) await expect(client.listTools()).rejects.toMatchObject({ code: -32601 });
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
 * admin socket behind the held controller lock. The project mutations are
 * configured with ports that fail any test which reaches Git, the launch
 * resolver or a registration hold: no registration exists here.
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
  const projectChanges: Array<[projectId: string | null, registrationId: string | null, operation: string]> = [];
  const untouched = (port: string) => vi.fn(() => { throw new Error(`${port} must not be reached without a registration`); });
  const mutationPorts = { canonicalRepositoryPath: untouched("git"), list: untouched("git"), resolve: untouched("commands"),
    acquireRegistration: untouched("acquireRegistration"), registrationSettled: untouched("registrationSettled"), registrationDetached: untouched("registrationDetached") };
  const projectMutations: ConfiguredProjectMutationOptions = {
    git: { canonicalRepositoryPath: mutationPorts.canonicalRepositoryPath, list: mutationPorts.list } as unknown as ConfiguredProjectMutationOptions["git"],
    commands: { resolve: mutationPorts.resolve } as unknown as ConfiguredProjectMutationOptions["commands"],
    acquireRegistration: mutationPorts.acquireRegistration as unknown as ConfiguredProjectMutationOptions["acquireRegistration"],
    changed: (projectId, registrationId, operation) => { projectChanges.push([projectId, registrationId, operation]); },
    registrationSettled: mutationPorts.registrationSettled as unknown as ConfiguredProjectMutationOptions["registrationSettled"],
    registrationDetached: mutationPorts.registrationDetached,
  };
  const composed = buildOperationsRuntime({
    store, activeMode: mode, now: () => NOW, logs,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped" as const, worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    provider: null, retention,
    knowledge: { changed: (projectId: string) => { published.push(projectId); } },
    attachments: { objectDirectory: objects, limits },
    projectMutations,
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
  /** One operation, by full ID, on the API listener as the bearer `secret`; `key` is the Idempotency-Key header. */
  const operation = async (id: string, input: Row, secret: string, key?: string): Promise<Answer> => {
    const reply = await send(ports.api, `/api/operations/${id}`, JSON.stringify(input),
      { "Content-Type": "application/json", Authorization: `Bearer ${secret}`, ...(key === undefined ? {} : { "Idempotency-Key": key }) });
    if (reply.status === 200) return { ok: true, value: reply.body };
    expect((reply.body.error as Row | undefined)?.status).toBe(reply.status);
    return { ok: false, error: reply.body.error };
  };
  /** One Knowledge operation on the API listener. */
  const http = (name: string, input: Row, secret: string, key?: string) => operation(`knowledge.${name}`, input, secret, key);
  let rpcId = 0;
  /** One `tools/call` of `tool`; `key` is the reserved idempotencyKey argument. */
  const tool = async (name: string, input: Row, secret: string, key?: string): Promise<Answer> => {
    const message = { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: key === undefined ? input : { ...input, idempotencyKey: key } } };
    const reply = await send(ports.mcp, "/mcp/operations", JSON.stringify(message),
      { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${secret}` });
    if (reply.status !== 200) return { ok: false, error: reply.body.error };
    const body = reply.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: Row } };
    if (body.error) return { ok: false, error: body.error.data };
    if (body.result?.isError) return { ok: false, error: body.result.structuredContent?.error };
    return { ok: true, value: body.result?.structuredContent };
  };
  /** One `tools/call` of `knowledge_<name>`. */
  const mcp = (name: string, input: Row, secret: string, key?: string) => tool(`knowledge_${name}`, input, secret, key);
  /** One operator CLI command as the operator: exactly one printed DTO or one refusal. */
  const command = async (name: string, run: (output: { write(line: string): void; reportError(line: string): void }) => Promise<void>): Promise<Answer> => {
    const lines: string[] = [], errors: string[] = [];
    let thrown: unknown;
    try { await run({ write: line => { lines.push(line); }, reportError: line => { errors.push(line); } }); }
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
  const pathOptions = () => ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
  /** `knowledge <name> --json INPUT` as the operator. */
  const cli = (name: string, input: Row, key?: string): Promise<Answer> => command(name, output => runKnowledgeOperationCommand(
    [name, "--json", JSON.stringify(input), ...(key === undefined ? [] : ["--idempotency-key", key]), ...pathOptions()], output));
  /** `projects <args>` as the operator, through the running controller's private socket. */
  const projectsCli = (args: string[]): Promise<Answer> => command(`projects ${args[0]}`, output => runProjectsMutationCommand([...args, ...pathOptions()], output));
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
  /** The project history rows of the lifecycle writes: who changed a project's status, and how they authenticated. */
  const projectHistory = () => admitted(() => database.prepare(
    "SELECT project_id, operation, principal_id, authentication_method FROM knowledge_history WHERE record_kind = 'project' ORDER BY id").all() as Row[]);
  return { installationToken, published, projectChanges, mutationPorts, agent, grant, revoke, operation, http, tool, mcp, cli, projectsCli, everywhere, client, task,
    attachmentRows, legacyIdempotency, records, projectHistory };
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

describe("project lifecycle writes on the operations surface that replace the legacy Knowledge ones (D3-3b)", () => {
  it("token mode: the installation token archives and restores on API and MCP and the operator on the CLI, each attributed in history; an agent token is no credential", async () => {
    const w = await operationsWorld("token");
    const bot = await w.agent("bot", [["operator", P]]);
    const summary = (status: "active" | "archived", revision: number) => ({ project: { projectId: P, name: P, status, revision } });
    // The installation archives on the API; the same key on MCP replays the retained answer with no second effect.
    const archived = await w.operation("project.archive", { projectId: P, expectedRevision: 1 }, w.installationToken, "lifecycle-archive");
    expect(value(archived)).toEqual(summary("archived", 2));
    expect(await w.tool("project_archive", { projectId: P, expectedRevision: 1 }, w.installationToken, "lifecycle-archive")).toEqual(archived);
    // It restores on MCP, and the operator archives again through the private socket of the running controller.
    expect(value(await w.tool("project_restore", { projectId: P, expectedRevision: 2 }, w.installationToken, "lifecycle-restore"))).toEqual(summary("active", 3));
    expect(value(await w.projectsCli(["archive", P, "--expected-revision", "3", "--idempotency-key", "lifecycle-operator"]))).toEqual(summary("archived", 4));
    // A stale revision is the same conflict on both listeners and writes nothing.
    const stale = await w.operation("project.restore", { projectId: P, expectedRevision: 3 }, w.installationToken);
    expect(stale).toMatchObject({ ok: false, error: { category: "conflict", status: 409, reason: "revision_conflict" } });
    expect(await w.tool("project_restore", { projectId: P, expectedRevision: 3 }, w.installationToken)).toEqual(stale);
    // The agent token, granted on the project, is no credential in this mode: refused before any operation runs.
    const unauthenticated = { ok: false, error: { category: "unauthenticated", status: 401 } };
    expect(await w.operation("project.restore", { projectId: P, expectedRevision: 4 }, bot)).toMatchObject(unauthenticated);
    expect(await w.tool("project_restore", { projectId: P, expectedRevision: 4 }, bot, "agent-restore")).toMatchObject(unauthenticated);
    // Each fresh write once, by its authenticated author; the project Q and the replay changed nothing.
    expect(await w.projectHistory()).toEqual([
      { project_id: P, operation: "archived", principal_id: "installation", authentication_method: "installation_token" },
      { project_id: P, operation: "updated", principal_id: "installation", authentication_method: "installation_token" },
      { project_id: P, operation: "archived", principal_id: OPERATOR_PRINCIPAL_ID, authentication_method: "local_socket" },
    ]);
    expect(w.projectChanges).toEqual([[P, null, "project.archive"], [P, null, "project.restore"], [P, null, "project.archive"]]);
    expect(await w.records()).toEqual(["lifecycle-archive installation completed", "lifecycle-operator operator completed", "lifecycle-restore installation completed"]);
    // No registration exists: neither Git, the launch resolver nor a registration hold was reached.
    for (const [port, spy] of Object.entries(w.mutationPorts)) expect(spy, port).not.toHaveBeenCalled();
  });
});
