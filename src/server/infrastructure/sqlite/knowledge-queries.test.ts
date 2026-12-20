// test-tier: heavy (durable SQLite stores)
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SqliteStateStore } from "./sqlite-state-store";
import { AuthenticationService } from "@/server/modules/authentication";
import { IdentityService, type AuthenticatedPrincipal, type CredentialAuthenticationRecord } from "@/server/modules/identity";
import { KnowledgeError } from "@/server/modules/knowledge";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";

const NOW = "2026-09-13T20:00:00.000Z";
/** A synthetic agent credential ID in the shape the `wts_<credential id>_<64 hex>` wire token carries. */
const AGENT_CREDENTIAL_ID = "00000000-0000-4000-8000-000000000001";
const directories: string[] = [];

function setup(ids: string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-knowledge-"));
  directories.push(directory);
  const path = join(directory, "state.sqlite3");
  const store = new SqliteStateStore(path);
  store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "test");
  // A fresh installation in token mode (the default): its installation token links runtime projects.
  const authentication = new AuthenticationService(store), installationToken = authentication.generateToken("test").token;
  expect(authentication.mode()).toBe("token");
  const installation = authentication.authenticateInstallation(installationToken)!;
  let next = 0;
  const providerSessions = { isCurrentProviderSession: () => true };
  const identityUnder = (authority: AuthenticationService) => new IdentityService(store, () => NOW, undefined, undefined, authority, undefined, providerSessions);
  const knowledge = (identity: IdentityService) => new LegacyKnowledgeContentService(store, identity, () => NOW, () => ids[next++] ?? `id-${next}`);
  const identity = identityUnder(authentication);
  // The agent holds a real wire token whose stored verifier is the one this token-mode identity service expects
  // (the synthetic agent verifier, OPEN-19); the test never picks it. The actor is what that same service returns
  // for the token, so every check below runs against a credential it actually verified.
  const agentToken = `wts_${AGENT_CREDENTIAL_ID}_${randomBytes(32).toString("hex")}`;
  const credential: CredentialAuthenticationRecord = {
    id: AGENT_CREDENTIAL_ID, principalId: "agent-1", kind: "agent_token", label: "test",
    tokenPrefix: `wts_${AGENT_CREDENTIAL_ID}`, verifierHash: identity.syntheticAgentTokenVerifier(agentToken), status: "active",
    expiresAt: null, createdAt: NOW, revokedAt: null, lastUsedAt: null,
  };
  store.saveCredential(credential, "test");
  store.saveKnowledgeProject({ id: "project-1", name: "Knowledge", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
  store.saveKnowledgeProjectGrant({ principalId: "agent-1", projectId: "project-1", permissions: ["knowledge:read", "knowledge:write"], revokedAt: null }, "test");
  const actor: AuthenticatedPrincipal = identity.authenticateBearer(agentToken);
  expect(actor).toEqual({ principalId: "agent-1", principalKind: "agent", credentialId: AGENT_CREDENTIAL_ID, authenticationMethod: "agent_token" });
  const service = knowledge(identity);
  /** The same installation restarted in open mode, where every caller is the anonymous installation. */
  const openMode = () => {
    authentication.setMode("open", "test");
    const open = new AuthenticationService(store);
    return { anonymous: open.anonymousInstallation()!, service: knowledge(identityUnder(open)) };
  };
  return { directory, path, store, service, actor, agentToken, installation, openMode };
}

/** An ordinary human with an active operator membership that includes knowledge:write. */
function humanActor(store: SqliteStateStore, projectId = "project-1"): AuthenticatedPrincipal {
  store.humanAccounts().createHumanPrincipal({ id: "human-1", kind: "human", status: "active" }, "local-cli");
  store.humanAccounts().saveHumanMembership({ principalId: "human-1", scope: { kind: "knowledge-project", id: projectId }, role: "operator", permissions: ["knowledge:read", "knowledge:write"], expectedRevision: 0 }, "local-cli", NOW);
  return { principalId: "human-1", principalKind: "human", credentialId: null, authenticationMethod: "provider_session" } as unknown as AuthenticatedPrincipal;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("knowledge service SQLite flow", () => {
  it("filters active tasks before pagination and counts the full authorized search", () => {
    const { store, service, actor } = setup();
    for (let i = 0; i < 30; i++) {
      const task = service.createTask("project-1", { title: `Archived work ${i}`, description: "Finished" }, { idempotencyKey: `create-${i}` }, actor).value;
      service.updateTask("project-1", task.id, { title: task.title, description: task.description, priority: "now", status: "done", expectedRevision: 1 }, { idempotencyKey: `finish-${i}` }, actor);
    }
    service.createTask("project-1", { title: "Active work", description: "Next step", priority: "next" }, { idempotencyKey: "active" }, actor);
    const page = service.listTasks("project-1", actor, { activeOnly: true, limit: 1 });
    expect(page.items.map(task => task.title)).toEqual(["Active work"]);
    expect(page.nextOffset).toBeNull();
    expect(page.total).toBe(1);
    expect(page.counts).toEqual({ active: 1, now: 0, next: 1, blocked: 0, done: 30, all: 31 });
    expect(service.listTasks("project-1", actor, { query: "aCTive", activeOnly: true }).counts.all).toBe(1);
    expect(service.listTasks("project-1", actor, { status: "done", limit: 1, offset: 25 })).toMatchObject({ total: 30, nextOffset: 26 });
    expect(service.execute({ operation: "tasks", input: { projectId: "project-1", activeOnly: true } }, actor)).toMatchObject({ total: 1 });
    expect(() => service.execute({ operation: "tasks", input: { projectId: "private", activeOnly: true } }, actor)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    store.close();
  });
  it("persists a thread, reply and atomically linked task across restart", () => {
    const { path, store, service, actor } = setup(["thread-1", "reply-1", "task-1", "relation-1"]);
    const thread = service.createThread("project-1", { title: "Finding", body: "Evidence" }, { idempotencyKey: "thread-key" }, actor).value;
    service.createReply("project-1", thread.id, { body: "Confirmed" }, { idempotencyKey: "reply-key" }, actor);
    const created = service.createTaskFromThread("project-1", thread.id, { title: "Act", description: "Do it", priority: "now" }, { idempotencyKey: "task-key" }, actor);
    expect(created.replayed).toBe(false);
    expect(service.relations("project-1", "thread", thread.id, actor).items).toMatchObject([{ ...created.value.relation, destination: { kind: "task", id: "task-1", title: "Act", status: "open" } }]);
    expect(store.listHistory("project-1", "task", created.value.task.id, 25, 0).items).toHaveLength(1);
    store.close();

    const reopened = new SqliteStateStore(path);
    expect(reopened.listThreads("project-1", 25, 0).items).toMatchObject([thread]);
    expect(reopened.getThread("project-1",thread.id)?.presentation).toMatchObject({displayTitle:"Finding",preview:"Evidence",imported:false,replyCount:1});
    expect(reopened.listReplies("project-1", thread.id, 25, 0).items).toHaveLength(1);
    expect(reopened.listTasks("project-1", 25, 0).items[0]).toMatchObject({ id: "task-1", revision: 1 });
    reopened.close();
  });

  it("replays identical requests and rejects an idempotency key with different content", () => {
    const { store, service, actor } = setup(["thread-1", "unused"]);
    const first = service.createThread("project-1", { title: "Finding", body: "Evidence" }, { idempotencyKey: "same" }, actor);
    const replay = service.createThread("project-1", { title: "Finding", body: "Evidence" }, { idempotencyKey: "same" }, actor);
    expect(replay).toEqual({ value: first.value, replayed: true });
    expect(store.listThreads("project-1", 25, 0).items).toHaveLength(1);
    expect(() => service.createThread("project-1", { title: "Changed", body: "Evidence" }, { idempotencyKey: "same" }, actor))
      .toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
    store.close();
  });

  it("detects a stale task revision without overwriting the current value", () => {
    const { store, service, actor } = setup(["thread-1", "task-1", "relation-1"]);
    service.createThread("project-1", { title: "Finding", body: "Evidence" }, { idempotencyKey: "thread" }, actor);
    const task = service.createTaskFromThread("project-1", "thread-1", { title: "Act", description: "First" }, { idempotencyKey: "task" }, actor).value.task;
    service.updateTask("project-1", task.id, { title: "Act", description: "Second", priority: "next", status: "in_progress", expectedRevision: 1 }, { idempotencyKey: "update-1" }, actor);
    expect(() => service.updateTask("project-1", task.id, { title: "Act", description: "Stale", priority: "later", status: "blocked", expectedRevision: 1 }, { idempotencyKey: "update-2" }, actor))
      .toThrowError(expect.objectContaining<Partial<KnowledgeError>>({ code: "revision_conflict", currentRevision: 2 }));
    expect(store.getTask("project-1", task.id)).toMatchObject({ description: "Second", revision: 2 });
    expect(store.listHistory("project-1", "task", task.id, 25, 0).items).toHaveLength(2);
    store.close();
  });

  it("rolls back task creation when its relation cannot be inserted", () => {
    const { store, service, actor } = setup(["thread-1", "task-1", "relation-1", "task-2", "relation-1"]);
    service.createThread("project-1", { title: "Finding", body: "Evidence" }, { idempotencyKey: "thread" }, actor);
    service.createTaskFromThread("project-1", "thread-1", { title: "First", description: "First" }, { idempotencyKey: "task-1" }, actor);
    expect(() => service.createTaskFromThread("project-1", "thread-1", { title: "Second", description: "Second" }, { idempotencyKey: "task-2" }, actor)).toThrow();
    expect(store.listTasks("project-1", 25, 0).items).toHaveLength(1);
    expect(store.getTask("project-1", "task-2")).toBeNull();
    expect(store.listHistory("project-1", "task", "task-2", 25, 0).items).toEqual([]);
    const retry = service.createTaskFromThread("project-1", "thread-1", { title: "Second", description: "Second" }, { idempotencyKey: "task-2" }, actor);
    expect(retry.replayed).toBe(false);
    expect(store.listTasks("project-1", 25, 0).items).toHaveLength(2);
    store.close();
  });

  it("preserves knowledge when its linked runtime project is removed", () => {
    const { store, service, actor, installation } = setup(["thread-1"]);
    const runtime = store.addProject({ name: "Runtime", repositoryPath: "/tmp/knowledge-runtime", port: 4321, executable: "pnpm", args: ["run", "dev"] });
    service.setRuntimeLink("project-1", runtime.id, 1, { idempotencyKey: "link" }, installation);
    service.createThread("project-1", { title: "Durable", body: "Keep me" }, { idempotencyKey: "thread" }, actor);

    store.removeProject(runtime.id, "test");

    expect(store.getKnowledgeProjectRuntimeLink("project-1")).toMatchObject({ runtimeProjectId: null, unlinkedAt: expect.any(String) });
    expect(store.listThreads("project-1", 25, 0).items).toHaveLength(1);
    store.close();
  });

  it("archives by revision and can explicitly relink an existing knowledge project", () => {
    const { store, service, actor, installation } = setup();
    const first = store.addProject({ name: "First", repositoryPath: "/tmp/knowledge-runtime-first", port: 4322, executable: "pnpm", args: ["run", "dev"] });
    const second = store.addProject({ name: "Second", repositoryPath: "/tmp/knowledge-runtime-second", port: 4323, executable: "pnpm", args: ["run", "dev"] });
    service.setRuntimeLink("project-1", first.id, 1, { idempotencyKey: "link-first" }, installation);
    expect(() => service.setRuntimeLink("project-1", second.id, 1, { idempotencyKey: "stale-link" }, installation))
      .toThrowError(expect.objectContaining({ code: "revision_conflict", currentRevision: 2 }));
    expect(service.setRuntimeLink("project-1", second.id, 2, { idempotencyKey: "link-second" }, installation).value.link.runtimeProjectId).toBe(second.id);

    const archived = service.archiveProject("project-1", 3, { idempotencyKey: "archive" }, actor);
    expect(archived.value).toMatchObject({ status: "archived", revision: 4 });
    expect(service.archiveProject("project-1", 3, { idempotencyKey: "archive" }, actor)).toEqual({ ...archived, replayed: true });
    expect(service.listThreads("project-1", actor).items).toEqual([]);
    expect(() => service.createThread("project-1", { title: "No", body: "No" }, { idempotencyKey: "blocked" }, actor))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));
    const restored = service.restoreProject("project-1", 4, { idempotencyKey: "restore" }, actor);
    expect(restored.value).toMatchObject({ status: "active", revision: 5 });
    expect(service.createThread("project-1", { title: "Again", body: "Allowed" }, { idempotencyKey: "after-restore" }, actor).value.title).toBe("Again");
    store.close();
  });

  it("maps invalid runtime links to knowledge errors", () => {
    const { store, service, installation } = setup();
    expect(() => service.setRuntimeLink("project-1", "missing", 1, { idempotencyKey: "missing" }, installation))
      .toThrowError(expect.objectContaining<Partial<KnowledgeError>>({ code: "not_found" }));

    const runtime = store.addProject({ name: "Runtime", repositoryPath: "/tmp/knowledge-runtime-shared", port: 4324, executable: "pnpm", args: ["run", "dev"] });
    service.setRuntimeLink("project-1", runtime.id, 1, { idempotencyKey: "first-link" }, installation);
    store.saveKnowledgeProject({ id: "project-2", name: "Second", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
    expect(() => service.setRuntimeLink("project-2", runtime.id, 1, { idempotencyKey: "duplicate-link" }, installation))
      .toThrowError(expect.objectContaining<Partial<KnowledgeError>>({ code: "invalid_request" }));
    store.close();
  });

  it("refuses an agent with knowledge:write to link, re-point or unlink a runtime project", () => {
    const { store, service, actor, installation } = setup();
    const first = store.addProject({ name: "First", repositoryPath: "/tmp/knowledge-agent-first", port: 4325, executable: "pnpm", args: ["run", "dev"] });
    const second = store.addProject({ name: "Second", repositoryPath: "/tmp/knowledge-agent-second", port: 4326, executable: "pnpm", args: ["run", "dev"] });
    store.saveKnowledgeProject({ id: "project-2", name: "Unlinked", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
    store.saveKnowledgeProjectGrant({ principalId: "agent-1", projectId: "project-2", permissions: ["knowledge:read", "knowledge:write"], revokedAt: null }, "test");
    service.setRuntimeLink("project-1", first.id, 1, { idempotencyKey: "installation-link" }, installation);
    const snapshot = () => ({
      projects: ["project-1", "project-2"].map(id => store.getKnowledgeProject(id)),
      links: ["project-1", "project-2"].map(id => store.getKnowledgeProjectRuntimeLink(id)),
      history: ["project-1", "project-2"].map(id => store.listHistory(id, "project", id, 25, 0).items),
      owners: [first.id, second.id].map(id => store.getRuntimeLinkOwner(id)),
    });
    const before = snapshot();
    const forbidden = expect.objectContaining({ code: "knowledge_forbidden" });

    expect(() => service.setRuntimeLink("project-2", second.id, 1, { idempotencyKey: "link" }, actor)).toThrowError(forbidden);
    expect(() => service.setRuntimeLink("project-1", second.id, 2, { idempotencyKey: "re-point" }, actor)).toThrowError(forbidden);
    expect(() => service.setRuntimeLink("project-1", null, 2, { idempotencyKey: "unlink" }, actor)).toThrowError(forbidden);
    expect(() => service.execute({ operation: "link_runtime", input: { projectId: "project-1", runtimeProjectId: null, expectedRevision: 2, idempotencyKey: "unlink-envelope" } }, actor)).toThrowError(forbidden);

    expect(snapshot()).toEqual(before);
    expect(before.links[0]).toMatchObject({ runtimeProjectId: first.id });
    expect(before.links[1]).toBeNull();
    store.close();
  });

  it("gives a refused caller the same error whether or not the runtime project exists", () => {
    const { store, service, actor } = setup();
    const human = humanActor(store);
    const runtime = store.addProject({ name: "Runtime", repositoryPath: "/tmp/knowledge-refused", port: 4327, executable: "pnpm", args: ["run", "dev"] });
    const refusal = (caller: AuthenticatedPrincipal, runtimeProjectId: string) => {
      try {
        service.setRuntimeLink("project-1", runtimeProjectId, 1, { idempotencyKey: `probe-${runtimeProjectId}` }, caller);
      } catch (error) {
        return { name: (error as Error).name, code: (error as { code?: string }).code, message: (error as Error).message };
      }
      throw new Error("expected a refusal");
    };
    for (const caller of [actor, human]) {
      const known = refusal(caller, runtime.id);
      expect(known.code).toBe("knowledge_forbidden");
      expect(refusal(caller, "missing-runtime")).toEqual(known);
    }
    expect(store.getKnowledgeProjectRuntimeLink("project-1")).toBeNull();
    expect(store.getKnowledgeProject("project-1")).toMatchObject({ revision: 1 });
    store.close();
  });

  it("refuses an ordinary human with knowledge:write a runtime link", () => {
    const { store, service } = setup();
    const human = humanActor(store);
    const runtime = store.addProject({ name: "Runtime", repositoryPath: "/tmp/knowledge-human", port: 4328, executable: "pnpm", args: ["run", "dev"] });
    // The membership does carry write access to the Knowledge project itself.
    expect(service.createThread("project-1", { title: "Human", body: "Allowed" }, { idempotencyKey: "human-thread" }, human).value.title).toBe("Human");
    expect(() => service.setRuntimeLink("project-1", runtime.id, 1, { idempotencyKey: "human-link" }, human))
      .toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    expect(store.getKnowledgeProjectRuntimeLink("project-1")).toBeNull();
    store.close();
  });

  it("lets the installation in token and open mode link, re-point and unlink with history", () => {
    const { store, service, installation, openMode } = setup();
    const first = store.addProject({ name: "First", repositoryPath: "/tmp/knowledge-allowed-first", port: 4329, executable: "pnpm", args: ["run", "dev"] });
    const second = store.addProject({ name: "Second", repositoryPath: "/tmp/knowledge-allowed-second", port: 4330, executable: "pnpm", args: ["run", "dev"] });

    expect(service.setRuntimeLink("project-1", first.id, 1, { idempotencyKey: "token-link" }, installation).value.link.runtimeProjectId).toBe(first.id);
    expect(service.execute({ operation: "link_runtime", input: { projectId: "project-1", runtimeProjectId: second.id, expectedRevision: 2, idempotencyKey: "token-re-point" } }, installation))
      .toMatchObject({ value: { link: { runtimeProjectId: second.id }, project: { revision: 3 } } });
    const open = openMode();
    // The open-mode controller does not take the token-mode actor; it takes the anonymous installation.
    expect(() => open.service.setRuntimeLink("project-1", null, 3, { idempotencyKey: "stale-token-unlink" }, installation)).toThrow();
    expect(open.service.setRuntimeLink("project-1", null, 3, { idempotencyKey: "open-unlink" }, open.anonymous).value.link).toMatchObject({ runtimeProjectId: null, unlinkedAt: NOW });
    expect(open.service.execute({ operation: "link_runtime", input: { projectId: "project-1", runtimeProjectId: first.id, expectedRevision: 4, idempotencyKey: "open-relink" } }, open.anonymous))
      .toMatchObject({ value: { link: { runtimeProjectId: first.id }, project: { revision: 5 } } });

    expect(store.getKnowledgeProjectRuntimeLink("project-1")).toMatchObject({ runtimeProjectId: first.id, unlinkedAt: null });
    const history = store.listHistory("project-1", "project", "project-1", 25, 0).items;
    expect(history.map(({ operation, revision, principalId, authenticationMethod }) => ({ operation, revision, principalId, authenticationMethod }))
      .sort((left, right) => left.revision - right.revision)).toEqual([
      { operation: "linked", revision: 2, principalId: "installation", authenticationMethod: "installation_token" },
      { operation: "linked", revision: 3, principalId: "installation", authenticationMethod: "installation_token" },
      { operation: "unlinked", revision: 4, principalId: "installation", authenticationMethod: "none" },
      { operation: "linked", revision: 5, principalId: "installation", authenticationMethod: "none" },
    ]);
    store.close();
  });

  it("rejects non-integer project revisions without corrupting state", () => {
    const { store, service, actor } = setup();
    expect(() => service.archiveProject("project-1", "1" as never, { idempotencyKey: "archive" }, actor))
      .toThrowError(expect.objectContaining<Partial<KnowledgeError>>({ code: "invalid_request" }));
    expect(store.getKnowledgeProject("project-1")).toMatchObject({ status: "active", revision: 1 });
    store.close();
  });

  it("replays semantically identical updates regardless of input property order", () => {
    const { store, service, actor } = setup(["thread-1", "task-1", "relation-1"]);
    service.createThread("project-1", { title: "Finding", body: "Evidence" }, { idempotencyKey: "thread" }, actor);
    service.createTaskFromThread("project-1", "thread-1", { title: "Task", description: "Before" }, { idempotencyKey: "task" }, actor);
    const first = service.updateTask("project-1", "task-1", { title: "Task", description: "After", status: "done", priority: "now", expectedRevision: 1 }, { idempotencyKey: "update" }, actor);
    const reordered = { expectedRevision: 1, priority: "now" as const, status: "done" as const, description: "After", title: "Task" };
    expect(service.updateTask("project-1", "task-1", reordered, { idempotencyKey: "update" }, actor)).toEqual({ ...first, replayed: true });
    store.close();
  });

  it("paginates more than 100 replies without gaps or duplicates", () => {
    const ids = ["thread-1", ...Array.from({ length: 101 }, (_, index) => `reply-${index + 1}`)];
    const { store, service, actor } = setup(ids);
    service.createThread("project-1", { title: "Thread", body: "Body" }, { idempotencyKey: "thread" }, actor);
    for (let index = 0; index < 101; index += 1) {
      service.createReply("project-1", "thread-1", { body: `Reply ${index + 1}` }, { idempotencyKey: `reply-${index + 1}` }, actor);
    }
    const first = service.listReplies("project-1", "thread-1", actor, { limit: 100 });
    const second = service.listReplies("project-1", "thread-1", actor, { limit: 100, offset: first.nextOffset! });
    expect(first.items).toHaveLength(100);
    expect(second.items).toHaveLength(1);
    expect(new Set([...first.items, ...second.items].map(({ id }) => id)).size).toBe(101);
    expect(second.nextOffset).toBeNull();
    const target=service.listReplies("project-1", "thread-1", actor, { limit: 25, targetReplyId: "reply-77" });
    expect(target).toMatchObject({offset:75,targetFound:true});
    expect(target.items.slice(0,2).map(reply=>reply.id)).toEqual(["reply-76","reply-77"]);
    const other=service.createThread("project-1", {title:"Other",body:"Body"}, {idempotencyKey:"other-thread"}, actor).value;
    expect(service.listReplies("project-1", other.id, actor, {targetReplyId:"reply-77"})).toMatchObject({targetFound:false,items:[]});
    expect(() => service.listReplies("private", "thread-1", actor, {targetReplyId:"reply-77"})).toThrowError(expect.objectContaining({code:"knowledge_forbidden"}));
    store.close();
  });

  it("paginates relation and history reads", () => {
    const { store, service, actor } = setup(["thread-1", "task-1", "relation-1"]);
    service.createThread("project-1", { title: "Thread", body: "Body" }, { idempotencyKey: "thread" }, actor);
    service.createTaskFromThread("project-1", "thread-1", { title: "Task", description: "First" }, { idempotencyKey: "task" }, actor);
    service.updateTask("project-1", "task-1", { title: "Task", description: "Second", status: "in_progress", priority: "next", expectedRevision: 1 }, { idempotencyKey: "update" }, actor);

    expect(service.relations("project-1", "thread", "thread-1", actor, { limit: 1 })).toMatchObject({ items: [{ id: "relation-1" }], nextOffset: null });
    const first = service.history("project-1", "task", "task-1", actor, { limit: 1 });
    const second = service.history("project-1", "task", "task-1", actor, { limit: 1, offset: first.nextOffset! });
    expect(first.items).toHaveLength(1);
    expect(first.nextOffset).toBe(1);
    expect(second.items).toHaveLength(1);
    expect(second.nextOffset).toBeNull();
    expect(first.items[0]?.id).not.toBe(second.items[0]?.id);
    store.close();
  });

  it("describes both relation directions, every stored endpoint kind, and unavailable destinations without rewriting records", () => {
    const {path,store,service,actor,agentToken}=setup(["thread-a","reply-a","task-a","base-edge","task-b"]);
    const thread=service.createThread("project-1",{title:"Discussion",body:"Context"},{idempotencyKey:"thread"},actor).value;
    const reply=service.createReply("project-1",thread.id,{body:"Answer"},{idempotencyKey:"reply"},actor).value;
    const task=service.createTaskFromThread("project-1",thread.id,{title:"Task",description:"Do work"},{idempotencyKey:"task"},actor).value.task;
    const second=service.createTask("project-1",{title:"Second",description:"More work"},{idempotencyKey:"second"},actor).value;
    store.saveKnowledgeProject({id:"project-2",name:"Foreign",status:"active",revision:1,createdAt:NOW,updatedAt:NOW},"test");
    store.close();
    const db=unmanagedFixtureDatabase(path);
    db.pragma("foreign_keys = ON");
    db.prepare("INSERT INTO knowledge_threads VALUES (?,?,?,?,?,?,?,?)").run(task.id,"project-1","Shared-ID discussion","Same ID, different kind",1,"agent-1",NOW,NOW);
    db.prepare("INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run("foreign-task","project-2","Private title","Private body","open","later",1,"agent-1",NOW,NOW);
    const insert=db.prepare("INSERT INTO knowledge_relations VALUES (?,?,?,?,?,?,?,?,?,?)");
    for(const [id,type,sourceKind,sourceId,targetKind,targetId] of [
      ["edge-reply","blocks","thread",thread.id,"reply",reply.id],
      ["edge-task","relates_to","task",task.id,"task",second.id],
      ["edge-reverse","supersedes","reply",reply.id,"task",task.id],
      ["edge-foreign","relates_to","task",task.id,"task","foreign-task"],
      ["edge-missing","relates_to","task",task.id,"thread","missing-thread"],
      ["edge-same-id","supersedes","thread",task.id,"task",task.id],
    ]) insert.run(id,"project-1",type,sourceKind,sourceId,targetKind,targetId,1,"agent-1",NOW);
    db.close();
    const reopened=new SqliteStateStore(path);
    // The restarted controller keeps the persisted token mode; the agent presents its token again to the restarted
    // identity service, which refuses the actor retained from the previous process until then.
    const restartedIdentity=new IdentityService(reopened,()=>NOW,undefined,undefined,new AuthenticationService(reopened));
    const reader=new LegacyKnowledgeContentService(reopened,restartedIdentity,()=>NOW);
    expect(()=>reader.relations("project-1","task",task.id,actor)).toThrowError(expect.objectContaining({code:"invalid_credential"}));
    const restarted=restartedIdentity.authenticateBearer(agentToken);
    expect(restarted).toEqual(actor);
    const before=reopened.exportKnowledgeProject("project-1");
    const taskRelations=reader.relations("project-1","task",task.id,restarted,{limit:25}).items;
    expect(taskRelations.find(row=>row.id==="base-edge")?.destination).toMatchObject({kind:"thread",id:thread.id,title:"Discussion"});
    expect(taskRelations.find(row=>row.id==="edge-task")?.destination).toMatchObject({kind:"task",id:second.id,title:"Second",status:"open"});
    expect(taskRelations.find(row=>row.id==="edge-reverse")?.destination).toMatchObject({kind:"reply",id:reply.id,title:"Discussion",threadId:thread.id});
    expect(taskRelations.find(row=>row.id==="edge-foreign")?.destination).toBeNull();
    expect(taskRelations.find(row=>row.id==="edge-missing")?.destination).toBeNull();
    expect(taskRelations.find(row=>row.id==="edge-same-id")?.destination).toMatchObject({kind:"thread",id:task.id,title:"Shared-ID discussion"});
    expect(reader.relations("project-1","thread",thread.id,restarted).items.find(row=>row.id==="edge-reply")?.destination).toMatchObject({kind:"reply",id:reply.id,threadId:thread.id});
    expect(reader.relations("project-1","reply",reply.id,restarted).items.find(row=>row.id==="edge-reverse")?.destination).toMatchObject({kind:"task",id:task.id,title:"Task"});
    const first=reader.relations("project-1","task",task.id,restarted,{limit:2});
    expect(first.items).toHaveLength(2);expect(first.nextOffset).toBe(2);
    expect(reader.relations("project-1","task",task.id,restarted,{limit:2,offset:2}).items).toHaveLength(2);
    expect(reopened.exportKnowledgeProject("project-1")).toEqual(before);
    reopened.close();
  });

  it("replays a successful write after the project is archived", () => {
    const { store, service, actor } = setup(["thread-1", "unused"]);
    const first = service.createThread("project-1", { title: "Saved", body: "Body" }, { idempotencyKey: "thread" }, actor);
    service.archiveProject("project-1", 1, { idempotencyKey: "archive" }, actor);
    expect(service.createThread("project-1", { title: "Saved", body: "Body" }, { idempotencyKey: "thread" }, actor)).toEqual({ ...first, replayed: true });
    store.close();
  });
});

describe("knowledge browsing", () => {
  it("matches Polish title casing and normalized accents before paging tasks and threads", () => {
    const { store, service, actor } = setup();
    for (const [index, title] of ["ŁÓDŹ", "łódź", "Other", "ŁÓDŹ".normalize("NFD")].entries()) {
      service.createTask("project-1", { title, description: "Details" }, { idempotencyKey: `task-${index}` }, actor);
      service.createThread("project-1", { title, body: "Details" }, { idempotencyKey: `thread-${index}` }, actor);
    }
    for (const query of ["łódź", "ŁÓDŹ", "ŁÓDŹ".normalize("NFD")]) {
      for (const operation of ["tasks", "threads"] as const) {
        const pages = [0, 1, 2].map(offset => service.execute({ operation, input: { projectId: "project-1", query, limit: 1, offset } }, actor) as { items: Array<{ id: string; title: string }>; nextOffset: number | null });
        expect(pages.map(page => page.items.length)).toEqual([1, 1, 1]);
        expect(new Set(pages.flatMap(page => page.items.map(item => item.id))).size).toBe(3);
        expect(pages.map(page => page.nextOffset)).toEqual([1, 2, null]);
      }
    }
    store.close();
  });

  it("filters before pagination, returns summaries, and lists only readable projects", () => {
    const { store, service, actor } = setup();
    for (let index = 0; index < 4; index++) service.createTask("project-1", { title: index % 2 ? "Chosen" : "Other", description: "Full description", priority: index % 2 ? "now" : "later" }, { idempotencyKey: `task-${index}` }, actor);
    const first = service.execute({ operation: "tasks", input: { projectId: "project-1", priority: "now", query: "chosen", limit: 1 } }, actor) as { items: Array<{ id: string }>; nextOffset: number };
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).not.toHaveProperty("description");
    expect(first.nextOffset).toBe(1);
    const second = service.execute({ operation: "tasks", input: { projectId: "project-1", priority: "now", offset: first.nextOffset, limit: 1 } }, actor) as { items: Array<{ id: string }>; nextOffset: null };
    expect(second.items[0].id).not.toBe(first.items[0].id); expect(second.nextOffset).toBeNull();
    expect(service.execute({ operation: "projects", input: {} }, actor)).toMatchObject({ items: [{ id: "project-1", writable: true }], nextOffset: null });
    expect(service.execute({ operation: "project", input: { projectId: "project-1" } }, actor)).toMatchObject({ id: "project-1", writable: true });
    store.close();
  });
});
