import { describe, expect, it } from "vitest";
import { parseKnowledgeAttachment } from "@/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachment } from "@/shared/contracts/knowledge-attachments";
import {
  ATTACHMENT_DISCOVERY_LIMIT, IMAGE_PREVIEW_LIMIT, TEXT_PREVIEW_LIMIT, attachmentMatchesScope, decodePreviewText, previewKind, resolveDocumentLink, verifiedAttachmentBytes,
  type AttachmentDownloadResult,
} from "./document-reader-policy";
import { knowledgeAttachmentAnswer, takeCheckedAttachmentBytes } from "./knowledge-attachment-answers";

const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const HELLO = "aGVsbG8=";
const OTHER_SHA = "f".repeat(64);

const file = (id: string, filename: string, mediaType = "application/octet-stream", size = 10): KnowledgeAttachment => ({
  id, filename, mediaType, size, projectId: "p", recordKind: "memory", recordId: "m", sha256: "x", createdBy: "a", createdAt: "2026-09-28",
});

describe("document reader policy", () => {
  it("recognizes imported octet-stream documents by safe extension and bounds previews", () => {
    expect(previewKind(file("1", "plan.md"))).toBe("markdown");
    expect(previewKind(file("2", "note.txt"))).toBe("text");
    expect(previewKind(file("3", "diagram.png"))).toBe("image");
    expect(previewKind(file("4", "script.html", "text/plain"))).toBe("unsupported");
    expect(previewKind(file("5", "vector.svg", "image/svg+xml"))).toBe("unsupported");
    expect(previewKind(file("6", "plan.md", "text/plain", TEXT_PREVIEW_LIMIT + 1))).toBe("large");
    expect(previewKind(file("7", "diagram.webp", "image/webp", IMAGE_PREVIEW_LIMIT + 1))).toBe("large");
    expect(ATTACHMENT_DISCOVERY_LIMIT).toBe(1000);
  });

  it("rejects malformed UTF-8 and oversized decoded text", () => {
    expect(decodePreviewText(new TextEncoder().encode("Zażółć"))).toBe("Zażółć");
    expect(() => decodePreviewText(Uint8Array.from([0xc3, 0x28]))).toThrow();
    expect(() => decodePreviewText(new Uint8Array(TEXT_PREVIEW_LIMIT + 1))).toThrow("large");
  });

  it("resolves only unique authorized sibling paths, decoding href exactly once", () => {
    const current = { ...file("1", "plan.md"), relativePath: "notes/plan.md" };
    const target = { ...file("2", "database-portability.md"), relativePath: "notes/database-portability.md" };
    const image = { ...file("3", "photo %.png"), relativePath: "assets/photo %.png" };
    const literal = { ...file("4", "%2e.md"), relativePath: "notes/%2e.md" };
    const files = [current, target, image, literal];
    expect(resolveDocumentLink("./database-portability.md", current, files)).toMatchObject({ kind: "attachment", file: target });
    expect(resolveDocumentLink("../assets/photo%20%25.png", current, files)).toMatchObject({ kind: "attachment", file: image });
    expect(resolveDocumentLink("%252e.md", current, files)).toMatchObject({ kind: "attachment", file: literal });
    expect(resolveDocumentLink("../../outside.md", current, files).kind).toBe("unavailable");
    expect(resolveDocumentLink("/database-portability.md", current, files).kind).toBe("unavailable");
    expect(resolveDocumentLink("%2fdatabase-portability.md", current, files).kind).toBe("unavailable");
    expect(resolveDocumentLink("./database-portability.md", current, [...files, { ...target, id: "duplicate" }]).kind).toBe("unavailable");
  });

  it("allows only HTTP(S) external links and scopes attachment responses", () => {
    const current = file("1", "plan.md");
    for (const href of ["javascript:alert(1)", "data:text/html,x", "file:///tmp/a", "blob:abc", "//tracker.example/a", "https://x.example@evil.example/"]) {
      const result = resolveDocumentLink(href, current, []);
      if (href.startsWith("https:")) expect(result).toMatchObject({ kind: "external", href: "https://x.example@evil.example/" });
      else expect(result.kind).toBe("unavailable");
    }
    expect(resolveDocumentLink("https://example.com", current, []).kind).toBe("external");
    expect(attachmentMatchesScope(current, "p", "memory", "m")).toBe(true);
    expect(attachmentMatchesScope(current, "other", "memory", "m")).toBe(false);
  });

  it("returns downloaded bytes only for the listed file of the shown record", () => {
    const listed = { ...file("1", "hello.txt", "text/plain", 5), sha256: HELLO_SHA };
    const bytes = verifiedAttachmentBytes({ attachment: { ...listed }, dataBase64: HELLO }, listed, "p", "memory", "m");
    expect(new TextDecoder().decode(bytes)).toBe("hello");
    for (const attachment of [{ ...listed, projectId: "other" }, { ...listed, recordKind: "task" as const }, { ...listed, recordId: "n" }, { ...listed, id: "2" }, { ...listed, size: 6 }, { ...listed, sha256: OTHER_SHA }]) {
      expect(() => verifiedAttachmentBytes({ attachment, dataBase64: HELLO }, listed, "p", "memory", "m")).toThrow("scope");
    }
    expect(() => verifiedAttachmentBytes({ attachment: listed, dataBase64: "aGVs" }, listed, "p", "memory", "m")).toThrow("invalid");
    expect(() => verifiedAttachmentBytes({ attachment: listed, dataBase64: "%%%" }, listed, "p", "memory", "m")).toThrow("invalid");
    // Base64 the canonical grammar refuses, even where a lenient decoder would give the right size.
    expect(() => verifiedAttachmentBytes({ attachment: listed, dataBase64: "aGVsbG8" }, listed, "p", "memory", "m")).toThrow("invalid");
    expect(() => verifiedAttachmentBytes({ attachment: listed, dataBase64: "aGVsbG9=" }, listed, "p", "memory", "m")).toThrow("invalid");
    // Five bytes of other content under the listed digest.
    expect(() => verifiedAttachmentBytes({ attachment: listed, dataBase64: "aGVsbE8=" }, listed, "p", "memory", "m")).toThrow("invalid");
    expect(() => verifiedAttachmentBytes({ attachment: listed } as never, listed, "p", "memory", "m")).toThrow("invalid");
    expect(() => verifiedAttachmentBytes({ dataBase64: "" } as never, listed, "p", "memory", "m")).toThrow("scope");
  });

  it("downloads an empty imported file as zero bytes", () => {
    const empty = { ...file("1", "empty.md", "text/markdown", 0), sha256: EMPTY_SHA };
    expect(verifiedAttachmentBytes({ attachment: { ...empty }, dataBase64: "" }, empty, "p", "memory", "m").byteLength).toBe(0);
    expect(() => verifiedAttachmentBytes({ attachment: { ...empty }, dataBase64: "AA==" }, empty, "p", "memory", "m")).toThrow("invalid");
    expect(() => verifiedAttachmentBytes({ attachment: { ...empty, sha256: HELLO_SHA }, dataBase64: "" }, { ...empty, sha256: HELLO_SHA }, "p", "memory", "m")).toThrow("invalid");
    expect(previewKind(empty)).toBe("markdown");
  });
});

describe("document reader policy: bytes the client confirmed", () => {
  const listed = { ...file("1", "hello.txt", "text/plain", 5), sha256: HELLO_SHA };
  /** The copy the browser client delivers for a download answer, as the views receive it. */
  const confirmed = (attachment: KnowledgeAttachment = listed, dataBase64 = HELLO): AttachmentDownloadResult => {
    const verdict = knowledgeAttachmentAnswer(parseKnowledgeAttachment("attachment", { projectId: "p", attachmentId: attachment.id }), { attachment, dataBase64, disposition: "attachment" });
    if (!("value" in verdict)) throw new Error(verdict.fault);
    return verdict.value as AttachmentDownloadResult;
  };

  it("hands the confirmed bytes to the view once, and decodes afresh afterwards", () => {
    const copy = confirmed();
    const first = verifiedAttachmentBytes(copy, listed, "p", "memory", "m");
    expect(new TextDecoder().decode(first)).toBe("hello");
    // Taken: the client keeps nothing more for this copy.
    expect(takeCheckedAttachmentBytes(copy)).toBeNull();
    const second = verifiedAttachmentBytes(copy, listed, "p", "memory", "m");
    expect(new TextDecoder().decode(second)).toBe("hello");
    expect(second.buffer).not.toBe(first.buffer);
  });

  it("never reuses checked bytes after the copy's content or metadata changed", () => {
    const content = confirmed();
    content.dataBase64 = "aGVsbE8=";
    expect(() => verifiedAttachmentBytes(content, listed, "p", "memory", "m")).toThrow("invalid");

    const digest = confirmed();
    digest.attachment.sha256 = OTHER_SHA;
    expect(() => verifiedAttachmentBytes(digest, { ...listed, sha256: OTHER_SHA }, "p", "memory", "m")).toThrow("invalid");

    const size = confirmed();
    size.attachment.size = 6;
    expect(() => verifiedAttachmentBytes(size, { ...listed, size: 6 }, "p", "memory", "m")).toThrow("invalid");

    // A replaced but equal attachment object is decoded and hashed again, and still holds.
    const replaced = confirmed();
    replaced.attachment = { ...replaced.attachment };
    expect(new TextDecoder().decode(verifiedAttachmentBytes(replaced, listed, "p", "memory", "m"))).toBe("hello");
  });

  it("keeps the scope checks for a confirmed copy, and drops its bytes when it is refused", () => {
    const other = { ...listed, recordId: "n" };
    const copy = confirmed(other);
    expect(() => verifiedAttachmentBytes(copy, listed, "p", "memory", "m")).toThrow("scope");
    expect(takeCheckedAttachmentBytes(copy)).toBeNull();
    expect(() => verifiedAttachmentBytes(confirmed(), { ...listed, id: "2" }, "p", "memory", "m")).toThrow("scope");
  });

  it("hands a confirmed empty imported file over as zero bytes", () => {
    const empty = { ...file("1", "empty.md", "text/markdown", 0), sha256: EMPTY_SHA };
    expect(verifiedAttachmentBytes(confirmed(empty, ""), empty, "p", "memory", "m").byteLength).toBe(0);
  });
});
