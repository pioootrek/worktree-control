import { describe, expect, it } from "vitest";

import { parseKnowledgeAttachment, type KnowledgeAttachmentName } from "@/shared/contracts/knowledge-attachment-operations";
import { decodeKnowledgeBase64, knowledgeAttachmentAnswer, knowledgeSha256Hex, takeCheckedAttachmentBytes } from "./knowledge-attachment-answers";

const bytes = (text: string) => new TextEncoder().encode(text);
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const HELLO = "aGVsbG8=";
const OTHER_SHA = "f".repeat(64);

type Input = Record<string, unknown>;
const request = (name: KnowledgeAttachmentName, input: Input) => parseKnowledgeAttachment(name, input);
const verdict = (name: KnowledgeAttachmentName, input: Input, answer: unknown) => knowledgeAttachmentAnswer(request(name, input), answer);
const faultOf = (name: KnowledgeAttachmentName, input: Input, answer: unknown) => {
  const result = verdict(name, input, answer);
  return "fault" in result ? result.fault : null;
};

const row = (patch: Input = {}): Input => ({
  id: "a1", projectId: "alpha", recordKind: "task", recordId: "t1", filename: "hello.txt", mediaType: "text/plain",
  size: 5, sha256: HELLO_SHA, createdBy: "installation", createdAt: "2030-01-01T00:00:00.000Z", ...patch,
});
const limits = { fileBytes: 10, projectBytes: 100, projectFiles: 5 };
const policy = (patch: Input = {}): Input => ({
  projectId: "alpha", limits, used: { bytes: 20, files: 2 }, largestFileBytes: 10, remaining: { bytes: 80, files: 3 }, exceeded: [],
  accounting: "logical_attachment_records", physicalDiskUsage: null, ...patch,
});
const entry = (filename: string, size: number, extra: Input = {}): Input => ({ filename, size, sha256: HELLO_SHA, ...extra });
const target = { projectId: "alpha", recordKind: "task", recordId: "t1" };

describe("knowledge attachment answers: digest and base64", () => {
  it("computes SHA-256 over empty, short, two-block and many-block messages", () => {
    expect(knowledgeSha256Hex(new Uint8Array(0))).toBe(EMPTY_SHA);
    expect(knowledgeSha256Hex(bytes("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(knowledgeSha256Hex(bytes("hello"))).toBe(HELLO_SHA);
    // 56 bytes: the length no longer fits the first padded block.
    expect(knowledgeSha256Hex(bytes("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    expect(knowledgeSha256Hex(bytes("abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu")))
      .toBe("cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1");
    expect(knowledgeSha256Hex(new Uint8Array(1_000_000).fill(0x61))).toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
  });

  it("decodes canonical padded base64 and the empty text, and refuses anything else", () => {
    expect(Array.from(decodeKnowledgeBase64("")!)).toEqual([]);
    expect(Array.from(decodeKnowledgeBase64("YQ==")!)).toEqual([97]);
    expect(Array.from(decodeKnowledgeBase64("YWI=")!)).toEqual([97, 98]);
    expect(Array.from(decodeKnowledgeBase64("YWJj")!)).toEqual([97, 98, 99]);
    expect(Array.from(decodeKnowledgeBase64("+/8=")!)).toEqual([251, 255]);
    expect(new TextDecoder().decode(decodeKnowledgeBase64(HELLO)!)).toBe("hello");
    for (const text of ["YR==", "YWJ=", "Y===", "YQ", "YQ=", "Y Q==", "YQ==YQ==", "-_8=", "ż"]) expect(decodeKnowledgeBase64(text), text).toBeNull();
  });
});

describe("knowledge attachment answers: listings", () => {
  const input = { ...target, offset: 25, limit: 2 };

  it("delivers a fresh copy of rows of the requested record, and a further page only after a full one", () => {
    const answer = { items: [row(), row({ id: "a2" })], nextOffset: 27 };
    const result = verdict("attachments", input, answer);
    expect(result).toEqual({ value: answer });
    expect((result as { value: unknown }).value).not.toBe(answer);
    expect(verdict("attachments", input, { items: [row()], nextOffset: null })).toEqual({ value: { items: [row()], nextOffset: null } });
    expect(verdict("attachments", target, { items: [], nextOffset: null })).toEqual({ value: { items: [], nextOffset: null } });
    // An imported memory attachment may carry its proven path.
    const memory = row({ recordKind: "memory", recordId: "m1", relativePath: "notes/assets/hello.txt" });
    expect(verdict("attachments", { ...target, recordKind: "memory", recordId: "m1" }, { items: [memory], nextOffset: null })).toEqual({ value: { items: [memory], nextOffset: null } });
  });

  it("refuses rows of another project or record, extra fields, repeats and inconsistent paging", () => {
    const cases: [unknown, string][] = [
      [{ items: [row({ projectId: "beta" })], nextOffset: null }, "mismatched_response"],
      [{ items: [row({ recordId: "t2" })], nextOffset: null }, "mismatched_response"],
      [{ items: [row({ recordId: " t1" })], nextOffset: null }, "mismatched_response"],
      [{ items: [row({ recordKind: "thread" })], nextOffset: null }, "mismatched_response"],
      [{ items: [row({ extra: 1 })], nextOffset: null }, "malformed_response"],
      [{ items: [row()], nextOffset: null, total: 1 }, "malformed_response"],
      [{ items: [row(), row()], nextOffset: null }, "malformed_response"],
      [{ items: [row(), row({ id: "a2" }), row({ id: "a3" })], nextOffset: null }, "malformed_response"],
      [{ items: [row()], nextOffset: 26 }, "malformed_response"],
      [{ items: [row(), row({ id: "a2" })], nextOffset: 28 }, "malformed_response"],
      [{ items: [row({ size: -1 })], nextOffset: null }, "malformed_response"],
      [{ items: [row({ sha256: "A".repeat(64) })], nextOffset: null }, "malformed_response"],
      [{ items: [row({ relativePath: "notes/hello.txt" })], nextOffset: null }, "malformed_response"],
      [{ items: [], nextOffset: "27" }, "malformed_response"],
      [[], "malformed_response"],
      [null, "malformed_response"],
    ];
    for (const [answer, fault] of cases) expect(faultOf("attachments", input, answer), JSON.stringify(answer)).toBe(fault);
    const memoryInput = { ...target, recordKind: "memory", recordId: "m1" };
    for (const path of ["notes/other.txt", "../hello.txt", "notes//hello.txt", "notes\\hello.txt"]) {
      expect(faultOf("attachments", memoryInput, { items: [row({ recordKind: "memory", recordId: "m1", relativePath: path })], nextOffset: null }), path).toBe("malformed_response");
    }
  });
});

describe("knowledge attachment answers: policies", () => {
  it("delivers a policy of the requested project whose derived figures hold", () => {
    expect(verdict("attachment_policy", { projectId: "alpha" }, policy())).toEqual({ value: policy() });
    const over = policy({
      used: { bytes: 120, files: 6 }, largestFileBytes: 12, remaining: { bytes: 0, files: 0 },
      exceeded: [
        { constraint: "projectBytes", unit: "bytes", used: 120, limit: 100, incoming: 0, remaining: 0 },
        { constraint: "projectFiles", unit: "records", used: 6, limit: 5, incoming: 0, remaining: 0 },
        { constraint: "fileBytes", unit: "bytes", used: 12, limit: 10, incoming: 0, remaining: 0 },
      ],
    });
    expect(verdict("attachment_policy", { projectId: "alpha" }, over)).toEqual({ value: over });
  });

  it("refuses another project, wrong derived figures and unknown fields", () => {
    const cases: [unknown, string][] = [
      [policy({ projectId: "beta" }), "mismatched_response"],
      [policy({ remaining: { bytes: 81, files: 3 } }), "malformed_response"],
      [policy({ exceeded: [{ constraint: "projectBytes", unit: "bytes", used: 20, limit: 100, incoming: 0, remaining: 80 }] }), "malformed_response"],
      [policy({ largestFileBytes: 21 }), "malformed_response"],
      [policy({ used: { bytes: 5, files: 0 }, remaining: { bytes: 95, files: 5 }, largestFileBytes: 0 }), "malformed_response"],
      [policy({ limits: { ...limits, fileBytes: 101 } }), "malformed_response"],
      [policy({ physicalDiskUsage: 0 }), "malformed_response"],
      [policy({ extra: true }), "malformed_response"],
    ];
    for (const [answer, fault] of cases) expect(faultOf("attachment_policy", { projectId: "alpha" }, answer), JSON.stringify(answer)).toBe(fault);
  });
});

describe("knowledge attachment answers: manifest checks", () => {
  const report = (patch: Input = {}): Input => ({
    policy: policy(), accepted: true, incoming: { bytes: 8, files: 2 }, violations: [], replayedFiles: [],
    reservesCapacity: false, atomicUpload: false, ...patch,
  });
  const files = [entry("a.txt", 3), entry("b.txt", 5)];

  it("delivers a report derived from the manifest sent", () => {
    expect(verdict("check_attachment_batch", { ...target, files }, report())).toEqual({ value: report() });
    // A confirmed retry leaves the incoming totals.
    const keyed = [entry("a.txt", 3, { mediaType: "text/plain", idempotencyKey: "upload-a" }), entry("b.txt", 5)];
    expect(verdict("check_attachment_batch", { ...target, files: keyed }, report({ incoming: { bytes: 5, files: 1 }, replayedFiles: ["a.txt"] })))
      .toMatchObject({ value: { replayedFiles: ["a.txt"] } });
    // An oversized new file, then the project constraint it breaks.
    const big = [entry("a.txt", 3), entry("big.bin", 90)];
    const violations = [
      { constraint: "fileBytes", unit: "bytes", used: 0, limit: 10, incoming: 90, remaining: 10, filename: "big.bin" },
      { constraint: "projectBytes", unit: "bytes", used: 20, limit: 100, incoming: 93, remaining: 80 },
    ];
    expect(verdict("check_attachment_batch", { ...target, files: big }, report({ accepted: false, incoming: { bytes: 93, files: 2 }, violations })))
      .toMatchObject({ value: { accepted: false } });
    // Evidence comes back as the contract parsed it: trimmed.
    const evidence = { setId: " set-1 ", taskId: "t1", commit: "a".repeat(40), command: " pnpm check ", result: "passed", executedAt: "2030-01-01T00:00:00Z", scope: "all" };
    const echoed = { ...evidence, setId: "set-1", command: "pnpm check" };
    expect(verdict("check_attachment_batch", { ...target, files, evidence }, report({ evidence: echoed }))).toMatchObject({ value: { evidence: echoed } });
    expect(faultOf("check_attachment_batch", { ...target, files, evidence }, report({ evidence: { ...echoed, scope: "other" } }))).toBe("mismatched_response");
    expect(faultOf("check_attachment_batch", { ...target, files, evidence }, report())).toBe("mismatched_response");
    expect(faultOf("check_attachment_batch", { ...target, files }, report({ evidence: echoed }))).toBe("mismatched_response");
  });

  it("refuses a report that does not follow from the manifest or the policy", () => {
    const cases: [Input, string][] = [
      [report({ incoming: { bytes: 7, files: 2 } }), "mismatched_response"],
      [report({ incoming: { bytes: 8, files: 1 } }), "mismatched_response"],
      [report({ replayedFiles: ["a.txt"], incoming: { bytes: 5, files: 1 } }), "mismatched_response"],
      [report({ replayedFiles: ["c.txt"] }), "mismatched_response"],
      [report({ accepted: false }), "malformed_response"],
      [report({ accepted: false, violations: [{ constraint: "projectFiles", unit: "records", used: 2, limit: 5, incoming: 2, remaining: 3 }] }), "mismatched_response"],
      [report({ policy: policy({ projectId: "beta" }) }), "mismatched_response"],
      [report({ reservesCapacity: true }), "malformed_response"],
      [report({ extra: 1 }), "malformed_response"],
    ];
    for (const [answer, fault] of cases) expect(faultOf("check_attachment_batch", { ...target, files }, answer), JSON.stringify(answer)).toBe(fault);
    // A replayed entry must be a keyed one, and a fully replayed set has no violation.
    const keyed = [entry("a.txt", 30, { mediaType: "text/plain", idempotencyKey: "upload-a" })];
    expect(faultOf("check_attachment_batch", { ...target, files: keyed }, report({ incoming: { bytes: 0, files: 0 }, replayedFiles: ["a.txt"] }))).toBeNull();
    expect(faultOf("check_attachment_batch", { ...target, files: keyed }, report({
      accepted: false, incoming: { bytes: 0, files: 0 }, replayedFiles: ["a.txt"],
      violations: [{ constraint: "fileBytes", unit: "bytes", used: 0, limit: 10, incoming: 30, remaining: 10, filename: "a.txt" }],
    }))).toBe("mismatched_response");
  });
});

describe("knowledge attachment answers: downloads", () => {
  const input = { projectId: "alpha", attachmentId: "a1" };
  const answer = (patch: Input = {}, attachment: Input = {}) => ({ attachment: row(attachment), dataBase64: HELLO, disposition: "attachment", ...patch });

  it("delivers the requested attachment whose bytes have its size and digest, an empty imported file included", () => {
    expect(verdict("attachment", input, answer())).toEqual({ value: answer() });
    expect(verdict("attachment", input, answer({ dataBase64: "" }, { size: 0, sha256: EMPTY_SHA }))).toEqual({ value: answer({ dataBase64: "" }, { size: 0, sha256: EMPTY_SHA }) });
  });

  it("refuses another attachment or project, and content that does not match its metadata", () => {
    const cases: [unknown, string][] = [
      [answer({}, { id: "a2" }), "mismatched_response"],
      [answer({}, { projectId: "beta" }), "mismatched_response"],
      [answer({}, { sha256: OTHER_SHA }), "malformed_response"],
      [answer({}, { size: 4 }), "malformed_response"],
      [answer({ dataBase64: "aGVsbG9=" }), "malformed_response"],
      [answer({ dataBase64: "aGVsbG8" }), "malformed_response"],
      [answer({ dataBase64: "" }), "malformed_response"],
      [answer({ dataBase64: "" }, { size: 0 }), "malformed_response"],
      [answer({ dataBase64: "YQ==" }, { size: 0, sha256: EMPTY_SHA }), "malformed_response"],
      [answer({ disposition: "inline" }), "malformed_response"],
      [answer({ extra: 1 }), "malformed_response"],
      [{ attachment: row(), dataBase64: HELLO }, "malformed_response"],
    ];
    for (const [value, fault] of cases) expect(faultOf("attachment", input, value), JSON.stringify(value)).toBe(fault);
  });

  /** The confirmed copy of a download answer. */
  const copyOf = (raw: unknown) => {
    const result = verdict("attachment", input, raw);
    if (!("value" in result)) throw new Error(result.fault);
    return result.value as { attachment: Input; dataBase64: string };
  };

  it("keeps the checked bytes of a confirmed download for one taker of that exact copy", () => {
    const raw = answer();
    const copy = copyOf(raw);
    expect(takeCheckedAttachmentBytes(raw)).toBeNull();
    expect(new TextDecoder().decode(takeCheckedAttachmentBytes(copy)!)).toBe("hello");
    expect(takeCheckedAttachmentBytes(copy)).toBeNull();
    expect(takeCheckedAttachmentBytes({ ...copyOf(raw) })).toBeNull();
    expect(takeCheckedAttachmentBytes(copyOf(answer({ dataBase64: "" }, { size: 0, sha256: EMPTY_SHA })))?.byteLength).toBe(0);
    for (const value of [null, undefined, "x", 1]) expect(takeCheckedAttachmentBytes(value)).toBeNull();
  });

  it("gives no checked bytes for a copy whose content or metadata changed, and none for other answers", () => {
    const changes: ((copy: { attachment: Input; dataBase64: string }) => void)[] = [
      copy => { copy.dataBase64 = "aGVsbE8="; },
      copy => { copy.dataBase64 = ""; },
      copy => { copy.attachment = { ...copy.attachment }; },
      copy => { copy.attachment.id = "a2"; },
      copy => { copy.attachment.projectId = "beta"; },
      copy => { copy.attachment.recordKind = "memory"; },
      copy => { copy.attachment.recordId = "t2"; },
      copy => { copy.attachment.size = 6; },
      copy => { copy.attachment.sha256 = OTHER_SHA; },
    ];
    for (const change of changes) {
      const copy = copyOf(answer());
      change(copy);
      expect(takeCheckedAttachmentBytes(copy), change.toString()).toBeNull();
    }
    // The equal text in another string still holds the checked content.
    const rebuilt = copyOf(answer());
    rebuilt.dataBase64 = ["aGVs", "bG8="].join("");
    expect(new TextDecoder().decode(takeCheckedAttachmentBytes(rebuilt)!)).toBe("hello");
    // A listing copy, or a refused download, leaves nothing to take.
    const listingCopy = verdict("attachments", target, { items: [row()], nextOffset: null });
    expect(takeCheckedAttachmentBytes((listingCopy as { value: object }).value)).toBeNull();
    const refused = answer({}, { sha256: OTHER_SHA });
    expect(faultOf("attachment", input, refused)).toBe("malformed_response");
    expect(takeCheckedAttachmentBytes(refused)).toBeNull();
  });
});

describe("knowledge attachment answers: uploads", () => {
  const input = { ...target, filename: "hello.txt", mediaType: "text/plain", dataBase64: HELLO };
  const stored = (patch: Input = {}) => ({ value: row(patch) });

  it("confirms an upload holding the filename, media type, size and digest sent", () => {
    expect(verdict("create_attachment", input, stored())).toEqual({ value: stored() });
    expect(verdict("create_attachment", { ...input, sha256: HELLO_SHA }, stored())).toEqual({ value: stored() });
  });

  it("refuses an answer about another record or other content", () => {
    const cases: [unknown, string][] = [
      [stored({ projectId: "beta" }), "mismatched_response"],
      [stored({ recordId: "t2" }), "mismatched_response"],
      [stored({ recordKind: "memory" }), "mismatched_response"],
      [stored({ filename: "other.txt" }), "mismatched_response"],
      [stored({ mediaType: "text/markdown" }), "mismatched_response"],
      [stored({ size: 6 }), "mismatched_response"],
      [stored({ sha256: OTHER_SHA }), "mismatched_response"],
      [stored({ size: 0 }), "malformed_response"],
      [stored({ relativePath: "hello.txt" }), "malformed_response"],
      [stored({ filename: "a/b" }), "malformed_response"],
      [{ value: row(), replayed: true }, "malformed_response"],
      [row(), "malformed_response"],
      [{ value: null }, "malformed_response"],
    ];
    for (const [value, fault] of cases) expect(faultOf("create_attachment", input, value), JSON.stringify(value)).toBe(fault);
    // A declared digest that the stored record does not carry is not a confirmation either.
    expect(faultOf("create_attachment", { ...input, sha256: OTHER_SHA }, stored())).toBe("mismatched_response");
  });

  it("never confirms a request outside the five operations", () => {
    expect(knowledgeAttachmentAnswer({ operation: "tasks", input: {} } as never, { items: [], nextOffset: null })).toEqual({ fault: "malformed_response" });
    expect(knowledgeAttachmentAnswer(null as never, {})).toEqual({ fault: "malformed_response" });
  });
});
