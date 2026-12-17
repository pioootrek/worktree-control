import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IdentityService } from "@/server/modules/identity";
import { exportKnowledgeProject, importKnowledgeProject, KnowledgeAttachmentService, KnowledgeService } from "@/server/modules/knowledge";
import { SqliteStateStore } from "./sqlite-state-store";
import { taskCurrentStateSchema } from "@/shared/contracts/knowledge-task-state";
import { runBackupCommand } from "@/cli/backup-management";
import { resolveAppPaths } from "@/server/paths";
import { KNOWLEDGE_EXPORT_FORMAT_MINIMUM_SCHEMA } from "@/server/modules/knowledge/project-transfer-schema";
import { OPERATOR_PRINCIPAL_VERSION } from "./operator-principal-migration";

const roots:string[]=[]; afterEach(()=>roots.splice(0).forEach(root=>rmSync(root,{recursive:true,force:true})));
type MutableSnapshot={memories:Array<Record<string,unknown>>;attachments:Array<Record<string,unknown>>;requiredPrincipals:string[]};
function rewriteSnapshot(directory:string,change:(snapshot:MutableSnapshot)=>void){const dataPath=join(directory,"project.json"),manifestPath=join(directory,"manifest.json"),snapshot=JSON.parse(readFileSync(dataPath,"utf8")) as MutableSnapshot,manifest=JSON.parse(readFileSync(manifestPath,"utf8")); change(snapshot); const data=Buffer.from(JSON.stringify(snapshot)); writeFileSync(dataPath,data); manifest.data.size=data.byteLength; manifest.data.sha256=createHash("sha256").update(data).digest("hex"); writeFileSync(manifestPath,JSON.stringify(manifest));}
function fixture(root:string){
  const ids=["00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002","project-1","thread-1","reply-1","task-1","relation-1","memory-1","attachment-1","temporary-1"];
  let next=0; const id=()=>ids[next++]!; const store=new SqliteStateStore(join(root,"state.sqlite3")); const identity=new IdentityService(store,()=>"2026-09-14T10:00:00.000Z",id,()=>"a".repeat(64));
  const token=identity.bootstrapOwnerSession().token,owner=identity.authenticateBearer(token); const project=identity.createKnowledgeProject({name:"Portable"},owner);
  identity.setKnowledgeGrant({principalId:owner.principalId,projectId:project.id,permissions:["knowledge:read","knowledge:write","knowledge:approve","knowledge:export","knowledge:import","attachments:read","attachments:write"]},owner);
  const knowledge=new KnowledgeService(store,identity,()=>"2026-09-14T10:00:00.000Z",id); const thread=knowledge.createThread(project.id,{title:"Decision","body":"Keep knowledge separate."},{idempotencyKey:"thread"},owner).value;
  knowledge.createReply(project.id,thread.id,{body:"Agreed."},{idempotencyKey:"reply"},owner); const task=knowledge.createTaskFromThread(project.id,thread.id,{title:"Implement","description":"Round trip","priority":"now"},{idempotencyKey:"task"},owner).value.task;
  knowledge.execute({operation:"create_memory",input:{projectId:project.id,idempotencyKey:"memory",title:"Boundary",body:"No runtime state",category:"decision",tags:["k5"],legacyId:null,sources:[{kind:"task",id:task.id,revision:task.revision}]}},owner);
  const attachmentDirectory=join(root,"knowledge-attachments"); new KnowledgeAttachmentService(store,identity,attachmentDirectory,undefined,()=>"2026-09-14T10:00:00.000Z",id).upload(project.id,"task",task.id,{filename:"proof.txt",mediaType:"text/plain",data:Buffer.from("evidence"),idempotencyKey:"attachment"},owner);
  return {store,identity,owner,token,project,attachmentDirectory};
}

/** A fresh installation whose owner has the source fixture's owner ID, so every legacy author of an export exists there. */
function target(root:string){
  let n=0; const ids=["00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002"]; const store=new SqliteStateStore(join(root,"state.sqlite3")); const identity=new IdentityService(store,undefined,()=>ids[n++]!,()=>"a".repeat(64));
  return {store,identity,owner:identity.authenticateBearer(identity.bootstrapOwnerSession().token)};
}

describe("logical knowledge project transfer",()=>{
  it("round-trips one project without runtime state, grants or credentials",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"knowledge-export-source-")),targetRoot=mkdtempSync(join(tmpdir(),"knowledge-export-target-")); roots.push(sourceRoot,targetRoot);
    const source=fixture(sourceRoot), destination=join(sourceRoot,"portable-project"); const manifest=exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.owner,{applicationVersion:"test"});
    expect(manifest.counts).toMatchObject({threads:1,replies:1,tasks:1,memories:1,relations:1,attachments:1});
    // No reserved operator author: the version older builds read.
    expect(manifest.formatVersion).toBe(1);
    const sourceSnapshot=source.store.exportKnowledgeProject(source.project.id); source.store.close();
    let n=0; const ids=["00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002"]; const targetStore=new SqliteStateStore(join(targetRoot,"state.sqlite3")); const targetIdentity=new IdentityService(targetStore,undefined,()=>ids[n++]!,()=>"a".repeat(64)); const targetOwner=targetIdentity.authenticateBearer(targetIdentity.bootstrapOwnerSession().token);
    targetStore.saveKnowledgeProject({id:"existing-project",name:"Existing",status:"active",revision:1,createdAt:"2026-09-14T09:00:00.000Z",updatedAt:"2026-09-14T09:00:00.000Z"},targetOwner.principalId);
    targetStore.createThread({id:"existing-thread",projectId:"existing-project",title:"Keep",body:"Untouched",revision:1,createdBy:targetOwner.principalId,createdAt:"2026-09-14T09:00:00.000Z",updatedAt:"2026-09-14T09:00:00.000Z"},{actor:targetOwner,projectId:"existing-project",idempotencyKey:"existing",requestHash:"0".repeat(64)});
    const existing=targetStore.exportKnowledgeProject("existing-project"); importKnowledgeProject(targetStore,targetIdentity,destination,join(targetRoot,"knowledge-attachments"),targetOwner);
    expect(targetStore.exportKnowledgeProject(source.project.id)).toEqual(sourceSnapshot); expect(targetStore.exportKnowledgeProject("existing-project")).toEqual(existing);
    expect(targetStore.listProjects()).toEqual([]); expect(targetStore.listKnowledgeProjectGrants(targetOwner.principalId)).toEqual([]);
    const importedObject=join(targetRoot,"knowledge-attachments",createHash("sha256").update("evidence").digest("hex").slice(0,2),createHash("sha256").update("evidence").digest("hex"));
    expect(readFileSync(importedObject,"utf8")).toBe("evidence"); expect(statSync(importedObject).mode&0o777).toBe(0o600);
    targetStore.close();
  });

  it("rejects tampering and a project collision without changing existing knowledge",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-export-invalid-")); roots.push(root); const f=fixture(root), destination=join(root,"export"); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.owner,{applicationVersion:"test"});
    const data=join(destination,"project.json"), original=readFileSync(data); writeFileSync(data,Buffer.concat([original,Buffer.from(" ")]));
    expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.owner)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    writeFileSync(data,original); expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.owner)).toThrowError(expect.objectContaining({code:"invalid_request"})); expect(f.store.listThreads(f.project.id,25,0).items).toHaveLength(1); f.store.close();
    expect(existsSync(destination)).toBe(true);
  });

  it("rejects archived project snapshots instead of importing an inaccessible project",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-import-archived-")); roots.push(root); const f=fixture(root),destination=join(root,"export"); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.owner,{applicationVersion:"test"});
    rewriteSnapshot(destination,snapshot=>{(snapshot as MutableSnapshot&{project:{status:string}}).project.status="archived";});
    expect(()=>importKnowledgeProject(f.store,f.identity,destination,join(root,"imported-attachments"),f.owner)).toThrowError(expect.objectContaining({code:"invalid_request",message:"Archived knowledge projects cannot be imported."})); f.store.close();
  });

  it("exports a project through the offline owner CLI command",async()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-export-cli-")); roots.push(root); const f=fixture(root),destination=join(root,"cli-export"),lines:string[]=[]; f.store.close();
    await runBackupCommand(["export-project",f.project.id,destination],resolveAppPaths(root,join(root,"state")),"test",line=>lines.push(line),{WORKTREE_CONTROL_OWNER_TOKEN:f.token});
    expect(existsSync(join(destination,"manifest.json"))).toBe(true); expect(JSON.parse(lines[0]!)).toMatchObject({projectId:f.project.id,formatVersion:1});
  });

  it("rejects revoked and expired owner sessions before reading the package",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-import-auth-")); roots.push(root); let now="2026-09-14T10:00:00.000Z",next=0; const ids=["10000000-0000-4000-8000-000000000001","10000000-0000-4000-8000-000000000002"];
    const store=new SqliteStateStore(join(root,"state.sqlite3")),identity=new IdentityService(store,()=>now,()=>ids[next++]!,()=>"b".repeat(64)),issued=identity.bootstrapOwnerSession({sessionLifetimeSeconds:60}),actor=identity.authenticateBearer(issued.token);
    store.revokeCredential(actor.credentialId,now,actor.principalId); expect(()=>importKnowledgeProject(store,identity,join(root,"missing"),join(root,"attachments"),actor)).toThrowError(expect.objectContaining({code:"invalid_credential"})); store.close();
    const expiryRoot=mkdtempSync(join(tmpdir(),"knowledge-import-expiry-")); roots.push(expiryRoot); next=0; now="2026-09-14T10:00:00.000Z"; const expiringStore=new SqliteStateStore(join(expiryRoot,"state.sqlite3")),expiringIdentity=new IdentityService(expiringStore,()=>now,()=>ids[next++]!,()=>"c".repeat(64)),expiring=expiringIdentity.bootstrapOwnerSession({sessionLifetimeSeconds:60}),expiringActor=expiringIdentity.authenticateBearer(expiring.token); now="2026-09-14T10:02:00.000Z";
    expect(()=>importKnowledgeProject(expiringStore,expiringIdentity,join(expiryRoot,"missing"),join(expiryRoot,"attachments"),expiringActor)).toThrowError(expect.objectContaining({code:"invalid_credential"})); expiringStore.close();
  });

  it("validates nested JSON and attachment record limits",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-import-schema-")); roots.push(root); const f=fixture(root),destination=join(root,"export"); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.owner,{applicationVersion:"test"});
    rewriteSnapshot(destination,snapshot=>{snapshot.memories[0].tags_json="not json";}); expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.owner)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    rmSync(destination,{recursive:true}); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.owner,{applicationVersion:"test"}); rewriteSnapshot(destination,snapshot=>{const attachment=snapshot.attachments[0]; snapshot.attachments=Array.from({length:5001},(_,index)=>({...attachment,id:`attachment-${index}`})); snapshot.requiredPrincipals=[f.owner.principalId];});
    const manifestPath=join(destination,"manifest.json"),manifest=JSON.parse(readFileSync(manifestPath,"utf8")); manifest.counts.attachments=5001; writeFileSync(manifestPath,JSON.stringify(manifest)); expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.owner)).toThrowError(expect.objectContaining({code:"limit_exceeded"})); f.store.close();
  });

  it("rejects conflicting sizes on references sharing one declared hash", () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-import-conflict-")); roots.push(root);
    const f = fixture(root), destination = join(root, "export");
    try {
      exportKnowledgeProject(f.store, f.identity, f.project.id, destination, f.attachmentDirectory, f.owner, { applicationVersion: "test" });
      rewriteSnapshot(destination, snapshot => { snapshot.attachments.unshift({ ...snapshot.attachments[0], id: "conflicting-reference", size: 1 }); });
      const manifestPath = join(destination, "manifest.json"), manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.counts.attachments = 2; writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => importKnowledgeProject(f.store, f.identity, destination, f.attachmentDirectory, f.owner)).toThrowError(expect.objectContaining({ code: "invalid_request", message: "Conflicting attachment metadata in project snapshot." }));
      expect(f.store.exportKnowledgeProject(f.project.id)!.attachments).toHaveLength(1);
    } finally { f.store.close(); }
  });

  it("retains durable objects when database publication fails",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"knowledge-import-rollback-source-")),targetRoot=mkdtempSync(join(tmpdir(),"knowledge-import-rollback-target-")); roots.push(sourceRoot,targetRoot); const source=fixture(sourceRoot),destination=join(sourceRoot,"export"); exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.owner,{applicationVersion:"test"}); source.store.close();
    // The target knows every author (the same owner ID), so the import passes its checks and publishes the object; the
    // database publication then fails on a project that already exists there, and the published object is kept.
    const {store,identity,owner:actor}=target(targetRoot),attachments=join(targetRoot,"knowledge-attachments"),sha=createHash("sha256").update("evidence").digest("hex");
    store.saveKnowledgeProject({id:source.project.id,name:"Taken",status:"active",revision:1,createdAt:"2026-09-14T09:00:00.000Z",updatedAt:"2026-09-14T09:00:00.000Z"},actor.principalId);
    expect(()=>importKnowledgeProject(store,identity,destination,attachments,actor)).toThrowError(expect.objectContaining({code:"invalid_request",message:"Knowledge project already exists or has an invalid ID."})); expect(existsSync(join(attachments,sha.slice(0,2),sha))).toBe(true); expect(store.getKnowledgeProject(source.project.id)).toMatchObject({name:"Taken"}); store.close();
  });

  it("refuses a missing historical author before publishing any attachment",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"knowledge-import-author-source-")),targetRoot=mkdtempSync(join(tmpdir(),"knowledge-import-author-target-")); roots.push(sourceRoot,targetRoot); const source=fixture(sourceRoot),destination=join(sourceRoot,"export"); exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.owner,{applicationVersion:"test"}); source.store.close();
    let next=0; const ids=["20000000-0000-4000-8000-000000000001","20000000-0000-4000-8000-000000000002"],store=new SqliteStateStore(join(targetRoot,"state.sqlite3")),identity=new IdentityService(store,undefined,()=>ids[next++]!,()=>"d".repeat(64)),actor=identity.authenticateBearer(identity.bootstrapOwnerSession().token),attachments=join(targetRoot,"knowledge-attachments");
    expect(()=>importKnowledgeProject(store,identity,destination,attachments,actor)).toThrowError(expect.objectContaining({code:"invalid_request",message:`Required historical principal is missing: ${source.owner.principalId}`}));
    expect(existsSync(attachments)).toBe(false); expect(store.getKnowledgeProject(source.project.id)).toBeNull(); store.close();
  });
});

/**
 * S2-2: project exports carry the reserved operator author's provenance in
 * format 2; format 1 keeps its closed methods and never names the reserved ID.
 * Imported authorship is attribution only. Every tampered export below has its
 * data size and hash recomputed, so the refusal comes from the provenance rule
 * and not from the integrity check, and each refusal leaves the target's
 * projects, history and attachments as they were.
 */
describe("operator provenance in project transfer",()=>{
  type Row=Record<string,unknown>; type Snapshot={threads:Row[];tasks:Row[];memories:Row[];history:Row[];requiredPrincipals:string[]};
  const OPERATOR="operator", AT="2026-09-14T10:00:00.000Z";
  /** Rewrites the data and manifest of an export, recomputing the data's size and hash. */
  const rewrite=(directory:string,change:(snapshot:Snapshot,manifest:Row&{counts:Record<string,number>})=>void)=>{
    const dataPath=join(directory,"project.json"),manifestPath=join(directory,"manifest.json"),snapshot=JSON.parse(readFileSync(dataPath,"utf8")) as Snapshot,manifest=JSON.parse(readFileSync(manifestPath,"utf8"));
    change(snapshot,manifest); const data=Buffer.from(JSON.stringify(snapshot)); writeFileSync(dataPath,data);
    manifest.data.size=data.byteLength; manifest.data.sha256=createHash("sha256").update(data).digest("hex"); writeFileSync(manifestPath,JSON.stringify(manifest));
  };
  /** The source fixture plus one thread written by the reserved operator through the private socket, as `knowledge.create_thread` writes it. */
  const operatorSource=(root:string)=>{
    const source=fixture(root);
    source.store.knowledgeThreadWriter().createThread({id:"operator-thread",projectId:source.project.id,title:"From the socket",body:"Local write.",revision:1,createdBy:OPERATOR,createdAt:AT,updatedAt:AT},
      {principalId:OPERATOR,authenticationMethod:"local_socket"});
    return source;
  };
  const exported=(source:ReturnType<typeof fixture>,root:string)=>{const destination=join(root,"export"); return {destination,manifest:exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.owner,{applicationVersion:"test"})};};
  const sha=createHash("sha256").update("evidence").digest("hex");
  /** A target with the source owner's ID; `refused` asserts a refusal with no project, attachment or principal change. */
  const world=(root:string)=>{
    const t=target(root), attachments=join(root,"knowledge-attachments");
    const principals=()=>({accounts:t.store.listPrincipals(),operator:t.store.knowledgeThreadWriter().principal(OPERATOR),credentials:t.store.listPrincipalCredentials(OPERATOR),grants:t.store.listKnowledgeProjectGrants(OPERATOR)});
    const before=principals();
    const run=(destination:string)=>importKnowledgeProject(t.store,t.identity,destination,attachments,t.owner);
    const refused=(destination:string,message:string)=>{
      expect(()=>run(destination)).toThrowError(expect.objectContaining({code:"invalid_request",message}));
      expect(t.store.getKnowledgeProject("project-1")).toBeNull(); expect(existsSync(join(attachments,sha.slice(0,2),sha))).toBe(false); expect(principals()).toEqual(before);
    };
    return {...t,attachments,principals,before,run,refused};
  };
  const state=(writtenBy:{principalId:string;authenticationMethod:string})=>JSON.stringify({changeNote:"Imported state.",outcome:{known:false},blockers:{known:false},nextStep:{known:false},ownerDecision:{state:"not_needed"},
    delivery:{merge:{known:false},ci:{known:false},review:{known:false},evidence:{known:false},deploy:{known:false}},formatVersion:1,taskRevision:1,statusAtWrite:"open",writtenAt:AT,writtenBy});

  it("exports operator authorship as format 2 and imports it as provenance only, with no principal, credential or grant",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-export-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-export-target-")); roots.push(sourceRoot,targetRoot);
    const source=operatorSource(sourceRoot),{destination,manifest}=exported(source,sourceRoot);
    expect(manifest.formatVersion).toBe(2); expect(manifest.counts.threads).toBe(2);
    const snapshot=source.store.exportKnowledgeProject(source.project.id)!; source.store.close();
    expect(snapshot.requiredPrincipals).toEqual([source.owner.principalId,OPERATOR].sort());
    expect(snapshot.history.filter(entry=>entry.principal_id===OPERATOR).map(entry=>[entry.record_id,entry.operation,entry.authentication_method])).toEqual([["operator-thread","created","local_socket"]]);
    const w=world(targetRoot);
    expect(w.run(destination).formatVersion).toBe(2);
    expect(w.store.exportKnowledgeProject(source.project.id)).toEqual(snapshot);
    // The import bound nothing to the reserved row and created no principal: attribution, not authority.
    expect(w.principals()).toEqual(w.before);
    expect(w.before.operator).toEqual({kind:"operator",status:"active"}); expect(w.before.credentials).toEqual([]); expect(w.before.grants).toEqual([]);
    expect(w.store.getPrincipal(OPERATOR)).toBeNull(); expect(w.before.accounts.map(each=>each.id)).not.toContain(OPERATOR);
    expect(w.store.listHistory(source.project.id,"thread","operator-thread",25,0).items.map(entry=>[entry.principalId,entry.authenticationMethod])).toEqual([[OPERATOR,"local_socket"]]);
    w.store.close();
  });

  it("round-trips a task state written by the operator under the lock, and refuses a writer that breaks the pairing either way",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-state-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-state-target-")); roots.push(sourceRoot,targetRoot);
    const source=operatorSource(sourceRoot),{destination}=exported(source,sourceRoot); source.store.close();
    const w=world(targetRoot);
    for (const writtenBy of [{principalId:OPERATOR,authenticationMethod:"none"},{principalId:OPERATOR,authenticationMethod:"owner_session"},{principalId:source.owner.principalId,authenticationMethod:"local_lock"},
      {principalId:source.owner.principalId,authenticationMethod:"local_socket"},{principalId:OPERATOR,authenticationMethod:"operator_session"}]) {
      rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state(writtenBy);});
      w.refused(destination,"Knowledge project snapshot is invalid.");
    }
    rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:OPERATOR,authenticationMethod:"local_lock"});});
    w.run(destination);
    const stored=taskCurrentStateSchema.safeParse(JSON.parse(w.store.getTaskStateJson(source.project.id,"task-1")!));
    expect(stored.success).toBe(true); expect(stored.data?.writtenBy).toEqual({principalId:OPERATOR,authenticationMethod:"local_lock"});
    w.store.close();
  });

  it("refuses history that pairs the reserved ID and a local method inconsistently, in format 2",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-history-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-history-target-")); roots.push(sourceRoot,targetRoot);
    const source=operatorSource(sourceRoot),{destination}=exported(source,sourceRoot); const owner=source.owner.principalId; source.store.close();
    const w=world(targetRoot);
    const operatorRow=(snapshot:Snapshot)=>snapshot.history.find(entry=>entry.principal_id===OPERATOR)!;
    rewrite(destination,snapshot=>{operatorRow(snapshot).authentication_method="none";});
    w.refused(destination,"Knowledge export history attributes the reserved operator author inconsistently.");
    rewrite(destination,snapshot=>{const row=operatorRow(snapshot); row.authentication_method="installation_token";});
    w.refused(destination,"Knowledge export history attributes the reserved operator author inconsistently.");
    rewrite(destination,snapshot=>{const row=operatorRow(snapshot); row.authentication_method="local_socket"; snapshot.history.find(entry=>entry.principal_id===owner)!.authentication_method="local_lock";});
    w.refused(destination,"Knowledge export history attributes the reserved operator author inconsistently.");
    // Not a method at all: the schema refuses it before the pairing rule.
    rewrite(destination,snapshot=>{snapshot.history.find(entry=>entry.principal_id===owner)!.authentication_method="local_root";});
    w.refused(destination,"Knowledge project snapshot is invalid.");
    w.store.close();
  });

  it("refuses an approval by the reserved operator author in any form",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-approval-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-approval-target-")); roots.push(sourceRoot,targetRoot);
    const source=operatorSource(sourceRoot),{destination}=exported(source,sourceRoot); source.store.close();
    const w=world(targetRoot), message="Knowledge export records an approval by the reserved operator author, which never approves.";
    rewrite(destination,snapshot=>{snapshot.memories[0]!.approval_json=JSON.stringify({revision:1,principalId:OPERATOR,approvedAt:AT});});
    w.refused(destination,message);
    rewrite(destination,snapshot=>{snapshot.memories[0]!.approval_json=null; snapshot.history.push({...snapshot.history.find(entry=>entry.record_kind==="memory")!,ordinal:snapshot.history.length+1,operation:"approved",principal_id:OPERATOR,authentication_method:"local_socket"});},);
    expect(()=>w.run(destination)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    // With the count in the manifest kept in step, the refusal is the approval rule's.
    rewrite(destination,(snapshot,manifest)=>{manifest.counts.history=snapshot.history.length;});
    w.refused(destination,message);
    w.store.close();
  });

  it("refuses a format 1 export that names the reserved ID: before schema 56 that author is ambiguous, and nothing is relabelled",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-v1-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-v1-target-")); roots.push(sourceRoot,targetRoot);
    const source=fixture(sourceRoot),{destination,manifest}=exported(source,sourceRoot); const owner=source.owner.principalId; source.store.close();
    expect(manifest.formatVersion).toBe(1);
    const w=world(targetRoot), ambiguous="A version 1 knowledge export names the reserved operator ID; its author is ambiguous and is not imported.";
    const variants:Array<(snapshot:Snapshot)=>void>=[
      // A pre-56 principal called operator authored a thread with an agent token.
      snapshot=>{snapshot.threads[0]!.created_by=OPERATOR; snapshot.history.find(entry=>entry.record_kind==="thread")!.principal_id=OPERATOR;
        snapshot.history.find(entry=>entry.record_kind==="thread")!.authentication_method="agent_token"; snapshot.requiredPrincipals=[owner,OPERATOR].sort();},
      snapshot=>{snapshot.memories[0]!.approval_json=JSON.stringify({revision:1,principalId:OPERATOR,approvedAt:AT}); snapshot.requiredPrincipals=[owner,OPERATOR].sort();},
      snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:OPERATOR,authenticationMethod:"local_lock"});},
    ];
    const pristine=["project.json","manifest.json"].map(file=>[join(destination,file),readFileSync(join(destination,file))] as const);
    for (const change of variants) { for (const [file,bytes] of pristine) writeFileSync(file,bytes); rewrite(destination,change); w.refused(destination,ambiguous); }
    // The untouched format 1 export still imports: older exports stay readable.
    for (const [file,bytes] of pristine) writeFileSync(file,bytes);
    expect(w.run(destination).formatVersion).toBe(1);
    w.store.close();
  });

  it("refuses a task-state writer ID the state's schema would trim, in either format, so nothing is read as another author",()=>{
    const v1Root=mkdtempSync(join(tmpdir(),"operator-padded-v1-")),v2Root=mkdtempSync(join(tmpdir(),"operator-padded-v2-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-padded-target-")); roots.push(v1Root,v2Root,targetRoot);
    const v1Source=fixture(v1Root),v1=exported(v1Source,v1Root); const owner=v1Source.owner.principalId; v1Source.store.close();
    const v2Source=operatorSource(v2Root),v2=exported(v2Source,v2Root); v2Source.store.close();
    expect([v1.manifest.formatVersion,v2.manifest.formatVersion]).toEqual([1,2]);
    const w=world(targetRoot), ambiguous="A knowledge export task state names its writer with an ID that is not exact; the writer is ambiguous and is not relabelled.";
    // The regression: format 1 with only a padded operator writer under the lock; the state's schema reads it as the reserved author.
    const padded=state({principalId:" operator ",authenticationMethod:"local_lock"});
    expect(taskCurrentStateSchema.parse(JSON.parse(padded)).writtenBy).toEqual({principalId:OPERATOR,authenticationMethod:"local_lock"});
    const writers=[{principalId:" operator ",authenticationMethod:"local_lock"},{principalId:"operator\t",authenticationMethod:"local_socket"},{principalId:`${owner} `,authenticationMethod:"owner_session"},{principalId:`\n${owner}`,authenticationMethod:"none"}];
    for (const {destination} of [v1,v2]) {
      const pristine=["project.json","manifest.json"].map(file=>[join(destination,file),readFileSync(join(destination,file))] as const);
      for (const writtenBy of writers) {
        for (const [file,bytes] of pristine) writeFileSync(file,bytes);
        rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state(writtenBy);});
        w.refused(destination,ambiguous);
        expect(w.store.getTaskStateJson("project-1","task-1")).toBeUndefined();
      }
      for (const [file,bytes] of pristine) writeFileSync(file,bytes);
    }
    // Positive control: the exact writer of the same format 1 export imports, and its stored state reads as that writer.
    rewrite(v1.destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:owner,authenticationMethod:"owner_session"});});
    expect(w.run(v1.destination).formatVersion).toBe(1);
    expect(taskCurrentStateSchema.parse(JSON.parse(w.store.getTaskStateJson("project-1","task-1")!)).writtenBy).toEqual({principalId:owner,authenticationMethod:"owner_session"});
    w.store.close();
  });

  it("keeps local methods out of format 1 even when only a task state records one",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-v1-state-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-v1-state-target-")); roots.push(sourceRoot,targetRoot);
    const source=fixture(sourceRoot),{destination}=exported(source,sourceRoot); const owner=source.owner.principalId; source.store.close();
    const w=world(targetRoot);
    for (const method of ["local_lock","local_socket"]) {
      rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:OPERATOR,authenticationMethod:method});});
      w.refused(destination,"A version 1 knowledge export names the reserved operator ID; its author is ambiguous and is not imported.");
      // Another writer with a local method breaks the state's own pairing.
      rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:owner,authenticationMethod:method});});
      w.refused(destination,"Knowledge project snapshot is invalid.");
    }
    w.store.close();
  });

  it("checks that every task-state writer exists before any effect, though required principals never listed writers",()=>{
    const v1Root=mkdtempSync(join(tmpdir(),"operator-writer-v1-")),v2Root=mkdtempSync(join(tmpdir(),"operator-writer-v2-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-writer-target-")); roots.push(v1Root,v2Root,targetRoot);
    const v1Source=fixture(v1Root),v1=exported(v1Source,v1Root); v1Source.store.close();
    const v2Source=operatorSource(v2Root),v2=exported(v2Source,v2Root); v2Source.store.close();
    const w=world(targetRoot), writer={principalId:"agent-writer",authenticationMethod:"agent_token"};
    for (const {destination} of [v1,v2]) {
      rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state(writer);});
      expect((JSON.parse(readFileSync(join(destination,"project.json"),"utf8")) as Snapshot).requiredPrincipals).not.toContain("agent-writer");
      w.refused(destination,"Required historical principal is missing: agent-writer");
    }
    // Positive control: once the writer exists the same format 1 export imports unchanged, its required principals still without the writer.
    w.store.saveRemotePrincipal({id:"agent-writer",kind:"agent",status:"active"},"fixture");
    expect(w.run(v1.destination).formatVersion).toBe(1);
    expect(taskCurrentStateSchema.parse(JSON.parse(w.store.getTaskStateJson("project-1","task-1")!)).writtenBy).toEqual(writer);
    expect(w.store.exportKnowledgeProject("project-1")!.requiredPrincipals).not.toContain("agent-writer");
    w.store.close();
  });

  it("refuses a format 2 manifest that claims a source schema before 56; format 1 from an older source still imports",()=>{
    const v1Root=mkdtempSync(join(tmpdir(),"operator-schema-v1-")),v2Root=mkdtempSync(join(tmpdir(),"operator-schema-v2-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-schema-target-")); roots.push(v1Root,v2Root,targetRoot);
    expect(KNOWLEDGE_EXPORT_FORMAT_MINIMUM_SCHEMA).toEqual({1:1,2:OPERATOR_PRINCIPAL_VERSION});
    const v1Source=fixture(v1Root),v1=exported(v1Source,v1Root); v1Source.store.close();
    const v2Source=operatorSource(v2Root),v2=exported(v2Source,v2Root); v2Source.store.close();
    expect(v2.manifest.schemaVersion).toBeGreaterThanOrEqual(OPERATOR_PRINCIPAL_VERSION);
    const w=world(targetRoot);
    for (const schemaVersion of [OPERATOR_PRINCIPAL_VERSION-1,49,1]) {
      rewrite(v2.destination,(_snapshot,manifest)=>{manifest.schemaVersion=schemaVersion;});
      w.refused(v2.destination,`Knowledge export format 2 requires source schema ${OPERATOR_PRINCIPAL_VERSION} or later.`);
    }
    // Above the target's own ceiling every format is unsupported, as before.
    rewrite(v2.destination,(_snapshot,manifest)=>{manifest.schemaVersion=w.store.schemaVersion()+1;});
    w.refused(v2.destination,"Unsupported knowledge export version.");
    rewrite(v1.destination,(_snapshot,manifest)=>{manifest.schemaVersion=49;});
    expect(w.run(v1.destination)).toMatchObject({formatVersion:1,schemaVersion:49});
    w.store.close();
  });

  it("exports with the importer's rules: a task state's local method alone selects format 2, and a refused author is never written",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-export-rules-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-export-rules-target-")); roots.push(sourceRoot,targetRoot);
    const source=fixture(sourceRoot);
    /** The real store's snapshot with one change, through the readers the export uses. */
    const changed=(change:(snapshot:Snapshot)=>void)=>({schemaVersion:()=>source.store.schemaVersion(),exportKnowledgeProject:(id:string)=>{const snapshot=source.store.exportKnowledgeProject(id)!; change(snapshot as unknown as Snapshot); return snapshot;}});
    const exportWith=(change:(snapshot:Snapshot)=>void,name:string)=>{const destination=join(sourceRoot,name); return {destination,run:()=>exportKnowledgeProject(changed(change),source.identity,source.project.id,destination,source.attachmentDirectory,source.owner,{applicationVersion:"test"})};};
    const refusals:Array<[string,(snapshot:Snapshot)=>void,string]>=[
      ["padded",snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:" operator ",authenticationMethod:"local_lock"});},"A knowledge export task state names its writer with an ID that is not exact; the writer is ambiguous and is not relabelled."],
      ["approval",snapshot=>{snapshot.memories[0]!.approval_json=JSON.stringify({revision:1,principalId:OPERATOR,approvedAt:AT}); snapshot.requiredPrincipals=[...snapshot.requiredPrincipals,OPERATOR].sort();},"Knowledge export records an approval by the reserved operator author, which never approves."],
      ["history",snapshot=>{snapshot.history[0]!.authentication_method="local_socket";},"Knowledge export history attributes the reserved operator author inconsistently."],
      ["history-method",snapshot=>{snapshot.history[0]!.authentication_method="local_root";},"Knowledge export history records an authentication method that Knowledge does not record."],
    ];
    // A task state the importer's schema would refuse: a writer that breaks the pairing either way, a method Knowledge does not record, or no state at all.
    const unreadable="A knowledge export task state is not readable by its own schema, which pairs its writer with its method; it is not exported.";
    const owner=source.owner.principalId;
    const states:Array<[string,string]>=[
      ["operator-none",state({principalId:OPERATOR,authenticationMethod:"none"})],["operator-owner-session",state({principalId:OPERATOR,authenticationMethod:"owner_session"})],
      ["owner-lock",state({principalId:owner,authenticationMethod:"local_lock"})],["owner-socket",state({principalId:owner,authenticationMethod:"local_socket"})],
      ["operator-session",state({principalId:OPERATOR,authenticationMethod:"operator_session"})],["owner-unknown",state({principalId:owner,authenticationMethod:"local_root"})],
      ["not-json","{"],
    ];
    for (const [name,stored] of states) refusals.push([`state-${name}`,snapshot=>{snapshot.tasks[0]!.current_state_json=stored;},unreadable]);
    for (const [name,change,message] of refusals) {
      const attempt=exportWith(change,name);
      expect(attempt.run,name).toThrowError(expect.objectContaining({code:"invalid_request",message}));
      expect(existsSync(attempt.destination),name).toBe(false);
      expect(readdirSync(sourceRoot).filter(entry=>entry.includes(".partial-")),name).toEqual([]);
    }
    // Positive control: an exact writer with its own method stays format 1, as before.
    const ownState=exportWith(snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:owner,authenticationMethod:"owner_session"});},"owner-state");
    expect(ownState.run().formatVersion).toBe(1);
    // The only operator provenance is a task state written under the lock: format 2, and the target imports it.
    const lock=exportWith(snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:OPERATOR,authenticationMethod:"local_lock"});},"lock");
    expect(lock.run().formatVersion).toBe(2);
    expect((JSON.parse(readFileSync(join(lock.destination,"project.json"),"utf8")) as Snapshot).requiredPrincipals).toEqual([source.owner.principalId]);
    source.store.close();
    const w=world(targetRoot);
    expect(w.run(lock.destination).formatVersion).toBe(2);
    expect(taskCurrentStateSchema.parse(JSON.parse(w.store.getTaskStateJson("project-1","task-1")!)).writtenBy).toEqual({principalId:OPERATOR,authenticationMethod:"local_lock"});
    expect(w.principals()).toEqual(w.before);
    w.store.close();
  });

  it("reads formats 1 and 2 only: another version is unsupported, and format 1 keeps its closed methods",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-version-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-version-target-")); roots.push(sourceRoot,targetRoot);
    const source=operatorSource(sourceRoot),{destination}=exported(source,sourceRoot); source.store.close();
    const w=world(targetRoot);
    for (const version of [3,99]) { rewrite(destination,(_snapshot,manifest)=>{manifest.formatVersion=version;}); w.refused(destination,"Unsupported knowledge export version."); }
    for (const version of [0,"2",null]) { rewrite(destination,(_snapshot,manifest)=>{manifest.formatVersion=version;}); w.refused(destination,"Invalid knowledge export manifest."); }
    // The same operator data labelled format 1: its local method is outside format 1, never read as installation or none.
    rewrite(destination,(_snapshot,manifest)=>{manifest.formatVersion=1;});
    w.refused(destination,"Knowledge project snapshot is invalid.");
    rewrite(destination,(_snapshot,manifest)=>{manifest.formatVersion=2;});
    expect(w.run(destination).formatVersion).toBe(2);
    w.store.close();
  });
});
