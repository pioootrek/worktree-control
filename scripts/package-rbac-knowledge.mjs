// D3-2b Knowledge content checks of the installed-artifact acceptance (package-rbac.mjs). Finite and
// fixture-owned: every request goes to the fixture's own controller, socket or CLI, and nothing is retried.
import assert from "node:assert/strict";

/** This module's own URL: package-rbac.mjs reads only the line numbers of its stack frames that name exactly this URL. */
export const KNOWLEDGE_MODULE_URL = import.meta.url;

/**
 * The 26 Knowledge content operations of dispositions section 3.8 (rows 7.1 to 7.12 and 7.15 to 7.29), in the
 * matrix's row order. `knowledgeContentNames` of src/shared/contracts/knowledge-content.ts; the installed
 * package is checked from outside, so the names are spelled here.
 */
export const KNOWLEDGE_CONTENT_NAMES = Object.freeze([
  "memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "search", "task_context", "check_context_export", "export_context",
  "threads", "reply", "thread", "replies", "tasks", "task", "relations", "history",
  "create_reply", "create_task", "task_from_thread", "update_task", "task_state", "update_task_state",
]);
/** The eight operations the legacy `/api/knowledge` route and the legacy `/mcp` tools still serve (`legacyKnowledgeSchemas`). */
export const LEGACY_KNOWLEDGE_OPERATIONS = Object.freeze(["archive_project", "restore_project", "link_runtime", "attachment_policy",
  "check_attachment_batch", "attachments", "attachment", "create_attachment"]);
/** The 29 operations D3-2b retired from both legacy surfaces: thread creation, the two project reads and the content family. */
export const RETIRED_LEGACY_KNOWLEDGE = Object.freeze(["create_thread", "project", "projects", ...KNOWLEDGE_CONTENT_NAMES]);
assert.equal(KNOWLEDGE_CONTENT_NAMES.length, 26); assert.equal(RETIRED_LEGACY_KNOWLEDGE.length, 29);
assert.equal(new Set([...RETIRED_LEGACY_KNOWLEDGE, ...LEGACY_KNOWLEDGE_OPERATIONS]).size, 37, "The full legacy contract has 37 operations.");

const byCodeUnits = (a, b) => a < b ? -1 : a > b ? 1 : 0;
/**
 * The content tools on /mcp/operations, `knowledge_<name>`, in operation-ID order: the order the catalogue lists
 * every tool in. A tool name differs from its operation ID only in the separator after the family, and every tool
 * of this family shares that prefix, so the name order is the operation order (asserted).
 */
export const KNOWLEDGE_CONTENT_TOOLS = Object.freeze(KNOWLEDGE_CONTENT_NAMES.map(name => `knowledge.${name}`).sort(byCodeUnits).map(id => id.replace(".", "_")));
assert.deepEqual([...KNOWLEDGE_CONTENT_TOOLS].sort(byCodeUnits), KNOWLEDGE_CONTENT_TOOLS);
/** The one `M†` content tool: listed and dispatched for full authority only (an agent sees an unknown tool). */
export const KNOWLEDGE_FULL_AUTHORITY_TOOLS = Object.freeze(["knowledge_approve_memory"]);
/** A catalogue of `local` tool names with the content tools merged in: all 26 for full authority, 25 otherwise. */
export function withKnowledgeContentTools(local, fullAuthority) {
  const content = KNOWLEDGE_CONTENT_TOOLS.filter(name => fullAuthority || !KNOWLEDGE_FULL_AUTHORITY_TOOLS.includes(name));
  return Object.freeze([...local, ...content].sort(byCodeUnits));
}

/** The answers of the legacy surfaces to a retired operation (D3-2b, f376716d): after authentication, before parsing. */
const RETIRED_HTTP = Object.freeze({ status: 400, body: Object.freeze({ code: "invalid_request", error: "Invalid knowledge operation." }) });
const retiredTool = name => [true, [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }]];
const FORBIDDEN_HTTP = Object.freeze({ status: 403, body: Object.freeze({ code: "knowledge_forbidden", error: "Knowledge access denied." }) });

/**
 * The Knowledge part of the installed acceptance. `ctx` supplies the fixture's own primitives:
 * `endpoint()` and `mcpURL()` (the running controller), `socket(operation, body, headers)` (the private admin
 * socket), `cli` ({ command, json, refusal } of the installed CLI, each `(args, extra?)`), `observe(read)` (a
 * read-only database connection), `idempotencyRecords(key)`, `credentialUsage(principalId)`, `operationRefusal`,
 * `mutationRefusal`, `operator` (the reserved author's ID) and `installationMethod(mode)`.
 * Evidence holds fixed labels, outcomes and counts only: never a credential, a secret or a record body.
 */
export function createKnowledgeAcceptance(ctx) {
  const { observe, operationRefusal, mutationRefusal, operator: OPERATOR } = ctx;
  const evidence = { catalogue: null, legacy: [], network: [], socket: [], offline: [], agent: null, restored: [] };
  const readNotFound = operationRefusal("resource_not_found", "not_found", 404, "none");
  const writeNotFound = mutationRefusal("resource_not_found", "not_found", 404);

  /** One operation over the API with an optional bearer (none in open mode) and an optional Idempotency-Key. */
  const api = secret => async (operation, input, key) => {
    const reply = await fetch(ctx.endpoint() + `/api/operations/${operation}`, { method: "POST", headers: { "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}), ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(input) });
    return { status: reply.status, body: await reply.json() };
  };
  /** One stateless JSON-RPC tools/call on /mcp/operations; the transport answers every call with HTTP 200. */
  const rpc = secret => async (name, args, id = 61) => {
    const reply = await fetch(ctx.mcpURL() + "/operations", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) });
    assert.equal(reply.status, 200, `tools/call ${name} is answered over HTTP 200`);
    return reply.json();
  };
  /** The released DTO of a successful tools/call, or a failed assertion naming the tool. */
  const released = (reply, label) => {
    assert.equal(reply.error, undefined, `${label}: no JSON-RPC error`); assert.notEqual(reply.result?.isError, true, `${label}: no tool error`);
    return reply.result.structuredContent;
  };
  /** A mutation's refusal on /mcp/operations: a JSON-RPC -32000 error with the reason as message and the public error as data. */
  const rpcRefusal = (id, error) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: error.reason, data: error } });
  /** What a caller is answered for a tool it cannot call: the refusal of a tool that does not exist. */
  const unknownTool = operationRefusal("operation_not_found", "not_found", 404, "none");
  /**
   * A tool's own refusal on /mcp/operations (operations-mcp.ts): a read's refusal, staged like its success, and an
   * unknown or hidden tool. Over HTTP 200 a JSON-RPC result, not an error: isError, one text item holding the
   * refusal's JSON and the same refusal as structuredContent. `refusal` is the API body, `{ error }`.
   */
  const toolRefusal = (id, refusal) => ({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: refusal }], structuredContent: refusal } });
  /** Text that is not JSON is compared as this fixed marker, so a failure never carries the text itself. */
  const parseText = text => { try { return JSON.parse(text); } catch { return "text that is not JSON"; } };
  /** The whole reply with each text item's text parsed, so the comparison covers every field and does not depend on key order. */
  const withParsedText = reply => !Array.isArray(reply?.result?.content) ? reply : { ...reply, result: { ...reply.result,
    content: reply.result.content.map(item => item?.type === "text" && typeof item.text === "string" ? { ...item, text: parseText(item.text) } : item) } };
  /** `reply` is exactly the tool refusal `refusal` with RPC ID `id`, and its text is the serialized structuredContent. */
  const assertToolRefusal = (reply, id, refusal, label) => {
    assert.deepEqual(withParsedText(reply), toolRefusal(id, refusal), label);
    assert.equal(reply.result.content[0].text, JSON.stringify(reply.result.structuredContent), `${label}: the text is the structured refusal's JSON`);
  };

  /** Rows a refusal must leave as they were: content, history, both idempotency tables and attachments. */
  const knowledgeState = () => observe(db => {
    const count = table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
    return { threads: count("knowledge_threads"), replies: count("knowledge_replies"), tasks: count("knowledge_tasks"), memories: count("knowledge_memories"),
      relations: count("knowledge_relations"), attachments: count("knowledge_attachments"), legacyRecords: count("knowledge_idempotency"),
      records: count("operation_idempotency"), history: db.prepare("SELECT count(*) n, max(id) m FROM knowledge_history").get() };
  });
  /** The stored history of one record: operation, author and method, in order. */
  const recordHistory = (kind, id) => observe(db => db.prepare(`SELECT operation, principal_id AS principal, authentication_method AS method
    FROM knowledge_history WHERE record_kind=? AND record_id=? ORDER BY id`).all(kind, id));
  const tasksTitled = title => observe(db => db.prepare("SELECT id, created_by FROM knowledge_tasks WHERE title=? ORDER BY id").all(title));
  const memoriesTitled = title => observe(db => db.prepare("SELECT id, created_by FROM knowledge_memories WHERE title=? ORDER BY id").all(title));
  /** The returned task is the only stored task of its title, created by `principal` with `method` in one history entry. */
  const assertTaskAuthor = (label, task, principal, method) => {
    assert.equal(task.createdBy, principal, `${label}: the returned author`); assert.equal(task.revision, 1, `${label}: a new task`);
    assert.deepEqual(tasksTitled(task.title), [{ id: task.id, created_by: principal }], `${label}: one stored task with the returned author`);
    assert.deepEqual(recordHistory("task", task.id), [{ operation: "created", principal, method }], `${label}: one created entry by ${method}`);
  };
  const memoryInput = (projectId, title, task) => ({ projectId, title, body: "Recorded by the installed acceptance.", category: "decision", tags: ["installed"],
    legacyId: null, sources: [{ kind: "task", id: task.id, revision: task.revision }] });
  /** A write answer released as exactly `{ value }`. */
  const valueOf = (body, label) => { assert.deepEqual(Object.keys(body), ["value"], `${label}: a write releases { value }`); return body.value; };

  /**
   * The legacy surfaces after the D3-2b cutover, for one authenticated caller. Each of the 29 retired operations is
   * the fixed invalid_request on /api/knowledge and an unknown tool on the legacy /mcp session, which lists exactly the
   * eight remaining Knowledge tools. The positive control is the remaining attachment_policy on both, so a refusal
   * above is the allowlist and not the credential: the installation reads the policy, a zero-role agent is the
   * identity service's knowledge_forbidden. Nothing is written. `call(operation, input)` is the caller's /api/knowledge.
   */
  async function legacySurface(label, { client, call, authority, projectId }) {
    const before = knowledgeState();
    const listed = (await client.listTools()).tools.map(tool => tool.name).filter(name => name.startsWith("knowledge_")).sort(byCodeUnits);
    assert.deepEqual(listed, LEGACY_KNOWLEDGE_OPERATIONS.map(name => `knowledge_${name}`).sort(byCodeUnits), `${label}: the legacy session lists only the eight remaining Knowledge tools`);
    for (const name of RETIRED_LEGACY_KNOWLEDGE) {
      // The allowlist refuses before parsing, so one envelope serves every name.
      assert.deepEqual(await call(name, { projectId }), RETIRED_HTTP, `${label}: /api/knowledge ${name} is retired`);
      const tool = await client.callTool({ name: `knowledge_${name}`, arguments: { projectId } });
      assert.deepEqual([tool.isError, tool.content], retiredTool(`knowledge_${name}`), `${label}: knowledge_${name} is an unknown legacy tool`);
    }
    const policy = await call("attachment_policy", { projectId });
    const tool = await client.callTool({ name: "knowledge_attachment_policy", arguments: { projectId } });
    if (authority === "installation") {
      assert.equal(policy.status, 200, `${label}: the remaining attachment_policy is served`); assert.equal(policy.body.projectId, projectId);
      assert.equal(typeof policy.body.limits, "object");
      assert.notEqual(tool.isError, true, `${label}: the remaining legacy tool is served`); assert.equal(JSON.parse(tool.content[0].text).projectId, projectId);
    } else {
      assert.deepEqual(policy, FORBIDDEN_HTTP, `${label}: a zero-role agent is refused the remaining operation by Knowledge authorization`);
      assert.equal(tool.isError, true); assert.equal(JSON.parse(tool.content[0].text).code, "knowledge_forbidden", `${label}: the remaining legacy tool refuses a zero-role agent`);
    }
    assert.deepEqual(knowledgeState(), before, `${label}: the legacy probes wrote nothing`);
    evidence.legacy.push({ label, retired: RETIRED_LEGACY_KNOWLEDGE.length, http: "400 invalid_request (Invalid knowledge operation.)", mcp: "unknown tool (-32602)",
      listed: LEGACY_KNOWLEDGE_OPERATIONS.length, positiveControl: authority === "installation" ? "attachment_policy served" : "attachment_policy knowledge_forbidden", written: false });
  }

  /**
   * A task read on the operations API and /mcp/operations. `visible`: both release the same task, exactly
   * `expected` when given (otherwise the task of that ID and `title`), and it is returned; otherwise both answer
   * like a missing project: the API's 404 and, on MCP, the read's own isError result with the same body.
   */
  async function taskRead(label, secret, { projectId, taskId, expected, title, visible }) {
    const input = { projectId, taskId }, overApi = await api(secret)("knowledge.task", input), overMcp = await rpc(secret)("knowledge_task", input, 62);
    if (visible) {
      assert.equal(overApi.status, 200, `${label}: knowledge.task releases the task over the API`);
      if (expected) assert.deepEqual(overApi.body, expected, `${label}: knowledge.task releases exactly the task`);
      else assert.deepEqual([overApi.body.id, overApi.body.projectId, overApi.body.title], [taskId, projectId, title], `${label}: knowledge.task releases the named task`);
      assert.deepEqual(released(overMcp, `${label}: knowledge_task`), overApi.body, `${label}: knowledge_task releases the same task over MCP`);
      return overApi.body;
    }
    assert.deepEqual(overApi, { status: 404, body: readNotFound }, `${label}: knowledge.task answers like a missing project`);
    assertToolRefusal(overMcp, 62, readNotFound, `${label}: knowledge_task answers like a missing project`);
    return "resource_not_found";
  }

  /**
   * The network caller of one mode on the operations API and /mcp/operations. The installation (open and token
   * mode) writes a task with a key: one task and one created entry by the installation's method; the key replays
   * over the API and MCP, a changed request under it conflicts, and the read releases the same task on both. A
   * missing memory's approval is dispatched for full authority (resource_not_found, not an unknown tool). The
   * better-auth agent without a role is refused the same write and every read like a missing project, reserves no
   * key, and its call of the hidden approval tool is answered exactly like an unknown tool. Over MCP a write's
   * refusal is a JSON-RPC error, a read's and the unknown tool's an isError result.
   */
  async function network(label, mode, secret, projectId) {
    const call = api(secret), tool = rpc(secret), installation = mode !== "better-auth";
    const input = { projectId, title: `Installed API ${mode} task`, description: "Written over the operations API." }, key = `installed-api-task-${mode}`;
    const before = knowledgeState(), first = await call("knowledge.create_task", input, key);
    if (!installation) {
      assert.deepEqual(first, { status: 404, body: writeNotFound }, `${label}: the zero-role agent cannot write`);
      assert.deepEqual(ctx.idempotencyRecords(key), [], `${label}: the refusal reserved no key`);
      assert.deepEqual(await call("knowledge.tasks", { projectId }), { status: 404, body: readNotFound }, `${label}: tasks like a missing project`);
      assertToolRefusal(await tool("knowledge_tasks", { projectId }, 63), 63, readNotFound, `${label}: knowledge_tasks like a missing project`);
      const approve = { projectId, memoryId: "missing-memory", expectedRevision: 1 }, hidden = await tool("knowledge_approve_memory", approve, 64);
      assert.deepEqual(hidden, await tool("no_such_tool", approve, 64), `${label}: the hidden approval tool is an unknown tool`);
      assertToolRefusal(hidden, 64, unknownTool, `${label}: the hidden approval tool's answer`);
      assert.deepEqual(knowledgeState(), before, `${label}: the refusals wrote nothing`);
      evidence.network.push({ label, mode, actor: "agent (no role)", write: "resource_not_found", reads: "resource_not_found (API 404, MCP isError result)",
        approveTool: "unknown tool (isError operation_not_found)", written: false });
      return;
    }
    assert.equal(first.status, 200, `${label}: the installation writes a task`);
    const task = valueOf(first.body, label);
    assert.deepEqual([task.projectId, task.title, task.status], [projectId, input.title, "open"]);
    assertTaskAuthor(label, task, "installation", ctx.installationMethod(mode));
    assert.deepEqual(await call("knowledge.create_task", input, key), first, `${label}: the keyed write replays over the API`);
    assert.deepEqual(released(await tool("knowledge_create_task", { ...input, idempotencyKey: key }), `${label}: MCP replay`), first.body, `${label}: MCP replays the API write`);
    assert.deepEqual(await call("knowledge.create_task", { ...input, title: `${input.title} changed` }, key), { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) });
    assertTaskAuthor(`${label} after the replays`, task, "installation", ctx.installationMethod(mode));
    assert.deepEqual(ctx.idempotencyRecords(key).map(row => row.state), ["completed"], `${label}: one completed record`);
    await taskRead(label, secret, { projectId, taskId: task.id, expected: task, visible: true });
    const listed = await call("knowledge.tasks", { projectId, query: input.title });
    assert.equal(listed.status, 200); assert.deepEqual(listed.body.items.map(item => item.id), [task.id], `${label}: the task is listed`);
    const approve = await tool("knowledge_approve_memory", { projectId, memoryId: "missing-memory", expectedRevision: 1 }, 65);
    assert.deepEqual(approve, rpcRefusal(65, writeNotFound.error), `${label}: full authority reaches the approval, which finds no memory`);
    evidence.network.push({ label, mode, actor: "installation", author: `installation/${ctx.installationMethod(mode)}`, replays: ["api", "mcp"], conflict: "idempotency_conflict",
      reads: ["api", "mcp"], approveTool: "dispatched (resource_not_found for a missing memory)", tasks: 1 });
    return task;
  }

  /**
   * The connected CLI through the private socket, in one mode: `knowledge <name>` runs as the reserved operator by
   * local_socket and reads no credential, even with the network credentials in its environment. A keyed task replays
   * on the CLI and the raw socket, a read releases the same task on both, a read takes no key, an embedded legacy key
   * is the operation's own refusal before any effect, and the removed project reads name their replacements.
   */
  async function socket(label, mode, projectId, environment) {
    const input = { projectId, title: `Installed CLI socket ${mode} task`, description: "Written by the CLI through the private socket." }, key = `installed-cli-socket-task-${mode}`;
    const args = ["knowledge", "create_task", "--json", JSON.stringify(input), "--idempotency-key", key];
    const written = await ctx.cli.json(args, environment), task = valueOf(written, label);
    assertTaskAuthor(label, task, OPERATOR, "local_socket");
    assert.deepEqual(await ctx.cli.json(args, environment), written, `${label}: the connected CLI replays its keyed write`);
    assert.deepEqual(await ctx.socket("knowledge.create_task", input, { "Idempotency-Key": key }), { status: 200, body: written }, `${label}: the socket replays the CLI's write`);
    assertTaskAuthor(`${label} after the replays`, task, OPERATOR, "local_socket");
    const read = { projectId, taskId: task.id };
    assert.deepEqual(await ctx.cli.json(["knowledge", "task", "--json", JSON.stringify(read)]), task, `${label}: the CLI reads the task`);
    assert.deepEqual(await ctx.socket("knowledge.task", read), { status: 200, body: task }, `${label}: the socket reads the same task`);
    const before = knowledgeState();
    const keyedRead = await ctx.cli.command(["knowledge", "task", "--json", JSON.stringify(read), "--idempotency-key", `${key}-read`]);
    assert.equal(keyedRead.code, 1); assert.equal(keyedRead.stdout, ""); assert(keyedRead.stderr.includes("Usage: knowledge <"), `${label}: a read takes no key`);
    const smuggled = `${input.title} with an embedded key`;
    const embedded = await ctx.cli.refusal(["knowledge", "create_task", "--json", JSON.stringify({ ...input, title: smuggled, idempotencyKey: `${key}-legacy` })], environment);
    assert.deepEqual([embedded.error.category, embedded.error.status, embedded.error.effect], ["invalid_request", 400, "not_started"], `${label}: an embedded legacy key is refused by the operation`);
    assert.deepEqual(tasksTitled(smuggled), []);
    for (const [name, replacement] of [["project", "knowledge project was removed. Use: projects status PROJECT_ID [--compact]"],
      ["projects", "knowledge projects was removed. Use: projects list [--limit N] [--cursor CURSOR]"]]) {
      const removed = await ctx.cli.command(["knowledge", name, "--json", JSON.stringify(name === "project" ? { projectId } : {})], environment);
      assert.equal(removed.code, 1); assert.equal(removed.stdout, ""); assert.equal(removed.stderr.trim().split("\n").at(-1), replacement, `${label}: knowledge ${name} names its replacement`);
    }
    assert.deepEqual(knowledgeState(), before, `${label}: the refusals wrote nothing`);
    evidence.socket.push({ label, mode, author: `${OPERATOR}/local_socket`, credentialInEnvironment: Object.keys(environment).length > 0 ? "ignored" : "none given",
      replays: ["cli", "socket"], reads: ["cli", "socket"], keyedRead: "usage", embeddedKey: "invalid_request", removed: ["knowledge project", "knowledge projects"] });
    return task;
  }

  /**
   * The offline CLI under the controller lock, in one mode: reads run, an unkeyed task and memory are the reserved
   * operator's by local_lock, a keyed write is idempotency_unavailable before any effect, and the operator approves
   * the memory locally (an approval history entry by local_lock; no network caller is involved).
   */
  async function offline(label, mode, projectId) {
    const listed = await ctx.cli.json(["knowledge", "tasks", "--json", JSON.stringify({ projectId })]);
    assert(Array.isArray(listed.items), `${label}: tasks are read offline`);
    const input = { projectId, title: `Installed offline ${mode} task`, description: "Written offline." };
    const task = valueOf(await ctx.cli.json(["knowledge", "create_task", "--json", JSON.stringify(input)]), label);
    assertTaskAuthor(label, task, OPERATOR, "local_lock");
    const key = `installed-offline-task-${mode}`, before = knowledgeState();
    const keyed = await ctx.cli.command(["knowledge", "create_task", "--json", JSON.stringify({ ...input, title: `${input.title} keyed` }), "--idempotency-key", key]);
    assert.equal(keyed.code, 1); assert.equal(keyed.stdout, "");
    assert.equal(keyed.stderr, `${JSON.stringify(mutationRefusal("idempotency_unavailable", "unavailable", 503))}\n`, `${label}: a keyed offline write`);
    assert.deepEqual(knowledgeState(), before, `${label}: the keyed refusal wrote nothing`); assert.deepEqual(ctx.idempotencyRecords(key), []);
    assert.deepEqual(await ctx.cli.json(["knowledge", "task", "--json", JSON.stringify({ projectId, taskId: task.id })]), task, `${label}: the task is read offline`);
    const created = valueOf(await ctx.cli.json(["knowledge", "create_memory", "--json", JSON.stringify(memoryInput(projectId, `Installed offline ${mode} memory`, task))]), label);
    assert.deepEqual([created.createdBy, created.approval, created.revision], [OPERATOR, null, 1]);
    const approved = valueOf(await ctx.cli.json(["knowledge", "approve_memory", "--json", JSON.stringify({ projectId, memoryId: created.id, expectedRevision: created.revision })]), label);
    assert.deepEqual([approved.id, approved.revision, approved.approval?.principalId, approved.approval?.revision], [created.id, created.revision + 1, OPERATOR, created.revision + 1],
      `${label}: the operator approves locally`);
    assert.deepEqual(recordHistory("memory", created.id), [{ operation: "created", principal: OPERATOR, method: "local_lock" }, { operation: "approved", principal: OPERATOR, method: "local_lock" }]);
    evidence.offline.push({ label, mode, author: `${OPERATOR}/local_lock`, reads: ["tasks", "task"], keyed: "idempotency_unavailable", approval: "operator/local_lock", written: { tasks: 1, memories: 1 } });
  }

  /**
   * D3-2b, the content authority of an agent, a human and the operator on one project of the installed package, in
   * better-auth. `admin` is a cookie jar with a fresh login of the human installation admin. With no role the agent
   * reads and writes nothing; with `operator` (role.grant by the admin) it writes a task (keyed, replayed over the API
   * and MCP, one effect) and a memory, reads them, is refused the export (no knowledge:export) and the approval
   * (human_only on the API, an unknown tool over MCP), and reaches nothing of the neighbouring project. The human
   * approves the agent's memory with its provider session (keyed, replayed, one entry); the operator writes and
   * approves its own memory through the connected CLI (local_socket). Under `reader` the agent reads but cannot
   * write; after the operator revokes the role every read and the replay of its keyed write answer like a missing
   * project and its record stays as it was. No call records a credential use. The agent ends with no role.
   */
  async function agentHumanAndOperator(label, { admin, humanId, agent, projectId, neighbourId, usage, baseline }) {
    const agentApi = api(agent.token), agentRpc = rpc(agent.token), cookie = (operation, input, key) => admin.call(`/api/operations/${operation}`, input, key ? { "Idempotency-Key": key } : {});
    const history = observe(db => db.prepare("SELECT max(id) m FROM knowledge_history").get().m) ?? 0;
    const missing = taskId => agentApi("knowledge.task", { projectId: "missing-project", taskId });
    const roleRevision = async () => { const listed = await cookie("role.list", { projectId }); assert.equal(listed.status, 200); return listed.body.revision; };
    const setRole = async (role, granted) => {
      const reply = await cookie(granted ? "role.grant" : "role.revoke", { projectId, accountId: agent.id, role, expectedRevision: await roleRevision() });
      assert.equal(reply.status, 200, `${label}: role.${granted ? "grant" : "revoke"} ${role}`); assert.deepEqual([reply.body.granted, reply.body.changed], [granted, true]);
    };
    assert.deepEqual((await cookie("role.list", { projectId })).body.items, [], `${label}: the agent starts with no role`);
    // 1. No role: a write and a read are refused like a missing project, and the refusal reserves no key.
    const input = { projectId, title: `Installed role agent task ${baseline}`, description: "Written with a project role." }, key = `installed-role-agent-task-${baseline}`;
    assert.deepEqual(await agentApi("knowledge.create_task", input, key), { status: 404, body: writeNotFound }, `${label}: no write without a role`);
    assert.deepEqual(ctx.idempotencyRecords(key), []); assert.deepEqual(tasksTitled(input.title), []);
    assert.deepEqual(await agentApi("knowledge.tasks", { projectId }), { status: 404, body: readNotFound }, `${label}: no read without a role`);
    // 2. operator: one keyed task, replayed over the API and MCP; reads on both; a changed request conflicts.
    await setRole("operator", true);
    const first = await agentApi("knowledge.create_task", input, key);
    assert.equal(first.status, 200, `${label}: the operator-role agent writes a task`);
    const task = valueOf(first.body, label);
    assertTaskAuthor(label, task, agent.id, "agent_token");
    assert.deepEqual(await agentApi("knowledge.create_task", input, key), first, `${label}: the keyed write replays`);
    assert.deepEqual(released(await agentRpc("knowledge_create_task", { ...input, idempotencyKey: key }), `${label}: MCP replay`), first.body, `${label}: MCP replays it`);
    assert.deepEqual(await agentApi("knowledge.create_task", { ...input, title: `${input.title} changed` }, key), { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) });
    assertTaskAuthor(`${label} after the replays`, task, agent.id, "agent_token");
    const record = ctx.idempotencyRecords(key);
    assert.deepEqual(record.map(row => row.state), ["completed"]);
    await taskRead(`${label} operator`, agent.token, { projectId, taskId: task.id, expected: task, visible: true });
    const taskHistory = await agentApi("knowledge.history", { projectId, recordKind: "task", recordId: task.id });
    assert.equal(taskHistory.status, 200); assert.deepEqual(taskHistory.body.items.map(item => [item.operation, item.principalId, item.authenticationMethod]), [["created", agent.id, "agent_token"]]);
    const memoryTitle = `Installed role agent memory ${baseline}`;
    const memory = valueOf((await agentApi("knowledge.create_memory", memoryInput(projectId, memoryTitle, task), `${key}-memory`)).body, label);
    assert.deepEqual([memory.createdBy, memory.approval, memory.revision], [agent.id, null, 1]);
    assert.deepEqual(memoriesTitled(memoryTitle), [{ id: memory.id, created_by: agent.id }]);
    assert.deepEqual(await agentApi("knowledge.memory", { projectId, memoryId: memory.id }), { status: 200, body: (await cookie("knowledge.memory", { projectId, memoryId: memory.id })).body },
      `${label}: the agent and the admin read the same memory`);
    // The operator role holds no knowledge:export; the approval is a human act, refused before any effect.
    assert.deepEqual(await agentApi("knowledge.export_context", { projectId, taskId: task.id, format: "json" }), { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") });
    const unchanged = knowledgeState(), approveInput = { projectId, memoryId: memory.id, expectedRevision: memory.revision };
    assert.deepEqual(await agentApi("knowledge.approve_memory", approveInput, `${key}-approve`), { status: 403, body: mutationRefusal("human_only", "forbidden", 403) }, `${label}: an agent cannot approve`);
    const hiddenApproval = await agentRpc("knowledge_approve_memory", { ...approveInput, idempotencyKey: `${key}-approve` }, 66);
    assert.deepEqual(hiddenApproval, await agentRpc("no_such_tool", approveInput, 66), `${label}: the approval tool is unknown to an agent`);
    assertToolRefusal(hiddenApproval, 66, unknownTool, `${label}: the hidden approval tool's answer`);
    assert.deepEqual(ctx.idempotencyRecords(`${key}-approve`), []); assert.deepEqual(knowledgeState(), unchanged, `${label}: the refused approvals wrote nothing`);
    // Cross-project: the neighbour, and the agent's own task named under it, answer like a missing project.
    assert.deepEqual(await agentApi("knowledge.tasks", { projectId: neighbourId }), await agentApi("knowledge.tasks", { projectId: "missing-project" }), `${label}: the neighbour's tasks`);
    assert.deepEqual(await agentApi("knowledge.task", { projectId: neighbourId, taskId: task.id }), await missing(task.id), `${label}: its task under the neighbour`);
    const neighbourTitle = `Installed role agent neighbour task ${baseline}`;
    assert.deepEqual(await agentApi("knowledge.create_task", { projectId: neighbourId, title: neighbourTitle, description: "Never written." }, `${key}-neighbour`), { status: 404, body: writeNotFound });
    assert.deepEqual(tasksTitled(neighbourTitle), []); assert.deepEqual(ctx.idempotencyRecords(`${key}-neighbour`), []);
    // 3. The human admin approves the agent's memory with its fresh provider session: keyed, replayed, one entry.
    const humanKey = `installed-cookie-approve-${baseline}`, approved = await cookie("knowledge.approve_memory", approveInput, humanKey);
    assert.equal(approved.status, 200, `${label}: the human admin approves`);
    const approval = valueOf(approved.body, label);
    assert.deepEqual([approval.id, approval.revision, approval.approval?.principalId, approval.approval?.revision, approval.createdBy], [memory.id, 2, humanId, 2, agent.id]);
    assert.deepEqual(await cookie("knowledge.approve_memory", approveInput, humanKey), approved, `${label}: the keyed approval replays`);
    assert.deepEqual(recordHistory("memory", memory.id), [{ operation: "created", principal: agent.id, method: "agent_token" }, { operation: "approved", principal: humanId, method: "provider_session" }],
      `${label}: one approval entry by the human's provider session`);
    // 4. The operator's own memory through the connected CLI: keyed create and approval, replayed, by local_socket.
    const operatorTitle = `Installed operator memory ${baseline}`, operatorKey = `installed-cli-memory-${baseline}`;
    const operatorArgs = ["knowledge", "create_memory", "--json", JSON.stringify(memoryInput(projectId, operatorTitle, task)), "--idempotency-key", operatorKey];
    const operatorMemory = valueOf(await ctx.cli.json(operatorArgs), label);
    assert.deepEqual([operatorMemory.createdBy, operatorMemory.approval], [OPERATOR, null]);
    const operatorApprove = ["knowledge", "approve_memory", "--json", JSON.stringify({ projectId, memoryId: operatorMemory.id, expectedRevision: 1 }), "--idempotency-key", `${operatorKey}-approve`];
    const operatorApproval = await ctx.cli.json(operatorApprove);
    assert.deepEqual([operatorApproval.value.approval?.principalId, operatorApproval.value.revision], [OPERATOR, 2]);
    assert.deepEqual(await ctx.cli.json(operatorApprove), operatorApproval, `${label}: the CLI replays the operator's approval`);
    assert.deepEqual(await ctx.socket("knowledge.approve_memory", { projectId, memoryId: operatorMemory.id, expectedRevision: 1 }, { "Idempotency-Key": `${operatorKey}-approve` }),
      { status: 200, body: operatorApproval }, `${label}: the socket replays it`);
    assert.deepEqual(recordHistory("memory", operatorMemory.id), [{ operation: "created", principal: OPERATOR, method: "local_socket" }, { operation: "approved", principal: OPERATOR, method: "local_socket" }]);
    // 5. reader: the agent reads its task and the approved memory, and cannot write.
    await setRole("operator", false); await setRole("reader", true);
    await taskRead(`${label} reader`, agent.token, { projectId, taskId: task.id, expected: task, visible: true });
    assert.deepEqual(await agentApi("knowledge.memory", { projectId, memoryId: memory.id }).then(reply => [reply.status, reply.body.approval?.principalId]), [200, humanId]);
    const readerTitle = `Installed reader task ${baseline}`;
    assert.deepEqual(await agentApi("knowledge.create_task", { ...input, title: readerTitle }, `${key}-reader`), { status: 403, body: mutationRefusal("permission_denied", "forbidden", 403) },
      `${label}: reader holds no knowledge:write`);
    assert.deepEqual(tasksTitled(readerTitle), []); assert.deepEqual(ctx.idempotencyRecords(`${key}-reader`), []);
    // 6. The operator revokes the role: reads and the keyed replay answer like a missing project; the record is kept.
    const revoked = await ctx.cli.json(["role", "revoke", projectId, agent.id, "reader", "--expected-revision", await roleRevision()]);
    assert.deepEqual([revoked.granted, revoked.changed], [false, true]);
    await taskRead(`${label} revoked`, agent.token, { projectId, taskId: task.id, visible: false });
    assert.deepEqual(await agentApi("knowledge.create_task", input, key), { status: 404, body: writeNotFound }, `${label}: the replay is denied after the revoke`);
    assert.deepEqual(await agentRpc("knowledge_create_task", { ...input, idempotencyKey: key }, 67), rpcRefusal(67, writeNotFound.error), `${label}: the MCP replay is denied`);
    assert.deepEqual(ctx.idempotencyRecords(key), record, `${label}: the denials left the record as it was`);
    assertTaskAuthor(`${label} after the revoke`, task, agent.id, "agent_token");
    // 7. Nothing else: the history added since the start belongs to these four records, and no credential use is recorded.
    const added = observe(db => db.prepare("SELECT record_kind AS kind, record_id AS id FROM knowledge_history WHERE id>? ORDER BY id").all(history));
    const own = new Set([`task/${task.id}`, `memory/${memory.id}`, `memory/${operatorMemory.id}`]);
    assert(added.every(row => own.has(`${row.kind}/${row.id}`)), `${label}: no other record gained history`);
    assert.equal(added.length, 5, `${label}: one task entry, two memory creations and two approvals`);
    assert.deepEqual(observe(db => db.prepare("SELECT count(*) n FROM knowledge_tasks WHERE project_id=? AND created_by=?").get(neighbourId, agent.id).n), 0);
    assert.deepEqual(ctx.credentialUsage(agent.id), usage, `${label}: no operations-surface call recorded a credential use`);
    assert.deepEqual((await cookie("role.list", { projectId })).body.items, [], `${label}: the agent ends with no role`);
    evidence.agent = { lane: baseline, zeroRole: { write: "resource_not_found", read: "resource_not_found", keyReserved: false },
      operator: { write: "agent/agent_token", replays: ["api", "mcp"], conflict: "idempotency_conflict", reads: ["api", "mcp", "history"], memory: "agent/agent_token",
        export: "permission_denied", approve: { api: "human_only", mcp: "unknown tool" }, neighbour: { reads: "like a missing project", write: "resource_not_found" } },
      human: { approve: "human admin/provider_session", replayed: true, entries: 1 },
      localOperator: { memory: `${OPERATOR}/local_socket`, approve: `${OPERATOR}/local_socket`, replays: ["cli", "socket"] },
      reader: { reads: ["api", "mcp", "memory"], write: "permission_denied" },
      revoked: { by: `${OPERATOR}/local_socket`, read: "resource_not_found", replay: ["api: resource_not_found", "mcp: resource_not_found"], recordUnchanged: true },
      historyEntries: added.length, credentialUseRecorded: false,
      ownerConsent: "not asserted here: knowledge-approval.test.ts and the task-state tests cover that no approval establishes owner consent" };
  }

  return { evidence, api, rpc, knowledgeState, legacySurface, taskRead, network, socket, offline, agentHumanAndOperator };
}
