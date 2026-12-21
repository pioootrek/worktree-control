import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { KnowledgeAttachmentName } from "@/shared/contracts/knowledge-attachment-operations";
import { OperationError } from "./errors";
import {
  attachmentPublicKeys, KNOWLEDGE_ATTACHMENT_PROJECTION_NAMES, KNOWLEDGE_ATTACHMENT_RELATIVE_PATH_LENGTH, projectAttachmentResult,
} from "./knowledge-attachment-projection";
import { knowledgeRecordRef, type KnowledgeRecordRefKind } from "./knowledge-record";
import type { ResolvedResource, ResolvedResources } from "./requirements";

const P = "project-a";
const OTHER = "project-b";
const T0 = "2026-12-01T10:00:00.000Z";

function slots(project: string, record?: ResolvedResource): ResolvedResources {
  const value = Object.create(null) as Record<string, ResolvedResource>;
  value.project = Object.freeze({ ref: Object.freeze({ kind: "project" as const, id: project }), projectId: project as ResolvedResource["projectId"], version: 1, relation: null });
  if (record) value.record = record;
  return Object.freeze(value);
}
function recordSlot(kind: KnowledgeRecordRefKind, id: string, project = P): ResolvedResource {
  return Object.freeze({ ref: knowledgeRecordRef(project, kind, id), projectId: project as ResolvedResource["projectId"], version: 1, relation: null });
}
const projectOnly = () => slots(P);
const on = (kind: KnowledgeRecordRefKind, id: string) => slots(P, recordSlot(kind, id));

function failure(run: () => unknown): unknown {
  let error: unknown;
  try { run(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(OperationError);
  return error;
}
function refused(run: () => unknown): void {
  const error = failure(run);
  expect(error).toMatchObject({ category: "internal", reason: "invalid_projection" });
  // Nothing about the value reaches the error.
  expect((error as Error).message).toBe("internal: invalid_projection");
}
function tooLarge(run: () => unknown): void {
  expect(failure(run)).toMatchObject({ category: "payload_too_large", reason: "result_too_large" });
}

const clone = <T>(value: T): T => structuredClone(value);
/** A fixture changed field by field to build each malformed case. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// Fixtures ---------------------------------------------------------------------

const HELLO = Buffer.from("hello");
const EMPTY = Buffer.alloc(0);
const taskAttachment = {
  id: "att-1", projectId: P, recordKind: "task", recordId: "k-1", filename: "report.json", mediaType: "application/json",
  size: HELLO.byteLength, sha256: sha(HELLO), createdBy: "acct-1", createdAt: T0,
};
/** An imported Hub note's attachment: an empty file with its proven path. */
const importedEmpty = {
  id: "0123456789abcdef0123456789abcdef", projectId: P, recordKind: "memory", recordId: "m-1", filename: "proof.txt",
  relativePath: "assets/screens/proof.txt", mediaType: "application/octet-stream", size: 0, sha256: sha(EMPTY), createdBy: "hub-import", createdAt: T0,
};
const { relativePath: _importedPath, ...importedRow } = importedEmpty;
void _importedPath;
/** An imported attachment without a proven path. */
const importedPlain = { ...importedRow, id: "att-3", filename: "note.md", size: 5, sha256: sha(HELLO) };

const LIMITS = { fileBytes: 10, projectBytes: 100, projectFiles: 5 };
const policyWithin = {
  projectId: P, limits: LIMITS, used: { bytes: 95, files: 4 }, largestFileBytes: 10, remaining: { bytes: 5, files: 1 },
  exceeded: [], accounting: "logical_attachment_records", physicalDiskUsage: null,
};
const policyAbove = {
  projectId: P, limits: LIMITS, used: { bytes: 120, files: 6 }, largestFileBytes: 12, remaining: { bytes: 0, files: 0 },
  exceeded: [
    { constraint: "projectBytes", unit: "bytes", used: 120, limit: 100, incoming: 0, remaining: 0 },
    { constraint: "projectFiles", unit: "records", used: 6, limit: 5, incoming: 0, remaining: 0 },
    { constraint: "fileBytes", unit: "bytes", used: 12, limit: 10, incoming: 0, remaining: 0 },
  ],
  accounting: "logical_attachment_records", physicalDiskUsage: null,
};
const emptyPolicy = { ...policyWithin, used: { bytes: 0, files: 0 }, largestFileBytes: 0, remaining: { bytes: 100, files: 5 } };

const evidence = {
  setId: "qa-2026-12-01", taskId: "k-1", commit: "a".repeat(40), command: "pnpm test:fast", result: "passed",
  executedAt: "2026-12-01T10:00:00+01:00", scope: "Fast tier only; no browser QA.",
};
const acceptedBatch = {
  policy: policyWithin, accepted: true, incoming: { bytes: 5, files: 1 }, violations: [], replayedFiles: ["earlier.png"],
  reservesCapacity: false, atomicUpload: false, evidence,
};
const rejectedBatch = {
  policy: policyWithin, accepted: false, incoming: { bytes: 30, files: 2 },
  violations: [
    { constraint: "fileBytes", unit: "bytes", used: 0, limit: 10, incoming: 25, remaining: 10, filename: "big.png" },
    { constraint: "projectBytes", unit: "bytes", used: 95, limit: 100, incoming: 30, remaining: 5 },
    { constraint: "projectFiles", unit: "records", used: 4, limit: 5, incoming: 2, remaining: 1 },
  ],
  replayedFiles: [], reservesCapacity: false, atomicUpload: false,
};
/** A set that is entirely a confirmed retry: accepted above the policy, overages visible. */
const replayedBatch = {
  policy: policyAbove, accepted: true, incoming: { bytes: 0, files: 0 }, violations: [], replayedFiles: ["a.png", "b.png"],
  reservesCapacity: false, atomicUpload: false,
};

const download = (attachment: object, data: Buffer) => ({ attachment, dataBase64: data.toString("base64"), disposition: "attachment" });
const uploaded = { value: { ...taskAttachment, id: "att-new" } };

// Names and keys ---------------------------------------------------------------

describe("attachment projection names and keys", () => {
  it("projects exactly the five attachment operations with their top-level keys", () => {
    expect(KNOWLEDGE_ATTACHMENT_PROJECTION_NAMES).toEqual(["attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"]);
    expect(attachmentPublicKeys("attachments")).toEqual(["items", "nextOffset"]);
    expect(attachmentPublicKeys("attachment_policy")).toEqual(["projectId", "limits", "used", "largestFileBytes", "remaining", "exceeded", "accounting", "physicalDiskUsage"]);
    expect(attachmentPublicKeys("check_attachment_batch")).toEqual(["policy", "accepted", "incoming", "violations", "replayedFiles", "reservesCapacity", "atomicUpload", "evidence"]);
    expect(attachmentPublicKeys("attachment")).toEqual(["attachment", "dataBase64", "disposition"]);
    expect(attachmentPublicKeys("create_attachment")).toEqual(["value"]);
    expect(Object.isFrozen(attachmentPublicKeys("attachments"))).toBe(true);
  });

  it("refuses every other name", () => {
    for (const name of ["memories", "threads", "constructor", "__proto__", "", "toString"]) {
      refused(() => attachmentPublicKeys(name as KnowledgeAttachmentName));
      refused(() => projectAttachmentResult(name as KnowledgeAttachmentName, { items: [], nextOffset: null }, projectOnly()));
    }
  });
});

// List -------------------------------------------------------------------------

describe("attachments page", () => {
  it("releases a fresh, unchanged copy of one record's page, imported paths and empty files included", () => {
    const value = { items: [clone(importedEmpty), clone(importedPlain)], nextOffset: 25 };
    const released = projectAttachmentResult("attachments", value, projectOnly());
    expect(released).toEqual(value);
    expect(released).not.toBe(value);
    expect((released as typeof value).items[0]).not.toBe(value.items[0]);
    expect(Object.keys((released as typeof value).items[0]!)).toEqual(Object.keys(importedEmpty));
    expect(projectAttachmentResult("attachments", { items: [], nextOffset: null }, projectOnly())).toEqual({ items: [], nextOffset: null });
  });

  it("keeps stored metadata a logical transfer may import", () => {
    // A transfer imports any 1–255 unit filename and media type; reads never rewrite them.
    const transferred = { ...taskAttachment, filename: "a/b\u0001.txt", mediaType: "x".repeat(255), createdAt: "2026-12-01T11:00:00+01:00" };
    expect(projectAttachmentResult("attachments", { items: [transferred], nextOffset: null }, projectOnly())).toEqual({ items: [transferred], nextOffset: null });
    const longest = { ...taskAttachment, filename: "f".repeat(255) };
    expect(() => projectAttachmentResult("attachments", { items: [longest], nextOffset: null }, projectOnly())).not.toThrow();
  });

  it("accepts the longest relative path the store can derive", () => {
    const filename = "proof.txt";
    const prefix = "d/".repeat((KNOWLEDGE_ATTACHMENT_RELATIVE_PATH_LENGTH - filename.length) / 2 | 0);
    const path = `${prefix}${filename}`.padStart(KNOWLEDGE_ATTACHMENT_RELATIVE_PATH_LENGTH, "e");
    expect(path.length).toBe(KNOWLEDGE_ATTACHMENT_RELATIVE_PATH_LENGTH);
    expect(() => projectAttachmentResult("attachments", { items: [{ ...importedEmpty, relativePath: path }], nextOffset: null }, projectOnly())).not.toThrow();
    refused(() => projectAttachmentResult("attachments", { items: [{ ...importedEmpty, relativePath: `e${path}` }], nextOffset: null }, projectOnly()));
  });

  it("refuses any relative path the store would not derive", () => {
    const page = (relativePath: unknown, row: object = importedEmpty) => ({ items: [{ ...row, relativePath }], nextOffset: null });
    for (const path of [
      "/abs/proof.txt", "assets//proof.txt", "./proof.txt", "assets/../proof.txt", "../proof.txt", "assets/./proof.txt",
      "assets\\proof.txt", "as\u0000sets/proof.txt", "as\u001fsets/proof.txt", "assets/other.txt", "proof.txt/", "", "assets/proof.txt\n",
      "\uD800/proof.txt", 7, null,
    ]) refused(() => projectAttachmentResult("attachments", page(path), projectOnly()));
    // Only an imported memory attachment carries one.
    refused(() => projectAttachmentResult("attachments", page("report.json", taskAttachment), projectOnly()));
  });

  it("refuses rows of another project or record, duplicates and malformed fields", () => {
    const base = { items: [clone(importedEmpty), clone(importedPlain)], nextOffset: null };
    const cases: Array<(value: typeof base) => void> = [
      value => { value.items[1]!.projectId = OTHER; },
      value => { value.items[1]!.recordId = "m-2"; },
      value => { value.items[1]!.recordKind = "task"; },
      value => { value.items[1]!.id = value.items[0]!.id; },
      value => { (value.items[0] as Record<string, unknown>).path = "/var/lib/objects/aa/aa"; },
      value => { (value.items[0] as Record<string, unknown>).data = ""; },
      value => { delete (value.items[0] as Record<string, unknown>).sha256; },
      value => { value.items[0]!.sha256 = value.items[0]!.sha256.toUpperCase(); },
      value => { value.items[0]!.size = -1; },
      value => { value.items[0]!.size = 1.5; },
      value => { value.items[0]!.size = Number.MAX_SAFE_INTEGER + 1; },
      value => { value.items[0]!.filename = ""; },
      value => { value.items[0]!.filename = "f".repeat(256); },
      value => { value.items[0]!.mediaType = ""; },
      value => { value.items[0]!.recordKind = "relation"; },
      value => { value.items[0]!.createdBy = ""; },
      value => { value.items[0]!.createdAt = ""; },
      value => { value.items[0]!.id = "x".repeat(161); },
      value => { (value as Record<string, unknown>).total = 2; },
      value => { (value as Record<string, unknown>).nextOffset = -1; },
      value => { value.items = []; (value as Record<string, unknown>).nextOffset = 25; },
      value => { value.items = Array.from({ length: 101 }, (_, index) => ({ ...importedPlain, id: `att-${index}` })); },
    ];
    for (const change of cases) {
      const value = clone(base);
      change(value);
      refused(() => projectAttachmentResult("attachments", value, projectOnly()));
    }
  });

  it("accepts a full page of one hundred rows", () => {
    const items = Array.from({ length: 100 }, (_, index) => ({ ...importedPlain, id: `att-${index}` }));
    expect(() => projectAttachmentResult("attachments", { items, nextOffset: 100 }, projectOnly())).not.toThrow();
  });
});

// Policy -----------------------------------------------------------------------

describe("attachment policy", () => {
  it("releases a policy within its limits, an empty one and one above them", () => {
    for (const value of [policyWithin, emptyPolicy, policyAbove]) expect(projectAttachmentResult("attachment_policy", clone(value), projectOnly())).toEqual(value);
    const ceilings = { ...emptyPolicy, limits: { fileBytes: 10 * 1024 * 1024, projectBytes: 1024 * 1024 * 1024, projectFiles: 10_000 }, remaining: { bytes: 1024 * 1024 * 1024, files: 10_000 } };
    expect(projectAttachmentResult("attachment_policy", clone(ceilings), projectOnly())).toEqual(ceilings);
  });

  it("refuses remaining, exceeded or usage that the limits do not give", () => {
    const cases: Array<(value: Loose) => void> = [
      value => { value.remaining.bytes = 6; },
      value => { value.remaining.files = 0; },
      value => { value.exceeded = [{ constraint: "projectBytes", unit: "bytes", used: 95, limit: 100, incoming: 0, remaining: 5 }]; },
      value => { value.largestFileBytes = 11; value.exceeded = []; },
      value => { value.largestFileBytes = 96; },
      value => { value.used = { bytes: 1, files: 0 }; value.largestFileBytes = 1; value.remaining = { bytes: 99, files: 5 }; },
      value => { value.projectId = OTHER; },
      value => { value.accounting = "physical"; },
      value => { value.physicalDiskUsage = 0; },
      value => { value.limits.fileBytes = 101; },
      value => { value.limits.fileBytes = 10 * 1024 * 1024 + 1; value.limits.projectBytes = 1024 * 1024 * 1024; },
      value => { value.limits.projectFiles = 10_001; },
      value => { value.limits.projectFiles = 0; },
      value => { value.limits.extra = 1; },
      value => { value.objectDirectory = "/var/lib/worktree-control/knowledge"; },
    ];
    for (const change of cases) {
      const value = clone(policyWithin) as Loose;
      change(value);
      refused(() => projectAttachmentResult("attachment_policy", value, projectOnly()));
    }
    const above = (change: (value: Loose) => void) => { const value = clone(policyAbove) as Loose; change(value); return value; };
    refused(() => projectAttachmentResult("attachment_policy", above(value => { value.exceeded.reverse(); }), projectOnly()));
    refused(() => projectAttachmentResult("attachment_policy", above(value => { value.exceeded.pop(); }), projectOnly()));
    refused(() => projectAttachmentResult("attachment_policy", above(value => { value.exceeded[2].filename = "big.png"; }), projectOnly()));
    refused(() => projectAttachmentResult("attachment_policy", above(value => { value.exceeded[0].remaining = 1; }), projectOnly()));
  });

  it("takes the project slot only", () => {
    refused(() => projectAttachmentResult("attachment_policy", clone(policyWithin), on("task", "k-1")));
    refused(() => projectAttachmentResult("attachment_policy", clone(policyWithin), slots(OTHER)));
  });
});

// Preflight --------------------------------------------------------------------

describe("attachment batch check", () => {
  it("releases accepted, rejected and fully replayed sets for the resolved target", () => {
    expect(projectAttachmentResult("check_attachment_batch", clone(acceptedBatch), on("task", "k-1"))).toEqual(acceptedBatch);
    for (const kind of ["thread", "reply", "task", "memory"] as const) {
      expect(projectAttachmentResult("check_attachment_batch", clone(rejectedBatch), on(kind, "r-1"))).toEqual(rejectedBatch);
      expect(projectAttachmentResult("check_attachment_batch", clone(replayedBatch), on(kind, "r-1"))).toEqual(replayedBatch);
    }
    // The input keeps a task ID exactly, surrounding spaces included.
    const spaced = { ...clone(acceptedBatch), evidence: { ...evidence, taskId: " k-1 " } };
    expect(projectAttachmentResult("check_attachment_batch", spaced, on("task", " k-1 "))).toEqual(spaced);
  });

  it("refuses inconsistent admission facts", () => {
    const cases: Array<[object, (value: Loose) => void]> = [
      [acceptedBatch, value => { value.accepted = false; }],
      [rejectedBatch, value => { value.accepted = true; }],
      [rejectedBatch, value => { value.violations.pop(); }],
      [rejectedBatch, value => { value.violations.reverse(); }],
      [rejectedBatch, value => { value.violations[1].incoming = 29; }],
      [rejectedBatch, value => { value.violations[0].limit = 11; }],
      [rejectedBatch, value => { value.violations[0].used = 1; }],
      [rejectedBatch, value => { value.violations[0].remaining = 0; }],
      [rejectedBatch, value => { value.violations[0].incoming = 10; }],
      [rejectedBatch, value => { value.violations[0].incoming = 31; }],
      [rejectedBatch, value => { value.violations[0].unit = "records"; }],
      [rejectedBatch, value => { delete value.violations[0].filename; }],
      [rejectedBatch, value => { value.violations[0].filename = "dir/big.png"; }],
      [rejectedBatch, value => { value.violations[1].filename = "big.png"; }],
      [rejectedBatch, value => { value.violations.unshift({ ...value.violations[0], filename: "big.png" }); }],
      [rejectedBatch, value => { value.replayedFiles = ["big.png"]; }],
      [rejectedBatch, value => { value.incoming.files = 1; value.violations[2].incoming = 1; }],
      [replayedBatch, value => { value.violations = [{ constraint: "projectFiles", unit: "records", used: 6, limit: 5, incoming: 0, remaining: 0 }]; value.accepted = false; }],
      [replayedBatch, value => { value.replayedFiles = ["a.png", "a.png"]; }],
      [replayedBatch, value => { value.replayedFiles = []; }],
      [replayedBatch, value => { value.replayedFiles = ["../a.png"]; }],
      [replayedBatch, value => { value.incoming.bytes = 1; }],
      [acceptedBatch, value => { value.incoming = { bytes: 0, files: 1 }; }],
      [acceptedBatch, value => { value.reservesCapacity = true; }],
      [acceptedBatch, value => { value.atomicUpload = true; }],
      [acceptedBatch, value => { value.policy.projectId = OTHER; }],
      [acceptedBatch, value => { value.policy.remaining.bytes = 4; }],
      [acceptedBatch, value => { value.replayed = true; }],
      [acceptedBatch, value => { value.evidence.taskId = "k-2"; }],
      [acceptedBatch, value => { value.evidence.command = " pnpm test:fast"; }],
      [acceptedBatch, value => { value.evidence.scope = ""; }],
      [acceptedBatch, value => { value.evidence.commit = "A".repeat(40); }],
      [acceptedBatch, value => { value.evidence.executedAt = "2026-12-01 10:00"; }],
      [acceptedBatch, value => { value.evidence.result = "skipped"; }],
      [acceptedBatch, value => { value.evidence.extra = "x"; }],
    ];
    for (const [base, change] of cases) {
      const value = clone(base) as Loose;
      change(value);
      refused(() => projectAttachmentResult("check_attachment_batch", value, on("task", "k-1")));
    }
  });

  it("requires the resolved target, a task for evidence", () => {
    refused(() => projectAttachmentResult("check_attachment_batch", clone(acceptedBatch), on("memory", "k-1")));
    refused(() => projectAttachmentResult("check_attachment_batch", clone(rejectedBatch), projectOnly()));
    refused(() => projectAttachmentResult("check_attachment_batch", clone(rejectedBatch), on("attachment", "att-1")));
    refused(() => projectAttachmentResult("check_attachment_batch", clone(rejectedBatch), on("relation", "l-1")));
    refused(() => projectAttachmentResult("check_attachment_batch", clone(rejectedBatch), slots(P, recordSlot("task", "k-1", OTHER))));
  });

  it("releases ten thousand file violations within the node and response bounds, not one entry more", () => {
    const bounds = { fileBytes: 1, projectBytes: 1024 * 1024 * 1024, projectFiles: 10_000 };
    const policy = { ...emptyPolicy, limits: bounds, remaining: { bytes: bounds.projectBytes, files: bounds.projectFiles } };
    const violations = Array.from({ length: 10_000 }, (_, index) => ({ constraint: "fileBytes", unit: "bytes", used: 0, limit: 1, incoming: 2, remaining: 1, filename: `f-${index}.bin` }));
    const value = { policy, accepted: false, incoming: { bytes: 20_000, files: 10_000 }, violations, replayedFiles: [], reservesCapacity: false, atomicUpload: false };
    expect(projectAttachmentResult("check_attachment_batch", value, on("task", "k-1"))).toEqual(value);
    refused(() => projectAttachmentResult("check_attachment_batch", { ...value, replayedFiles: ["extra.bin"] }, on("task", "k-1")));
    // The same report over the batch response bound: 255-unit names of three UTF-8 bytes per unit.
    const wide = violations.map((item, index) => ({ ...item, filename: String(index).padStart(4, "0") + "\u20ac".repeat(251) }));
    tooLarge(() => projectAttachmentResult("check_attachment_batch", { ...value, violations: wide }, on("task", "k-1")));
  });
});

// Download ---------------------------------------------------------------------

describe("attachment download", () => {
  it("releases content that matches its size and digest, empty imported files included", () => {
    const value = download(clone(taskAttachment), HELLO);
    expect(projectAttachmentResult("attachment", value, on("attachment", "att-1"))).toEqual(value);
    const empty = download(clone(importedEmpty), EMPTY);
    expect(empty.dataBase64).toBe("");
    expect(projectAttachmentResult("attachment", empty, on("attachment", importedEmpty.id))).toEqual(empty);
    for (const data of [Buffer.from("a"), Buffer.from("ab"), Buffer.from("abc"), Buffer.from([0, 255, 128, 7])]) {
      const row = { ...taskAttachment, size: data.byteLength, sha256: sha(data) };
      expect(() => projectAttachmentResult("attachment", download(row, data), on("attachment", "att-1"))).not.toThrow();
    }
  });

  it("refuses content that is not exactly the canonical base64 of the recorded bytes", () => {
    const of = (dataBase64: unknown, row: object = taskAttachment) => ({ attachment: clone(row), dataBase64, disposition: "attachment" });
    for (const encoded of [
      "aGVsbG8", "aGVsbG9=", "aGVsbG8=\n", " aGVsbG8=", "aGVs bG8=", "aGVsbG8==", "aGVsbA==", "aGVsbG8h", "aGV-bG8=", "aGV_bG8=",
      "data:text/plain;base64,aGVsbG8=", "", "=aGVsbG8", "aGVsbG8=aGVsbG8=", 5, null,
    ]) refused(() => projectAttachmentResult("attachment", of(encoded), on("attachment", "att-1")));
    refused(() => projectAttachmentResult("attachment", of("aGVsbG8=", { ...taskAttachment, sha256: sha(Buffer.from("world")) }), on("attachment", "att-1")));
    refused(() => projectAttachmentResult("attachment", of("aGVsbG8=", { ...taskAttachment, size: 6 }), on("attachment", "att-1")));
    // An empty file is the empty text only.
    refused(() => projectAttachmentResult("attachment", of("AA==", importedEmpty), on("attachment", importedEmpty.id)));
    refused(() => projectAttachmentResult("attachment", of("", { ...importedEmpty, sha256: sha(HELLO) }), on("attachment", importedEmpty.id)));
  });

  it("refuses another attachment, another disposition and extra fields", () => {
    const value = () => download(clone(taskAttachment), HELLO) as Loose;
    refused(() => projectAttachmentResult("attachment", value(), on("attachment", "att-2")));
    refused(() => projectAttachmentResult("attachment", value(), on("task", "k-1")));
    refused(() => projectAttachmentResult("attachment", value(), projectOnly()));
    refused(() => projectAttachmentResult("attachment", { ...value(), attachment: { ...taskAttachment, projectId: OTHER } }, on("attachment", "att-1")));
    refused(() => projectAttachmentResult("attachment", { ...value(), disposition: "inline" }, on("attachment", "att-1")));
    refused(() => projectAttachmentResult("attachment", { ...value(), path: "/objects/aa/aa" }, on("attachment", "att-1")));
    refused(() => projectAttachmentResult("attachment", { ...value(), data: [104] }, on("attachment", "att-1")));
    const { disposition: _disposition, ...missing } = value();
    void _disposition;
    refused(() => projectAttachmentResult("attachment", missing, on("attachment", "att-1")));
  });

  it("releases a 10 MiB file and refuses a result over the download bound", () => {
    const largest = Buffer.alloc(10 * 1024 * 1024, 0x61);
    const row = { ...taskAttachment, size: largest.byteLength, sha256: sha(largest) };
    expect(() => projectAttachmentResult("attachment", download(row, largest), on("attachment", "att-1"))).not.toThrow();
    // 14,100,000 base64 characters alone reach the bound.
    const over = Buffer.alloc(10_575_000, 0x61);
    tooLarge(() => projectAttachmentResult("attachment", download({ ...taskAttachment, size: over.byteLength, sha256: sha(over) }, over), on("attachment", "att-1")));
  });
});

// Upload -----------------------------------------------------------------------

describe("attachment upload", () => {
  it("releases the stored attachment of the resolved target", () => {
    for (const kind of ["thread", "reply", "task", "memory"] as const) {
      const value = { value: { ...taskAttachment, recordKind: kind, recordId: "r-1" } };
      expect(projectAttachmentResult("create_attachment", clone(value), on(kind, "r-1"))).toEqual(value);
    }
  });

  it("refuses a written row the upload could not have stored", () => {
    const cases: Array<(value: Loose) => void> = [
      value => { value.value.relativePath = "report.json"; },
      value => { value.value.size = 0; value.value.sha256 = sha(EMPTY); },
      value => { value.value.filename = "dir/report.json"; },
      value => { value.value.filename = ".."; },
      value => { value.value.filename = "report\u007f.json"; },
      value => { value.value.recordKind = "memory"; },
      value => { value.value.recordId = "k-2"; },
      value => { value.value.projectId = OTHER; },
      value => { value.replayed = false; },
      value => { value.value.dataBase64 = "aGVsbG8="; },
      value => { value.value = { ...value.value, objectPath: "/objects/aa" }; },
    ];
    for (const change of cases) {
      const value = clone(uploaded) as Loose;
      change(value);
      refused(() => projectAttachmentResult("create_attachment", value, on("task", "k-1")));
    }
    refused(() => projectAttachmentResult("create_attachment", clone(uploaded), on("attachment", "att-new")));
    refused(() => projectAttachmentResult("create_attachment", clone(uploaded), projectOnly()));
    refused(() => projectAttachmentResult("create_attachment", clone(uploaded).value, on("task", "k-1")));
  });
});

// Hostile values and resources -------------------------------------------------

describe("hostile values and resources", () => {
  it("refuses accessors, proxies, toJSON, class instances, cycles and non-JSON data", () => {
    const resources = on("attachment", "att-1");
    const getter = { ...download(clone(taskAttachment), HELLO) };
    Object.defineProperty(getter, "dataBase64", { get: () => "aGVsbG8=", enumerable: true });
    const cyclic = download(clone(taskAttachment), HELLO) as Record<string, unknown>;
    (cyclic.attachment as Record<string, unknown>).self = cyclic;
    class Row { constructor(readonly attachment: object, readonly dataBase64: string, readonly disposition: string) {} }
    for (const value of [
      getter,
      new Proxy(download(clone(taskAttachment), HELLO), {}),
      { ...download(clone(taskAttachment), HELLO), toJSON: () => ({}) },
      new Row(clone(taskAttachment), "aGVsbG8=", "attachment"),
      cyclic,
      { ...download(clone(taskAttachment), HELLO), attachment: { ...taskAttachment, size: Number.NaN } },
      { ...download(clone(taskAttachment), HELLO), attachment: { ...taskAttachment, size: 5n } },
      { ...download(clone(taskAttachment), HELLO), attachment: { ...taskAttachment, createdAt: undefined } },
      { ...download(clone(taskAttachment), HELLO), data: new Uint8Array(HELLO) },
      [download(clone(taskAttachment), HELLO)],
      null, "value", 5,
    ]) refused(() => projectAttachmentResult("attachment", value, resources));
  });

  it("refuses a value past the release node bound", () => {
    const items = Array.from({ length: 50_001 }, () => [0]);
    refused(() => projectAttachmentResult("attachments", { items, nextOffset: null }, projectOnly()));
  });

  it("refuses malformed resources", () => {
    const value = () => clone(uploaded);
    const extra = Object.assign(Object.create(null) as Record<string, unknown>, { ...on("task", "k-1"), replacement: recordSlot("task", "k-2") });
    const symbolic = Object.assign(Object.create(null) as Record<string | symbol, unknown>, { ...on("task", "k-1") });
    symbolic[Symbol("x")] = 1;
    const accessor = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(accessor, "project", { get: () => slots(P).project, enumerable: true });
    const mismatched = slots(P);
    const foreignRef = Object.freeze({ ref: Object.freeze({ kind: "project" as const, id: OTHER }), projectId: P as ResolvedResource["projectId"], version: 1, relation: null });
    const badRef = Object.freeze({ ref: Object.freeze({ kind: "knowledge_record" as const, id: '["project-a","task","k-1"] ' }), projectId: P as ResolvedResource["projectId"], version: 1, relation: null });
    for (const resources of [
      extra, symbolic, accessor, new Proxy(on("task", "k-1"), {}), slots(P, foreignRef), slots(P, badRef),
      Object.freeze({ project: foreignRef, record: recordSlot("task", "k-1") }),
      Object.assign(Object.create(null) as Record<string, unknown>, { record: recordSlot("task", "k-1") }),
      Object.freeze({ project: mismatched.project, record: Object.freeze({ ...recordSlot("task", "k-1"), projectId: OTHER }) }),
      null, "project-a",
    ]) refused(() => projectAttachmentResult("create_attachment", value(), resources as unknown as ResolvedResources));
  });
});
