// test-tier: heavy (1300 attachment records)
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "./sqlite-state-store";
import { scopedAgent, tokenModeIdentity } from "./fixtures/token-mode-identity";
import { DEFAULT_ATTACHMENT_LIMITS, exportKnowledgeProject, importKnowledgeProject, loadAttachmentLimits, knowledgeFailure, publishKnowledgeAttachment, runKnowledgeAttachment, type KnowledgeAttachmentScope } from "@/server/modules/knowledge";
import { KnowledgeAttachmentService } from "@/server/modules/knowledge/legacy-attachment-fixture";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { KNOWLEDGE_ATTACHMENT_INVALID_INPUT, parseKnowledgeAttachment, type KnowledgeAttachmentName, type KnowledgeAttachmentRequest } from "@/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";

/**
 * Logical attachment capacity over the real SQLite store. Most cases seed and
 * read through the legacy attachment service (`legacy-attachment-fixture`),
 * which writes the records and `knowledge_idempotency` rows the released
 * builds wrote. The operations-path cases (D3-2c) run the operation's own
 * parse and `runKnowledgeAttachment` with a runner scope; the runner's
 * authorization, retention, replay and change notification are covered by
 * `modules/operations/knowledge-attachments.test.ts` and, on the real
 * composition, `bootstrap/knowledge-attachments.test.ts`.
 */

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).reverse().forEach(fn => fn()));
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
function fixture(limits: KnowledgeAttachmentLimits = { fileBytes: 10, projectBytes: 20, projectFiles: 2 }) {
  const root = mkdtempSync(join(tmpdir(), "knowledge-capacity-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteStateStore(join(root, "state.sqlite3")); cleanups.push(() => store.close());
  // The installation token creates, archives and imports projects. The writer is a scoped
  // agent holding the explicit grant under test; it has the same ID in every fixture, so
  // records it wrote import into another fixture under the same existing principal.
  const accounts = tokenModeIdentity(store), { identity, installation } = accounts;
  const project = identity.createKnowledgeProject({ name: "Evidence" }, installation);
  const writer = scopedAgent(store, accounts, { id: "capacity-writer", projectId: project.id, permissions: ["knowledge:read", "knowledge:write", "attachments:read", "attachments:write", "knowledge:export"] }).actor;
  const directory = join(root, "attachments"), attachments = new KnowledgeAttachmentService(store, identity, directory, limits);
  // Test-only historical seeding: the released task write and project archive (D3-3b retired the production one).
  const seed = new LegacyKnowledgeContentService(store, identity);
  const task = seed.createTask(project.id, { title: "Proof", description: "Proof" }, { idempotencyKey: "task" }, writer).value;
  const upload = (key: string, size: number) => attachments.upload(project.id, "task", task.id, { filename: `${key}.bin`, mediaType: "application/octet-stream", data: Buffer.alloc(size, 1), idempotencyKey: key }, writer);
  const entry = (key: string, size: number) => ({ filename: `${key}.bin`, size, sha256: sha(Buffer.alloc(size, 1)), mediaType: "application/octet-stream", idempotencyKey: key });
  /** The domain side of one D3-2c operation with a runner scope that records each declared commit point. */
  const commits: object[] = [];
  const scope: KnowledgeAttachmentScope = { now: "2026-10-04T21:00:00.000Z", id: randomUUID, actor: { principalId: writer.principalId, authenticationMethod: "agent_token" },
    commit: candidate => { commits.push(candidate); }, recheck: () => undefined, retry: () => null };
  const domain = (request: KnowledgeAttachmentRequest) => runKnowledgeAttachment(store, directory, limits, request, scope);
  const operation = (name: KnowledgeAttachmentName, input: Record<string, unknown>) => domain(parseKnowledgeAttachment(name, input));
  const legacyIdempotency = () => { const database = ownedFixtureDatabase(store); try { return (database.prepare("SELECT count(*) total FROM knowledge_idempotency").get() as { total: number }).total; } finally { database.close(); } };
  return { root, store, identity, installation, legacy: accounts.legacy, writer, project, task, directory, attachments, seed, upload, entry, commits, domain, operation, legacyIdempotency };
}

describe("Knowledge logical capacity and evidence preflight", () => {
  it.each([
    [{ fileBytes: 10, projectBytes: 12, projectFiles: 3 }, 7, 6, ["projectBytes"]],
    [{ fileBytes: 10, projectBytes: 30, projectFiles: 1 }, 7, 1, ["projectFiles"]],
    [{ fileBytes: 10, projectBytes: 10, projectFiles: 1 }, 10, 1, ["projectBytes", "projectFiles"]],
    [{ fileBytes: 10, projectBytes: 10, projectFiles: 1 }, 10, 11, ["fileBytes", "projectBytes", "projectFiles"]],
  ] as const)("reports every independently exceeded constraint for %j", (limits, first, next, constraints) => {
    const f = fixture(limits); f.upload("first", first);
    try { f.upload("next", next); throw new Error("Accepted over quota"); } catch (error) {
      const failure = knowledgeFailure(error);
      expect(failure.status).toBe(413); expect(failure.body.code).toBe("limit_exceeded");
      expect(failure.body.details?.violations.map(item => item.constraint)).toEqual(constraints);
      for (const violation of failure.body.details!.violations) {
        expect(violation).toMatchObject({ used: expect.any(Number), limit: expect.any(Number), incoming: expect.any(Number), remaining: expect.any(Number), unit: expect.stringMatching(/bytes|records/) });
      }
      expect(failure.body.details?.recovery).toContain("knowledge-policy.json");
    }
    expect(f.attachments.policy(f.project.id, f.writer).used).toEqual({ bytes: first, files: 1 });
  });

  it("commits a fresh operations-path upload once against the same logical quota, without a legacy idempotency record", () => {
    // One notification per fresh upload and none on a replay are the runner's: see the file comment.
    const f = fixture(), before = f.legacyIdempotency();
    f.upload("first", 10);
    const saved = f.operation("create_attachment", { projectId: f.project.id, recordKind: "task", recordId: f.task.id, filename: "proof.txt", mediaType: "text/plain", dataBase64: Buffer.alloc(10, 1).toString("base64") });
    expect(f.commits).toEqual([saved]);
    expect(saved).toEqual({ value: expect.objectContaining({ size: 10, createdBy: f.writer.principalId }) });
    expect(f.legacyIdempotency()).toBe(before + 1);
    expect(f.attachments.policy(f.project.id, f.writer)).toMatchObject({ used: { bytes: 20, files: 2 }, remaining: { bytes: 0, files: 0 } });
    // A third record of any size is over both project limits on either path; nothing is committed.
    expect(() => f.operation("create_attachment", { projectId: f.project.id, recordKind: "task", recordId: f.task.id, filename: "more.txt", mediaType: "text/plain", dataBase64: "YQ==" }))
      .toThrowError(expect.objectContaining({ code: "limit_exceeded" }));
    expect(f.commits).toHaveLength(1);
    expect(f.store.attachmentCountForProject(f.project.id)).toBe(2);
  });

  it("accepts exact boundaries, rejects empty/malformed data, and replays without charging twice", () => {
    const f = fixture(); f.upload("first", 10); f.upload("second", 10);
    expect(f.attachments.policy(f.project.id, f.writer)).toMatchObject({ used: { bytes: 20, files: 2 }, remaining: { bytes: 0, files: 0 }, exceeded: [], largestFileBytes: 10, physicalDiskUsage: null });
    expect(f.upload("first", 10).replayed).toBe(true);
    expect(() => f.upload("first", 9)).toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
    expect(() => f.upload("empty", 0)).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    // On the operations path the operation's parse refuses non-canonical base64, and the domain refuses it again before any write.
    for (const dataBase64 of ["!!!", "YQ", "YR==", "data:text/plain;base64,YQ=="]) {
      const input = { projectId: f.project.id, recordKind: "task", recordId: f.task.id, filename: "bad", mediaType: "text/plain", dataBase64 };
      expect(() => parseKnowledgeAttachment("create_attachment", input)).toThrow(KNOWLEDGE_ATTACHMENT_INVALID_INPUT);
      expect(() => f.domain({ operation: "create_attachment", input } as unknown as KnowledgeAttachmentRequest)).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    }
    expect(f.commits).toEqual([]);
    expect(f.store.attachmentCountForProject(f.project.id)).toBe(2);
  });

  it("checks the entire set, excludes verified retries, and does not reserve capacity", () => {
    const f = fixture(), check = (files: ReturnType<typeof f.entry>[]) => f.attachments.checkBatch(f.project.id, "task", f.task.id, files, f.writer);
    expect(check([f.entry("a", 10), f.entry("b", 10)])).toMatchObject({ accepted: true, incoming: { bytes: 20, files: 2 }, reservesCapacity: false, atomicUpload: false });
    expect(check([f.entry("a", 10), f.entry("b", 10), f.entry("c", 1)]).violations.map(item => item.constraint)).toEqual(["projectBytes", "projectFiles"]);
    expect(check([f.entry("large", 11)]).violations).toMatchObject([{ constraint: "fileBytes", filename: "large.bin" }]);
    f.upload("a", 10);
    expect(check([f.entry("a", 10), f.entry("b", 10)])).toMatchObject({ incoming: { bytes: 10, files: 1 }, replayedFiles: ["a.bin"] });
    expect(() => check([{ ...f.entry("a", 10), size: 9 }])).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(() => check([f.entry("a", 9)])).toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
    f.upload("intervening", 10);
    expect(() => f.upload("b", 10)).toThrowError(expect.objectContaining({ code: "limit_exceeded" }));
    expect(() => check([f.entry("x", 1), f.entry("x", 1)])).toThrowError(expect.objectContaining({ code: "invalid_request" }));
  });

  it.each([
    [{ fileBytes: 5, projectBytes: 20, projectFiles: 2 }, ["fileBytes"], ["fileBytes", "projectBytes", "projectFiles"]],
    [{ fileBytes: 10, projectBytes: 12, projectFiles: 2 }, ["projectBytes"], ["projectBytes", "projectFiles"]],
    [{ fileBytes: 10, projectBytes: 20, projectFiles: 1 }, ["projectFiles"], ["projectBytes", "projectFiles"]],
    [{ fileBytes: 5, projectBytes: 12, projectFiles: 1 }, ["projectBytes", "projectFiles", "fileBytes"], ["fileBytes", "projectBytes", "projectFiles"]],
  ] as const)("accepts only verified replays after lowering policy to %j", (limits, exceeded, incomingViolations) => {
    const f = fixture(), first = f.upload("a", 10).value, second = f.upload("b", 10).value;
    const lower = new KnowledgeAttachmentService(f.store, f.identity, f.directory, limits);
    const check = (files: ReturnType<typeof f.entry>[]) => lower.checkBatch(f.project.id, "task", f.task.id, files, f.writer);
    const replay = check([f.entry("a", 10), f.entry("b", 10)]);
    expect(replay).toMatchObject({ accepted: true, incoming: { bytes: 0, files: 0 }, violations: [], replayedFiles: ["a.bin", "b.bin"], reservesCapacity: false });
    expect(replay.policy.exceeded.map(item => item.constraint)).toEqual(exceeded);
    expect(lower.upload(f.project.id, "task", f.task.id, { filename: "a.bin", mediaType: "application/octet-stream", data: Buffer.alloc(10, 1), idempotencyKey: "a" }, f.writer)).toEqual({ value: first, replayed: true });
    const mixed = check([f.entry("a", 10), f.entry("new", 10)]);
    expect(mixed).toMatchObject({ accepted: false, incoming: { bytes: 10, files: 1 }, replayedFiles: ["a.bin"] });
    expect(mixed.violations.map(item => item.constraint)).toEqual(incomingViolations);
    expect(() => check([{ ...f.entry("a", 10), size: 9 }])).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(() => check([f.entry("a", 9)])).toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
    expect(f.store.listAttachments(f.project.id, "task", f.task.id, 25, 0).items).toEqual(expect.arrayContaining([first, second]));
    expect(lower.policy(f.project.id, f.writer).used).toEqual({ bytes: 20, files: 2 });
    f.legacy.revokeGrant(f.writer.principalId, f.project.id);
    expect(() => check([f.entry("a", 10)])).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    expect(() => lower.upload(f.project.id, "task", f.task.id, { filename: "a.bin", mediaType: "application/octet-stream", data: Buffer.alloc(10, 1), idempotencyKey: "a" }, f.writer)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
  });

  it("serializes competing services and retries, and checks admission inside the metadata transaction", async () => {
    const f = fixture({ fileBytes: 10, projectBytes: 10, projectFiles: 1 });
    const other = new KnowledgeAttachmentService(f.store, f.identity, f.directory, { fileBytes: 10, projectBytes: 10, projectFiles: 1 });
    const second = () => other.upload(f.project.id, "task", f.task.id, { filename: "b.bin", mediaType: "application/octet-stream", data: Buffer.alloc(10), idempotencyKey: "b" }, f.writer);
    const outcomes = await Promise.allSettled([Promise.resolve().then(() => f.upload("a", 10)), Promise.resolve().then(second), Promise.resolve().then(() => f.upload("a", 10))]);
    expect(outcomes.map(result => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(f.store.attachmentCountForProject(f.project.id)).toBe(1);
    // Simulate another admitted write between the optimistic check and save.
    const g = fixture({ fileBytes: 10, projectBytes: 10, projectFiles: 1 }), original = g.store.saveAttachment.bind(g.store);
    const spy = vi.spyOn(g.store, "saveAttachment").mockImplementationOnce((value, context, admit) => {
      // The legacy attachment service writes with a legacy context; the synthetic competitor reuses it under its own key.
      if (context.via === "operations") throw new Error("Expected a legacy Knowledge mutation context.");
      original({ ...value, id: "competitor" }, { ...context, idempotencyKey: "competitor", requestHash: "c".repeat(64) });
      return original(value, context, admit);
    });
    expect(() => g.upload("a", 10)).toThrowError(expect.objectContaining({ code: "limit_exceeded" })); spy.mockRestore();
    expect(g.store.attachmentCountForProject(g.project.id)).toBe(1);
  });

  it("isolates projects, requires read/write permissions and keeps archived usage", () => {
    const f = fixture(), g = f.identity.createKnowledgeProject({ name: "Other" }, f.installation);
    const { id: agentId, actor } = scopedAgent(f.store, f, { id: "capacity-reader", projectId: f.project.id, permissions: ["attachments:read"], label: "read" });
    f.upload("proof", 10);
    expect(f.attachments.policy(f.project.id, actor).used.files).toBe(1);
    expect(() => f.attachments.policy(g.id, actor)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    expect(() => f.attachments.checkBatch(f.project.id, "task", f.task.id, [f.entry("a", 1)], actor)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    f.seed.archiveProject(f.project.id, 1, { idempotencyKey: "archive" }, f.installation);
    expect(f.attachments.policy(f.project.id, actor).used).toEqual({ bytes: 10, files: 1 });
    expect(() => f.attachments.checkBatch(f.project.id, "task", f.task.id, [f.entry("a", 1)], f.writer)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    f.legacy.revokeGrant(agentId, f.project.id);
    expect(() => f.attachments.policy(f.project.id, actor)).toThrow();
  });

  it("validates declared evidence fields and binds the bundle to its task", () => {
    const f = fixture(), input = { projectId: f.project.id, recordKind: "task", recordId: f.task.id, files: [f.entry("proof", 1)], evidence: { setId: "set-1", taskId: f.task.id, commit: "a".repeat(40), command: "pnpm check", result: "passed", executedAt: "2026-10-04T21:00:00Z", scope: "Unit tests only; no browser or production verification." } };
    expect(f.operation("check_attachment_batch", input)).toMatchObject({ evidence: input.evidence, accepted: true });
    const foreign = { ...input, evidence: { ...input.evidence, taskId: "other" } };
    expect(() => f.operation("check_attachment_batch", foreign)).toThrow(KNOWLEDGE_ATTACHMENT_INVALID_INPUT);
    expect(() => f.domain({ operation: "check_attachment_batch", input: foreign } as unknown as KnowledgeAttachmentRequest)).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    const { scope: _omitted, ...unscoped } = input.evidence; void _omitted;
    expect(() => f.operation("check_attachment_batch", { ...input, evidence: unscoped })).toThrow(KNOWLEDGE_ATTACHMENT_INVALID_INPUT);
    expect(f.commits).toEqual([]);
  });

  it("reads bounded configuration, detects existing over-quota records and preserves downloads", () => {
    const f = fixture(); expect(loadAttachmentLimits(f.root)).toEqual(DEFAULT_ATTACHMENT_LIMITS);
    writeFileSync(join(f.root, "knowledge-policy.json"), JSON.stringify({ projectBytes: 12, projectFiles: 1, fileBytes: 5 }));
    const limits = loadAttachmentLimits(f.root); f.upload("first", 10); f.upload("second", 10);
    const lower = new KnowledgeAttachmentService(f.store, f.identity, f.directory, limits);
    expect(lower.policy(f.project.id, f.writer).exceeded.map(item => item.constraint)).toEqual(["projectBytes", "projectFiles", "fileBytes"]);
    const saved = f.upload("first", 10).value;
    expect(lower.download(f.project.id, saved.id, f.writer).data.byteLength).toBe(10);
    for (const invalid of [{ projectBytes: 0 }, { projectFiles: 10001 }, { fileBytes: 10485761 }, { projectBytes: 1073741825 }, { extra: true }, { projectFiles: null }]) {
      writeFileSync(join(f.root, "knowledge-policy.json"), JSON.stringify(invalid));
      expect(() => loadAttachmentLimits(f.root)).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    }
  });

  it("imports → uploads → exports WinPath-sized logical records without dropping references or history", async () => {
    const f = fixture(DEFAULT_ATTACHMENT_LIMITS), original = f.store.exportKnowledgeProject(f.project.id)!;
    const firstSize = Math.floor(183705590 / 1300), lastSize = 183705590 - firstSize * 1299;
    const objects = [Buffer.alloc(firstSize, 1), Buffer.alloc(lastSize, 2)];
    for (const bytes of objects) publishKnowledgeAttachment(f.directory, { sha256: sha(bytes), size: bytes.byteLength }, bytes);
    const snapshot = { ...original, attachments: Array.from({ length: 1300 }, (_, index) => {
      const bytes = objects[index === 1299 ? 1 : 0];
      return { id: `imported-${index}`, project_id: f.project.id, record_kind: "task", record_id: f.task.id, filename: `proof-${index}.bin`, media_type: "application/octet-stream", size: bytes.byteLength, sha256: sha(bytes), created_by: f.writer.principalId, created_at: "2026-10-04T21:00:00.000Z" };
    }) };
    const source = join(f.root, "source");
    await exportKnowledgeProject({ ...f.store, schemaVersion: () => f.store.schemaVersion(), exportKnowledgeProject: () => snapshot }, f.project.id, source, f.directory, { applicationVersion: "test" });
    const target = fixture(DEFAULT_ATTACHMENT_LIMITS);
    await importKnowledgeProject(target.store, source, target.directory, { author: target.installation });
    target.legacy.grant(target.writer.principalId, f.project.id, ["attachments:read", "attachments:write", "knowledge:export"]);
    const service = new KnowledgeAttachmentService(target.store, target.identity, target.directory);
    expect(service.policy(f.project.id, target.writer).used).toEqual({ bytes: 183705590, files: 1300 });
    service.upload(f.project.id, "task", f.task.id, { filename: "new-proof.txt", mediaType: "text/plain", data: Buffer.from("new evidence"), idempotencyKey: "new-proof" }, target.writer);
    const destination = join(target.root, "export");
    const manifest = await exportKnowledgeProject(target.store, f.project.id, destination, target.directory, { applicationVersion: "test" });
    expect(manifest.counts.attachments).toBe(1301);
    const roundtrip = JSON.parse(readFileSync(join(destination, "project.json"), "utf8"));
    expect(roundtrip.attachments.filter((row: { id: string }) => row.id.startsWith("imported-"))).toEqual(snapshot.attachments.sort((a, b) => a.id.localeCompare(b.id)));
    // The import's own entry follows the imported history.
    expect(roundtrip.history.slice(0, -1)).toEqual(snapshot.history);
    expect(manifest.attachments).toHaveLength(3); // physical objects are deduplicated; quota is not.
    await expect(exportKnowledgeProject(target.store, f.project.id, join(target.root, "low-export"), target.directory, { applicationVersion: "test", limits: { fileBytes: 10485760, projectBytes: 104857600, projectFiles: 1000 } })).rejects.toThrowError(expect.objectContaining({ details: expect.objectContaining({ violations: expect.arrayContaining([expect.objectContaining({ constraint: "projectBytes" }), expect.objectContaining({ constraint: "projectFiles" })]) }) }));
  });
});
