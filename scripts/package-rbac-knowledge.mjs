// D3-2b Knowledge content and D3-2c attachment checks of the installed-artifact acceptance (package-rbac.mjs).
// Finite and fixture-owned: every request goes to the fixture's own controller, socket or CLI, and nothing is retried.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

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
/**
 * The five attachment operations of D3-2c (dispositions section 3.8, rows 7.33 to 7.37), in the matrix's row order.
 * `knowledgeAttachmentNames` of src/shared/contracts/knowledge-attachment-operations.ts, spelled here for the same
 * reason. `create_attachment` is their one retained write.
 */
export const KNOWLEDGE_ATTACHMENT_NAMES = Object.freeze(["attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"]);
/**
 * The three legacy project-lifecycle operations D3-3b retired with the route: `project.archive`, `project.restore` and
 * `registration.attach` replace them on the operations surfaces.
 */
export const LEGACY_PROJECT_LIFECYCLE = Object.freeze(["archive_project", "restore_project", "link_runtime"]);
/**
 * The 37 operations of the legacy Knowledge contract, every one retired from both legacy surfaces: thread creation,
 * the two project reads and the content family (D3-2b), the attachment family (D3-2c) and the project lifecycle (D3-3b).
 */
export const RETIRED_LEGACY_KNOWLEDGE = Object.freeze(["create_thread", "project", "projects", ...KNOWLEDGE_CONTENT_NAMES, ...KNOWLEDGE_ATTACHMENT_NAMES,
  ...LEGACY_PROJECT_LIFECYCLE]);
assert.equal(KNOWLEDGE_CONTENT_NAMES.length, 26); assert.equal(KNOWLEDGE_ATTACHMENT_NAMES.length, 5); assert.equal(RETIRED_LEGACY_KNOWLEDGE.length, 37);
assert.equal(new Set(RETIRED_LEGACY_KNOWLEDGE).size, 37, "The full legacy contract has 37 distinct operations.");

const byCodeUnits = (a, b) => a < b ? -1 : a > b ? 1 : 0;
/**
 * The tools on /mcp/operations of `names`, `knowledge_<name>`, in operation-ID order: the order the catalogue lists
 * every tool in. A tool name differs from its operation ID only in the separator after the family, and every tool
 * of this family shares that prefix, so the name order is the operation order (asserted).
 */
const toolsOf = names => Object.freeze(names.map(name => `knowledge.${name}`).sort(byCodeUnits).map(id => id.replace(".", "_")));
/** The 26 content tools in operation-ID order. */
export const KNOWLEDGE_CONTENT_TOOLS = toolsOf(KNOWLEDGE_CONTENT_NAMES);
/** The five attachment tools in operation-ID order; none of them is `M†`. */
export const KNOWLEDGE_ATTACHMENT_TOOLS = toolsOf(KNOWLEDGE_ATTACHMENT_NAMES);
/** Every Knowledge tool in operation-ID order: the 26 content tools, `knowledge_create_thread` and the five attachment tools (32). */
export const KNOWLEDGE_TOOLS = toolsOf([...KNOWLEDGE_CONTENT_NAMES, "create_thread", ...KNOWLEDGE_ATTACHMENT_NAMES]);
for (const tools of [KNOWLEDGE_CONTENT_TOOLS, KNOWLEDGE_ATTACHMENT_TOOLS, KNOWLEDGE_TOOLS]) assert.deepEqual([...tools].sort(byCodeUnits), tools);
assert.equal(KNOWLEDGE_TOOLS.length, 32); assert.equal(new Set(KNOWLEDGE_TOOLS).size, 32);
/** The one `M†` Knowledge tool: listed and dispatched for full authority only (an agent sees an unknown tool). */
export const KNOWLEDGE_FULL_AUTHORITY_TOOLS = Object.freeze(["knowledge_approve_memory"]);
assert.equal(KNOWLEDGE_TOOLS.filter(name => !KNOWLEDGE_FULL_AUTHORITY_TOOLS.includes(name)).length, 31, "An agent lists 31 Knowledge tools.");
/**
 * Tool names in operation-ID order. Only the family `runtime_logs` sorts differently by name: its underscore follows
 * the point of `runtime.`, so its tool comes after every `runtime` tool.
 */
const operationKey = name => name.startsWith("runtime_logs_") ? name : name.replace("_", ".");
export const byOperation = (a, b) => byCodeUnits(operationKey(a), operationKey(b));
/**
 * A catalogue of `local` tool names (which hold `knowledge_create_thread`) with the content and attachment tools
 * merged in: all 31 for full authority, 30 otherwise (the `M†` approval is full authority's alone).
 */
export function withKnowledgeOperationTools(local, fullAuthority) {
  const merged = [...KNOWLEDGE_CONTENT_TOOLS, ...KNOWLEDGE_ATTACHMENT_TOOLS].filter(name => fullAuthority || !KNOWLEDGE_FULL_AUTHORITY_TOOLS.includes(name));
  return Object.freeze([...local, ...merged].sort(byOperation));
}

/**
 * The answers of the legacy surfaces to a retired operation (D3-3b): /api/knowledge is a retired route, the fixed
 * 404 after the cookie, credential and boundary refusals and before legacy authentication; the legacy /mcp session
 * answers every name as an unknown tool.
 */
const RETIRED_HTTP = Object.freeze({ status: 404, body: Object.freeze({ code: "not_found" }) });
const retiredTool = name => [true, [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }]];
/** What a legacy /mcp session of an agent answers to every tool request: it serves no tool methods. */
const NO_TOOL_METHODS = [-32601, "MCP error -32601: Method not found"];
/** The legacy session's tool list for one kind of caller: empty for the installation, no such method for an agent. */
export async function legacySessionListsNoTool(client, label, { installation }) {
  if (installation) return assert.deepEqual((await client.listTools()).tools, [], `${label}: the legacy session lists no tool`);
  const refused = await client.listTools().then(() => null, error => error);
  assert.deepEqual([refused?.code, refused?.message], NO_TOOL_METHODS, `${label}: the legacy session serves no tool list`);
}
/** One retired name on a legacy session: an unknown tool for the installation, no such method for an agent. */
export async function legacyToolRetired(client, name, input, label, { installation }) {
  const { result, error } = await client.callTool({ name, arguments: input }).then(value => ({ result: value }), failure => ({ error: failure }));
  if (installation) assert.deepEqual([result?.isError, result?.content], retiredTool(name), `${label}: ${name} is an unknown legacy tool`);
  else assert.deepEqual([error?.code, error?.message], NO_TOOL_METHODS, `${label}: ${name} reaches no legacy tool method`);
}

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
  const evidence = { catalogue: null, legacy: [], network: [], socket: [], offline: [], attachments: [], agent: null, restored: [] };
  /** The base64 and text of every attachment file a check built: none may appear in the report. */
  const attachmentNeedles = new Set();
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
  /** The stored status and revision of one Knowledge project, or undefined. */
  const projectRow = projectId => observe(db => db.prepare("SELECT status, revision FROM knowledge_projects WHERE id=?").get(projectId));
  /** The legacy idempotency rows of one key: the legacy table no operations-surface call may write. */
  const legacyRecords = key => observe(db => db.prepare("SELECT count(*) n FROM knowledge_idempotency WHERE idempotency_key=?").get(key).n);

  /**
   * The legacy surfaces after the D3-3b cutover, for one authenticated caller. Each of the 37 operations is the fixed
   * 404 of the retired /api/knowledge route and no tool of the legacy /mcp session, which has none left since D3-12:
   * an unknown tool for the installation, an unknown method for an agent. The session's ping is the positive control:
   * the caller holds a working legacy session, so the refusal is the retired name and not the credential. The three lifecycle names are sent with the project's
   * current revision and a key, the input that would have archived, restored or linked before D3-3b: the project
   * keeps its status and revision, no legacy idempotency record is retained, and nothing is written.
   * `call(operation, input)` is the caller's /api/knowledge.
   */
  async function legacySurface(label, { client, call, authority, projectId }) {
    const before = knowledgeState(), project = projectRow(projectId), caller = { installation: authority === "installation" };
    assert.equal(project?.status, "active", `${label}: the probes' project is active`);
    assert.deepEqual(await client.ping(), {}, `${label}: the legacy session answers`);
    await legacySessionListsNoTool(client, label, caller);
    const key = "installed-legacy-retired-lifecycle";
    for (const name of RETIRED_LEGACY_KNOWLEDGE) {
      const input = LEGACY_PROJECT_LIFECYCLE.includes(name) ? { projectId, idempotencyKey: key, expectedRevision: project.revision,
        ...(name === "link_runtime" ? { runtimeProjectId: "installed-retired-registration" } : {}) } : { projectId };
      // The route is retired before any parsing, so one envelope serves every name and input.
      assert.deepEqual(await call(name, input), RETIRED_HTTP, `${label}: /api/knowledge ${name} is a retired route`);
      await legacyToolRetired(client, `knowledge_${name}`, input, label, caller);
    }
    assert.deepEqual(projectRow(projectId), project, `${label}: the project is neither archived, restored nor revised`);
    assert.equal(legacyRecords(key), 0, `${label}: no legacy idempotency record was retained`);
    assert.deepEqual(knowledgeState(), before, `${label}: the legacy probes wrote nothing`);
    evidence.legacy.push({ label, authority, retired: RETIRED_LEGACY_KNOWLEDGE.length, http: "404 not_found (retired route)", mcp: caller.installation ? "unknown tool (-32602)" : "method not found (-32601)",
      listed: 0, positiveControl: "the legacy session's ping; the lifecycle names with the current revision left the project unchanged", written: false });
  }

  // D3-2c attachments ------------------------------------------------------------------------------------------------

  /**
   * The small file of one check: fixed text derived from the label (never a secret), its canonical base64, size and
   * SHA-256. Its bytes and base64 appear only in an upload's input and a download's answer: never in a retained
   * record, the evidence or a failure message. Both are added to `attachmentNeedles`, which the report is scanned for.
   */
  const attachmentFile = label => {
    const slug = label.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    const text = `Attachment bytes of ${slug}; released only by a download.\n`, bytes = Buffer.from(text, "utf8");
    attachmentNeedles.add(bytes.toString("base64")); attachmentNeedles.add(text.trim());
    return Object.freeze({ filename: `installed-${slug}.txt`, mediaType: "text/plain", text, dataBase64: bytes.toString("base64"), size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex") });
  };
  /** The second manifest entry of every check: declared only, never uploaded (64 bytes, a fixed digest). */
  const PENDING_ENTRY = Object.freeze({ size: 64, sha256: "0123456789abcdef".repeat(4) });
  /** The upload input of `file` on `task` (the target is always a task): the digest declared, no key field. */
  const uploadInput = (projectId, task, file) => ({ projectId, recordKind: "task", recordId: task.id, filename: file.filename, mediaType: file.mediaType,
    dataBase64: file.dataBase64, sha256: file.sha256 });
  /**
   * The manifest of one check: `file` under its committed upload key `key` (a retry the runner confirms), and a new
   * entry under a key no upload used (new work). With `key` null neither entry names a key.
   */
  const manifestInput = (projectId, task, file, key) => ({ projectId, recordKind: "task", recordId: task.id, files: [
    { filename: file.filename, size: file.size, sha256: file.sha256, mediaType: file.mediaType, ...(key ? { idempotencyKey: key } : {}) },
    { filename: `pending-${file.filename}`, size: PENDING_ENTRY.size, sha256: PENDING_ENTRY.sha256, mediaType: file.mediaType, ...(key ? { idempotencyKey: `${key}-pending` } : {}) },
  ] });
  const listInput = (projectId, task) => ({ projectId, recordKind: "task", recordId: task.id });
  /** The stored attachments of one task, in the store's order. */
  const attachmentRows = (projectId, taskId) => observe(db => db.prepare(`SELECT id, filename, media_type AS mediaType, size, sha256, created_by AS createdBy
    FROM knowledge_attachments WHERE project_id=? AND record_kind='task' AND record_id=? ORDER BY created_at, id`).all(projectId, taskId));
  const ATTACHMENT_KEYS = Object.freeze(["createdAt", "createdBy", "filename", "id", "mediaType", "projectId", "recordId", "recordKind", "sha256", "size"]);
  /** `attachment` is the upload of `file` on `task` by `author`, and the one stored attachment of that task and filename. */
  const assertAttachment = (label, attachment, { projectId, task, file, author }) => {
    assert.deepEqual(Object.keys(attachment).sort(), ATTACHMENT_KEYS, `${label}: the attachment DTO`);
    assert.deepEqual([attachment.projectId, attachment.recordKind, attachment.recordId, attachment.filename, attachment.mediaType, attachment.size, attachment.sha256, attachment.createdBy],
      [projectId, "task", task.id, file.filename, file.mediaType, file.size, file.sha256, author], `${label}: the attachment answers its upload`);
    assert.deepEqual(attachmentRows(projectId, task.id).filter(row => row.filename === file.filename),
      [{ id: attachment.id, filename: file.filename, mediaType: file.mediaType, size: file.size, sha256: file.sha256, createdBy: author }], `${label}: one stored attachment with the returned author`);
  };
  const POLICY_KEYS = Object.freeze(["accounting", "exceeded", "largestFileBytes", "limits", "physicalDiskUsage", "projectId", "remaining", "used"]);
  /** `policy` is the policy of `projectId` as stored now: logical usage, remaining capacity and the largest file. */
  const assertPolicy = (label, policy, projectId) => {
    const stored = observe(db => db.prepare("SELECT count(*) files, coalesce(sum(size),0) bytes, coalesce(max(size),0) largest FROM knowledge_attachments WHERE project_id=?").get(projectId));
    assert.deepEqual(Object.keys(policy).sort(), POLICY_KEYS, `${label}: the policy DTO`);
    assert.deepEqual([policy.projectId, policy.used, policy.largestFileBytes, policy.accounting, policy.physicalDiskUsage],
      [projectId, { bytes: stored.bytes, files: stored.files }, stored.largest, "logical_attachment_records", null], `${label}: the policy states the stored usage`);
    assert.deepEqual(policy.remaining, { bytes: Math.max(0, policy.limits.projectBytes - stored.bytes), files: Math.max(0, policy.limits.projectFiles - stored.files) },
      `${label}: the remaining capacity`);
    assert.deepEqual(policy.exceeded, [], `${label}: the fixture stays within the policy`);
  };
  /**
   * `report` checks `manifestInput(…, key)`: with a key the committed upload is replayed and only the pending entry
   * is incoming; without one both entries are. Nothing is reserved.
   */
  const assertPreflight = (label, report, projectId, file, keyed) => {
    assert.deepEqual(Object.keys(report).sort(), ["accepted", "atomicUpload", "incoming", "policy", "replayedFiles", "reservesCapacity", "violations"], `${label}: the preflight DTO`);
    const incoming = keyed ? { bytes: PENDING_ENTRY.size, files: 1 } : { bytes: file.size + PENDING_ENTRY.size, files: 2 };
    assert.deepEqual([report.accepted, report.replayedFiles, report.incoming, report.violations, report.reservesCapacity, report.atomicUpload],
      [true, keyed ? [file.filename] : [], incoming, [], false, false], `${label}: the committed retry is replayed and the rest is new work`);
    assertPolicy(`${label} preflight`, report.policy, projectId);
  };
  /** The download of `attachment`: its DTO and exactly the uploaded bytes. */
  const downloadOf = (attachment, file) => ({ attachment, dataBase64: file.dataBase64, disposition: "attachment" });
  /** The retained records of an upload key keep the attachment's metadata only: neither its base64 nor its text. */
  const assertRetainedWithoutBytes = (label, key, file) => {
    const rows = observe(db => db.prepare("SELECT result_json FROM operation_idempotency WHERE idempotency_key=?").all(key));
    assert(rows.length === 1 && typeof rows[0].result_json === "string", `${label}: one retained upload record`);
    assert(!rows[0].result_json.includes(file.dataBase64) && !rows[0].result_json.includes(file.text.trim()), `${label}: the retained upload holds no file bytes`);
    assert.equal(legacyRecords(key), 0, `${label}: no legacy idempotency record`);
  };
  /** `after` is `before` plus `attachments` stored attachments and `records` retained operation records, and nothing else. */
  const assertAdded = (label, before, after, attachments, records) => assert.deepEqual({ ...after, attachments: after.attachments - attachments, records: after.records - records },
    before, `${label}: only the expected attachments and retained records were added (no legacy record, no history)`);

  /**
   * knowledge.attachment_policy on the operations API and /mcp/operations for one caller. `visible`: both release the
   * same policy, which states the stored usage; otherwise both answer like a missing project. Writes nothing.
   */
  async function attachmentPolicyRead(label, secret, { projectId, visible }) {
    const before = knowledgeState(), input = { projectId };
    const overApi = await api(secret)("knowledge.attachment_policy", input), overMcp = await rpc(secret)("knowledge_attachment_policy", input, 69);
    if (visible) {
      assert.equal(overApi.status, 200, `${label}: knowledge.attachment_policy is served over the API`);
      assertPolicy(label, overApi.body, projectId);
      assert.deepEqual(released(overMcp, `${label}: knowledge_attachment_policy`), overApi.body, `${label}: the same policy over MCP`);
    } else {
      assert.deepEqual(overApi, { status: 404, body: readNotFound }, `${label}: knowledge.attachment_policy answers like a missing project`);
      assert.deepEqual(overApi, await api(secret)("knowledge.attachment_policy", { projectId: "missing-project" }), `${label}: exactly the missing project's answer`);
      assertToolRefusal(overMcp, 69, readNotFound, `${label}: knowledge_attachment_policy answers like a missing project`);
    }
    assert.deepEqual(knowledgeState(), before, `${label}: the policy reads wrote nothing`);
    return visible ? "served (api, mcp)" : "resource_not_found";
  }

  /**
   * The five attachment operations on the operations API and /mcp/operations for a full-authority caller (the
   * installation in open and token mode), on the task `task` it just wrote. The policy states the stored usage on
   * both; a keyed upload stores one attachment by `author`, replays over the API and MCP and conflicts under a changed
   * request; its retained record holds no bytes and the legacy table none at all. The manifest replays the committed
   * upload by its key and counts the other entry as new; a changed digest under that key conflicts. The list and the
   * download release the same attachment and exactly its bytes on both. One attachment and one record are added.
   */
  async function onlineAttachments(label, mode, secret, projectId, task, author) {
    const call = api(secret), tool = rpc(secret), file = attachmentFile(label), key = `installed-api-attachment-${mode}`, before = knowledgeState();
    const policy = await call("knowledge.attachment_policy", { projectId });
    assert.equal(policy.status, 200, `${label}: the policy is served over the API`); assertPolicy(label, policy.body, projectId);
    assert.deepEqual(released(await tool("knowledge_attachment_policy", { projectId }, 70), `${label}: MCP policy`), policy.body, `${label}: the same policy over MCP`);
    assert(file.size <= policy.body.limits.fileBytes, `${label}: the file fits the policy`);
    const input = uploadInput(projectId, task, file), first = await call("knowledge.create_attachment", input, key);
    assert.equal(first.status, 200, `${label}: the keyed upload is stored`);
    const attachment = valueOf(first.body, label);
    assertAttachment(label, attachment, { projectId, task, file, author });
    assert.deepEqual(await call("knowledge.create_attachment", input, key), first, `${label}: the keyed upload replays over the API`);
    assert.deepEqual(released(await tool("knowledge_create_attachment", { ...input, idempotencyKey: key }, 71), `${label}: MCP upload replay`), first.body, `${label}: MCP replays the API upload`);
    assert.deepEqual(await call("knowledge.create_attachment", { ...input, filename: `changed-${file.filename}` }, key), { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) },
      `${label}: a changed upload under the key conflicts`);
    assertAttachment(`${label} after the replays`, attachment, { projectId, task, file, author });
    assert.deepEqual(ctx.idempotencyRecords(key).map(row => row.state), ["completed"], `${label}: one completed upload record`);
    assertRetainedWithoutBytes(label, key, file);
    const manifest = manifestInput(projectId, task, file, key), checked = await call("knowledge.check_attachment_batch", manifest);
    assert.equal(checked.status, 200, `${label}: the manifest is checked over the API`); assertPreflight(label, checked.body, projectId, file, true);
    assert.deepEqual(released(await tool("knowledge_check_attachment_batch", manifest, 72), `${label}: MCP manifest`), checked.body, `${label}: the same report over MCP`);
    const changed = { ...manifest, files: [{ ...manifest.files[0], sha256: PENDING_ENTRY.sha256 }, manifest.files[1]] };
    assert.deepEqual(await call("knowledge.check_attachment_batch", changed), { status: 409, body: operationRefusal("idempotency_conflict", "conflict", 409, "none") },
      `${label}: a changed digest under the committed key conflicts`);
    const listed = await call("knowledge.attachments", listInput(projectId, task));
    assert.deepEqual(listed, { status: 200, body: { items: [attachment], nextOffset: null } }, `${label}: the task lists its one attachment`);
    assert.deepEqual(released(await tool("knowledge_attachments", listInput(projectId, task), 73), `${label}: MCP list`), listed.body, `${label}: the same list over MCP`);
    const download = { projectId, attachmentId: attachment.id }, downloaded = await call("knowledge.attachment", download);
    assert.deepEqual(downloaded, { status: 200, body: downloadOf(attachment, file) }, `${label}: the download releases exactly the uploaded bytes`);
    assert.deepEqual(released(await tool("knowledge_attachment", download, 74), `${label}: MCP download`), downloaded.body, `${label}: the same download over MCP`);
    assertAdded(label, before, knowledgeState(), 1, 1);
    evidence.attachments.push({ label, surface: "network", mode, actor: "installation", author: "installation", operations: KNOWLEDGE_ATTACHMENT_NAMES.length,
      surfaces: ["api", "mcp"], upload: { replays: ["api", "mcp"], conflict: "idempotency_conflict" }, manifest: { committedRetry: "replayed", newEntry: "incoming", changedDigest: "idempotency_conflict" },
      download: "exact bytes", retainedBytes: false, legacyRecords: 0, attachments: 1 });
  }

  /**
   * The five attachment operations of a better-auth agent without a role, on the operations API and /mcp/operations:
   * every read, the manifest included, answers like a missing project (on MCP the read's isError result), the keyed
   * upload is refused like a missing project (a JSON-RPC error on MCP) and reserves no key. The targets are a stored
   * task and attachment of the project when there are any, so the masked answer is the same for existing records.
   */
  async function maskedAttachments(label, mode, secret, projectId) {
    const call = api(secret), tool = rpc(secret), file = attachmentFile(label), key = `installed-api-attachment-${mode}`, before = knowledgeState();
    const task = { id: observe(db => db.prepare("SELECT id FROM knowledge_tasks WHERE project_id=? ORDER BY id LIMIT 1").get(projectId))?.id ?? "missing-task" };
    const attachmentId = observe(db => db.prepare("SELECT id FROM knowledge_attachments WHERE project_id=? ORDER BY id LIMIT 1").get(projectId))?.id ?? "missing-attachment";
    const reads = [["attachment_policy", { projectId }], ["attachments", listInput(projectId, task)], ["check_attachment_batch", manifestInput(projectId, task, file, key)],
      ["attachment", { projectId, attachmentId }]];
    let id = 75;
    for (const [name, operationInput] of reads) {
      assert.deepEqual(await call(`knowledge.${name}`, operationInput), { status: 404, body: readNotFound }, `${label}: knowledge.${name} like a missing project`);
      assertToolRefusal(await tool(`knowledge_${name}`, operationInput, id), id, readNotFound, `${label}: knowledge_${name} like a missing project`); id++;
    }
    assert.deepEqual(await call("knowledge.attachment_policy", { projectId }), await call("knowledge.attachment_policy", { projectId: "missing-project" }),
      `${label}: exactly the missing project's answer`);
    const input = uploadInput(projectId, task, file);
    assert.deepEqual(await call("knowledge.create_attachment", input, key), { status: 404, body: writeNotFound }, `${label}: the upload like a missing project`);
    assert.deepEqual(await tool("knowledge_create_attachment", { ...input, idempotencyKey: key }, id), rpcRefusal(id, writeNotFound.error), `${label}: the MCP upload like a missing project`);
    assert.deepEqual(ctx.idempotencyRecords(key), [], `${label}: the refused upload reserved no key`); assert.equal(legacyRecords(key), 0);
    assert.deepEqual(knowledgeState(), before, `${label}: the refusals wrote nothing`);
    evidence.attachments.push({ label, surface: "network", mode, actor: "agent (no role)", operations: KNOWLEDGE_ATTACHMENT_NAMES.length, surfaces: ["api", "mcp"],
      reads: "resource_not_found (API 404, MCP isError result)", upload: "resource_not_found (API 404, MCP JSON-RPC error)", keyReserved: false, written: false });
  }

  /**
   * The five attachment operations of the connected CLI through the private socket, as the reserved operator by
   * local_socket, with this mode's network credential in its environment, which it never reads. A keyed upload
   * replays on the CLI and the raw socket; the policy, the manifest (with the committed retry), the list and the
   * download agree on both; an embedded legacy key is the operation's own refusal before any effect.
   */
  async function socketAttachments(label, mode, projectId, task, environment) {
    const file = attachmentFile(label), key = `installed-cli-socket-attachment-${mode}`, input = uploadInput(projectId, task, file), before = knowledgeState();
    const args = ["knowledge", "create_attachment", "--json", JSON.stringify(input), "--idempotency-key", key];
    const written = await ctx.cli.json(args, environment), attachment = valueOf(written, label);
    assertAttachment(label, attachment, { projectId, task, file, author: OPERATOR });
    assert.deepEqual(await ctx.cli.json(args, environment), written, `${label}: the connected CLI replays its keyed upload`);
    assert.deepEqual(await ctx.socket("knowledge.create_attachment", input, { "Idempotency-Key": key }), { status: 200, body: written }, `${label}: the socket replays the CLI's upload`);
    assertAttachment(`${label} after the replays`, attachment, { projectId, task, file, author: OPERATOR });
    assert.deepEqual(ctx.idempotencyRecords(key).map(row => row.state), ["completed"]); assertRetainedWithoutBytes(label, key, file);
    const both = async (name, operationInput, check) => {
      const overCli = await ctx.cli.json(["knowledge", name, "--json", JSON.stringify(operationInput)], environment);
      check(overCli);
      assert.deepEqual(await ctx.socket(`knowledge.${name}`, operationInput), { status: 200, body: overCli }, `${label}: the socket releases the CLI's ${name}`);
    };
    await both("attachment_policy", { projectId }, policy => assertPolicy(label, policy, projectId));
    await both("check_attachment_batch", manifestInput(projectId, task, file, key), report => assertPreflight(label, report, projectId, file, true));
    await both("attachments", listInput(projectId, task), page => assert.deepEqual(page, { items: [attachment], nextOffset: null }, `${label}: the task lists its one attachment`));
    await both("attachment", { projectId, attachmentId: attachment.id }, body => assert.deepEqual(body, downloadOf(attachment, file), `${label}: the download releases exactly the uploaded bytes`));
    const embedded = await ctx.cli.refusal(["knowledge", "create_attachment", "--json", JSON.stringify({ ...input, filename: `embedded-${file.filename}`, idempotencyKey: `${key}-legacy` })], environment);
    assert.deepEqual([embedded.error.category, embedded.error.status, embedded.error.effect], ["invalid_request", 400, "not_started"], `${label}: an embedded legacy key is refused by the operation`);
    assert.deepEqual(attachmentRows(projectId, task.id).map(row => row.filename), [file.filename], `${label}: the refusal stored nothing`);
    assert.deepEqual(ctx.idempotencyRecords(`${key}-legacy`), []); assert.equal(legacyRecords(`${key}-legacy`), 0);
    assertAdded(label, before, knowledgeState(), 1, 1);
    evidence.attachments.push({ label, surface: "socket", mode, actor: "operator", author: `${OPERATOR}/local_socket`, operations: KNOWLEDGE_ATTACHMENT_NAMES.length,
      surfaces: ["cli", "socket"], credentialInEnvironment: Object.keys(environment).length > 0 ? "ignored" : "none given", upload: { replays: ["cli", "socket"] },
      manifest: { committedRetry: "replayed", newEntry: "incoming" }, download: "exact bytes", embeddedKey: "invalid_request", retainedBytes: false, legacyRecords: 0, attachments: 1 });
  }

  /**
   * The five attachment operations of the offline CLI under the controller lock: the policy, an unkeyed upload by the
   * reserved operator, its list and download, and an unkeyed manifest run; a keyed upload and a manifest naming a
   * retry key need the running controller's retention and are idempotency_unavailable before any effect.
   */
  async function offlineAttachments(label, mode, projectId, task) {
    const file = attachmentFile(label), key = `installed-offline-attachment-${mode}`, input = uploadInput(projectId, task, file), before = knowledgeState();
    const run = (name, operationInput) => ctx.cli.json(["knowledge", name, "--json", JSON.stringify(operationInput)]);
    assertPolicy(label, await run("attachment_policy", { projectId }), projectId);
    const attachment = valueOf(await run("create_attachment", input), label);
    assertAttachment(label, attachment, { projectId, task, file, author: OPERATOR });
    const unchanged = knowledgeState();
    const keyed = await ctx.cli.command(["knowledge", "create_attachment", "--json", JSON.stringify({ ...input, filename: `keyed-${file.filename}` }), "--idempotency-key", key]);
    assert.equal(keyed.code, 1); assert.equal(keyed.stdout, "");
    assert.equal(keyed.stderr, `${JSON.stringify(mutationRefusal("idempotency_unavailable", "unavailable", 503))}\n`, `${label}: a keyed offline upload`);
    assert.deepEqual(ctx.idempotencyRecords(key), []);
    assert.deepEqual(await ctx.cli.refusal(["knowledge", "check_attachment_batch", "--json", JSON.stringify(manifestInput(projectId, task, file, key))]),
      operationRefusal("idempotency_unavailable", "unavailable", 503, "none"), `${label}: a retry key needs the controller's retention`);
    assert.deepEqual(knowledgeState(), unchanged, `${label}: the keyed refusals wrote nothing`);
    assertPreflight(label, await run("check_attachment_batch", manifestInput(projectId, task, file, null)), projectId, file, false);
    assert.deepEqual(await run("attachments", listInput(projectId, task)), { items: [attachment], nextOffset: null }, `${label}: the task lists its one attachment offline`);
    assert.deepEqual(await run("attachment", { projectId, attachmentId: attachment.id }), downloadOf(attachment, file), `${label}: the offline download releases exactly the uploaded bytes`);
    assertAdded(label, before, knowledgeState(), 1, 0);
    evidence.attachments.push({ label, surface: "offline", mode, actor: "operator", author: `${OPERATOR}/local_lock`, operations: KNOWLEDGE_ATTACHMENT_NAMES.length,
      upload: "unkeyed, stored", keyedUpload: "idempotency_unavailable", manifest: { unkeyed: "incoming", retryKey: "idempotency_unavailable" }, download: "exact bytes",
      retained: 0, legacyRecords: 0, attachments: 1 });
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
   * refusal is a JSON-RPC error, a read's and the unknown tool's an isError result. D3-2c: the installation then runs
   * the five attachment operations on its task (onlineAttachments), and the agent is refused all five like a missing
   * project (maskedAttachments).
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
      await maskedAttachments(label, mode, secret, projectId);
      evidence.network.push({ label, mode, actor: "agent (no role)", write: "resource_not_found", reads: "resource_not_found (API 404, MCP isError result)",
        approveTool: "unknown tool (isError operation_not_found)", attachments: "resource_not_found", written: false });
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
    await onlineAttachments(label, mode, secret, projectId, task, "installation");
    evidence.network.push({ label, mode, actor: "installation", author: `installation/${ctx.installationMethod(mode)}`, replays: ["api", "mcp"], conflict: "idempotency_conflict",
      reads: ["api", "mcp"], approveTool: "dispatched (resource_not_found for a missing memory)", tasks: 1, attachments: 1 });
    return task;
  }

  /**
   * The connected CLI through the private socket, in one mode: `knowledge <name>` runs as the reserved operator by
   * local_socket and reads no credential, even with the network credentials in its environment. A keyed task replays
   * on the CLI and the raw socket, a read releases the same task on both, a read takes no key, an embedded legacy key
   * is the operation's own refusal before any effect, and the removed project reads name their replacements. D3-2c:
   * the five attachment operations on the same task (socketAttachments).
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
    await socketAttachments(label, mode, projectId, task, environment);
    evidence.socket.push({ label, mode, author: `${OPERATOR}/local_socket`, credentialInEnvironment: Object.keys(environment).length > 0 ? "ignored" : "none given",
      replays: ["cli", "socket"], reads: ["cli", "socket"], keyedRead: "usage", embeddedKey: "invalid_request", removed: ["knowledge project", "knowledge projects"] });
    return task;
  }

  /**
   * The offline CLI under the controller lock, in one mode: reads run, an unkeyed task and memory are the reserved
   * operator's by local_lock, a keyed write is idempotency_unavailable before any effect, and the operator approves
   * the memory locally (an approval history entry by local_lock; no network caller is involved). D3-2c: the five
   * attachment operations on the offline task (offlineAttachments).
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
    await offlineAttachments(label, mode, projectId, task);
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
   *
   * D3-2c on the same task: without a role the attachment policy is a missing project's. With `operator`
   * (attachments:read and attachments:write) the agent uploads with a key (replayed over the API and MCP, a changed
   * request conflicts, the retained record holds no bytes), its manifest replays that upload by key, and it lists and
   * downloads it; the neighbour's policy, its attachment named under the neighbour and an upload there answer like a
   * missing project. Under `reader` it reads the policy, the list and the download, and is permission_denied the
   * upload and the manifest check. After the revoke every attachment read, the manifest and the upload's replay answer
   * like a missing project and the upload record is kept.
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
    const noPolicy = await agentApi("knowledge.attachment_policy", { projectId });
    assert.deepEqual(noPolicy, { status: 404, body: readNotFound }, `${label}: no attachment policy without a role`);
    assert.deepEqual(noPolicy, await agentApi("knowledge.attachment_policy", { projectId: "missing-project" }), `${label}: exactly the missing project's answer`);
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
    // D3-2c with the operator role (attachments:read and attachments:write): a keyed upload on its task, replayed over the
    // API and MCP, the manifest's committed retry, the list and the download; the neighbour stays like a missing project.
    const file = attachmentFile(`role agent ${baseline}`), attachmentKey = `installed-role-agent-attachment-${baseline}`, attachmentsBefore = knowledgeState();
    const upload = uploadInput(projectId, task, file), uploaded = await agentApi("knowledge.create_attachment", upload, attachmentKey);
    assert.equal(uploaded.status, 200, `${label}: the operator-role agent uploads`);
    const attachment = valueOf(uploaded.body, label);
    assertAttachment(label, attachment, { projectId, task, file, author: agent.id });
    assert.deepEqual(await agentApi("knowledge.create_attachment", upload, attachmentKey), uploaded, `${label}: the keyed upload replays`);
    assert.deepEqual(released(await agentRpc("knowledge_create_attachment", { ...upload, idempotencyKey: attachmentKey }, 80), `${label}: MCP upload replay`), uploaded.body, `${label}: MCP replays it`);
    assert.deepEqual(await agentApi("knowledge.create_attachment", { ...upload, filename: `changed-${file.filename}` }, attachmentKey),
      { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) }, `${label}: a changed upload under the key conflicts`);
    const attachmentRecord = ctx.idempotencyRecords(attachmentKey);
    assert.deepEqual(attachmentRecord.map(row => row.state), ["completed"]); assertRetainedWithoutBytes(label, attachmentKey, file);
    const manifest = manifestInput(projectId, task, file, attachmentKey);
    assertPreflight(label, released(await agentRpc("knowledge_check_attachment_batch", manifest, 81), `${label}: MCP manifest`), projectId, file, true);
    assert.deepEqual(released(await agentRpc("knowledge_attachments", listInput(projectId, task), 82), `${label}: MCP list`), { items: [attachment], nextOffset: null }, `${label}: its task lists the attachment`);
    const download = { projectId, attachmentId: attachment.id };
    assert.deepEqual(await agentApi("knowledge.attachment", download), { status: 200, body: downloadOf(attachment, file) }, `${label}: the download releases exactly the uploaded bytes`);
    assertAdded(`${label} attachments`, attachmentsBefore, knowledgeState(), 1, 1);
    const neighbourFile = attachmentFile(`role agent neighbour ${baseline}`), neighbourMissing = await agentApi("knowledge.attachment_policy", { projectId: "missing-project" });
    assert.deepEqual(await agentApi("knowledge.attachment_policy", { projectId: neighbourId }), neighbourMissing, `${label}: the neighbour's policy like a missing project`);
    assert.deepEqual(await agentApi("knowledge.attachment", { projectId: neighbourId, attachmentId: attachment.id }), await agentApi("knowledge.attachment", { projectId: "missing-project", attachmentId: attachment.id }),
      `${label}: its attachment under the neighbour like a missing project`);
    assert.deepEqual(await agentApi("knowledge.create_attachment", { ...uploadInput(neighbourId, task, neighbourFile) }, `${attachmentKey}-neighbour`), { status: 404, body: writeNotFound },
      `${label}: no upload under the neighbour`);
    assert.deepEqual(ctx.idempotencyRecords(`${attachmentKey}-neighbour`), []); assert.deepEqual(attachmentRows(neighbourId, task.id), []);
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
    // D3-2c under reader (attachments:read only): the policy, the list and the download; no upload and no manifest check.
    const readerPolicy = await agentApi("knowledge.attachment_policy", { projectId });
    assert.equal(readerPolicy.status, 200, `${label}: reader reads the attachment policy`); assertPolicy(`${label} reader`, readerPolicy.body, projectId);
    assert.deepEqual(await agentApi("knowledge.attachments", listInput(projectId, task)), { status: 200, body: { items: [attachment], nextOffset: null } }, `${label}: reader lists the attachment`);
    assert.deepEqual(released(await agentRpc("knowledge_attachment", download, 83), `${label}: reader MCP download`), downloadOf(attachment, file), `${label}: reader downloads it over MCP`);
    const readerFile = attachmentFile(`role reader ${baseline}`), beforeReader = knowledgeState();
    assert.deepEqual(await agentApi("knowledge.create_attachment", uploadInput(projectId, task, readerFile), `${attachmentKey}-reader`),
      { status: 403, body: mutationRefusal("permission_denied", "forbidden", 403) }, `${label}: reader holds no attachments:write`);
    assert.deepEqual(await agentApi("knowledge.check_attachment_batch", manifest), { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") },
      `${label}: the manifest check needs attachments:write`);
    assert.deepEqual(ctx.idempotencyRecords(`${attachmentKey}-reader`), []); assert.deepEqual(knowledgeState(), beforeReader, `${label}: the reader's refusals wrote nothing`);
    // 6. The operator revokes the role: reads and the keyed replay answer like a missing project; the record is kept.
    const revoked = await ctx.cli.json(["role", "revoke", projectId, agent.id, "reader", "--expected-revision", await roleRevision()]);
    assert.deepEqual([revoked.granted, revoked.changed], [false, true]);
    await taskRead(`${label} revoked`, agent.token, { projectId, taskId: task.id, visible: false });
    assert.deepEqual(await agentApi("knowledge.create_task", input, key), { status: 404, body: writeNotFound }, `${label}: the replay is denied after the revoke`);
    assert.deepEqual(await agentRpc("knowledge_create_task", { ...input, idempotencyKey: key }, 67), rpcRefusal(67, writeNotFound.error), `${label}: the MCP replay is denied`);
    assert.deepEqual(ctx.idempotencyRecords(key), record, `${label}: the denials left the record as it was`);
    assertTaskAuthor(`${label} after the revoke`, task, agent.id, "agent_token");
    // D3-2c after the revoke: every attachment read, the manifest and the keyed upload's replay answer like a missing project.
    const beforeRevoked = knowledgeState();
    for (const [name, operationInput] of [["attachment_policy", { projectId }], ["attachments", listInput(projectId, task)], ["attachment", download], ["check_attachment_batch", manifest]]) {
      assert.deepEqual(await agentApi(`knowledge.${name}`, operationInput), { status: 404, body: readNotFound }, `${label}: knowledge.${name} after the revoke`);
    }
    assert.deepEqual(await agentApi("knowledge.create_attachment", upload, attachmentKey), { status: 404, body: writeNotFound }, `${label}: the upload replay is denied after the revoke`);
    assert.deepEqual(await agentRpc("knowledge_create_attachment", { ...upload, idempotencyKey: attachmentKey }, 84), rpcRefusal(84, writeNotFound.error), `${label}: the MCP upload replay is denied`);
    assert.deepEqual(ctx.idempotencyRecords(attachmentKey), attachmentRecord, `${label}: the denials left the upload record as it was`);
    assertAttachment(`${label} after the revoke`, attachment, { projectId, task, file, author: agent.id });
    assert.deepEqual(knowledgeState(), beforeRevoked, `${label}: the revoked agent's attachment calls wrote nothing`);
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
      attachments: { operator: { upload: "agent", replays: ["api", "mcp"], conflict: "idempotency_conflict", manifest: "committed retry replayed (mcp)", list: "mcp", download: "api, exact bytes",
        retainedBytes: false, neighbour: { policy: "like a missing project", download: "like a missing project", upload: "resource_not_found" } },
        reader: { policy: "api", list: "api", download: "mcp", upload: "permission_denied", manifest: "permission_denied" },
        revoked: { reads: "resource_not_found", manifest: "resource_not_found", replay: ["api: resource_not_found", "mcp: resource_not_found"], recordUnchanged: true },
        zeroRole: { policy: "resource_not_found" } },
      revoked: { by: `${OPERATOR}/local_socket`, read: "resource_not_found", replay: ["api: resource_not_found", "mcp: resource_not_found"], recordUnchanged: true },
      historyEntries: added.length, credentialUseRecorded: false,
      ownerConsent: "not asserted here: knowledge-approval.test.ts and the task-state tests cover that no approval establishes owner consent" };
  }

  return { evidence, attachmentNeedles, api, rpc, knowledgeState, legacySurface, taskRead, attachmentPolicyRead, network, socket, offline, agentHumanAndOperator };
}
