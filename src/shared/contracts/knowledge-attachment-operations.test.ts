import { describe, expect, it } from "vitest";
import { knowledgeSchemas } from "./knowledge";
import {
  KNOWLEDGE_ATTACHMENT_BASE64_CHARS, KNOWLEDGE_ATTACHMENT_BATCH_BYTES, KNOWLEDGE_ATTACHMENT_BATCH_NODES, KNOWLEDGE_ATTACHMENT_INVALID_INPUT,
  KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, KNOWLEDGE_ATTACHMENT_MAX_DEPTH, KNOWLEDGE_ATTACHMENT_MAX_NODES, KNOWLEDGE_ATTACHMENT_REQUEST_BYTES,
  KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES, isCanonicalKnowledgeBase64, isKnowledgeAttachmentName, isKnowledgeAttachmentWrite,
  knowledgeAttachmentDecodedBytes, knowledgeAttachmentNames, knowledgeAttachmentRequestBytes, knowledgeAttachmentResponseBytes,
  knowledgeAttachmentSchemas, parseKnowledgeAttachment, type KnowledgeAttachmentName,
} from "./knowledge-attachment-operations";

const P = "k7a-project";
const SHA = "a".repeat(64);
const MiB = 1024 * 1024;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const evidence = () => ({
  setId: "set-1", taskId: "t1", commit: "b".repeat(40), command: "pnpm test:fast", result: "passed",
  executedAt: "2026-12-21T10:00:00+01:00", scope: "Fixture evidence only.",
});

/** One valid input per operation; each is also valid for the legacy schema (plus a key on the upload). */
const samples = (): Record<KnowledgeAttachmentName, Record<string, unknown>> => ({
  attachments: { projectId: P, recordKind: "task", recordId: "t1", limit: 10, offset: 0 },
  attachment_policy: { projectId: P },
  check_attachment_batch: {
    projectId: P, recordKind: "task", recordId: "t1", evidence: evidence(),
    files: [{ filename: "set-1-report.json", size: 12, sha256: SHA, mediaType: "application/json", idempotencyKey: "upload:set-1.report" },
      { filename: "set-1-shot.png", size: 1, sha256: "0".repeat(64) }],
  },
  attachment: { projectId: P, attachmentId: "a1" },
  create_attachment: { projectId: P, recordKind: "memory", recordId: "m1", filename: "notes.txt", mediaType: "text/plain", dataBase64: "aGk=", sha256: SHA },
});

/** A manifest of `count` distinct entries, built cheaply. */
const manifest = (count: number, entry: (index: number) => Record<string, unknown> = () => ({})): Record<string, unknown>[] =>
  Array.from({ length: count }, (_, index) => ({ filename: `f${String(index).padStart(5, "0")}`, size: 1, sha256: SHA, ...entry(index) }));
const batch = (files: unknown, extra: Record<string, unknown> = {}) => ({ projectId: P, recordKind: "thread", recordId: "th1", files, ...extra });

function refused(name: string, raw: unknown): boolean {
  try {
    parseKnowledgeAttachment(name as KnowledgeAttachmentName, raw);
    return false;
  } catch (error) {
    // Every refusal is the same plain Error: no validator detail, no input.
    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect((error as Error).message).toBe(KNOWLEDGE_ATTACHMENT_INVALID_INPUT);
    return true;
  }
}
const accepted = (name: KnowledgeAttachmentName, raw: unknown) => !refused(name, raw);
const input = (name: KnowledgeAttachmentName, raw: unknown) => parseKnowledgeAttachment(name, raw).input as Record<string, unknown>;
/** An unhashed upload of `dataBase64`. */
const upload = (dataBase64: string, extra: Record<string, unknown> = {}) => {
  const value: Record<string, unknown> = { ...samples().create_attachment, dataBase64, ...extra };
  delete value.sha256;
  return value;
};

describe("allowlist", () => {
  it("is exactly rows 7.33-7.37 in the matrix's order", () => {
    const legacy = Object.keys(knowledgeSchemas);
    const rows = legacy.slice(legacy.indexOf("attachments"), legacy.indexOf("create_attachment") + 1);
    expect(rows).toEqual(["attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"]);
    expect([...knowledgeAttachmentNames]).toEqual(rows);
    expect(Object.keys(knowledgeAttachmentSchemas)).toEqual(rows);
    expect(Object.isFrozen(knowledgeAttachmentNames)).toBe(true);
    expect(Object.isFrozen(knowledgeAttachmentSchemas)).toBe(true);
  });

  it("classifies only the upload as a retained write", () => {
    expect(knowledgeAttachmentNames.filter(isKnowledgeAttachmentWrite)).toEqual(["create_attachment"]);
  });

  it("recognizes own names only and refuses every other name", () => {
    for (const name of knowledgeAttachmentNames) expect(isKnowledgeAttachmentName(name)).toBe(true);
    for (const name of ["create_thread", "task", "project", "archive_project", "link_runtime", "project_export",
      "__proto__", "toString", "constructor", "hasOwnProperty", "", "Attachment", 1, null, undefined]) {
      expect(isKnowledgeAttachmentName(name), String(name)).toBe(false);
      expect(refused(name as string, { projectId: P }), String(name)).toBe(true);
      expect(() => isKnowledgeAttachmentWrite(name as KnowledgeAttachmentName)).toThrow(TypeError);
      expect(() => knowledgeAttachmentRequestBytes(name as KnowledgeAttachmentName)).toThrow(TypeError);
      expect(() => knowledgeAttachmentResponseBytes(name as KnowledgeAttachmentName)).toThrow(TypeError);
    }
  });

  it("keeps request and response allowances local to each operation", () => {
    expect(KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES).toBe(14_100_000);
    expect(KNOWLEDGE_ATTACHMENT_BATCH_BYTES).toBe(4 * MiB);
    expect(Object.fromEntries(knowledgeAttachmentNames.map(name => [name, knowledgeAttachmentRequestBytes(name)]))).toEqual({
      attachments: 65_536, attachment_policy: 65_536, check_attachment_batch: 4 * MiB, attachment: 65_536, create_attachment: 14_100_000,
    });
    expect(Object.fromEntries(knowledgeAttachmentNames.map(name => [name, knowledgeAttachmentResponseBytes(name)]))).toEqual({
      attachments: 2 * MiB, attachment_policy: 256 * 1024, check_attachment_batch: 8 * MiB, attachment: 14_100_000, create_attachment: 256 * 1024,
    });
    // A released 10 MiB download fits: its base64 plus room for the metadata.
    expect(Math.ceil((10 * MiB) / 3) * 4).toBe(13_981_016);
    expect(knowledgeAttachmentResponseBytes("attachment") - 13_981_016).toBeGreaterThan(100_000);
  });

  it("reuses the legacy fields without the upload key and leaves the legacy schemas unchanged", () => {
    const all = samples();
    for (const name of knowledgeAttachmentNames) {
      const legacyKeys = Object.keys(knowledgeSchemas[name].shape).filter(key => key !== "idempotencyKey").sort();
      expect(Object.keys(knowledgeAttachmentSchemas[name].shape).sort(), name).toEqual(legacyKeys);
      const legacy = isKnowledgeAttachmentWrite(name) ? { ...all[name], idempotencyKey: "key-1" } : all[name];
      const schema: { safeParse(value: unknown): { success: boolean } } = knowledgeSchemas[name];
      expect(schema.safeParse(legacy).success, name).toBe(true);
    }
    expect(Object.keys(knowledgeAttachmentSchemas.check_attachment_batch.shape.files.element.shape).sort())
      .toEqual(Object.keys(knowledgeSchemas.check_attachment_batch.shape.files.element.shape).sort());
    expect(Object.keys(knowledgeAttachmentSchemas.check_attachment_batch.shape.evidence.unwrap().shape).sort())
      .toEqual(Object.keys(knowledgeSchemas.check_attachment_batch.shape.evidence.unwrap().shape).sort());
    // Legacy behaviour: the upload key is still required, IDs still trimmed, empty and loose base64 still pass the schema.
    const legacyUpload = { ...all.create_attachment, idempotencyKey: "k" };
    expect(knowledgeSchemas.create_attachment.safeParse(all.create_attachment).success).toBe(false);
    expect(knowledgeSchemas.create_attachment.safeParse({ ...legacyUpload, recordId: " m1 " }).data?.recordId).toBe("m1");
    expect(knowledgeSchemas.create_attachment.safeParse({ ...legacyUpload, dataBase64: "" }).success).toBe(true);
    expect(knowledgeSchemas.create_attachment.safeParse({ ...legacyUpload, dataBase64: "AB==" }).success).toBe(true);
    expect(knowledgeSchemas.create_attachment.safeParse({ ...legacyUpload, idempotencyKey: "k".repeat(200) }).success).toBe(true);
  });
});

describe("common inputs", () => {
  it("accepts every sample and returns a discriminated request", () => {
    const all = samples();
    for (const name of knowledgeAttachmentNames) {
      const request = parseKnowledgeAttachment(name, all[name]);
      expect(request.operation).toBe(name);
      expect(JSON.parse(JSON.stringify(request.input)), name).toEqual(all[name]);
    }
    const request = parseKnowledgeAttachment("create_attachment", samples().create_attachment);
    if (request.operation !== "create_attachment") throw new Error("unexpected operation");
    expect(request.input.dataBase64).toBe("aGk=");
  });

  it("refuses a top-level idempotency key and any unknown field on every operation", () => {
    const all = samples();
    for (const name of knowledgeAttachmentNames) {
      expect(refused(name, { ...all[name], idempotencyKey: "key-1" }), name).toBe(true);
      expect(refused(name, { ...all[name], actor: "installation" }), name).toBe(true);
      expect(refused(name, { ...all[name], principalId: "someone" }), name).toBe(true);
    }
  });

  it("permits an unkeyed upload and an upload without a hash", () => {
    expect(accepted("create_attachment", samples().create_attachment)).toBe(true);
    expect(input("create_attachment", upload("aGk=")).sha256).toBeUndefined();
    for (const bad of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), ""]) {
      expect(refused("create_attachment", { ...samples().create_attachment, sha256: bad }), bad).toBe(true);
    }
  });

  it("takes the project ID exactly in the contract grammar", () => {
    const all = samples();
    for (const name of knowledgeAttachmentNames) {
      for (const bad of [` ${P}`, `${P} `, "", " ", "-p", ".p", "p/x", "p q", "p\u0000", "ą", "p".repeat(161), 1, null]) {
        expect(refused(name, { ...all[name], projectId: bad }), name).toBe(true);
      }
      const missing = { ...all[name] };
      delete missing.projectId;
      expect(refused(name, missing), name).toBe(true);
    }
    expect(input("attachment_policy", { projectId: "A.b_c:d-9" }).projectId).toBe("A.b_c:d-9");
    expect(accepted("attachment_policy", { projectId: "p".repeat(160) })).toBe(true);
  });

  it("keeps record IDs exact, padding included, and refuses blank ones", () => {
    const all = samples();
    const fields: [KnowledgeAttachmentName, string][] = [["attachments", "recordId"], ["check_attachment_batch", "recordId"],
      ["attachment", "attachmentId"], ["create_attachment", "recordId"]];
    for (const [name, field] of fields) {
      const base = name === "check_attachment_batch" ? batch(manifest(1)) : all[name];
      for (const bad of ["", " ", "\t\n", "\u00a0\u2003", "x".repeat(161), 7, null]) {
        expect(refused(name, { ...base, [field]: bad }), `${name}.${field}`).toBe(true);
      }
      for (const exact of [" a1 ", "\ta1", "A-1", "x".repeat(160), "ą€😀", "00042"]) {
        expect(input(name, { ...base, [field]: exact })[field], `${name}.${field}`).toBe(exact);
      }
    }
  });

  it("takes only the four record kinds and bounded pages", () => {
    for (const kind of ["thread", "reply", "task", "memory"]) {
      expect(accepted("attachments", { ...samples().attachments, recordKind: kind })).toBe(true);
    }
    for (const bad of ["project", "relation", "Task", "", null]) {
      expect(refused("attachments", { ...samples().attachments, recordKind: bad })).toBe(true);
      expect(refused("create_attachment", { ...samples().create_attachment, recordKind: bad })).toBe(true);
    }
    for (const [field, bad] of [["limit", 0], ["limit", 101], ["limit", 1.5], ["offset", -1], ["offset", 1_000_001]] as const) {
      expect(refused("attachments", { ...samples().attachments, [field]: bad }), `${field}=${bad}`).toBe(true);
    }
    expect(accepted("attachments", { ...samples().attachments, limit: 100, offset: 1_000_000 })).toBe(true);
  });
});

describe("filenames and media types", () => {
  it("takes basenames of 1 to 255 characters without separators or controls", () => {
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a\u0000", "a\u001f", "a\u007f", "\n", "f".repeat(256), 1]) {
      expect(refused("create_attachment", { ...samples().create_attachment, filename: bad }), JSON.stringify(bad)).toBe(true);
      expect(refused("check_attachment_batch", batch(manifest(1, () => ({ filename: bad })))), JSON.stringify(bad)).toBe(true);
    }
    for (const good of ["f".repeat(255), "...", " report .json", "zdjęcie😀.png", "a:b"]) {
      expect(input("create_attachment", { ...samples().create_attachment, filename: good }).filename).toBe(good);
    }
  });

  it("refuses lone surrogates anywhere and keeps well-formed pairs", () => {
    for (const bad of ["\ud800", "a\udc00", "\udbff\ud800", "x\ud83d"]) {
      expect(refused("create_attachment", { ...samples().create_attachment, filename: bad })).toBe(true);
      expect(refused("create_attachment", { ...samples().create_attachment, mediaType: bad })).toBe(true);
      expect(refused("attachment", { ...samples().attachment, attachmentId: bad })).toBe(true);
      expect(refused("check_attachment_batch", { ...samples().check_attachment_batch, evidence: { ...evidence(), scope: bad } })).toBe(true);
      expect(refused("attachment_policy", { projectId: P, [bad]: 1 })).toBe(true);
    }
    expect(input("create_attachment", { ...samples().create_attachment, mediaType: "text/😀" }).mediaType).toBe("text/😀");
  });

  it("bounds the media type like the legacy upload", () => {
    expect(refused("create_attachment", { ...samples().create_attachment, mediaType: "" })).toBe(true);
    expect(refused("create_attachment", { ...samples().create_attachment, mediaType: "m".repeat(256) })).toBe(true);
    expect(accepted("create_attachment", { ...samples().create_attachment, mediaType: "m".repeat(255) })).toBe(true);
    const missing = { ...samples().create_attachment };
    delete missing.mediaType;
    expect(refused("create_attachment", missing)).toBe(true);
  });
});

describe("manifest", () => {
  it("takes 1 to 10000 entries", () => {
    expect(refused("check_attachment_batch", batch([]))).toBe(true);
    expect(accepted("check_attachment_batch", batch(manifest(1)))).toBe(true);
    const full = input("check_attachment_batch", batch(manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES)));
    expect((full.files as unknown[]).length).toBe(10_000);
    expect(refused("check_attachment_batch", batch(manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES + 1)))).toBe(true);
  });

  it("needs unique exact filenames", () => {
    expect(refused("check_attachment_batch", batch([...manifest(3), { filename: "f00001", size: 2, sha256: SHA }]))).toBe(true);
    // Exact comparison: case and padding make distinct names.
    expect(accepted("check_attachment_batch", batch([{ filename: "a.png", size: 1, sha256: SHA }, { filename: "A.png", size: 1, sha256: SHA },
      { filename: " a.png", size: 1, sha256: SHA }]))).toBe(true);
  });

  it("takes positive safe sizes and lowercase hashes", () => {
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 2 ** 53, "1", null]) {
      expect(refused("check_attachment_batch", batch(manifest(1, () => ({ size: bad })))), String(bad)).toBe(true);
    }
    expect(accepted("check_attachment_batch", batch(manifest(2, () => ({ size: Number.MAX_SAFE_INTEGER }))))).toBe(true);
    for (const bad of ["A".repeat(64), "a".repeat(63), "a".repeat(65), ` ${"a".repeat(63)}`]) {
      expect(refused("check_attachment_batch", batch(manifest(1, () => ({ sha256: bad })))), bad).toBe(true);
    }
    for (const field of ["filename", "size", "sha256"]) {
      const [entry] = manifest(1);
      delete (entry as Record<string, unknown>)[field];
      expect(refused("check_attachment_batch", batch([entry])), field).toBe(true);
    }
    expect(refused("check_attachment_batch", batch(manifest(1, () => ({ dataBase64: "aGk=" }))))).toBe(true);
  });

  it("takes retry keys in the runner's grammar, unique and with a media type", () => {
    const keyed = (key: unknown, mediaType: unknown = "image/png") => batch(manifest(1, () => ({ idempotencyKey: key, mediaType })));
    for (const good of ["k", "A.b_c:d-9", "k".repeat(128), "00042", "..."]) {
      expect((input("check_attachment_batch", keyed(good)).files as Record<string, unknown>[])[0].idempotencyKey, good).toBe(good);
    }
    for (const bad of ["", " ", " k", "k ", "k".repeat(129), "a b", "a/b", "ą", "k\u0000", 1, null]) {
      expect(refused("check_attachment_batch", keyed(bad)), JSON.stringify(bad)).toBe(true);
    }
    expect(refused("check_attachment_batch", batch(manifest(1, () => ({ idempotencyKey: "k" }))))).toBe(true);
    expect(accepted("check_attachment_batch", batch(manifest(1, () => ({ mediaType: "image/png" }))))).toBe(true);
    expect(refused("check_attachment_batch", batch(manifest(3, index => ({ idempotencyKey: index === 1 ? "other" : "same", mediaType: "image/png" }))))).toBe(true);
    // Unkeyed entries never collide; keys differing in case are distinct.
    expect(accepted("check_attachment_batch", batch(manifest(4, index => index < 2 ? {} : { idempotencyKey: index === 2 ? "K" : "k", mediaType: "x" })))).toBe(true);
    const unique = manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, index => ({ idempotencyKey: `upload:${index}`, mediaType: "image/png" }));
    expect(accepted("check_attachment_batch", batch(unique))).toBe(true);
    unique[9_999].idempotencyKey = "upload:0";
    expect(refused("check_attachment_batch", batch(unique))).toBe(true);
  });

  it("bounds the parsed manifest as JSON, beyond its text units", () => {
    // About 1.7 million code units, but over 5 MiB once the controls are escaped.
    const escaped = manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, () => ({ mediaType: "\u0001".repeat(70) }));
    expect(refused("check_attachment_batch", batch(escaped))).toBe(true);
    const plain = manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, () => ({ mediaType: "a".repeat(70) }));
    expect(JSON.stringify(batch(plain)).length).toBeLessThan(KNOWLEDGE_ATTACHMENT_BATCH_BYTES);
    expect(accepted("check_attachment_batch", batch(plain))).toBe(true);
    // Close below the bound: about 3.9 MiB of JSON.
    const near = manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, () => ({ mediaType: "a".repeat(255) }));
    const bytes = JSON.stringify(batch(near)).length;
    expect(bytes).toBeGreaterThan(3.5 * MiB);
    expect(bytes).toBeLessThan(KNOWLEDGE_ATTACHMENT_BATCH_BYTES);
    expect(accepted("check_attachment_batch", batch(near))).toBe(true);
  });

  it("stops copying when the text budget runs out", () => {
    let reads = 0;
    const files: unknown[] = manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES - 1, () => ({ filename: undefined, mediaType: "m".repeat(255) }))
      .map((entry, index) => ({ ...entry, filename: `${String(index).padStart(5, "0")}${"f".repeat(250)}` }));
    files.push(new Proxy({ filename: "last", size: 1, sha256: SHA }, {
      getOwnPropertyDescriptor(target, key) { reads++; return Reflect.getOwnPropertyDescriptor(target, key); },
    }));
    expect(refused("check_attachment_batch", batch(files))).toBe(true);
    expect(reads).toBe(0);
  });

  it("bounds nodes before reading a huge or sparse array", () => {
    const huge: unknown[] = [];
    huge.length = 2 ** 32 - 1;
    expect(refused("check_attachment_batch", batch(huge))).toBe(true);
    const sparse: unknown[] = manifest(2);
    sparse[3] = manifest(1)[0];
    expect(refused("check_attachment_batch", batch(sparse))).toBe(true);
    expect(KNOWLEDGE_ATTACHMENT_BATCH_NODES).toBeGreaterThanOrEqual(1 + 4 + KNOWLEDGE_ATTACHMENT_MANIFEST_FILES * 6 + 8);
    // The full keyed manifest with evidence fits the node budget.
    const full = manifest(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, index => ({ idempotencyKey: `k${index}`, mediaType: "image/png" }));
    expect(accepted("check_attachment_batch", { ...batch(full), recordKind: "task", recordId: "t1", evidence: evidence() })).toBe(true);
  });
});

describe("evidence", () => {
  it("is complete and targets its declared task exactly", () => {
    const base = samples().check_attachment_batch;
    expect(input("check_attachment_batch", base).evidence).toEqual(evidence());
    expect(refused("check_attachment_batch", { ...base, recordKind: "thread" })).toBe(true);
    expect(refused("check_attachment_batch", { ...base, recordId: "t2" })).toBe(true);
    expect(refused("check_attachment_batch", { ...base, evidence: { ...evidence(), taskId: " t1" } })).toBe(true);
    expect(refused("check_attachment_batch", { ...base, evidence: { ...evidence(), taskId: "T1" } })).toBe(true);
    const padded = input("check_attachment_batch", { ...base, recordId: " t1 ", evidence: { ...evidence(), taskId: " t1 " } });
    expect([padded.recordId, (padded.evidence as Record<string, unknown>).taskId]).toEqual([" t1 ", " t1 "]);
    expect(refused("check_attachment_batch", { ...base, evidence: { ...evidence(), taskId: " " }, recordId: " " })).toBe(true);
    const noEvidence = { ...base };
    delete noEvidence.evidence;
    expect(accepted("check_attachment_batch", { ...noEvidence, recordKind: "reply", recordId: "r1" })).toBe(true);
  });

  it("refuses missing, unknown and malformed evidence fields", () => {
    const base = samples().check_attachment_batch;
    for (const field of Object.keys(evidence())) {
      const partial: Record<string, unknown> = evidence();
      delete partial[field];
      expect(refused("check_attachment_batch", { ...base, evidence: partial }), field).toBe(true);
    }
    for (const [field, bad] of [["commit", "b".repeat(39)], ["commit", "B".repeat(40)], ["commit", "b".repeat(41)], ["result", "ok"],
      ["executedAt", "2026-12-21T10:00:00"], ["executedAt", "yesterday"], ["command", " "], ["scope", ""], ["setId", ""], ["extra", "x"]] as const) {
      expect(refused("check_attachment_batch", { ...base, evidence: { ...evidence(), [field]: bad } }), `${field}=${bad}`).toBe(true);
    }
    expect(accepted("check_attachment_batch", { ...base, evidence: { ...evidence(), commit: "c".repeat(64) } })).toBe(true);
    expect(refused("check_attachment_batch", { ...base, evidence: null })).toBe(true);
  });
});

describe("upload payload", () => {
  const atobOk = (value: string): string | null => { try { return atob(value); } catch { return null; } };
  /** Reference: canonical iff decoding and encoding again gives the same text, and there is something to decode. */
  const reference = (value: string) => {
    const decoded = value === "" ? null : atobOk(value);
    return decoded !== null && decoded.length > 0 && btoa(decoded) === value;
  };

  it("accepts canonical padded base64 only, as a decode and encode round trip does", () => {
    for (const first of ALPHABET) {
      for (const second of ALPHABET) {
        for (const value of [`${first}${second}==`, `A${first}${second}=`, `${first}${second}AA`]) {
          expect(isCanonicalKnowledgeBase64(value), value).toBe(reference(value));
        }
      }
    }
    let seed = 0x5eed;
    const next = () => (seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0);
    const mixed = `${ALPHABET}=  \n-_.\u00e9\u0100`;
    for (let count = 0; count < 5_000; count++) {
      let value = "";
      for (let length = next() % 13; length > 0; length--) value += mixed[next() % mixed.length];
      expect(isCanonicalKnowledgeBase64(value), JSON.stringify(value)).toBe(reference(value));
    }
  });

  it("refuses empty, unpadded, misplaced padding, non-zero tail bits and foreign alphabets", () => {
    for (const bad of ["", "A", "AA", "AAA", "AAAAA", "AB==", "AAB=", "A===", "====", "=AAA", "AA=A", "AAA==", "AA== ", " AA==", "AA\n==",
      "-_-_", "AA_=", "data:text/plain;base64,aGk=", "aGk=\u0000", "aGk=aGk=", "\u0100AAA"]) {
      expect(isCanonicalKnowledgeBase64(bad), JSON.stringify(bad)).toBe(false);
      expect(refused("create_attachment", upload(bad)), JSON.stringify(bad)).toBe(true);
    }
    for (const good of ["AA==", "AAA=", "AAAA", "aGk=", "/+/+", "aGk/aGk+", "AQ==", "AAE=", "////"]) {
      expect(isCanonicalKnowledgeBase64(good), good).toBe(true);
      expect(input("create_attachment", upload(good)).dataBase64).toBe(good);
    }
    expect(refused("create_attachment", upload(7 as unknown as string))).toBe(true);
    const missing = { ...samples().create_attachment };
    delete missing.dataBase64;
    expect(refused("create_attachment", missing)).toBe(true);
  });

  it("counts decoded bytes without decoding", () => {
    expect(["AA==", "AAA=", "AAAA", "AAAAAA==", "aGk="].map(knowledgeAttachmentDecodedBytes)).toEqual([1, 2, 3, 4, 2]);
    for (const value of ["aGk=", "aGVsbG8=", "aGVsbG8h", "/+/+"]) expect(knowledgeAttachmentDecodedBytes(value)).toBe(atob(value).length);
  });

  it("leaves the 10 MiB file limit to the domain and accepts up to the old character bound", () => {
    expect(KNOWLEDGE_ATTACHMENT_BASE64_CHARS).toBe(14_000_000);
    const tenMiB = `${"A".repeat(13_981_014)}==`;
    expect(knowledgeAttachmentDecodedBytes(tenMiB)).toBe(10 * MiB);
    expect(input("create_attachment", upload(tenMiB)).dataBase64).toBe(tenMiB);
    const overTenMiB = "A".repeat(13_981_016);
    expect(knowledgeAttachmentDecodedBytes(overTenMiB)).toBe(10 * MiB + 2);
    expect(accepted("create_attachment", upload(overTenMiB))).toBe(true);
    const largest = "A".repeat(KNOWLEDGE_ATTACHMENT_BASE64_CHARS);
    expect(knowledgeAttachmentDecodedBytes(largest)).toBe(10_500_000);
    expect(accepted("create_attachment", upload(largest))).toBe(true);
    expect(refused("create_attachment", upload("A".repeat(KNOWLEDGE_ATTACHMENT_BASE64_CHARS + 4)))).toBe(true);
    expect(isCanonicalKnowledgeBase64("A".repeat(KNOWLEDGE_ATTACHMENT_BASE64_CHARS + 4))).toBe(false);
    // One bad character at the very end of the largest payload.
    expect(refused("create_attachment", upload(`${"A".repeat(KNOWLEDGE_ATTACHMENT_BASE64_CHARS - 1)}-`))).toBe(true);
  });

  it("keeps the largest upload, escapes included, below its request bound", () => {
    const largest = {
      projectId: "p".repeat(160), recordKind: "memory", recordId: "\u0001".repeat(160), filename: "€".repeat(255),
      mediaType: "\u0001".repeat(255), dataBase64: "A".repeat(KNOWLEDGE_ATTACHMENT_BASE64_CHARS), sha256: SHA,
    };
    const parsed = parseKnowledgeAttachment("create_attachment", largest).input;
    expect(new TextEncoder().encode(JSON.stringify(parsed)).length).toBeLessThan(KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES);
    expect(new TextEncoder().encode(JSON.stringify({ ...parsed, idempotencyKey: "k".repeat(128) })).length).toBeLessThan(KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES);
  });

  it("bounds the text of other inputs by their own request size", () => {
    expect(KNOWLEDGE_ATTACHMENT_REQUEST_BYTES).toBe(65_536);
    expect(refused("attachment_policy", { projectId: P, extra: "x".repeat(KNOWLEDGE_ATTACHMENT_REQUEST_BYTES) })).toBe(true);
    expect(refused("attachment", { ...samples().attachment, attachmentId: "x".repeat(KNOWLEDGE_ATTACHMENT_REQUEST_BYTES + 1) })).toBe(true);
  });
});

describe("raw input traversal", () => {
  const policy = () => ({ projectId: P });

  it("refuses anything but a plain object at the top", () => {
    for (const raw of [null, undefined, "x", 1, true, [], [policy()], new Date(), new Map(), () => policy()]) {
      expect(refused("attachment_policy", raw)).toBe(true);
    }
  });

  it("refuses hostile and non-plain prototypes", () => {
    expect(refused("attachment_policy", Object.create({ projectId: P }))).toBe(true);
    class Input { projectId = P; }
    expect(refused("attachment_policy", new Input())).toBe(true);
    expect(accepted("attachment_policy", Object.assign(Object.create(null), policy()))).toBe(true);
    class Files extends Array<unknown> {}
    expect(refused("check_attachment_batch", batch(Files.from(manifest(1))))).toBe(true);
    expect(refused("create_attachment", upload(Object("aGk=") as string))).toBe(true);
    const entry = Object.assign(Object.create({ idempotencyKey: "k" }), manifest(1)[0]);
    expect(refused("check_attachment_batch", batch([entry]))).toBe(true);
  });

  it("refuses __proto__ keys, symbols, accessors and non-enumerable fields", () => {
    expect(refused("attachment_policy", JSON.parse(`{"projectId":"${P}","__proto__":{"admin":true}}`))).toBe(true);
    const files = JSON.parse(`[{"filename":"a","size":1,"sha256":"${SHA}","__proto__":{"idempotencyKey":"k"}}]`) as unknown;
    expect(refused("check_attachment_batch", batch(files))).toBe(true);
    expect(refused("attachment_policy", { ...policy(), [Symbol("x")]: 1 })).toBe(true);
    let reads = 0;
    const getter = Object.defineProperty({ ...samples().create_attachment }, "dataBase64", { enumerable: true, get: () => { reads++; return "aGk="; } });
    expect(refused("create_attachment", getter)).toBe(true);
    expect(reads).toBe(0);
    expect(refused("attachments", Object.defineProperty({ ...samples().attachments }, "limit", { value: 1, enumerable: false }))).toBe(true);
  });

  it("refuses non-JSON values and normalizes negative zero", () => {
    for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1n, Symbol("x"), () => 1, new Date(0)]) {
      expect(refused("attachments", { ...samples().attachments, limit: value }), String(typeof value)).toBe(true);
      expect(refused("check_attachment_batch", batch(manifest(1, () => ({ size: value })))), String(typeof value)).toBe(true);
    }
    expect(refused("attachment_policy", { ...policy(), toJSON: () => policy() })).toBe(true);
    expect(Object.is(input("attachments", { ...samples().attachments, offset: -0 }).offset, 0)).toBe(true);
  });

  it("bounds depth, nodes and cycles before validation", () => {
    let nested: unknown = "leaf";
    for (let level = 0; level < KNOWLEDGE_ATTACHMENT_MAX_DEPTH; level++) nested = { nested };
    expect(refused("attachment_policy", { ...policy(), extra: nested })).toBe(true);
    const cycle: Record<string, unknown> = { projectId: P };
    cycle.self = cycle;
    expect(refused("attachment_policy", cycle)).toBe(true);
    const wide = Object.fromEntries(Array.from({ length: KNOWLEDGE_ATTACHMENT_MAX_NODES }, (_, index) => [`k${index}`, 1]));
    expect(refused("attachment_policy", { ...policy(), ...wide })).toBe(true);
    // The manifest's node allowance belongs to the manifest only.
    expect(refused("create_attachment", { ...samples().create_attachment, extra: manifest(20) })).toBe(true);
  });

  it("reads every property once and validates only that copy", () => {
    const counts = new Map<string, number>();
    let shaReads = 0;
    const entry = new Proxy({ filename: "a.png", size: 1, sha256: SHA }, {
      getOwnPropertyDescriptor(object, key) {
        counts.set(String(key), (counts.get(String(key)) ?? 0) + 1);
        const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
        if (key === "sha256" && descriptor) return { ...descriptor, value: shaReads++ === 0 ? SHA : "not-a-hash" };
        return descriptor;
      },
      get() { throw new Error("get must not be used"); },
    });
    const request = parseKnowledgeAttachment("check_attachment_batch", batch([entry]));
    expect((request.input as Record<string, unknown>).files).toEqual([{ filename: "a.png", size: 1, sha256: SHA }]);
    expect(Object.fromEntries(counts)).toEqual({ filename: 1, size: 1, sha256: 1 });
    const revoked = Proxy.revocable({ ...policy() }, {});
    revoked.revoke();
    expect(refused("attachment_policy", revoked.proxy)).toBe(true);
    expect(refused("attachment_policy", new Proxy(policy(), { ownKeys() { throw new Error("hostile detail"); } }))).toBe(true);
  });

  it("does not mutate the raw input and returns fresh data", () => {
    const raw = Object.freeze({ ...samples().check_attachment_batch, files: Object.freeze(manifest(2)) });
    const request = parseKnowledgeAttachment("check_attachment_batch", raw);
    expect(request.input).not.toBe(raw);
    expect((request.input as Record<string, unknown>).files).not.toBe(raw.files);
    expect((request.input as Record<string, unknown>).files).toEqual(raw.files);
  });
});
