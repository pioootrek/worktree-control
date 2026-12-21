import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "./sqlite-state-store";
import { scopedAgent, tokenModeIdentity } from "./fixtures/token-mode-identity";
import { attachmentLimits, runKnowledgeAttachment } from "@/server/modules/knowledge";
import { KnowledgeAttachmentService } from "@/server/modules/knowledge/legacy-attachment-fixture";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import { parseKnowledgeAttachment, type KnowledgeAttachmentName } from "@/shared/contracts/knowledge-attachment-operations";

/**
 * Attachments over the real SQLite store and object directory. Uploads,
 * reads and the durability cases use the legacy attachment service
 * (`legacy-attachment-fixture`), which writes the records, objects and
 * `knowledge_idempotency` rows the released builds wrote. The operations
 * contract case runs the D3-2c operation's own parse and
 * `runKnowledgeAttachment`; the runner's authorization, retention and
 * replay are covered by the `modules/operations` attachment suites.
 */

const cleanups: Array<() => void> = []; afterEach(() => cleanups.splice(0).reverse().forEach(fn => fn()));
function setup() {
  const root = mkdtempSync(join(tmpdir(), "knowledge-attachment-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteStateStore(join(root, "state.sqlite3")); cleanups.push(() => store.close());
  // The installation token is the writer; the scoped agent below holds an ordinary grant.
  const accounts = tokenModeIdentity(store), { identity, installation } = accounts;
  const project = identity.createKnowledgeProject({ name: "Files" }, installation);
  store.createTask({id:"task-1",projectId:project.id,title:"Task",description:"Target",status:"open",priority:"later",revision:1,createdBy:installation.principalId,createdAt:"2026-09-14T00:00:00.000Z",updatedAt:"2026-09-14T00:00:00.000Z"},{actor:installation,projectId:project.id,idempotencyKey:"task",requestHash:"0".repeat(64)});
  const reader = scopedAgent(store, accounts, { id: "attachment-reader", projectId: project.id, permissions: ["knowledge:read", "attachments:read"] }).actor;
  const attachmentDirectory=join(root,"attachments"); return { store, identity, installation, legacy: accounts.legacy, reader, project, attachmentDirectory, service: new KnowledgeAttachmentService(store, identity, attachmentDirectory, { fileBytes: 12, projectBytes: 20 }, () => "2026-09-14T00:00:00.000Z", (() => { let id=0; return () => `id-${++id}`; })()) };
}
describe("knowledge attachments", () => {
  it("uploads, lists and downloads an immutable attachment through the authorized service", () => {
    const f=setup(); const data=Buffer.from("evidence"); const saved=f.service.upload(f.project.id,"task","task-1",{filename:"proof.txt",mediaType:"text/plain",data,idempotencyKey:"upload"},f.installation).value;
    expect(f.service.list(f.project.id,"task","task-1",f.installation).items).toEqual([saved]);
    expect(f.service.download(f.project.id,saved.id,f.installation)).toEqual({attachment:saved,data,disposition:"attachment"});
    expect(f.service.upload(f.project.id,"task","task-1",{filename:"proof.txt",mediaType:"text/plain",data,idempotencyKey:"upload"},f.installation)).toEqual({value:saved,replayed:true});
  });
  it("reads archived attachments while denying writes and callers without the read grant", () => {
    const f = setup(), data = Buffer.from("evidence");
    const input = { filename: "proof.txt", mediaType: "text/plain", data, idempotencyKey: "upload" };
    const saved = f.service.upload(f.project.id, "task", "task-1", input, f.installation).value;
    // Archived the way released builds did (test-only fixture; D3-3b retired the production archive path).
    new LegacyKnowledgeContentService(f.store, f.identity).archiveProject(f.project.id, f.project.revision, { idempotencyKey: "archive" }, f.installation);
    expect(f.service.list(f.project.id, "task", "task-1", f.installation).items).toEqual([saved]);
    expect(f.service.download(f.project.id, saved.id, f.installation).data).toEqual(data);
    expect(() => f.service.upload(f.project.id, "task", "task-1", input, f.installation)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    expect(() => f.service.upload(f.project.id, "task", "task-1", { ...input, idempotencyKey: "new-upload" }, f.installation)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    // A scoped reader reads the archived attachment with its grant and nothing once the grant is revoked.
    expect(f.service.list(f.project.id, "task", "task-1", f.reader).items).toEqual([saved]);
    expect(f.service.download(f.project.id, saved.id, f.reader).data).toEqual(data);
    expect(() => f.service.upload(f.project.id, "task", "task-1", { ...input, idempotencyKey: "reader-upload" }, f.reader)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    f.legacy.revokeGrant(f.reader.principalId, f.project.id);
    expect(() => f.service.list(f.project.id, "task", "task-1", f.reader)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
    expect(() => f.service.download(f.project.id, saved.id, f.reader)).toThrowError(expect.objectContaining({ code: "knowledge_forbidden" }));
  });

  it("rejects unsafe names, mismatched hashes and bounded storage", () => {
    const f=setup(); const input={mediaType:"text/plain",data:Buffer.from("evidence")};
    expect(()=>f.service.upload(f.project.id,"task","task-1",{...input,filename:"../proof",idempotencyKey:"a"},f.installation)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    expect(()=>f.service.upload(f.project.id,"task","task-1",{...input,filename:"proof",sha256:"0".repeat(64),idempotencyKey:"b"},f.installation)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    expect(()=>f.service.upload(f.project.id,"task","task-1",{...input,filename:"large",data:Buffer.alloc(13),idempotencyKey:"c"},f.installation)).toThrowError(expect.objectContaining({code:"limit_exceeded"}));
    expect(()=>f.service.upload(f.project.id,"task","missing",{...input,filename:"proof",idempotencyKey:"d"},f.installation)).toThrowError(expect.objectContaining({code:"not_found"}));
  });
  it("exposes files through the operations contract", () => {
    const f=setup(); const writes: object[] = [];
    // The domain side of the D3-2c operations: their own parse and `runKnowledgeAttachment` with a runner scope.
    const run=(name: KnowledgeAttachmentName, input: Record<string, unknown>)=>runKnowledgeAttachment(f.store,f.attachmentDirectory,attachmentLimits({fileBytes:12,projectBytes:20}),parseKnowledgeAttachment(name,input),{
      now:"2026-09-14T00:00:00.000Z", id:()=>"operation-1", actor:{principalId:f.installation.principalId,authenticationMethod:"installation_token"},
      commit:candidate=>{writes.push(candidate);}, recheck:()=>undefined, retry:()=>null });
    const saved=run("create_attachment",{projectId:f.project.id,recordKind:"task",recordId:"task-1",filename:"proof.txt",mediaType:"text/plain",dataBase64:"ZXZpZGVuY2U="}) as {value:{id:string}};
    expect(saved).toEqual({value:expect.objectContaining({id:"operation-1",size:8,createdBy:f.installation.principalId})});
    expect(writes).toEqual([saved]);
    expect(run("attachment",{projectId:f.project.id,attachmentId:saved.value.id})).toMatchObject({dataBase64:"ZXZpZGVuY2U=",disposition:"attachment"});
    expect(run("attachments",{projectId:f.project.id,recordKind:"task",recordId:"task-1"})).toEqual({items:[expect.objectContaining({id:"operation-1"})],nextOffset:null});
  });
  it("rejects a symlinked content shard",()=>{
    const f=setup(), data=Buffer.from("evidence"), hash=createHash("sha256").update(data).digest("hex"); const root=f.attachmentDirectory;
    mkdirSync(root,{recursive:true}); const outside=mkdtempSync(join(tmpdir(),"attachment-outside-")); cleanups.push(()=>rmSync(outside,{recursive:true,force:true})); symlinkSync(outside,join(root,hash.slice(0,2)));
    expect(()=>f.service.upload(f.project.id,"task","task-1",{filename:"proof",mediaType:"text/plain",data,idempotencyKey:"link"},f.installation)).toThrowError(expect.objectContaining({code:"invalid_request"}));
  });
  it("retains a durable orphan when metadata persistence fails",()=>{
    const f=setup(), first=Buffer.from("first"); f.service.upload(f.project.id,"task","task-1",{filename:"one",mediaType:"text/plain",data:first,idempotencyKey:"one"},f.installation);
    const data=Buffer.from("second"), hash=createHash("sha256").update(data).digest("hex"), root=f.attachmentDirectory;
    const ids=()=>"id-1"; const failing=new KnowledgeAttachmentService(f.store,f.identity,root,undefined,undefined,ids);
    expect(()=>failing.upload(f.project.id,"task","task-1",{filename:"two",mediaType:"text/plain",data,idempotencyKey:"two"},f.installation)).toThrow();
    expect(existsSync(join(root,hash.slice(0,2),hash))).toBe(true);
  });
  it("keeps another committed reference when a shared-hash upload rolls back, then retries", () => {
    const f = setup(), data = Buffer.from("evidence");
    const input = { filename: "proof", mediaType: "text/plain", data, idempotencyKey: "one" };
    const saved = f.service.upload(f.project.id, "task", "task-1", input, f.installation).value;
    const failing = new KnowledgeAttachmentService(f.store, f.identity, f.attachmentDirectory, undefined, undefined, () => saved.id);
    expect(() => failing.upload(f.project.id, "task", "task-1", { ...input, idempotencyKey: "two" }, f.installation)).toThrow();
    expect(f.service.download(f.project.id, saved.id, f.installation).data).toEqual(data);
    expect(f.store.listAttachments(f.project.id, "task", "task-1", 25, 0).items).toHaveLength(1);
    expect(f.service.upload(f.project.id, "task", "task-1", { ...input, idempotencyKey: "two" }, f.installation).replayed).toBe(false);
    expect(f.service.download(f.project.id, saved.id, f.installation).data).toEqual(data);
  });
  it("reuses an object after a transaction error without committing a premature reference", () => {
    const f = setup(), input = { filename: "proof", mediaType: "text/plain", data: Buffer.from("evidence"), idempotencyKey: "retry" };
    const save = vi.spyOn(f.store, "saveAttachment").mockImplementationOnce(() => { throw new Error("SQL failed"); });
    expect(() => f.service.upload(f.project.id, "task", "task-1", input, f.installation)).toThrow("SQL failed");
    expect(f.store.listAttachments(f.project.id, "task", "task-1", 25, 0).items).toHaveLength(0);
    save.mockRestore();
    const saved = f.service.upload(f.project.id, "task", "task-1", input, f.installation).value;
    expect(f.service.download(f.project.id, saved.id, f.installation).data).toEqual(input.data);
  });

});
