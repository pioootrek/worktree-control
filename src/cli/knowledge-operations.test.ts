import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { knowledgeContentNames, isKnowledgeContentWrite } from "../shared/contracts/knowledge-content";
import { resolveAppPaths } from "../server/paths";
import {
  isKnowledgeOperationsCommand, isKnowledgeOperationsMutation, KNOWLEDGE_READ_INPUT_BYTES, KNOWLEDGE_WRITE_INPUT_BYTES, legacyKnowledgeRefusal,
  parseKnowledgeOperationCommand, readKnowledgeOperationInput, runKnowledgeOperationCommand,
} from "./knowledge-operations";
import { isLegacyKnowledgeOperation, legacyKnowledgeSchemas } from "../shared/contracts/knowledge";
import { answersKnowledgeRequest } from "./session-describe";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const temporary = () => {
  const root = mkdtempSync(join(tmpdir(), "cli-knowledge-ops-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
/** A JSON object text of exactly `bytes` ASCII bytes. */
const objectOfBytes = (bytes: number) => `{"q":"${"x".repeat(bytes - 8)}"}`;
const refused = (category: string, reason: string, effect: string | null) => ({ error: { category, reason, effect } });

describe("knowledge <name> parsing (D3-2b)", () => {
  it("takes one name anywhere and every flag's next argument verbatim", () => {
    expect(parseKnowledgeOperationCommand(["tasks", "--json", '{"projectId":"p"}'])).toEqual({ name: "tasks", operation: "knowledge.tasks", write: false, source: { json: '{"projectId":"p"}' } });
    expect(parseKnowledgeOperationCommand(["--data-dir", "/d", "create_task", "--input-file", "--state-dir", "--idempotency-key", "--k", "--state-dir", "/s"]))
      .toEqual({ name: "create_task", operation: "knowledge.create_task", write: true, source: { file: "--state-dir" }, idempotencyKey: "--k", dataDir: "/d", stateDir: "/s" });
    expect(parseKnowledgeOperationCommand(["create_thread"])).toEqual({ name: "create_thread", operation: "knowledge.create_thread", write: true, source: null });
    expect(parseKnowledgeOperationCommand(["update_task_state", "--input-file", "-"]).source).toEqual({ file: "-" });
  });

  it("classifies all 26 content operations and the thread write by the shared contract", () => {
    for (const name of knowledgeContentNames) {
      const parsed = parseKnowledgeOperationCommand([name]);
      expect(parsed, name).toMatchObject({ name, operation: `knowledge.${name}`, write: isKnowledgeContentWrite(name) });
      expect(isKnowledgeOperationsCommand([name]), name).toBe(true);
      expect(isKnowledgeOperationsMutation(["--state-dir", "/s", name]), name).toBe(isKnowledgeContentWrite(name));
    }
    expect(knowledgeContentNames.filter(name => isKnowledgeContentWrite(name))).toHaveLength(11);
    expect(isKnowledgeOperationsMutation(["create_thread"])).toBe(true);
  });

  it("refuses duplicates, unknown flags, a second name, a missing value, two sources and a key on a read", () => {
    for (const args of [[], ["--json", "{}"], ["tasks", "--json", "{}", "--json", "{}"], ["tasks", "--other", "x"], ["tasks", "task"], ["tasks", "--json"],
      ["create_task", "--json", "{}", "--input-file", "f"], ["tasks", "--idempotency-key", "k"], ["unknown_operation"], ["attachments"], ["archive_project"],
      ["plan-import"], ["create_task", "--data-dir"]]) {
      expect(() => parseKnowledgeOperationCommand(args), args.join(" ")).toThrow(/^Usage: knowledge </);
    }
  });

  it("refuses the removed project reads before their flags, naming the replacements", () => {
    expect(() => parseKnowledgeOperationCommand(["project", "--json", '{"projectId":"p"}'])).toThrow("knowledge project was removed. Use: projects status PROJECT_ID");
    expect(() => parseKnowledgeOperationCommand(["--data-dir", "/d", "projects", "--bogus"])).toThrow("knowledge projects was removed. Use: projects list");
    expect(isKnowledgeOperationsCommand(["project"])).toBe(true);
    expect(isKnowledgeOperationsCommand(["--data-dir", "/d", "projects"])).toBe(true);
    expect(isKnowledgeOperationsMutation(["projects"])).toBe(false);
  });

  it("leaves Hub imports, the attachment family and project archive, restore and linking to the legacy command", () => {
    const legacy = Object.keys(legacyKnowledgeSchemas);
    for (const name of ["plan-import", "execute-import", ...legacy]) {
      expect(isKnowledgeOperationsCommand([name]), name).toBe(false);
      expect(isKnowledgeOperationsCommand(["--data-dir", "/d", name, "--json", "{}"]), name).toBe(false);
      expect(legacyKnowledgeRefusal(name), name).toBeUndefined();
    }
    // The legacy command's one allowlist is the shared contract's: the attachment family and project archive, restore and linking.
    expect([...legacy].sort()).toEqual(["archive_project", "attachment", "attachment_policy", "attachments", "check_attachment_batch",
      "create_attachment", "link_runtime", "restore_project"]);
    // No moved or removed name is in it, so neither command can serve one twice.
    for (const name of ["project", "projects", "create_thread", ...knowledgeContentNames]) expect(isLegacyKnowledgeOperation(name), name).toBe(false);
    // `threads create` is routed before this command; `threads` alone is the read.
    expect(isKnowledgeOperationsCommand(["threads", "--json", "{}"])).toBe(true);
  });

  it("gives the legacy command a terminal refusal for every moved or removed name", () => {
    expect(legacyKnowledgeRefusal("project")).toMatch(/^knowledge project was removed/);
    expect(legacyKnowledgeRefusal("projects")).toMatch(/^knowledge projects was removed/);
    for (const name of ["create_thread", ...knowledgeContentNames]) expect(legacyKnowledgeRefusal(name), name).toMatch(/runs on the operations surface/);
  });
});

describe("knowledge <name> input (D3-2b)", () => {
  it("defaults to an empty object and passes a strict object through unchanged", async () => {
    expect(await readKnowledgeOperationInput({ write: false, source: null })).toEqual({});
    const input = { projectId: "p", idempotencyKey: "embedded", nested: { a: [1, "two", null] } };
    // The operation's parse, never this read, refuses an embedded key.
    expect(await readKnowledgeOperationInput({ write: true, source: { json: JSON.stringify(input) } })).toEqual(input);
  });

  it("bounds a write at 256 KiB and a read at 16 KiB on the raw text, before anything is submitted", async () => {
    for (const [write, limit] of [[true, KNOWLEDGE_WRITE_INPUT_BYTES], [false, KNOWLEDGE_READ_INPUT_BYTES]] as const) {
      expect(await readKnowledgeOperationInput({ write, source: { json: objectOfBytes(limit) } })).toHaveProperty("q");
      await expect(readKnowledgeOperationInput({ write, source: { json: objectOfBytes(limit + 1) } }))
        .rejects.toMatchObject(refused("payload_too_large", "request_too_large", write ? "not_started" : null));
    }
    expect(KNOWLEDGE_WRITE_INPUT_BYTES).toBe(256 * 1024); expect(KNOWLEDGE_READ_INPUT_BYTES).toBe(16 * 1024);
    // Multi-byte text counts in UTF-8 bytes.
    await expect(readKnowledgeOperationInput({ write: false, source: { json: `{"q":"${"é".repeat(KNOWLEDGE_READ_INPUT_BYTES / 2)}"}` } }))
      .rejects.toMatchObject(refused("payload_too_large", "request_too_large", null));
  });

  it("bounds a file and standard input while reading, and refuses invalid UTF-8 and unreadable files without echoing them", async () => {
    const root = temporary(), file = join(root, "input.json");
    writeFileSync(file, objectOfBytes(KNOWLEDGE_WRITE_INPUT_BYTES));
    expect(await readKnowledgeOperationInput({ write: true, source: { file } })).toHaveProperty("q");
    writeFileSync(file, objectOfBytes(KNOWLEDGE_WRITE_INPUT_BYTES + 1));
    await expect(readKnowledgeOperationInput({ write: true, source: { file } })).rejects.toMatchObject(refused("payload_too_large", "request_too_large", "not_started"));
    await expect(readKnowledgeOperationInput({ write: false, source: { file } })).rejects.toMatchObject(refused("payload_too_large", "request_too_large", null));
    await expect(readKnowledgeOperationInput({ write: true, source: { file: join(root, "missing") } }))
      .rejects.toMatchObject(refused("invalid_request", "input_file_unreadable", "not_started"));
    writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
    await expect(readKnowledgeOperationInput({ write: false, source: { file } })).rejects.toMatchObject(refused("invalid_request", "invalid_json", null));
    expect(await readKnowledgeOperationInput({ write: false, source: { file: "-" } }, Readable.from([Buffer.from('{"projectId":'), Buffer.from('"p"}')])))
      .toEqual({ projectId: "p" });
    await expect(readKnowledgeOperationInput({ write: true, source: { file: "-" } }, Readable.from([Buffer.alloc(KNOWLEDGE_WRITE_INPUT_BYTES), Buffer.alloc(1)])))
      .rejects.toMatchObject(refused("payload_too_large", "request_too_large", "not_started"));
    for (const error of await Promise.allSettled([readKnowledgeOperationInput({ write: true, source: { file: join(root, "secret-name") } })])) {
      expect(JSON.stringify((error as PromiseRejectedResult).reason.error)).not.toContain("secret-name");
    }
  });

  it("refuses malformed JSON, a duplicate field and a non-object before anything is submitted", async () => {
    for (const json of ["", "{", '{"projectId":"p","projectId":"q"}', '{"a":{"b":1,"b":2}}', "[1"]) {
      await expect(readKnowledgeOperationInput({ write: true, source: { json } }), json).rejects.toMatchObject(refused("invalid_request", "invalid_json", "not_started"));
    }
    for (const json of ["[]", "null", "1", '"text"']) {
      await expect(readKnowledgeOperationInput({ write: false, source: { json } }), json).rejects.toMatchObject(refused("invalid_request", "invalid_input", null));
    }
    // Nesting beyond the content parser's own eight levels is not JSON either transport would parse.
    await expect(readKnowledgeOperationInput({ write: true, source: { json: `${"[".repeat(9)}${"]".repeat(9)}` } }))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", "not_started"));
  });

  it("refuses usage and input errors before any path, lock or store", async () => {
    const root = temporary(), paths = resolveAppPaths(join(root, "data"), join(root, "state"));
    const dirs = ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
    const output = { write: () => { throw new Error("no output"); }, reportError: () => { throw new Error("no output"); } };
    await expect(runKnowledgeOperationCommand(["tasks", "--idempotency-key", "k", ...dirs], output)).rejects.toThrow(/^Usage:/);
    await expect(runKnowledgeOperationCommand(["projects", ...dirs], output)).rejects.toThrow(/was removed/);
    await expect(runKnowledgeOperationCommand(["create_task", "--json", objectOfBytes(KNOWLEDGE_WRITE_INPUT_BYTES + 1), ...dirs], output))
      .rejects.toMatchObject(refused("payload_too_large", "request_too_large", "not_started"));
    await expect(runKnowledgeOperationCommand(["tasks", "--json", "{", ...dirs], output)).rejects.toMatchObject(refused("invalid_request", "invalid_json", null));
    expect(existsSync(paths.controllerLockPath)).toBe(false);
    expect(existsSync(paths.dataDirectory)).toBe(false);
  });
});

describe("knowledge <name> socket answers (D3-2b)", () => {
  const at = "2026-12-20T10:00:00.000Z";
  const task = { id: "task-1", projectId: "project-a", title: "Task", status: "open", priority: "next", revision: 1, createdBy: "operator", createdAt: at, updatedAt: at, description: "Body" };
  const input = { projectId: "project-a", taskId: "task-1" };
  /** A copy of a record without one field, for the summary and missing-field answers. */
  const without = (record: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(record).filter(([each]) => each !== key));

  it("accepts exactly the DTO the operation's own projection and allowlist release for this request", () => {
    expect(answersKnowledgeRequest("task", input, task)).toBe(true);
    expect(answersKnowledgeRequest("create_task", { projectId: "project-a", title: "Task", description: "Body" }, { value: task })).toBe(true);
    const summary = without(task, "description");
    expect(answersKnowledgeRequest("tasks", { projectId: "project-a" }, { items: [summary], nextOffset: null,
      counts: { active: 1, now: 0, next: 1, blocked: 0, done: 0, all: 1 }, total: 1 })).toBe(true);
  });

  it("refuses another record, another project, an extra or missing field and the legacy envelope", () => {
    expect(answersKnowledgeRequest("task", { ...input, taskId: "task-2" }, task)).toBe(false);
    expect(answersKnowledgeRequest("task", { ...input, projectId: "project-b" }, task)).toBe(false);
    expect(answersKnowledgeRequest("task", input, { ...task, extra: true })).toBe(false);
    const missing = without(task, "createdBy");
    expect(answersKnowledgeRequest("task", input, missing)).toBe(false);
    expect(answersKnowledgeRequest("create_task", { projectId: "project-a", title: "Task", description: "Body" }, { value: task, replayed: true })).toBe(false);
    expect(answersKnowledgeRequest("create_task", { projectId: "project-a", title: "Task", description: "Body" }, task)).toBe(false);
    expect(answersKnowledgeRequest("create_task", { projectId: "project-a", title: "Task", description: "Body" }, { value: { ...task, revision: 2 } })).toBe(false);
    // An answer to a request the operation refuses can never be its answer: an embedded key, an unknown field.
    expect(answersKnowledgeRequest("create_task", { projectId: "project-a", title: "Task", description: "Body", idempotencyKey: "k" }, { value: task })).toBe(false);
    expect(answersKnowledgeRequest("task", { ...input, extra: 1 }, task)).toBe(false);
    expect(answersKnowledgeRequest("task", input, null)).toBe(false);
    expect(answersKnowledgeRequest("task", input, [task])).toBe(false);
  });

  it("refuses invalid data, tampered fields and names outside the content operations", () => {
    // Invalid data: a wrong type, a value outside the release domain, a malformed project ID in the input.
    expect(answersKnowledgeRequest("task", input, { ...task, revision: "1" })).toBe(false);
    expect(answersKnowledgeRequest("task", input, { ...task, createdAt: new Date(at) })).toBe(false);
    expect(answersKnowledgeRequest("task", input, { ...task, title: undefined })).toBe(false);
    expect(answersKnowledgeRequest("task", { ...input, projectId: " project-a" }, task)).toBe(false);
    expect(answersKnowledgeRequest("task", {}, task)).toBe(false);
    // Tampered fields: the row's own project or ID, a nested addition.
    expect(answersKnowledgeRequest("task", input, { ...task, projectId: "project-b" })).toBe(false);
    expect(answersKnowledgeRequest("task", input, { ...task, id: "task-2" })).toBe(false);
    expect(answersKnowledgeRequest("create_task", { projectId: "project-a", title: "Task", description: "Body" }, { value: { ...task, projectId: "project-b" } })).toBe(false);
    // The same row answered for a list in another project.
    const summary = without(task, "description");
    expect(answersKnowledgeRequest("tasks", { projectId: "project-b" }, { items: [summary], nextOffset: null,
      counts: { active: 1, now: 0, next: 1, blocked: 0, done: 0, all: 1 }, total: 1 })).toBe(false);
    // Names that are not content operations are never accepted, whatever the value.
    for (const name of ["attachments", "archive_project", "project", "constructor", "__proto__", "toString"]) {
      expect(answersKnowledgeRequest(name as never, input, task), name).toBe(false);
    }
  });

  it("keeps the strict thread DTO for create_thread, in the requested project", () => {
    const thread = { thread: { id: "thread-1", projectId: "project-a", title: "T", body: "B", revision: 1, createdBy: "operator", createdAt: at, updatedAt: at } };
    expect(answersKnowledgeRequest("create_thread", { projectId: "project-a", title: "T", body: "B" }, thread)).toBe(true);
    expect(answersKnowledgeRequest("create_thread", { projectId: "project-b", title: "T", body: "B" }, thread)).toBe(false);
    expect(answersKnowledgeRequest("create_thread", { projectId: "project-a", title: "T", body: "B" }, { thread: { ...thread.thread, extra: 1 } })).toBe(false);
  });
});
