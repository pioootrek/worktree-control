import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { KnowledgeAttachment } from "../../src/shared/contracts/knowledge-attachments";
import type { KnowledgeMemory, KnowledgeTaskContext, KnowledgeExport } from "../../src/shared/contracts/knowledge-memory";
import { afterEach, describe, expect, it } from "vitest";
import { startControllerFixture, type ControllerFixture } from "../support/controller-fixture";
import { issueLegacyAgentTokens } from "../support/legacy-agent-tokens";
import type { KnowledgeMutationResult, KnowledgePage, KnowledgeTask, KnowledgeThread } from "../../src/shared/contracts/knowledge";

describe("built knowledge controller and CLI", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("keeps knowledge and idempotency across restart with no runtime projects", async () => {
    // A synthetic agent seeded before the start, with one historical token and no grant. The token and grant
    // administration were removed (D3-1c, D3-1b), so both rows are written offline by the current installation
    // actor through the store writers: the token in the seeding pass, the grant on the stopped fixture below.
    fixture = await startControllerFixture(0, [], { agents: 1, agentTokenLabels: ["integration"] });
    const owner = { token: fixture.installationToken }, [principalId] = fixture.agentPrincipalIds, agent = fixture.agentTokens[0]!;
    expect(agent).toMatchObject({ principalId, token: expect.stringMatching(/^wts_/) });
    const admin = <T>(input: unknown) => fixture!.request<T>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${owner.token}` }, body: JSON.stringify(input) });
    const { project } = await admin<{ project: { id: string } }>({ action: "create-knowledge-project", name: "Detached knowledge" });
    const readProject = (token: string) => fixture!.requestResult<{ code?: string }>("/api/knowledge", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ operation: "project", input: { projectId: project.id } }) });
    const forbidden = { status: 403, ok: false, body: { code: "knowledge_forbidden", error: "Knowledge access denied." } };
    // Negative control: an issued agent token without a grant reads nothing.
    expect(await readProject(agent.token)).toEqual(forbidden);
    // The removed grant, token and runtime credential administration is refused for the installation itself: an
    // unsupported action on HTTP, an unknown command on the CLI, before any field, endpoint or database is read.
    for (const body of [
      { action: "list-knowledge-grants", principalId },
      { action: "grant-knowledge", principalId, projectId: project.id, permissions: ["knowledge:read", "knowledge:write"] },
      { action: "revoke-knowledge-grant", principalId, projectId: project.id },
      { action: "issue-agent-token", principalId, label: "retired" },
      { action: "revoke-token", credentialId: agent.credentialId },
      { action: "issue-runtime-credential", principalId, label: "retired", projects: [] },
      { action: "rotate-runtime-credential", credentialId: agent.credentialId, label: "retired", projects: [] },
    ]) {
      const refused = await fixture.requestResult<Record<string, unknown>>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${owner.token}` }, body: JSON.stringify(body) });
      expect(refused.status, body.action).toBe(400);
      expect(Object.keys(refused.body), body.action).toEqual(["error"]);
    }
    for (const args of [
      ["identity", "grant-knowledge", "--principal-id", principalId, "--project-id", project.id, "--permissions", "knowledge:read"],
      ["identity", "issue-agent-token", "--principal-id", principalId, "--label", "retired"],
      ["identity", "revoke-token", "--credential-id", agent.credentialId],
    ]) await expect(fixture.cli(args), args[1]).rejects.toThrow("Available identity commands");
    // No refused request wrote anything: the agent is still denied, and the stopped store holds no grant row and
    // only the one active token (the refused revoke left it active; it reads below once granted).
    expect(await readProject(agent.token)).toEqual(forbidden);
    await fixture.stop();
    expect(await fixture.legacyKnowledgeGrants(principalId)).toEqual([]);
    // The offline writer takes its authority only from the current installation token: the agent's own token
    // cannot author another token for itself.
    expect(() => issueLegacyAgentTokens(fixture!.paths, agent.token, [{ principalId, label: "self" }])).toThrow("Only the current installation token");
    expect((await fixture.legacyAgentCredentials(principalId)).map(({ id, kind, status, revokedAt }) => ({ id, kind, status, revokedAt })))
      .toEqual([{ id: agent.credentialId, kind: "agent_token", status: "active", revokedAt: null }]);
    expect(await fixture.writeLegacyKnowledgeGrants([{ principalId, projectId: project.id, permissions: ["knowledge:write", "knowledge:read"] }]))
      .toEqual([{ principalId, projectId: project.id, permissions: ["knowledge:read", "knowledge:write"], revokedAt: null }]);
    await fixture.restart();
    // The token issued before the grant now reads the project: the controller rechecks the stored grant per request.
    expect(await readProject(agent.token)).toMatchObject({ status: 200, body: { id: project.id, writable: true } });
    const mcp = await fixture.mcp(agent.token);
    let thread: KnowledgeThread;
    try {
      thread = (await mcp.call<KnowledgeMutationResult<KnowledgeThread>>("knowledge_create_thread", { projectId: project.id, title: "Finding", body: "Evidence", idempotencyKey: "finding" })).value;
      expect((await mcp.call<KnowledgePage<KnowledgeThread>>("knowledge_threads", { projectId: project.id })).items).toHaveLength(1);
    } finally { await mcp.close(); }
    const args = ["knowledge", "task_from_thread", "--json", JSON.stringify({ projectId: project.id, threadId: thread.id, title: "Fix", description: "Acceptance", idempotencyKey: "cli-task" })];
    const environment = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: agent.token };
    const projects = JSON.parse(await fixture.cli(["knowledge", "projects"], environment, "flags")) as KnowledgePage<{ id: string }>;
    expect(projects.items.map(item => item.id)).toEqual([project.id]);
    const first = JSON.parse(await fixture.cli(args, environment, "flags")) as KnowledgeMutationResult<{ task: KnowledgeTask }>;
    await fixture.restart();
    const retry = JSON.parse(await fixture.cli(args, environment)) as KnowledgeMutationResult<{ task: KnowledgeTask }>;
    expect(retry.value).toEqual(first.value); expect(retry.replayed).toBe(true);
    const tasks = JSON.parse(await fixture.cli(["knowledge", "tasks", "--json", JSON.stringify({ projectId: project.id })], environment)) as KnowledgePage<KnowledgeTask>;
    expect(tasks.items).toHaveLength(1);
    const dashboard = await fixture.request<{ projects: unknown[] }>("/api/dashboard");
    expect(dashboard.projects).toEqual([]);
    // Revocation through the same offline writer: the agent's read, write and the replay of its retained write
    // are refused after restart, while the installation still reads the retained task.
    await fixture.stop();
    expect(await fixture.revokeLegacyKnowledgeGrant(principalId, project.id)).toMatchObject({ principalId, projectId: project.id, revokedAt: expect.any(String) });
    await fixture.restart();
    expect(await readProject(agent.token)).toEqual(forbidden);
    const denied = '"code":"knowledge_forbidden"';
    await expect(fixture.cli(args, environment)).rejects.toThrow(denied);
    await expect(fixture.cli(["knowledge", "tasks", "--json", JSON.stringify({ projectId: project.id })], environment)).rejects.toThrow(denied);
    const retained = JSON.parse(await fixture.cli(["knowledge", "tasks", "--json", JSON.stringify({ projectId: project.id })], { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: owner.token })) as KnowledgePage<KnowledgeTask>;
    expect(retained.items.map(item => item.id)).toEqual([first.value.task.id]);
  });
  it("hands an approved decision and open question to a third MCP session and detects a stale CLI export", async () => {
    // Three distinct synthetic agents seeded before the start, each with one historical token from the same offline
    // pass; their legacy grants are written offline once the project exists (the token and grant administration
    // were removed in D3-1c and D3-1b).
    fixture = await startControllerFixture(0, [], { agents: 3, agentTokenLabels: ["session-0", "session-1", "session-2"] });
    const owner = { token: fixture.installationToken };
    const admin = <T>(input: unknown) => fixture!.request<T>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${owner.token}` }, body: JSON.stringify(input) });
    const { project } = await admin<{ project: { id: string } }>({ action: "create-knowledge-project", name: "K4 synthetic" });
    expect(new Set(fixture.agentPrincipalIds).size).toBe(3);
    expect(fixture.agentTokens.map(agent => agent.principalId)).toEqual(fixture.agentPrincipalIds);
    const tokens = fixture.agentTokens.map(agent => agent.token);
    expect(new Set(tokens).size).toBe(3);
    await fixture.stop();
    await fixture.writeLegacyKnowledgeGrants(fixture.agentPrincipalIds.map(principalId => ({ principalId, projectId: project.id, permissions: ["knowledge:read", "knowledge:write", "knowledge:export"] })));
    await fixture.restart();
    const http = <T>(operation: string, input: unknown) => fixture!.request<T>("/api/knowledge", { method: "POST", headers: { Authorization: `Bearer ${owner.token}` }, body: JSON.stringify({ operation, input }) });
    const first = await fixture.mcp(tokens[0]);
    let task: KnowledgeTask; let decision: KnowledgeMemory;
    try {
      task = (await first.call<KnowledgeMutationResult<KnowledgeTask>>("knowledge_create_task", { projectId: project.id, title: "Storage", description: "Preserve history and scoped access", idempotencyKey: "task" })).value;
      decision = (await first.call<KnowledgeMutationResult<KnowledgeMemory>>("knowledge_create_memory", { projectId: project.id, title: "Use SQLite", body: "Keep a single database owner", category: "decision", tags: ["storage"], legacyId: null, sources: [{ kind: "task", id: task.id, revision: 1 }], idempotencyKey: "decision" })).value;
    } finally { await first.close(); }
    decision = (await http<KnowledgeMutationResult<KnowledgeMemory>>("approve_memory", { projectId: project.id, memoryId: decision.id, expectedRevision: 1, idempotencyKey: "approve" })).value;
    const second = await fixture.mcp(tokens[1]);
    try {
      await second.call("knowledge_create_memory", { projectId: project.id, title: "How long to retain history?", body: "Retention requires an owner decision", category: "question", tags: [], legacyId: null, sources: [{ kind: "task", id: task.id, revision: 1 }], idempotencyKey: "question" });
    } finally { await second.close(); }
    await fixture.restart();
    const third = await fixture.mcp(tokens[2]);
    try {
      const context = await third.call<KnowledgeTaskContext>("knowledge_task_context", { projectId: project.id, taskId: task.id });
      expect(context.scope).toBe(task.description);
      expect(context.decisions.map(item => item.id)).toEqual([decision.id]);
      expect(context.openQuestions.map(item => item.title)).toEqual(["How long to retain history?"]);
      const environment = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: tokens[2] };
      const exported = JSON.parse(await fixture.cli(["knowledge", "export_context", "--json", JSON.stringify({ projectId: project.id, taskId: task.id, format: "json" })], environment)) as KnowledgeExport;
      expect(exported.fingerprint).toBe(context.fingerprint);
      const replacement = (await http<KnowledgeMutationResult<KnowledgeMemory>>("create_memory", { projectId: project.id, title: "New storage decision", body: "An explicit replacement", category: "decision", tags: [], legacyId: null, sources: [{ kind: "task", id: task.id, revision: 1 }], idempotencyKey: "replacement" })).value;
      await http("supersede_memory", { projectId: project.id, memoryId: decision.id, expectedRevision: decision.revision, replacementId: replacement.id, replacementRevision: replacement.revision, idempotencyKey: "supersede" });
      expect(await third.call("knowledge_check_context_export", { projectId: project.id, taskId: task.id, fingerprint: exported.fingerprint })).toMatchObject({ current: false });
      const updated = await third.call<KnowledgeTaskContext>("knowledge_task_context", { projectId: project.id, taskId: task.id });
      expect(updated.decisions).toEqual([]); expect(updated.proposals.map(item => item.id)).toEqual([replacement.id]);
      expect(await third.call("knowledge_memory", { projectId: project.id, memoryId: decision.id })).toMatchObject({ status: "superseded", supersededBy: { id: replacement.id, revision: 1 } });
      // One read restores scope/decisions/questions; three later reads inspect freshness, updated context and provenance.
      expect((await fixture.request<{ projects: unknown[] }>("/api/dashboard")).projects).toEqual([]);
    } finally { await third.close(); }
  });

  it("publishes deduplicated CLI attachments, replays after restart and copies their snapshot bytes", async () => {
    fixture = await startControllerFixture(0);
    const token = fixture.installationToken;
    const { project } = await fixture.request<{ project: { id: string } }>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ action: "create-knowledge-project", name: "Durable files" }) });
    const environment = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: token };
    const task = JSON.parse(await fixture.cli(["knowledge", "create_task", "--json", JSON.stringify({ projectId: project.id, title: "Evidence", description: "Durable bytes", idempotencyKey: "task" })], environment)) as KnowledgeMutationResult<KnowledgeTask>;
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
