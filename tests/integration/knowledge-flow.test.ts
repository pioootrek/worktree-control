import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { KnowledgeAttachment } from "../../src/shared/contracts/knowledge-attachments";
import type { KnowledgeMemory, KnowledgeTaskContext, KnowledgeExport } from "../../src/shared/contracts/knowledge-memory";
import { afterEach, describe, expect, it } from "vitest";
import { startControllerFixture, type ControllerFixture, type HttpResult } from "../support/controller-fixture";
import { issueLegacyAgentTokens } from "../support/legacy-agent-tokens";
import type { KnowledgeMutationResult, KnowledgePage, KnowledgeTask, KnowledgeThread } from "../../src/shared/contracts/knowledge";

/** A retained content write on the operations surface answers `{ value }`; `create_thread` alone answers `{ thread }`. */
type Written<T> = { value: T };

/**
 * D3-2b: the Knowledge content operations and thread creation run only on the operations surface. In token mode
 * that is the installation token on `/api/operations/knowledge.<name>` and `/mcp/operations`, or the local operator
 * through the CLI's private socket. The token rides in the fixture's own token header only (with Authorization
 * too it would be two credentials); a key goes in the `Idempotency-Key` header, never in the input.
 */
function operation<T>(f: ControllerFixture, name: string, input: unknown, options: { token?: string; key?: string } = {}): Promise<HttpResult<T>> {
  return f.requestResult<T>(`/api/operations/knowledge.${name}`, { method: "POST", body: JSON.stringify(input),
    headers: { "x-worktree-control-token": options.token ?? f.installationToken, ...(options.key !== undefined ? { "Idempotency-Key": options.key } : {}) } });
}
/** The legacy Knowledge route with one token in both of the fixture's credential headers and nothing else. */
function legacy<T>(f: ControllerFixture, token: string, name: string, input: unknown): Promise<HttpResult<T>> {
  return f.requestResult<T>("/api/knowledge", { method: "POST", headers: { Authorization: `Bearer ${token}`, "x-worktree-control-token": token }, body: JSON.stringify({ operation: name, input }) });
}
/** The legacy route's one refusal of a retired name, after origin and authentication, before any dispatch. */
const retiredLegacy = { status: 400, ok: false, body: { code: "invalid_request", error: "Invalid knowledge operation." } };
/** The operations surface in token mode does not accept a scoped `wts_` token, live or not, whatever its grant. */
const notAcceptedHere = { status: 401, ok: false, body: { error: { category: "unauthenticated", reason: "credential_not_accepted_here" } } };

/**
 * A scoped token reaches no Knowledge content: each retired legacy name is refused after authentication, and the
 * operations surface refuses the token itself, for a read and a keyed write alike. A refusal is final: nothing here
 * retries it with another credential.
 */
async function expectScopedContentRefused(f: ControllerFixture, token: string, projectId: string, label: string): Promise<void> {
  const retired: Array<[string, Record<string, unknown>]> = [
    ["projects", {}], ["project", { projectId }], ["tasks", { projectId }],
    ["create_thread", { projectId, title: "Escalation", body: "Refused", idempotencyKey: "escalation" }],
  ];
  for (const [name, input] of retired) expect(await legacy(f, token, name, input), `${label}: legacy ${name}`).toEqual(retiredLegacy);
  const content: Array<{ name: string; input: Record<string, unknown>; key?: string }> = [
    { name: "tasks", input: { projectId } }, { name: "threads", input: { projectId } },
    { name: "create_task", input: { projectId, title: "Escalation", description: "Refused" }, key: "escalation" },
  ];
  for (const { name, input, key } of content) {
    expect(await operation(f, name, input, { token, key }), `${label}: knowledge.${name}`).toMatchObject(notAcceptedHere);
  }
}

describe("built knowledge controller and CLI", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("keeps content and its keys across restart on the operations surface, and a legacy grant only on the surviving operations", async () => {
    // A synthetic agent seeded before the start, with one historical token and no grant. The token and grant
    // administration were removed (D3-1c, D3-1b), so both rows are written offline by the current installation
    // actor through the store writers: the token in the seeding pass, the grant on the stopped fixture below.
    fixture = await startControllerFixture(0, [], { agents: 1, agentTokenLabels: ["integration"] });
    const f = fixture, owner = { token: f.installationToken }, [principalId] = f.agentPrincipalIds, agent = f.agentTokens[0]!;
    expect(agent).toMatchObject({ principalId, token: expect.stringMatching(/^wts_/) });
    const admin = <T>(input: unknown) => f.request<T>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${owner.token}` }, body: JSON.stringify(input) });
    const { project } = await admin<{ project: { id: string } }>({ action: "create-knowledge-project", name: "Detached knowledge" });
    const projectId = project.id;
    // A surviving legacy read (the attachment family moves in D3-2c): the stored grant decides it on every request.
    const policy = (token: string) => legacy<{ used?: unknown }>(f, token, "attachment_policy", { projectId });
    const forbidden = { status: 403, ok: false, body: { code: "knowledge_forbidden", error: "Knowledge access denied." } };
    // Negative control: an issued agent token without a grant reads nothing.
    expect(await policy(agent.token)).toEqual(forbidden);
    // The removed grant, token and runtime credential administration is refused for the installation itself: an
    // unsupported action on HTTP, an unknown command on the CLI, before any field, endpoint or database is read.
    for (const body of [
      { action: "list-knowledge-grants", principalId },
      { action: "grant-knowledge", principalId, projectId, permissions: ["knowledge:read", "knowledge:write"] },
      { action: "revoke-knowledge-grant", principalId, projectId },
      { action: "issue-agent-token", principalId, label: "retired" },
      { action: "revoke-token", credentialId: agent.credentialId },
      { action: "issue-runtime-credential", principalId, label: "retired", projects: [] },
      { action: "rotate-runtime-credential", credentialId: agent.credentialId, label: "retired", projects: [] },
    ]) {
      const refused = await f.requestResult<Record<string, unknown>>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${owner.token}` }, body: JSON.stringify(body) });
      expect(refused.status, body.action).toBe(400);
      expect(Object.keys(refused.body), body.action).toEqual(["error"]);
    }
    for (const args of [
      ["identity", "grant-knowledge", "--principal-id", principalId, "--project-id", projectId, "--permissions", "knowledge:read"],
      ["identity", "issue-agent-token", "--principal-id", principalId, "--label", "retired"],
      ["identity", "revoke-token", "--credential-id", agent.credentialId],
    ]) await expect(f.cli(args), args[1]).rejects.toThrow("Available identity commands");
    // No refused request wrote anything: the agent is still denied, and the stopped store holds no grant row and
    // only the one active token (the refused revoke left it active; it reads below once granted).
    expect(await policy(agent.token)).toEqual(forbidden);
    await f.stop();
    expect(await f.legacyKnowledgeGrants(principalId)).toEqual([]);
    // The offline writer takes its authority only from the current installation token: the agent's own token
    // cannot author another token for itself.
    expect(() => issueLegacyAgentTokens(f.paths, agent.token, [{ principalId, label: "self" }])).toThrow("Only the current installation token");
    expect((await f.legacyAgentCredentials(principalId)).map(({ id, kind, status, revokedAt }) => ({ id, kind, status, revokedAt })))
      .toEqual([{ id: agent.credentialId, kind: "agent_token", status: "active", revokedAt: null }]);
    // The legacy content permissions stay in the grant so that the checks below show they confer nothing any more;
    // the attachment permissions are what the surviving operations read.
    expect(await f.writeLegacyKnowledgeGrants([{ principalId, projectId, permissions: ["knowledge:write", "knowledge:read", "attachments:write", "attachments:read"] }]))
      .toEqual([{ principalId, projectId, permissions: ["attachments:read", "attachments:write", "knowledge:read", "knowledge:write"], revokedAt: null }]);
    await f.restart();
    // The token issued before the grant now reads: the controller rechecks the stored grant per request.
    expect(await policy(agent.token)).toMatchObject({ status: 200, body: { used: { bytes: 0, files: 0 } } });
    // The grant adds no privilege on the content operations, on either route or either MCP catalogue.
    await expectScopedContentRefused(f, agent.token, projectId, "granted agent");
    const scoped = await f.mcp(agent.token);
    try {
      expect(await scoped.call("knowledge_attachment_policy", { projectId })).toHaveProperty("limits");
      for (const name of ["knowledge_create_thread", "knowledge_threads", "knowledge_task", "knowledge_projects"]) {
        await expect(scoped.call(name, { projectId }), name).rejects.toThrow(`Tool ${name} not found`);
      }
    } finally { await scoped.close(); }
    await expect(f.mcp(agent.token, "/mcp/operations")).rejects.toThrow("credential_not_accepted_here");
    // Content through the installation token on /mcp/operations, where the key is the tool's own argument.
    const operations = await f.mcp(owner.token, "/mcp/operations");
    let thread: KnowledgeThread;
    try {
      const input = { projectId, title: "Finding", body: "Evidence", idempotencyKey: "finding" };
      ({ thread } = await operations.call<{ thread: KnowledgeThread }>("knowledge_create_thread", input));
      expect(thread).toMatchObject({ projectId, title: "Finding", body: "Evidence", revision: 1 });
      expect(thread.createdBy).not.toBe(principalId);
      expect(await operations.call("knowledge_create_thread", input)).toEqual({ thread });
      expect((await operations.call<KnowledgePage<KnowledgeThread>>("knowledge_threads", { projectId })).items.map(item => item.id)).toEqual([thread.id]);
    } finally { await operations.close(); }
    // Project discovery moved to the project reads; the removed Knowledge reads name them and send nothing.
    const projects = JSON.parse(await f.cli(["projects", "list"], {}, "flags")) as { items: Array<{ projectId: string | null }> };
    expect(projects.items.map(item => item.projectId)).toEqual([projectId]);
    expect(JSON.parse(await f.cli(["projects", "status", projectId]))).toMatchObject({ projectId, writable: true });
    await expect(f.cli(["knowledge", "projects"])).rejects.toThrow("projects list");
    await expect(f.cli(["knowledge", "project", "--json", JSON.stringify({ projectId })])).rejects.toThrow("projects status");
    // The local operator writes through the private socket. The key is the CLI's own flag: a key inside the input is
    // refused by the operation's parse, and the task count below shows it wrote nothing.
    const derive = { projectId, threadId: thread.id, title: "Fix", description: "Acceptance" };
    const args = ["knowledge", "task_from_thread", "--json", JSON.stringify(derive), "--idempotency-key", "cli-task"];
    await expect(f.cli(["knowledge", "task_from_thread", "--json", JSON.stringify({ ...derive, idempotencyKey: "cli-task" })]), "embedded key").rejects.toThrow("invalid_request");
    const first = JSON.parse(await f.cli(args, {}, "flags")) as Written<{ task: KnowledgeTask; relation: { sourceId: string; targetId: string } }>;
    expect(first.value.task).toMatchObject({ projectId, title: "Fix", createdBy: "operator", revision: 1 });
    expect(first.value.relation).toMatchObject({ sourceId: first.value.task.id, targetId: thread.id });
    // A scoped write that survives on the legacy route (D3-2c moves it): the granted agent attaches a file to that task.
    const bytes = Buffer.from("scoped legacy attachment");
    const upload = ["knowledge", "create_attachment", "--json", JSON.stringify({ projectId, recordKind: "task", recordId: first.value.task.id, filename: "scoped.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64"), idempotencyKey: "agent-file" })];
    const environment = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: agent.token };
    const uploaded = JSON.parse(await f.cli(upload, environment, "flags")) as KnowledgeMutationResult<KnowledgeAttachment>;
    expect(uploaded).toMatchObject({ replayed: false, value: { size: bytes.length } });
    await f.restart();
    // Both keyed writes answer their retained results after the restart and write nothing more.
    expect(JSON.parse(await f.cli(args))).toEqual(first);
    expect(JSON.parse(await f.cli(upload, environment))).toEqual({ value: uploaded.value, replayed: true });
    const tasks = () => f.cli(["knowledge", "tasks", "--json", JSON.stringify({ projectId })]).then(text => (JSON.parse(text) as KnowledgePage<KnowledgeTask>).items.map(item => item.id));
    expect(await tasks()).toEqual([first.value.task.id]);
    const dashboard = await f.request<{ projects: unknown[] }>("/api/dashboard");
    expect(dashboard.projects).toEqual([]);
    // Revocation through the same offline writer: the agent's read, write and the replay of its retained write
    // are refused after restart, while the installation and the operator still read what was retained.
    await f.stop();
    expect(await f.revokeLegacyKnowledgeGrant(principalId, projectId)).toMatchObject({ principalId, projectId, revokedAt: expect.any(String) });
    await f.restart();
    expect(await policy(agent.token)).toEqual(forbidden);
    const denied = '"code":"knowledge_forbidden"';
    const listing = ["knowledge", "attachments", "--json", JSON.stringify({ projectId, recordKind: "task", recordId: first.value.task.id })];
    await expect(f.cli(upload, environment)).rejects.toThrow(denied);
    await expect(f.cli(listing, environment)).rejects.toThrow(denied);
    await expectScopedContentRefused(f, agent.token, projectId, "revoked agent");
    const retained = JSON.parse(await f.cli(listing, { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: owner.token })) as KnowledgePage<KnowledgeAttachment>;
    expect(retained.items.map(item => item.id)).toEqual([uploaded.value.id]);
    expect(await tasks()).toEqual([first.value.task.id]);
  });
  it("hands an approved decision and open question to a third MCP session and detects a stale CLI export", async () => {
    // Content runs on the operations surface (D3-2b): three separate /mcp/operations sessions of the installation
    // token, approval and supersession through its HTTP entry point, and the export through the operator's CLI.
    fixture = await startControllerFixture(0);
    const f = fixture, owner = f.installationToken;
    const { project } = await f.request<{ project: { id: string } }>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${owner}` }, body: JSON.stringify({ action: "create-knowledge-project", name: "K4 synthetic" }) });
    const projectId = project.id;
    const http = async <T>(name: string, input: unknown, key: string): Promise<T> => {
      const result = await operation<T>(f, name, input, { key });
      expect(result.status, name).toBe(200);
      return result.body;
    };
    const first = await f.mcp(owner, "/mcp/operations");
    let task: KnowledgeTask; let decision: KnowledgeMemory;
    try {
      task = (await first.call<Written<KnowledgeTask>>("knowledge_create_task", { projectId, title: "Storage", description: "Preserve history and scoped access", idempotencyKey: "task" })).value;
      decision = (await first.call<Written<KnowledgeMemory>>("knowledge_create_memory", { projectId, title: "Use SQLite", body: "Keep a single database owner", category: "decision", tags: ["storage"], legacyId: null, sources: [{ kind: "task", id: task.id, revision: 1 }], idempotencyKey: "decision" })).value;
    } finally { await first.close(); }
    decision = (await http<Written<KnowledgeMemory>>("approve_memory", { projectId, memoryId: decision.id, expectedRevision: 1 }, "approve")).value;
    expect(decision.approval).toMatchObject({ revision: decision.revision });
    const second = await f.mcp(owner, "/mcp/operations");
    try {
      await second.call("knowledge_create_memory", { projectId, title: "How long to retain history?", body: "Retention requires an owner decision", category: "question", tags: [], legacyId: null, sources: [{ kind: "task", id: task.id, revision: 1 }], idempotencyKey: "question" });
    } finally { await second.close(); }
    await f.restart();
    const third = await f.mcp(owner, "/mcp/operations");
    try {
      const context = await third.call<KnowledgeTaskContext>("knowledge_task_context", { projectId, taskId: task.id });
      expect(context.scope).toBe(task.description);
      expect(context.decisions.map(item => item.id)).toEqual([decision.id]);
      expect(context.openQuestions.map(item => item.title)).toEqual(["How long to retain history?"]);
      // A read takes no key; the operator's export through the private socket fingerprints the same content.
      const exported = JSON.parse(await f.cli(["knowledge", "export_context", "--json", JSON.stringify({ projectId, taskId: task.id, format: "json" })])) as KnowledgeExport;
      expect(exported.fingerprint).toBe(context.fingerprint);
      const replacement = (await http<Written<KnowledgeMemory>>("create_memory", { projectId, title: "New storage decision", body: "An explicit replacement", category: "decision", tags: [], legacyId: null, sources: [{ kind: "task", id: task.id, revision: 1 }] }, "replacement")).value;
      await http("supersede_memory", { projectId, memoryId: decision.id, expectedRevision: decision.revision, replacementId: replacement.id, replacementRevision: replacement.revision }, "supersede");
      expect(await third.call("knowledge_check_context_export", { projectId, taskId: task.id, fingerprint: exported.fingerprint })).toMatchObject({ current: false });
      const updated = await third.call<KnowledgeTaskContext>("knowledge_task_context", { projectId, taskId: task.id });
      expect(updated.decisions).toEqual([]); expect(updated.proposals.map(item => item.id)).toEqual([replacement.id]);
      expect(await third.call("knowledge_memory", { projectId, memoryId: decision.id })).toMatchObject({ status: "superseded", supersededBy: { id: replacement.id, revision: 1 } });
      // One read restores scope/decisions/questions; three later reads inspect freshness, updated context and provenance.
      expect((await f.request<{ projects: unknown[] }>("/api/dashboard")).projects).toEqual([]);
    } finally { await third.close(); }
  });

  it("publishes deduplicated CLI attachments, replays after restart and copies their snapshot bytes", async () => {
    fixture = await startControllerFixture(0);
    const token = fixture.installationToken;
    const { project } = await fixture.request<{ project: { id: string } }>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ action: "create-knowledge-project", name: "Durable files" }) });
    const environment = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: token };
    // The task through the operator's content CLI (D3-2b); the attachments stay on the legacy command until D3-2c.
    const task = JSON.parse(await fixture.cli(["knowledge", "create_task", "--json", JSON.stringify({ projectId: project.id, title: "Evidence", description: "Durable bytes" }), "--idempotency-key", "task"])) as Written<KnowledgeTask>;
    const bytes = Buffer.from("built CLI attachment"), sha256 = createHash("sha256").update(bytes).digest("hex");
    const input = { projectId: project.id, recordKind: "task", recordId: task.value.id, filename: "proof.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64"), sha256, idempotencyKey: "attachment" };
    const args = ["knowledge", "create_attachment", "--json", JSON.stringify(input)];
    const saved = JSON.parse(await fixture.cli(args, environment)) as KnowledgeMutationResult<KnowledgeAttachment>;
    await fixture.cli(["knowledge", "create_attachment", "--json", JSON.stringify({ ...input, idempotencyKey: "same-hash" })], environment);
    await fixture.restart();
    const replay = JSON.parse(await fixture.cli(args, environment)) as KnowledgeMutationResult<KnowledgeAttachment>;
    expect(replay).toEqual({ value: saved.value, replayed: true });
    const downloaded = JSON.parse(await fixture.cli(["knowledge", "attachment", "--json", JSON.stringify({ projectId: project.id, attachmentId: saved.value.id })], environment)) as { dataBase64: string };
    expect(Buffer.from(downloaded.dataBase64, "base64")).toEqual(bytes);
    await fixture.stop();
    const root = await mkdtemp(join(tmpdir(), "built-attachment-backup-"));
    try {
      const destination = join(root, "backup"), manifest = JSON.parse(await fixture.cli(["backup", "create", destination])) as { formatVersion: number; attachments: Array<{ file: string; size: number; sha256: string }> };
      expect(manifest.formatVersion).toBe(1); expect(manifest.attachments).toHaveLength(1);
      expect(manifest.attachments[0]).toMatchObject({ sha256, size: bytes.length });
      expect(await readFile(join(destination, "attachments", manifest.attachments[0].file))).toEqual(bytes);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

});
