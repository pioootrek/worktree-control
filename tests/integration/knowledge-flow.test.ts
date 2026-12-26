import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { KnowledgeAttachment, KnowledgeAttachmentDownload, KnowledgeAttachmentPolicy, KnowledgeAttachmentPreflight } from "../../src/shared/contracts/knowledge-attachments";
import type { KnowledgeMemory, KnowledgeTaskContext, KnowledgeExport } from "../../src/shared/contracts/knowledge-memory";
import { afterEach, describe, expect, it } from "vitest";
import { startControllerFixture, type ControllerFixture, type HttpResult } from "../support/controller-fixture";
import { issueLegacyAgentTokens } from "../support/legacy-agent-tokens";
import type { KnowledgePage, KnowledgeTask, KnowledgeThread } from "../../src/shared/contracts/knowledge";
import type { ProjectListResult } from "../../src/shared/contracts/operations";

/** A retained content write on the operations surface answers `{ value }`; `create_thread` alone answers `{ thread }`. */
type Written<T> = { value: T };
/**
 * The JSON a download answers on the operations surface (the CLI prints it unchanged): the bytes as canonical base64
 * in place of the service's `data`, which only the server holds.
 */
type DownloadAnswer = Omit<KnowledgeAttachmentDownload, "data"> & { dataBase64: string };

/**
 * D3-2b and D3-2c: the Knowledge content operations, thread creation and the five attachment operations run only on
 * the operations surface. In token mode that is the installation token on `/api/operations/knowledge.<name>` and
 * `/mcp/operations`, or the local operator through the CLI's private socket. The token rides in the fixture's own
 * token header only (with Authorization too it would be two credentials); a key goes in the `Idempotency-Key`
 * header, never in the input.
 */
function operation<T>(f: ControllerFixture, name: string, input: unknown, options: { token?: string; key?: string } = {}): Promise<HttpResult<T>> {
  return f.requestResult<T>(`/api/operations/knowledge.${name}`, { method: "POST", body: JSON.stringify(input),
    headers: { "x-worktree-control-token": options.token ?? f.installationToken, ...(options.key !== undefined ? { "Idempotency-Key": options.key } : {}) } });
}
/** Every registration the installation lists. */
async function registrations(f: ControllerFixture) {
  const { status, body } = await f.operation<ProjectListResult>("project.list", {});
  expect(status).toBe(200);
  return body.items.flatMap(item => item.registrations);
}
/** The retired legacy Knowledge route with one token in both of the fixture's credential headers and nothing else. */
function legacy<T>(f: ControllerFixture, token: string, name: string, input: unknown): Promise<HttpResult<T>> {
  return f.requestResult<T>("/api/knowledge", { method: "POST", headers: { Authorization: `Bearer ${token}`, "x-worktree-control-token": token }, body: JSON.stringify({ operation: name, input }) });
}
/**
 * The one answer of a retired route (D3-3b: `/api/knowledge` with its last names, `/api/identity/admin` with its last
 * action): a 404 after the fixed cookie and credential refusals and before authentication, for every body and caller.
 */
const retiredRoute = { status: 404, ok: false, body: { code: "not_found" } };
/** The operations surface in token mode does not accept a scoped `wts_` token, live or not, whatever its grant. */
const notAcceptedHere = { status: 401, ok: false, body: { error: { category: "unauthenticated", reason: "credential_not_accepted_here" } } };

/** The five attachment operations (D3-2c), each with an input its contract accepts on `target`. */
function attachmentInputs(projectId: string, recordId: string): Array<[name: string, input: Record<string, unknown>]> {
  const target = { projectId, recordKind: "task", recordId }, bytes = Buffer.from("escalation");
  return [
    ["attachments", target], ["attachment_policy", { projectId }], ["attachment", { projectId, attachmentId: "escalation" }],
    ["check_attachment_batch", { ...target, files: [{ filename: "escalation.txt", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }] }],
    ["create_attachment", { ...target, filename: "escalation.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64") }],
  ];
}

/**
 * A scoped token reaches no Knowledge content and no attachment: the retired legacy route answers each name, the
 * five attachment names included, with its 404 before authentication, and the operations surface refuses the token
 * itself, for a read and a keyed write alike. A refusal is final: nothing here retries it with another credential.
 */
async function expectScopedContentRefused(f: ControllerFixture, token: string, projectId: string, recordId: string, label: string): Promise<void> {
  const attachments = attachmentInputs(projectId, recordId);
  const retired: Array<[string, Record<string, unknown>]> = [
    ["projects", {}], ["project", { projectId }], ["tasks", { projectId }],
    ["create_thread", { projectId, title: "Escalation", body: "Refused", idempotencyKey: "escalation" }],
    // The legacy envelope carried the upload's key in its input; the name is refused before the input is read.
    ...attachments.map(([name, input]): [string, Record<string, unknown>] => [name, name === "create_attachment" ? { ...input, idempotencyKey: "escalation" } : input]),
  ];
  for (const [name, input] of retired) expect(await legacy(f, token, name, input), `${label}: legacy ${name}`).toEqual(retiredRoute);
  const content: Array<{ name: string; input: Record<string, unknown>; key?: string }> = [
    { name: "tasks", input: { projectId } }, { name: "threads", input: { projectId } },
    { name: "create_task", input: { projectId, title: "Escalation", description: "Refused" }, key: "escalation" },
    ...attachments.map(([name, input]) => ({ name, input, ...(name === "create_attachment" ? { key: "escalation-file" } : {}) })),
  ];
  for (const { name, input, key } of content) {
    expect(await operation(f, name, input, { token, key }), `${label}: knowledge.${name}`).toMatchObject(notAcceptedHere);
  }
}

describe("built knowledge controller and CLI", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("keeps content, attachments and their keys across restart on the operations surface, moves the project lifecycle to the mounted mutations, and lets a legacy grant confer nothing", async () => {
    // A synthetic agent seeded before the start, with one historical token and no grant. The token and grant
    // administration were removed (D3-1c, D3-1b), so both rows are written offline by the current installation
    // actor through the store writers: the token in the seeding pass, the grant on the stopped fixture below.
    fixture = await startControllerFixture(0, [], { agents: 1, agentTokenLabels: ["integration"] });
    const f = fixture, owner = { token: f.installationToken }, [principalId] = f.agentPrincipalIds, agent = f.agentTokens[0]!;
    expect(agent).toMatchObject({ principalId, token: expect.stringMatching(/^wts_/) });
    // project.create without a registration, as the installation (D3-3b): /api/identity/admin is retired.
    const project = await f.createProject("Detached knowledge");
    expect(project).toEqual({ projectId: expect.any(String), name: "Detached knowledge", status: "active", revision: 1 });
    const projectId = project.projectId;
    const revision = () => f.cli(["projects", "status", projectId]).then(text => (JSON.parse(text) as { revision: number }).revision);
    const initialRevision = await revision();
    expect(initialRevision).toBe(project.revision);
    // The project lifecycle writes left the legacy route with D3-3b: project.archive and project.restore on the
    // operations surface replace archive_project and restore_project. Every probe below starts nothing: an expected
    // revision that is never current stops a caller who gets that far at the revision check, and each probe takes a
    // fresh key, so none can replay.
    let probes = 0;
    const staleChange = () => ({ projectId, expectedRevision: initialRevision + 1000 });
    const archiveAs = (token: string) => f.operation<Record<string, unknown>>("project.archive", staleChange(), { token, key: `probe-${++probes}` });
    const legacyArchive = (token: string) => legacy<Record<string, unknown>>(f, token, "archive_project", { ...staleChange(), idempotencyKey: `probe-${++probes}` });
    const staleRevision = { status: 409, ok: false, body: { error: expect.objectContaining({ category: "conflict", reason: "revision_conflict" }) } };
    // Positive control: the installation passes authorization and stops only at the stale revision.
    expect(await archiveAs(owner.token)).toMatchObject(staleRevision);
    // Negative controls: the operations surface does not accept the agent's token, for a project write or a project
    // creation, and the retired route answers both tokens with the same 404 before authentication.
    expect(await archiveAs(agent.token)).toMatchObject(notAcceptedHere);
    expect(await f.operation("project.create", { name: "Escalation" }, { token: agent.token })).toMatchObject(notAcceptedHere);
    for (const token of [agent.token, owner.token]) expect(await legacyArchive(token)).toEqual(retiredRoute);
    // The removed grant, token, runtime credential and project administration is refused for the installation itself:
    // the whole HTTP route is a 404 before authentication (D3-3b), and the identity command is removed, before any
    // field, endpoint or database is read.
    for (const body of [
      { action: "list-knowledge-grants", principalId },
      { action: "grant-knowledge", principalId, projectId, permissions: ["knowledge:read", "knowledge:write"] },
      { action: "revoke-knowledge-grant", principalId, projectId },
      { action: "issue-agent-token", principalId, label: "retired" },
      { action: "revoke-token", credentialId: agent.credentialId },
      { action: "issue-runtime-credential", principalId, label: "retired", projects: [] },
      { action: "rotate-runtime-credential", credentialId: agent.credentialId, label: "retired", projects: [] },
      { action: "create-knowledge-project", name: "Retired" },
    ]) {
      for (const token of [owner.token, agent.token]) {
        expect(await f.requestResult<Record<string, unknown>>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), body.action)
          .toEqual(retiredRoute);
      }
    }
    for (const args of [
      ["identity", "grant-knowledge", "--principal-id", principalId, "--project-id", projectId, "--permissions", "knowledge:read"],
      ["identity", "issue-agent-token", "--principal-id", principalId, "--label", "retired"],
      ["identity", "revoke-token", "--credential-id", agent.credentialId],
      ["identity", "create-knowledge-project", "--name", "Retired"],
    ]) await expect(f.cli(args), args[1]).rejects.toThrow("The identity command was removed.");
    // No refused request wrote anything: one project, at its revision, and the stopped store holds no grant row and
    // only the one active token (the refused revoke left it active).
    expect((JSON.parse(await f.cli(["projects", "list"])) as { items: Array<{ projectId: string | null }> }).items.map(item => item.projectId)).toEqual([projectId]);
    expect(await revision()).toBe(initialRevision);
    await f.stop();
    expect(await f.legacyKnowledgeGrants(principalId)).toEqual([]);
    // The offline writer takes its authority only from the current installation token: the agent's own token
    // cannot author another token for itself.
    expect(() => issueLegacyAgentTokens(f.paths, agent.token, [{ principalId, label: "self" }])).toThrow("Only the current installation token");
    expect((await f.legacyAgentCredentials(principalId)).map(({ id, kind, status, revokedAt }) => ({ id, kind, status, revokedAt })))
      .toEqual([{ id: agent.credentialId, kind: "agent_token", status: "active", revokedAt: null }]);
    // Every legacy Knowledge permission stays in the grant so that the checks below show it confers nothing any
    // more: no surviving route reads `knowledge:write` for a project write since D3-3b.
    expect(await f.writeLegacyKnowledgeGrants([{ principalId, projectId, permissions: ["knowledge:write", "knowledge:read", "attachments:write", "attachments:read"] }]))
      .toEqual([{ principalId, projectId, permissions: ["attachments:read", "attachments:write", "knowledge:read", "knowledge:write"], revokedAt: null }]);
    await f.restart();
    // The token stays live under the stored grant, which still opens no project write on either route.
    expect(await f.legacyMcpSession(agent.token)).toEqual({ status: 200, message: null });
    expect(await archiveAs(agent.token)).toMatchObject(notAcceptedHere);
    expect(await legacyArchive(agent.token)).toEqual(retiredRoute);
    // The legacy `/mcp` catalogue lists no Knowledge tool at all any more: the lifecycle writes left it with D3-3b, after
    // the content and attachment tools. The DEV Vault left it with D3-9, so an agent's session has no tool and answers none.
    const scoped = await f.mcp(agent.token);
    try {
      for (const name of ["knowledge_archive_project", "knowledge_restore_project", "knowledge_link_runtime", "knowledge_create_thread", "knowledge_threads",
        "knowledge_task", "knowledge_projects", "knowledge_attachments", "knowledge_attachment_policy", "knowledge_check_attachment_batch", "knowledge_attachment",
        "knowledge_create_attachment"]) {
        await expect(scoped.call(name, { ...staleChange(), idempotencyKey: "mcp-probe", runtimeProjectId: "retired" }), name).rejects.toMatchObject({ code: -32601 });
      }
    } finally { await scoped.close(); }
    expect(await revision()).toBe(initialRevision);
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
    // The grant adds no privilege on the content or attachment operations, on either route or either MCP catalogue.
    await expectScopedContentRefused(f, agent.token, projectId, first.value.task.id, "granted agent");
    // The operator attaches a file to that task (D3-2c) with the agent's token in the CLI's environment: the
    // command reads no credential, so the token neither authors the upload nor is sent anywhere.
    const bytes = Buffer.from("operator attachment");
    const target = { projectId, recordKind: "task", recordId: first.value.task.id };
    const upload = ["knowledge", "create_attachment", "--json", JSON.stringify({ ...target, filename: "operator.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64") }), "--idempotency-key", "operator-file"];
    const environment = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: agent.token };
    const uploaded = JSON.parse(await f.cli(upload, environment, "flags")) as Written<KnowledgeAttachment>;
    expect(uploaded.value).toMatchObject({ ...target, size: bytes.length, createdBy: "operator" });
    await f.restart();
    // Both keyed writes answer their retained results after the restart and write nothing more.
    expect(JSON.parse(await f.cli(args))).toEqual(first);
    expect(JSON.parse(await f.cli(upload, environment))).toEqual(uploaded);
    const tasks = () => f.cli(["knowledge", "tasks", "--json", JSON.stringify({ projectId })]).then(text => (JSON.parse(text) as KnowledgePage<KnowledgeTask>).items.map(item => item.id));
    expect(await tasks()).toEqual([first.value.task.id]);
    const listing = ["knowledge", "attachments", "--json", JSON.stringify(target)];
    const attachmentIds = () => f.cli(listing).then(text => (JSON.parse(text) as KnowledgePage<KnowledgeAttachment>).items.map(item => item.id));
    expect(await attachmentIds()).toEqual([uploaded.value.id]);
    expect(await registrations(f)).toEqual([]);
    // Revocation through the same offline writer: after restart the agent still reaches nothing, while the operator
    // still reads what was retained.
    await f.stop();
    expect(await f.revokeLegacyKnowledgeGrant(principalId, projectId)).toMatchObject({ principalId, projectId, revokedAt: expect.any(String) });
    await f.restart();
    expect(await archiveAs(agent.token)).toMatchObject(notAcceptedHere);
    expect(await legacyArchive(agent.token)).toEqual(retiredRoute);
    await expectScopedContentRefused(f, agent.token, projectId, first.value.task.id, "revoked agent");
    expect(await revision()).toBe(initialRevision);
    expect(await attachmentIds()).toEqual([uploaded.value.id]);
    expect(await tasks()).toEqual([first.value.task.id]);
    // The replacement lifecycle on its mounted paths: the installation archives on HTTP and the local operator
    // restores through the private socket, each at the revision it observed. Each answer is the project at the next
    // revision, a repeat under its key replays it, and the content survives both.
    const archiveInput = { projectId, expectedRevision: initialRevision };
    const archived = await f.operation<Record<string, unknown>>("project.archive", archiveInput, { key: "archive" });
    expect(archived).toEqual({ status: 200, ok: true, body: { project: { projectId, name: "Detached knowledge", status: "archived", revision: initialRevision + 1 } } });
    expect(await f.operation("project.archive", archiveInput, { key: "archive" })).toEqual(archived);
    expect(await archiveAs(agent.token)).toMatchObject(notAcceptedHere);
    const restore = ["projects", "restore", projectId, "--expected-revision", String(initialRevision + 1), "--idempotency-key", "restore"];
    const restored = JSON.parse(await f.cli(restore)) as Record<string, unknown>;
    expect(restored).toEqual({ project: { projectId, name: "Detached knowledge", status: "active", revision: initialRevision + 2 } });
    expect(JSON.parse(await f.cli(restore))).toEqual(restored);
    expect(await revision()).toBe(initialRevision + 2);
    expect(await tasks()).toEqual([first.value.task.id]);
    expect(await attachmentIds()).toEqual([uploaded.value.id]);
  });
  it("hands an approved decision and open question to a third MCP session and detects a stale CLI export", async () => {
    // Content runs on the operations surface (D3-2b): three separate /mcp/operations sessions of the installation
    // token, approval and supersession through its HTTP entry point, and the export through the operator's CLI.
    fixture = await startControllerFixture(0);
    const f = fixture, owner = f.installationToken;
    // project.create without a registration, as the installation (D3-3b).
    const { projectId } = await f.createProject("K4 synthetic");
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
      expect(await registrations(f)).toEqual([]);
    } finally { await third.close(); }
  });

  it("uploads, confirms keyed retries and downloads CLI attachments across restart and offline, and copies their snapshot bytes", async () => {
    fixture = await startControllerFixture(0);
    const f = fixture;
    // project.create without a registration, as the installation (D3-3b).
    const { projectId } = await f.createProject("Durable files");
    // The task and the attachments through the operator's CLI on the operations surface (D3-2b, D3-2c).
    const task = JSON.parse(await f.cli(["knowledge", "create_task", "--json", JSON.stringify({ projectId, title: "Evidence", description: "Durable bytes" }), "--idempotency-key", "task"])) as Written<KnowledgeTask>;
    const target = { projectId, recordKind: "task", recordId: task.value.id };
    const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const file = (filename: string, text: string) => {
      const bytes = Buffer.from(text);
      return { filename, bytes, sha256: sha(bytes), input: { ...target, filename, mediaType: "text/plain", dataBase64: bytes.toString("base64") } };
    };
    const proof = file("proof.txt", "built CLI attachment"), copy = file("copy.txt", "built CLI attachment"), later = file("later.txt", "uploaded offline");
    const upload = (input: Record<string, unknown>, key?: string) => ["knowledge", "create_attachment", "--json", JSON.stringify(input), ...(key !== undefined ? ["--idempotency-key", key] : [])];
    const entry = (item: typeof proof, key?: string) => ({ filename: item.filename, size: item.bytes.length, sha256: item.sha256, ...(key !== undefined ? { mediaType: "text/plain", idempotencyKey: key } : {}) });
    const batch = (...files: Array<ReturnType<typeof entry>>) => ["knowledge", "check_attachment_batch", "--json", JSON.stringify({ ...target, files })];
    const attachmentIds = () => f.cli(["knowledge", "attachments", "--json", JSON.stringify(target)])
      .then(text => (JSON.parse(text) as KnowledgePage<KnowledgeAttachment>).items.map(item => item.id).sort());
    // The key is the CLI's own flag: inside the upload input the operation's parse refuses it, and nothing is written.
    await expect(f.cli(upload({ ...proof.input, idempotencyKey: "attachment" })), "embedded key").rejects.toThrow("invalid_request");
    expect(await attachmentIds()).toEqual([]);
    const saved = JSON.parse(await f.cli(upload({ ...proof.input, sha256: proof.sha256 }, "attachment"))) as Written<KnowledgeAttachment>;
    expect(saved.value).toMatchObject({ ...target, filename: "proof.txt", mediaType: "text/plain", size: proof.bytes.length, sha256: proof.sha256, createdBy: "operator" });
    // The same bytes under another key and name: a second record over the one content-addressed object.
    const duplicate = JSON.parse(await f.cli(upload(copy.input, "same-hash"))) as Written<KnowledgeAttachment>;
    expect(duplicate.value).toMatchObject({ filename: "copy.txt", size: proof.bytes.length, sha256: proof.sha256 });
    expect(duplicate.value.id).not.toBe(saved.value.id);
    // A changed request under a retained key conflicts before any effect.
    await expect(f.cli(upload({ ...proof.input, filename: "changed.txt" }, "attachment")), "changed request").rejects.toThrow("idempotency_conflict");
    // A manifest's retry keys stay in its entries: both retained uploads are confirmed, the new file is incoming.
    const retries = batch(entry(proof, "attachment"), entry(copy, "same-hash"), entry(later));
    const checked = JSON.parse(await f.cli(retries)) as KnowledgeAttachmentPreflight;
    expect(checked).toMatchObject({ accepted: true, replayedFiles: ["proof.txt", "copy.txt"], incoming: { bytes: later.bytes.length, files: 1 }, violations: [],
      reservesCapacity: false, atomicUpload: false, policy: { projectId, used: { bytes: 2 * proof.bytes.length, files: 2 } } });
    await f.restart();
    // After the restart the keyed upload replays its retained result and the retries are confirmed the same way.
    expect(JSON.parse(await f.cli(upload({ ...proof.input, sha256: proof.sha256 }, "attachment")))).toEqual(saved);
    expect(JSON.parse(await f.cli(retries))).toEqual(checked);
    const downloaded = JSON.parse(await f.cli(["knowledge", "attachment", "--json", JSON.stringify({ projectId, attachmentId: saved.value.id })])) as DownloadAnswer;
    expect(downloaded.attachment).toEqual(saved.value);
    expect(downloaded.disposition).toBe("attachment");
    expect(Buffer.from(downloaded.dataBase64, "base64")).toEqual(proof.bytes);
    expect(await attachmentIds()).toEqual([saved.value.id, duplicate.value.id].sort());

    // Offline, under the controller lock, the operator has no retention: a key is refused before any effect, on the
    // upload's flag and in a manifest entry alike, while an unkeyed upload and manifest run.
    await f.stop();
    await expect(f.cli(upload(later.input, "offline")), "offline key").rejects.toThrow("idempotency_unavailable");
    await expect(f.cli(batch(entry(proof, "attachment"))), "offline retry key").rejects.toThrow("idempotency_unavailable");
    expect(JSON.parse(await f.cli(batch(entry(later))))).toMatchObject({ accepted: true, replayedFiles: [], incoming: { bytes: later.bytes.length, files: 1 } });
    const offline = JSON.parse(await f.cli(upload({ ...later.input, sha256: later.sha256 }))) as Written<KnowledgeAttachment>;
    expect(offline.value).toMatchObject({ ...target, filename: "later.txt", size: later.bytes.length, sha256: later.sha256, createdBy: "operator" });
    const offlineDownload = JSON.parse(await f.cli(["knowledge", "attachment", "--json", JSON.stringify({ projectId, attachmentId: offline.value.id })])) as DownloadAnswer;
    expect(Buffer.from(offlineDownload.dataBase64, "base64")).toEqual(later.bytes);
    expect(JSON.parse(await f.cli(["knowledge", "attachment_policy", "--json", JSON.stringify({ projectId })])) as KnowledgeAttachmentPolicy)
      .toMatchObject({ projectId, used: { bytes: 2 * proof.bytes.length + later.bytes.length, files: 3 } });
    expect(await attachmentIds()).toEqual([saved.value.id, duplicate.value.id, offline.value.id].sort());

    // The snapshot copies each content-addressed object once, byte for byte, under the hash it is named by.
    const root = await mkdtemp(join(tmpdir(), "built-attachment-backup-"));
    try {
      const destination = join(root, "backup");
      expect(JSON.parse(await f.cli(["backup", "create", destination]))).toMatchObject({ state: "succeeded", error: null });
      const manifest = JSON.parse(await readFile(join(destination, "manifest.json"), "utf8")) as { formatVersion: number; attachments: Array<{ file: string; size: number; sha256: string }> };
      expect(manifest.formatVersion).toBe(1);
      expect(manifest.attachments.map(({ sha256, size }) => ({ sha256, size })).sort((a, b) => a.sha256.localeCompare(b.sha256)))
        .toEqual([{ sha256: proof.sha256, size: proof.bytes.length }, { sha256: later.sha256, size: later.bytes.length }].sort((a, b) => a.sha256.localeCompare(b.sha256)));
      for (const object of manifest.attachments) {
        const copied = await readFile(join(destination, "attachments", object.file));
        expect(copied).toEqual(object.sha256 === proof.sha256 ? proof.bytes : later.bytes);
        expect(sha(copied)).toBe(object.sha256);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

});
