import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { knowledgeContentNames, isKnowledgeContentWrite } from "../shared/contracts/knowledge-content";
import {
  KNOWLEDGE_ATTACHMENT_BATCH_BYTES, KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES, knowledgeAttachmentNames, knowledgeAttachmentResponseBytes,
} from "../shared/contracts/knowledge-attachment-operations";
import { resolveAppPaths } from "../server/paths";
import {
  isKnowledgeOperationsCommand, isKnowledgeOperationsMutation, KNOWLEDGE_ATTACHMENT_BATCH_FIELDS, KNOWLEDGE_READ_INPUT_BYTES, KNOWLEDGE_WRITE_INPUT_BYTES,
  knowledgeOperationInputBytes, knowledgeOperationJsonCeiling, legacyKnowledgeRefusal, parseKnowledgeOperationCommand, readKnowledgeOperationInput,
  REMOVED_KNOWLEDGE_OPERATIONS, runKnowledgeOperationCommand,
} from "./knowledge-operations";
import { answersKnowledgeRequest, knowledgeOperationResponseBytes, OPERATIONS_RESPONSE_BYTES } from "./session-describe";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const temporary = () => {
  const root = mkdtempSync(join(tmpdir(), "cli-knowledge-ops-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
/** A JSON object text of exactly `bytes` ASCII bytes. */
const objectOfBytes = (bytes: number) => `{"q":"${"x".repeat(bytes - 8)}"}`;
/** A JSON object text of exactly `fields` distinct top-level fields. */
const objectOfFields = (fields: number) => `{${Array.from({ length: fields }, (_, index) => `"f${index}":0`).join(",")}}`;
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
      ["create_task", "--json", "{}", "--input-file", "f"], ["tasks", "--idempotency-key", "k"], ["unknown_operation"],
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

  it("leaves only the Hub imports to the local command", () => {
    for (const name of ["plan-import", "execute-import"]) {
      expect(isKnowledgeOperationsCommand([name]), name).toBe(false);
      expect(isKnowledgeOperationsCommand(["--data-dir", "/d", name, "--json", "{}"]), name).toBe(false);
      expect(legacyKnowledgeRefusal(name), name).toBeUndefined();
    }
    // `threads create` is routed before this command; `threads` alone is the read.
    expect(isKnowledgeOperationsCommand(["threads", "--json", "{}"])).toBe(true);
  });

  it("refuses the removed project lifecycle names before their flags, naming the projects replacements (D3-3b)", () => {
    expect(REMOVED_KNOWLEDGE_OPERATIONS).toEqual(["project", "projects", "archive_project", "restore_project", "link_runtime"]);
    const replacements: Record<string, string[]> = {
      archive_project: ["projects archive PROJECT_ID --expected-revision N"],
      restore_project: ["projects restore PROJECT_ID --expected-revision N"],
      link_runtime: ["projects attach PROJECT_ID --name NAME --repository PATH", "projects move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N"],
    };
    for (const [name, uses] of Object.entries(replacements)) {
      const message = legacyKnowledgeRefusal(name)!;
      expect(message, name).toMatch(new RegExp(`^knowledge ${name} was removed\\. Use: `));
      for (const use of uses) expect(message, name).toContain(use);
      // Routed here wherever the name stands, and refused before any flag, file or path is read.
      for (const args of [[name], ["--state-dir", "/s", name, "--input-file", "/nonexistent"], [name, "--bogus", "x", "--json"], [name, "extra"]]) {
        expect(isKnowledgeOperationsCommand(args), args.join(" ")).toBe(true);
        expect(isKnowledgeOperationsMutation(args), args.join(" ")).toBe(false);
        expect(() => parseKnowledgeOperationCommand(args), args.join(" ")).toThrow(message);
      }
    }
  });

  it("refuses a removed lifecycle name in the command before any path, file or input read", async () => {
    const root = temporary(), paths = resolveAppPaths(join(root, "data"), join(root, "state"));
    const lines: string[] = [], errors: string[] = [];
    const output = { write: (line: string) => { lines.push(line); }, reportError: (line: string) => { errors.push(line); } };
    for (const name of ["archive_project", "restore_project", "link_runtime"]) {
      await expect(runKnowledgeOperationCommand([name, "--input-file", join(root, "missing.json"), "--data-dir", paths.dataDirectory,
        "--state-dir", paths.stateDirectory], output), name).rejects.toThrow(legacyKnowledgeRefusal(name)!);
    }
    expect(lines).toEqual([]); expect(errors).toEqual([]);
    expect(existsSync(paths.dataDirectory)).toBe(false); expect(existsSync(paths.stateDirectory)).toBe(false);
  });

  it("gives the local import command a terminal refusal for every moved or removed name", () => {
    for (const name of REMOVED_KNOWLEDGE_OPERATIONS) expect(legacyKnowledgeRefusal(name), name).toMatch(new RegExp(`^knowledge ${name} was removed\\. Use: projects `));
    for (const name of ["create_thread", ...knowledgeContentNames, ...knowledgeAttachmentNames]) {
      expect(legacyKnowledgeRefusal(name), name).toMatch(/runs on the operations surface/);
    }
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
    for (const name of ["archive_project", "project", "constructor", "__proto__", "toString"]) {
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

describe("knowledge <attachment name> (D3-2c)", () => {
  it("routes the five attachment operations here; only the upload is a write and takes a key", () => {
    for (const name of knowledgeAttachmentNames) {
      const write = name === "create_attachment";
      expect(parseKnowledgeOperationCommand([name]), name).toEqual({ name, operation: `knowledge.${name}`, write, source: null });
      expect(isKnowledgeOperationsCommand(["--state-dir", "/s", name]), name).toBe(true);
      expect(isKnowledgeOperationsMutation([name, "--input-file", "-"]), name).toBe(write);
      if (write) expect(parseKnowledgeOperationCommand([name, "--idempotency-key", "k"]).idempotencyKey).toBe("k");
      else expect(() => parseKnowledgeOperationCommand([name, "--idempotency-key", "k"]), name).toThrow(/^Usage: knowledge </);
    }
    // A manifest's retry keys stay in its entries: the reader passes them through, the batch takes no key flag.
    expect(() => parseKnowledgeOperationCommand(["check_attachment_batch", "--json", "{}", "--idempotency-key", "k"])).toThrow(/^Usage:/);
  });

  it("bounds each request at the private socket's ceiling of its operation, the ordinary limits unchanged", async () => {
    const ceilings = Object.fromEntries(knowledgeAttachmentNames.map(name => [name, knowledgeOperationInputBytes(name)]));
    expect(ceilings).toEqual({ attachments: 16 * 1024, attachment_policy: 16 * 1024, attachment: 16 * 1024,
      check_attachment_batch: KNOWLEDGE_ATTACHMENT_BATCH_BYTES, create_attachment: KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES });
    expect(KNOWLEDGE_ATTACHMENT_BATCH_BYTES).toBe(4 * 1024 * 1024); expect(KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES).toBe(14_100_000);
    // The content family keeps its own: 256 KiB for a write, 16 KiB for a read.
    expect(knowledgeOperationInputBytes("create_task")).toBe(KNOWLEDGE_WRITE_INPUT_BYTES);
    expect(knowledgeOperationInputBytes("create_thread")).toBe(KNOWLEDGE_WRITE_INPUT_BYTES);
    expect(knowledgeOperationInputBytes("tasks")).toBe(KNOWLEDGE_READ_INPUT_BYTES);
    for (const name of ["attachment", "check_attachment_batch", "create_attachment"] as const) {
      const limit = knowledgeOperationInputBytes(name), write = name === "create_attachment";
      expect(await readKnowledgeOperationInput({ name, write, source: { json: objectOfBytes(limit) } }), name).toHaveProperty("q");
      await expect(readKnowledgeOperationInput({ name, write, source: { json: objectOfBytes(limit + 1) } }), name)
        .rejects.toMatchObject(refused("payload_too_large", "request_too_large", write ? "not_started" : null));
    }
    // A file is bounded while it is read, at the same ceiling.
    const root = temporary(), file = join(root, "manifest.json");
    writeFileSync(file, objectOfBytes(KNOWLEDGE_ATTACHMENT_BATCH_BYTES + 1));
    await expect(readKnowledgeOperationInput({ name: "check_attachment_batch", write: false, source: { file } }))
      .rejects.toMatchObject(refused("payload_too_large", "request_too_large", null));
    expect(await readKnowledgeOperationInput({ name: "create_attachment", write: true, source: { file } })).toHaveProperty("q");
  });

  it("parses each input with the transports' JSON ceiling of its operation, duplicate-free", async () => {
    expect(knowledgeOperationJsonCeiling("check_attachment_batch")).toEqual({ maxDepth: 8, maxFields: 50_016 });
    expect(KNOWLEDGE_ATTACHMENT_BATCH_FIELDS).toBe(50_016);
    for (const name of ["attachments", "attachment_policy", "attachment", "create_attachment"] as const) {
      expect(knowledgeOperationJsonCeiling(name), name).toEqual({ maxDepth: 8, maxFields: 128 });
    }
    expect(knowledgeOperationJsonCeiling("update_task_state")).toEqual({ maxDepth: 8, maxFields: 4096 });
    expect(await readKnowledgeOperationInput({ name: "check_attachment_batch", write: false, source: { json: objectOfFields(50_016) } })).toHaveProperty("f50015");
    await expect(readKnowledgeOperationInput({ name: "check_attachment_batch", write: false, source: { json: objectOfFields(50_017) } }))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", null));
    expect(await readKnowledgeOperationInput({ name: "attachment", write: false, source: { json: objectOfFields(128) } })).toHaveProperty("f127");
    await expect(readKnowledgeOperationInput({ name: "attachment", write: false, source: { json: objectOfFields(129) } }))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", null));
    await expect(readKnowledgeOperationInput({ name: "create_attachment", write: true, source: { json: objectOfFields(129) } }))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", "not_started"));
    // A repeated field anywhere, a manifest entry's included, is refused before anything is submitted.
    const duplicate = '{"projectId":"p","recordKind":"task","recordId":"t","files":[{"filename":"a","filename":"b","size":1,"sha256":"x"}]}';
    await expect(readKnowledgeOperationInput({ name: "check_attachment_batch", write: false, source: { json: duplicate } }))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", null));
    await expect(readKnowledgeOperationInput({ name: "create_attachment", write: true, source: { json: '{"projectId":"p","projectId":"p"}' } }))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", "not_started"));
    await expect(readKnowledgeOperationInput({ name: "check_attachment_batch", write: false, source: { json: `${"[".repeat(9)}${"]".repeat(9)}` } }))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", null));
  });

  it("refuses usage and input errors of an attachment command before any path, lock or store", async () => {
    const root = temporary(), paths = resolveAppPaths(join(root, "data"), join(root, "state"));
    const dirs = ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
    const output = { write: () => { throw new Error("no output"); }, reportError: () => { throw new Error("no output"); } };
    await expect(runKnowledgeOperationCommand(["attachment", "--idempotency-key", "k", ...dirs], output)).rejects.toThrow(/^Usage:/);
    await expect(runKnowledgeOperationCommand(["attachment", "--json", objectOfBytes(KNOWLEDGE_READ_INPUT_BYTES + 1), ...dirs], output))
      .rejects.toMatchObject(refused("payload_too_large", "request_too_large", null));
    await expect(runKnowledgeOperationCommand(["create_attachment", "--json", '{"a":1,"a":1}', ...dirs], output))
      .rejects.toMatchObject(refused("invalid_request", "invalid_json", "not_started"));
    expect(existsSync(paths.controllerLockPath)).toBe(false);
    expect(existsSync(paths.dataDirectory)).toBe(false);
  });

  it("bounds each socket reply by its operation's own result ceiling, the default unchanged", () => {
    expect(Object.fromEntries(knowledgeAttachmentNames.map(name => [name, knowledgeOperationResponseBytes(name)]))).toEqual({
      attachments: 2 * 1024 * 1024, attachment_policy: 256 * 1024, check_attachment_batch: 8 * 1024 * 1024,
      attachment: 14_100_000, create_attachment: 256 * 1024,
    });
    for (const name of knowledgeAttachmentNames) expect(knowledgeOperationResponseBytes(name), name).toBe(knowledgeAttachmentResponseBytes(name));
    expect(OPERATIONS_RESPONSE_BYTES).toBe(256 * 1024);
    for (const name of ["create_thread", "tasks", "export_context", "update_task_state"] as const) {
      expect(knowledgeOperationResponseBytes(name), name).toBe(OPERATIONS_RESPONSE_BYTES);
    }
  });

  describe("socket answers", () => {
    const at = "2026-12-01T10:00:00.000Z", hello = Buffer.from("hello");
    const row = { id: "att-1", projectId: "project-a", recordKind: "task", recordId: "k-1", filename: "report.json", mediaType: "application/json",
      size: hello.byteLength, sha256: createHash("sha256").update(hello).digest("hex"), createdBy: "operator", createdAt: at };
    const policy = { projectId: "project-a", limits: { fileBytes: 10, projectBytes: 100, projectFiles: 5 }, used: { bytes: 95, files: 4 }, largestFileBytes: 10,
      remaining: { bytes: 5, files: 1 }, exceeded: [], accounting: "logical_attachment_records", physicalDiskUsage: null };
    const upload = { projectId: "project-a", recordKind: "task", recordId: "k-1", filename: "report.json", mediaType: "application/json", dataBase64: hello.toString("base64") };
    const download = { attachment: row, dataBase64: hello.toString("base64"), disposition: "attachment" };

    it("accepts exactly what the operation's projection and allowlist release for this request", () => {
      expect(answersKnowledgeRequest("attachment_policy", { projectId: "project-a" }, policy)).toBe(true);
      expect(answersKnowledgeRequest("attachment", { projectId: "project-a", attachmentId: "att-1" }, download)).toBe(true);
      expect(answersKnowledgeRequest("create_attachment", upload, { value: row })).toBe(true);
    });

    it("refuses another project or record, a changed or extra field and an input the operation refuses", () => {
      expect(answersKnowledgeRequest("attachment_policy", { projectId: "project-b" }, policy)).toBe(false);
      expect(answersKnowledgeRequest("attachment_policy", { projectId: "project-a" }, { ...policy, extra: 1 })).toBe(false);
      expect(answersKnowledgeRequest("attachment", { projectId: "project-a", attachmentId: "att-2" }, download)).toBe(false);
      expect(answersKnowledgeRequest("attachment", { projectId: "project-b", attachmentId: "att-1" }, download)).toBe(false);
      expect(answersKnowledgeRequest("attachment", { projectId: "project-a", attachmentId: "att-1" }, { ...download, disposition: "inline" })).toBe(false);
      expect(answersKnowledgeRequest("attachment", { projectId: "project-a", attachmentId: "att-1" }, { ...download, dataBase64: "d29ybGQ=" })).toBe(false);
      expect(answersKnowledgeRequest("create_attachment", { ...upload, recordId: "k-2" }, { value: row })).toBe(false);
      expect(answersKnowledgeRequest("create_attachment", upload, { value: row, replayed: true })).toBe(false);
      expect(answersKnowledgeRequest("create_attachment", upload, row)).toBe(false);
      // The upload's key travels beside the input, never in it: an embedded one is the parse's refusal.
      expect(answersKnowledgeRequest("create_attachment", { ...upload, idempotencyKey: "k" }, { value: row })).toBe(false);
      expect(answersKnowledgeRequest("attachment_policy", { projectId: "project-a", extra: 1 }, policy)).toBe(false);
      expect(answersKnowledgeRequest("attachment_policy", { projectId: "project-a" }, null)).toBe(false);
    });
  });
});
