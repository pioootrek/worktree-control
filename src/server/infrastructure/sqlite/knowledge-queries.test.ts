// test-tier: heavy (durable SQLite stores)
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SqliteStateStore } from "./sqlite-state-store";
import { knowledgeContent, legacyIdempotencyRows, type ContentAuthor } from "./fixtures/knowledge-content-fixture";
import { AuthenticationService } from "@/server/modules/authentication";
import { IdentityService, type AuthenticatedPrincipal, type CredentialAuthenticationRecord } from "@/server/modules/identity";
import type { KnowledgeError } from "@/server/modules/knowledge";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import type { KnowledgeHistoryEntry, KnowledgePage, KnowledgeRelation, KnowledgeRelationView, KnowledgeReply, KnowledgeReplyPage, KnowledgeTask, KnowledgeThread } from "@/shared/contracts/knowledge";
import { parseKnowledgeContent, type KnowledgeContentName } from "@/shared/contracts/knowledge-content";

/**
 * Knowledge records over the real SQLite store. Content runs on the active
 * path (D3-2b): the operation's parse and `runKnowledgeContent`
 * (`./fixtures/knowledge-content-fixture`), with the agent as the author the
 * runner would hand the domain. Content authorization, replay by key and the
 * project list moved to the operations runner (`modules/operations/knowledge-content-boundaries.test.ts`,
 * `project.list`). D3-3b retired the legacy project archive, restore and
 * runtime link with their authorization (`project.archive`, `project.restore`,
 * `registration.attach` and `registration.move` replace them on the
 * operations surface, tested there); archived projects and historical links
 * are seeded here through the test-only `LegacyKnowledgeContentService`, as
 * the released builds wrote them, to check what the store keeps.
 */

const NOW = "2026-09-13T20:00:00.000Z";
/** A synthetic agent credential ID in the shape the `wts_<credential id>_<64 hex>` wire token carries. */
const AGENT_CREDENTIAL_ID = "00000000-0000-4000-8000-000000000001";
const AGENT: ContentAuthor = { principalId: "agent-1", authenticationMethod: "agent_token" };
const directories: string[] = [];
type Written<T> = { value: T };

function setup(ids: string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-knowledge-"));
  directories.push(directory);
  const path = join(directory, "state.sqlite3");
  const store = new SqliteStateStore(path);
  store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "test");
  // A fresh installation in token mode (the default): its installation token linked runtime projects in released builds.
  const authentication = new AuthenticationService(store), installationToken = authentication.generateToken("test").token;
  expect(authentication.mode()).toBe("token");
  const installation = authentication.authenticateInstallation(installationToken)!;
  let next = 0;
  const id = () => ids[next++] ?? `id-${next}`;
  const providerSessions = { isCurrentProviderSession: () => true };
  const identityUnder = (authority: AuthenticationService) => new IdentityService(store, () => NOW, undefined, undefined, authority, undefined, providerSessions);
  const knowledge = (identity: IdentityService) => new LegacyKnowledgeContentService(store, identity, () => NOW, id);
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
  /** Test-only historical seeding of the released project archive, restore and runtime link. */
  const seed = knowledge(identity);
  const content = knowledgeContent(store, { author: AGENT, clock: () => NOW, id });
  const call = <T>(operation: KnowledgeContentName, input: Record<string, unknown>, projectId = "project-1"): T => content.run<T>(operation, { projectId, ...input });
  const thread = (title: string, body: string, projectId = "project-1") => content.thread({ projectId, title, body });
  const createTask = (input: Record<string, unknown>, projectId = "project-1") => call<Written<KnowledgeTask>>("create_task", input, projectId).value;
  const fromThread = (threadId: string, input: Record<string, unknown>) => call<Written<{ task: KnowledgeTask; relation: KnowledgeRelation }>>("task_from_thread", { threadId, ...input }).value;
  const updateTask = (taskId: string, input: Record<string, unknown>) => call<Written<KnowledgeTask>>("update_task", { taskId, ...input }).value;
  /** The same installation restarted in open mode, where every caller is the anonymous installation. */
  const openMode = () => {
    authentication.setMode("open", "test");
    const open = new AuthenticationService(store);
    return { anonymous: open.anonymousInstallation()!, seed: knowledge(identityUnder(open)) };
  };
  return { directory, path, store, identity, seed, content, call, thread, createTask, fromThread, updateTask, actor, agentToken, installation, openMode };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("knowledge service SQLite flow", () => {
  it("filters active tasks before pagination and counts the full matching set", () => {
    const { store, call, createTask, updateTask } = setup();
    for (let i = 0; i < 30; i++) {
      const task = createTask({ title: `Archived work ${i}`, description: "Finished" });
      updateTask(task.id, { title: task.title, description: task.description, priority: "now", status: "done", expectedRevision: 1 });
    }
    createTask({ title: "Active work", description: "Next step", priority: "next" });
    // Another project's records never enter this project's pages or counts (the runner masks the project itself).
    store.saveKnowledgeProject({ id: "project-2", name: "Private", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
    const foreign = createTask({ title: "Active private work", description: "Private" }, "project-2");
    type TaskList = KnowledgePage<{ id: string; title: string }> & { total: number; counts: Record<string, number> };
    const page = call<TaskList>("tasks", { activeOnly: true, limit: 1 });
    expect(page.items.map(task => task.title)).toEqual(["Active work"]);
    expect(page.items[0]).not.toHaveProperty("description");
    expect(page.nextOffset).toBeNull();
    expect(page.total).toBe(1);
    expect(page.counts).toEqual({ active: 1, now: 0, next: 1, blocked: 0, done: 30, all: 31 });
    expect(call<TaskList>("tasks", { query: "aCTive", activeOnly: true }).counts.all).toBe(1);
    expect(call<TaskList>("tasks", { status: "done", limit: 1, offset: 25 })).toMatchObject({ total: 30, nextOffset: 26 });
    expect(call<TaskList>("tasks", { activeOnly: true }, "project-2")).toMatchObject({ total: 1, items: [{ id: foreign.id }] });
    store.close();
  });

  it("persists a thread, reply and atomically linked task across restart", () => {
    const { path, store, call, thread: createThread, fromThread } = setup(["thread-1", "reply-1", "task-1", "relation-1"]);
    const thread = createThread("Finding", "Evidence");
    call("create_reply", { threadId: thread.id, body: "Confirmed" });
    const created = fromThread(thread.id, { title: "Act", description: "Do it", priority: "now" });
    expect(created.relation).toMatchObject({ id: "relation-1", type: "derived_from", sourceKind: "task", sourceId: "task-1", targetKind: "thread", targetId: thread.id });
    expect(call<KnowledgePage<KnowledgeRelationView>>("relations", { recordKind: "thread", recordId: thread.id }).items)
      .toMatchObject([{ ...created.relation, destination: { kind: "task", id: "task-1", title: "Act", status: "open" } }]);
    expect(store.listHistory("project-1", "task", created.task.id, 25, 0).items).toHaveLength(1);
    expect(store.listHistory("project-1", "relation", created.relation.id, 25, 0).items).toMatchObject([{ operation: "linked", principalId: "agent-1", authenticationMethod: "agent_token" }]);
    store.close();

    const reopened = new SqliteStateStore(path);
    expect(reopened.listThreads("project-1", 25, 0).items).toMatchObject([thread]);
    expect(reopened.getThread("project-1",thread.id)?.presentation).toMatchObject({displayTitle:"Finding",preview:"Evidence",imported:false,replyCount:1});
    expect(reopened.listReplies("project-1", thread.id, 25, 0).items).toHaveLength(1);
    expect(reopened.listTasks("project-1", 25, 0).items[0]).toMatchObject({ id: "task-1", revision: 1 });
    reopened.close();
  });

  it("keeps released builds' idempotency records while an operations write of the same input is a fresh record", () => {
    // Replay by key, a conflicting key and key order are the runner's on the operations surface (knowledge-content-boundaries.test.ts);
    // the store never reads a legacy record for an operations context.
    const { store, identity, actor, call, thread, createTask, updateTask } = setup(["thread-1", "task-1"]);
    // Seeded the way a released build wrote them: the legacy service with its idempotency names and keys.
    const queue = ["legacy-thread", "legacy-task"];
    const legacy = new LegacyKnowledgeContentService(store, identity, () => NOW, () => queue.shift()!);
    legacy.createThread("project-1", { title: "Finding", body: "Evidence" }, { idempotencyKey: "same" }, actor);
    legacy.createTask("project-1", { title: "Task", description: "Before" }, { idempotencyKey: "task" }, actor);
    const rows = legacyIdempotencyRows(store);
    expect(rows.map(row => [row.operation, row.idempotency_key])).toEqual([["thread.create", "same"], ["task.create", "task"]]);
    // The same content on the operations path: new records, the legacy rows untouched.
    expect(thread("Finding", "Evidence").id).not.toBe("legacy-thread");
    const task = createTask({ title: "Task", description: "Before" });
    expect(task.id).not.toBe("legacy-task");
    expect(store.listThreads("project-1", 25, 0).items).toHaveLength(2);
    // Input property order does not change the parsed request the runner fingerprints, nor the write.
    const ordered = { projectId: "project-1", taskId: task.id, title: "Task", description: "After", status: "done", priority: "now", expectedRevision: 1 };
    const reordered = { expectedRevision: 1, priority: "now", status: "done", description: "After", title: "Task", taskId: task.id, projectId: "project-1" };
    expect(parseKnowledgeContent("update_task", reordered)).toEqual(parseKnowledgeContent("update_task", ordered));
    expect(updateTask(task.id, { expectedRevision: 1, priority: "now", status: "done", description: "After", title: "Task" })).toMatchObject({ revision: 2, status: "done" });
    expect(call<KnowledgeTask>("task", { taskId: "legacy-task" })).toMatchObject({ revision: 1, description: "Before" });
    expect(legacyIdempotencyRows(store)).toEqual(rows);
    store.close();
  });

  it("detects a stale task revision without overwriting the current value", () => {
    const { store, content, thread, fromThread, updateTask } = setup(["thread-1", "task-1", "relation-1"]);
    thread("Finding", "Evidence");
    const task = fromThread("thread-1", { title: "Act", description: "First" }).task;
    updateTask(task.id, { title: "Act", description: "Second", priority: "next", status: "in_progress", expectedRevision: 1 });
    const commits = content.commits();
    expect(() => updateTask(task.id, { title: "Act", description: "Stale", priority: "later", status: "blocked", expectedRevision: 1 }))
      .toThrowError(expect.objectContaining<Partial<KnowledgeError>>({ code: "revision_conflict", currentRevision: 2 }));
    expect(content.commits()).toBe(commits);
    expect(store.getTask("project-1", task.id)).toMatchObject({ description: "Second", revision: 2 });
    expect(store.listHistory("project-1", "task", task.id, 25, 0).items).toHaveLength(2);
    store.close();
  });

  it("rolls back task creation when its relation cannot be inserted", () => {
    const { store, content, thread, fromThread } = setup(["thread-1", "task-1", "relation-1", "task-2", "relation-1"]);
    thread("Finding", "Evidence");
    fromThread("thread-1", { title: "First", description: "First" });
    // The candidate crosses the commit point; the relation insert then fails on the taken ID and the whole transaction rolls back.
    expect(() => fromThread("thread-1", { title: "Second", description: "Second" })).toThrow();
    expect(content.commits()).toBe(2);
    expect(store.listTasks("project-1", 25, 0).items).toHaveLength(1);
    expect(store.getTask("project-1", "task-2")).toBeNull();
    expect(store.listHistory("project-1", "task", "task-2", 25, 0).items).toEqual([]);
    const retry = fromThread("thread-1", { title: "Second", description: "Second" });
    expect(retry.task.id).not.toBe("task-2");
    expect(store.listTasks("project-1", 25, 0).items).toHaveLength(2);
    store.close();
  });

  it("preserves knowledge when its historically linked runtime project is removed", () => {
    const { store, seed, thread, installation } = setup(["thread-1"]);
    const runtime = store.addProject({ name: "Runtime", repositoryPath: "/tmp/knowledge-runtime", port: 4321, executable: "pnpm", args: ["run", "dev"] });
    seed.setRuntimeLink("project-1", runtime.id, 1, { idempotencyKey: "link" }, installation);
    thread("Durable", "Keep me");

    store.removeProject(runtime.id, "test");

    expect(store.getKnowledgeProjectRuntimeLink("project-1")).toMatchObject({ runtimeProjectId: null, unlinkedAt: expect.any(String) });
    expect(store.listThreads("project-1", 25, 0).items).toHaveLength(1);
    store.close();
  });

  it("keeps an archived project's content readable and refuses every content write until it is restored", () => {
    const { store, seed, content, call, thread, createTask, actor } = setup(["thread-1"]);
    const kept = thread("Kept", "Before the archive");
    expect(seed.archiveProject("project-1", 1, { idempotencyKey: "archive" }, actor).value).toMatchObject({ status: "archived", revision: 2 });
    // The archived state limits writes only (section 3.8): reads still answer, every content write is refused before its commit point.
    expect(call<KnowledgePage<{ id: string }>>("threads", {}).items.map(item => item.id)).toEqual([kept.id]);
    const commits = content.commits();
    expect(() => createTask({ title: "No", description: "No" })).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(() => call("create_reply", { threadId: kept.id, body: "No" })).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(() => thread("No", "No")).toThrow("project_archived");
    expect(content.commits()).toBe(commits);
    expect(store.listThreads("project-1", 25, 0).items).toHaveLength(1);
    expect(seed.restoreProject("project-1", 2, { idempotencyKey: "restore" }, actor).value).toMatchObject({ status: "active", revision: 3 });
    expect(thread("Again", "Allowed").title).toBe("Again");
    expect(createTask({ title: "Again", description: "Allowed" }).title).toBe("Again");
    store.close();
  });

  it("keeps the history of released runtime links, with their authors and methods, across a restart", () => {
    const { path, store, seed, installation, openMode } = setup();
    const first = store.addProject({ name: "First", repositoryPath: "/tmp/knowledge-allowed-first", port: 4329, executable: "pnpm", args: ["run", "dev"] });
    const second = store.addProject({ name: "Second", repositoryPath: "/tmp/knowledge-allowed-second", port: 4330, executable: "pnpm", args: ["run", "dev"] });
    // Seeded the way released builds wrote them: the installation token, then the anonymous installation of open mode.
    seed.setRuntimeLink("project-1", first.id, 1, { idempotencyKey: "token-link" }, installation);
    seed.setRuntimeLink("project-1", second.id, 2, { idempotencyKey: "token-re-point" }, installation);
    const open = openMode();
    open.seed.setRuntimeLink("project-1", null, 3, { idempotencyKey: "open-unlink" }, open.anonymous);
    open.seed.setRuntimeLink("project-1", first.id, 4, { idempotencyKey: "open-relink" }, open.anonymous);
    store.close();

    const reopened = new SqliteStateStore(path);
    expect(reopened.getKnowledgeProjectRuntimeLink("project-1")).toMatchObject({ runtimeProjectId: first.id, unlinkedAt: null });
    expect(reopened.getKnowledgeProject("project-1")).toMatchObject({ status: "active", revision: 5 });
    const history = reopened.listHistory("project-1", "project", "project-1", 25, 0).items;
    expect(history.map(({ operation, revision, principalId, authenticationMethod }) => ({ operation, revision, principalId, authenticationMethod }))
      .sort((left, right) => left.revision - right.revision)).toEqual([
      { operation: "linked", revision: 2, principalId: "installation", authenticationMethod: "installation_token" },
      { operation: "linked", revision: 3, principalId: "installation", authenticationMethod: "installation_token" },
      { operation: "unlinked", revision: 4, principalId: "installation", authenticationMethod: "none" },
      { operation: "linked", revision: 5, principalId: "installation", authenticationMethod: "none" },
    ]);
    reopened.close();
  });

  it("paginates more than 100 replies without gaps or duplicates", () => {
    const ids = ["thread-1", ...Array.from({ length: 101 }, (_, index) => `reply-${index + 1}`)];
    const { store, call, thread } = setup(ids);
    thread("Thread", "Body");
    for (let index = 0; index < 101; index += 1) call("create_reply", { threadId: "thread-1", body: `Reply ${index + 1}` });
    const replies = (input: Record<string, unknown>, projectId = "project-1") => call<KnowledgeReplyPage>("replies", input, projectId);
    const first = replies({ threadId: "thread-1", limit: 100 });
    const second = replies({ threadId: "thread-1", limit: 100, offset: first.nextOffset! });
    expect(first.items).toHaveLength(100);
    expect(second.items).toHaveLength(1);
    expect(new Set([...first.items, ...second.items].map(({ id }) => id)).size).toBe(101);
    expect(second.nextOffset).toBeNull();
    const target = replies({ threadId: "thread-1", limit: 25, targetReplyId: "reply-77" });
    expect(target).toMatchObject({offset:75,targetFound:true});
    expect(target.items.slice(0,2).map(reply => reply.id)).toEqual(["reply-76","reply-77"]);
    const other = thread("Other", "Body");
    expect(replies({ threadId: other.id, targetReplyId: "reply-77" })).toMatchObject({targetFound:false,items:[]});
    // The thread does not exist in another project: not_found exactly as a missing thread.
    store.saveKnowledgeProject({ id: "project-2", name: "Private", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
    expect(() => replies({ threadId: "thread-1", targetReplyId: "reply-77" }, "project-2")).toThrowError(expect.objectContaining({code:"not_found"}));
    store.close();
  });

  it("paginates relation and history reads", () => {
    const { store, call, thread, fromThread, updateTask } = setup(["thread-1", "task-1", "relation-1"]);
    thread("Thread", "Body");
    fromThread("thread-1", { title: "Task", description: "First" });
    updateTask("task-1", { title: "Task", description: "Second", status: "in_progress", priority: "next", expectedRevision: 1 });

    expect(call("relations", { recordKind: "thread", recordId: "thread-1", limit: 1 })).toMatchObject({ items: [{ id: "relation-1" }], nextOffset: null });
    const history = (offset = 0) => call<KnowledgePage<KnowledgeHistoryEntry>>("history", { recordKind: "task", recordId: "task-1", limit: 1, offset });
    const first = history();
    const second = history(first.nextOffset!);
    expect(first.items).toHaveLength(1);
    expect(first.nextOffset).toBe(1);
    expect(second.items).toHaveLength(1);
    expect(second.nextOffset).toBeNull();
    expect(first.items[0]?.id).not.toBe(second.items[0]?.id);
    store.close();
  });

  it("describes both relation directions, every stored endpoint kind, and unavailable destinations without rewriting records", () => {
    const {path,store,call,thread:createThread,fromThread,createTask,actor,agentToken}=setup(["thread-a","reply-a","task-a","base-edge","task-b"]);
    const thread=createThread("Discussion","Context");
    const reply=call<Written<KnowledgeReply>>("create_reply",{threadId:thread.id,body:"Answer"}).value;
    const task=fromThread(thread.id,{title:"Task",description:"Do work"}).task;
    const second=createTask({title:"Second",description:"More work"});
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
    expect(()=>restartedIdentity.authorizeKnowledge(actor,"project-1","knowledge:read")).toThrowError(expect.objectContaining({code:"invalid_credential"}));
    expect(restartedIdentity.authenticateBearer(agentToken)).toEqual(actor);
    const reader=knowledgeContent(reopened,{author:AGENT,clock:()=>NOW});
    const relations=(recordKind:string,recordId:string,page:Record<string,unknown>={})=>reader.run<KnowledgePage<KnowledgeRelationView>>("relations",{projectId:"project-1",recordKind,recordId,...page});
    const before=reopened.exportKnowledgeProject("project-1");
    const taskRelations=relations("task",task.id,{limit:25}).items;
    expect(taskRelations.find(row=>row.id==="base-edge")?.destination).toMatchObject({kind:"thread",id:thread.id,title:"Discussion"});
    expect(taskRelations.find(row=>row.id==="edge-task")?.destination).toMatchObject({kind:"task",id:second.id,title:"Second",status:"open"});
    expect(taskRelations.find(row=>row.id==="edge-reverse")?.destination).toMatchObject({kind:"reply",id:reply.id,title:"Discussion",threadId:thread.id});
    expect(taskRelations.find(row=>row.id==="edge-foreign")?.destination).toBeNull();
    expect(taskRelations.find(row=>row.id==="edge-missing")?.destination).toBeNull();
    expect(taskRelations.find(row=>row.id==="edge-same-id")?.destination).toMatchObject({kind:"thread",id:task.id,title:"Shared-ID discussion"});
    expect(relations("thread",thread.id).items.find(row=>row.id==="edge-reply")?.destination).toMatchObject({kind:"reply",id:reply.id,threadId:thread.id});
    expect(relations("reply",reply.id).items.find(row=>row.id==="edge-reverse")?.destination).toMatchObject({kind:"task",id:task.id,title:"Task"});
    const first=relations("task",task.id,{limit:2});
    expect(first.items).toHaveLength(2);expect(first.nextOffset).toBe(2);
    expect(relations("task",task.id,{limit:2,offset:2}).items).toHaveLength(2);
    expect(reopened.exportKnowledgeProject("project-1")).toEqual(before);
    reopened.close();
  });
});

describe("knowledge browsing", () => {
  it("matches Polish title casing and normalized accents before paging tasks and threads", () => {
    const { store, call, thread, createTask } = setup();
    for (const title of ["ŁÓDŹ", "łódź", "Other", "ŁÓDŹ".normalize("NFD")]) {
      createTask({ title, description: "Details" });
      thread(title, "Details");
    }
    for (const query of ["łódź", "ŁÓDŹ", "ŁÓDŹ".normalize("NFD")]) {
      for (const operation of ["tasks", "threads"] as const) {
        const pages = [0, 1, 2].map(offset => call<{ items: Array<{ id: string; title: string }>; nextOffset: number | null }>(operation, { query, limit: 1, offset }));
        expect(pages.map(page => page.items.length)).toEqual([1, 1, 1]);
        expect(new Set(pages.flatMap(page => page.items.map(item => item.id))).size).toBe(3);
        expect(pages.map(page => page.nextOffset)).toEqual([1, 2, null]);
      }
    }
    store.close();
  });

  it("filters before pagination and returns summaries", () => {
    // The readable-project list and a project's status moved to project.list and project.status (rows 7.13 and 7.14).
    const { store, call, createTask, thread } = setup();
    for (let index = 0; index < 4; index++) createTask({ title: index % 2 ? "Chosen" : "Other", description: "Full description", priority: index % 2 ? "now" : "later" });
    const first = call<{ items: Array<{ id: string }>; nextOffset: number }>("tasks", { priority: "now", query: "chosen", limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).not.toHaveProperty("description");
    expect(first.nextOffset).toBe(1);
    const second = call<{ items: Array<{ id: string }>; nextOffset: null }>("tasks", { priority: "now", offset: first.nextOffset, limit: 1 });
    expect(second.items[0].id).not.toBe(first.items[0].id); expect(second.nextOffset).toBeNull();
    const created: KnowledgeThread = thread("Summary", "Full body");
    expect(call<{ items: Array<Record<string, unknown>> }>("threads", { query: "summary" }).items).toEqual([expect.objectContaining({ id: created.id, title: "Summary" })]);
    expect(call<{ items: Array<Record<string, unknown>> }>("threads", { query: "summary" }).items[0]).not.toHaveProperty("body");
    store.close();
  });
});
