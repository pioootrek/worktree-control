// test-tier: heavy (many migrated SQLite stores, offline CLI export)
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scopedAgent, tokenModeIdentity } from "./fixtures/token-mode-identity";
import { assessTaskState, exportKnowledgeProject, importKnowledgeProject, OWNER_CONSENT_METHODS, runKnowledgeContent, type KnowledgeTask } from "@/server/modules/knowledge";
import { KnowledgeAttachmentService } from "@/server/modules/knowledge/legacy-attachment-fixture";
import { knowledgeContent } from "./fixtures/knowledge-content-fixture";
import { SqliteStateStore } from "./sqlite-state-store";
import { taskCurrentStateSchema } from "@/shared/contracts/knowledge-task-state";
import { parseKnowledgeContent, type KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import { OPERATOR_PROVENANCE_METHODS, type KnowledgeProvenanceMethod } from "@/shared/contracts/operator-provenance";
import { runBackupCommand } from "@/cli/backup-management";
import { resolveAppPaths } from "@/server/paths";
import { KNOWLEDGE_EXPORT_FORMAT_MINIMUM_SCHEMA } from "@/server/modules/knowledge/project-transfer-schema";
import { OPERATOR_PRINCIPAL_VERSION } from "./operator-principal-migration";

const roots:string[]=[]; afterEach(()=>roots.splice(0).forEach(root=>rmSync(root,{recursive:true,force:true})));
type MutableSnapshot={memories:Array<Record<string,unknown>>;attachments:Array<Record<string,unknown>>;requiredPrincipals:string[]};
function rewriteSnapshot(directory:string,change:(snapshot:MutableSnapshot)=>void){const dataPath=join(directory,"project.json"),manifestPath=join(directory,"manifest.json"),snapshot=JSON.parse(readFileSync(dataPath,"utf8")) as MutableSnapshot,manifest=JSON.parse(readFileSync(manifestPath,"utf8")); change(snapshot); const data=Buffer.from(JSON.stringify(snapshot)); writeFileSync(dataPath,data); manifest.data.size=data.byteLength; manifest.data.sha256=createHash("sha256").update(data).digest("hex"); writeFileSync(manifestPath,JSON.stringify(manifest));}
/** The author of every record of the source fixture: a scoped agent, established through the store with the same ID everywhere. */
const WRITER="transfer-writer";
/** A historical owner's ID; since step 57 that principal is a human account, and its owner-session authorship stays as written. */
const FORMER_OWNER="former-owner";
function fixture(root:string){
  // The project takes the first ID and the writer's token credential (a UUID) the second.
  const ids=["project-1","00000000-0000-4000-8000-000000000002","thread-1","reply-1","task-1","relation-1","memory-1","attachment-1","temporary-1"];
  let next=0; const id=()=>ids[next++]!; const store=new SqliteStateStore(join(root,"state.sqlite3")); const accounts=tokenModeIdentity(store,()=>"2026-09-14T10:00:00.000Z",id,()=>"a".repeat(64)),{identity,installation,installationToken:token}=accounts;
  const project=identity.createKnowledgeProject({name:"Portable"},installation);
  const writer=scopedAgent(store,accounts,{id:WRITER,projectId:project.id,permissions:["knowledge:read","knowledge:write","knowledge:export","knowledge:import","attachments:read","attachments:write"]}).actor;
  // The records as the operations path writes them (D3-2b), with the writer as the author the runner hands the domain.
  const knowledge=knowledgeContent(store,{author:{principalId:WRITER,authenticationMethod:"agent_token"},clock:()=>"2026-09-14T10:00:00.000Z",id}); const thread=knowledge.thread({projectId:project.id,title:"Decision",body:"Keep knowledge separate."});
  knowledge.run("create_reply",{projectId:project.id,threadId:thread.id,body:"Agreed."}); const task=knowledge.run<{value:{task:KnowledgeTask}}>("task_from_thread",{projectId:project.id,threadId:thread.id,title:"Implement",description:"Round trip",priority:"now"}).value.task;
  knowledge.run("create_memory",{projectId:project.id,title:"Boundary",body:"No runtime state",category:"decision",tags:["k5"],legacyId:null,sources:[{kind:"task",id:task.id,revision:task.revision}]});
  const attachmentDirectory=join(root,"knowledge-attachments"); new KnowledgeAttachmentService(store,identity,attachmentDirectory,undefined,()=>"2026-09-14T10:00:00.000Z",id).upload(project.id,"task",task.id,{filename:"proof.txt",mediaType:"text/plain",data:Buffer.from("evidence"),idempotencyKey:"attachment"},writer);
  return {store,identity,installation,writer,token,project,attachmentDirectory};
}

/**
 * A fresh token-mode installation that knows the source's author: the writer
 * agent is established through the store, with no grant and no credential.
 * Its installation token imports.
 */
function target(root:string){
  const store=new SqliteStateStore(join(root,"state.sqlite3")); const {identity,installation}=tokenModeIdentity(store);
  store.savePrincipal({id:WRITER,kind:"agent",status:"active"},"fixture");
  return {store,identity,installation};
}

describe("logical knowledge project transfer",()=>{
  it("round-trips one project without runtime state, grants or credentials",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"knowledge-export-source-")),targetRoot=mkdtempSync(join(tmpdir(),"knowledge-export-target-")); roots.push(sourceRoot,targetRoot);
    const source=fixture(sourceRoot), destination=join(sourceRoot,"portable-project"); const manifest=exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.writer,{applicationVersion:"test"});
    expect(manifest.counts).toMatchObject({threads:1,replies:1,tasks:1,memories:1,relations:1,attachments:1});
    // No reserved operator author: the version older builds read.
    expect(manifest.formatVersion).toBe(1);
    const sourceSnapshot=source.store.exportKnowledgeProject(source.project.id); source.store.close();
    const {store:targetStore,identity:targetIdentity,installation:targetInstallation}=target(targetRoot);
    targetStore.saveKnowledgeProject({id:"existing-project",name:"Existing",status:"active",revision:1,createdAt:"2026-09-14T09:00:00.000Z",updatedAt:"2026-09-14T09:00:00.000Z"},targetInstallation.principalId);
    targetStore.createThread({id:"existing-thread",projectId:"existing-project",title:"Keep",body:"Untouched",revision:1,createdBy:targetInstallation.principalId,createdAt:"2026-09-14T09:00:00.000Z",updatedAt:"2026-09-14T09:00:00.000Z"},{actor:targetInstallation,projectId:"existing-project",idempotencyKey:"existing",requestHash:"0".repeat(64)});
    const existing=targetStore.exportKnowledgeProject("existing-project"); importKnowledgeProject(targetStore,targetIdentity,destination,join(targetRoot,"knowledge-attachments"),targetInstallation);
    expect(targetStore.exportKnowledgeProject(source.project.id)).toEqual(sourceSnapshot); expect(targetStore.exportKnowledgeProject("existing-project")).toEqual(existing);
    expect(targetStore.listProjects()).toEqual([]); expect(targetStore.listKnowledgeProjectGrants(WRITER)).toEqual([]); expect(targetStore.listPrincipalCredentials(WRITER)).toEqual([]);
    const importedObject=join(targetRoot,"knowledge-attachments",createHash("sha256").update("evidence").digest("hex").slice(0,2),createHash("sha256").update("evidence").digest("hex"));
    expect(readFileSync(importedObject,"utf8")).toBe("evidence"); expect(statSync(importedObject).mode&0o777).toBe(0o600);
    targetStore.close();
  });

  it("rejects tampering and a project collision without changing existing knowledge",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-export-invalid-")); roots.push(root); const f=fixture(root), destination=join(root,"export"); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.writer,{applicationVersion:"test"});
    const data=join(destination,"project.json"), original=readFileSync(data); writeFileSync(data,Buffer.concat([original,Buffer.from(" ")]));
    expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.installation)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    writeFileSync(data,original); expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.installation)).toThrowError(expect.objectContaining({code:"invalid_request"})); expect(f.store.listThreads(f.project.id,25,0).items).toHaveLength(1); f.store.close();
    expect(existsSync(destination)).toBe(true);
  });

  it("rejects archived project snapshots instead of importing an inaccessible project",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-import-archived-")); roots.push(root); const f=fixture(root),destination=join(root,"export"); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.writer,{applicationVersion:"test"});
    rewriteSnapshot(destination,snapshot=>{(snapshot as MutableSnapshot&{project:{status:string}}).project.status="archived";});
    expect(()=>importKnowledgeProject(f.store,f.identity,destination,join(root,"imported-attachments"),f.installation)).toThrowError(expect.objectContaining({code:"invalid_request",message:"Archived knowledge projects cannot be imported."})); f.store.close();
  });

  it("exports a project through the offline CLI command with the installation token",async()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-export-cli-")); roots.push(root); const f=fixture(root),destination=join(root,"cli-export"),lines:string[]=[]; f.store.close();
    await runBackupCommand(["export-project",f.project.id,destination],resolveAppPaths(root,join(root,"state")),"test",line=>lines.push(line),{WORKTREE_CONTROL_TOKEN:f.token});
    expect(existsSync(join(destination,"manifest.json"))).toBe(true); expect(JSON.parse(lines[0]!)).toMatchObject({projectId:f.project.id,formatVersion:1});
  });

  it("rejects a replaced installation token and revoked or expired credentials before reading the package",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-import-auth-")); roots.push(root); let now="2026-09-14T10:00:00.000Z";
    const store=new SqliteStateStore(join(root,"state.sqlite3")),accounts=tokenModeIdentity(store,()=>now),{identity,installation}=accounts;
    const revoked=scopedAgent(store,accounts,{id:"revoked-agent",label:"revoked"}),expiring=scopedAgent(store,accounts,{id:"expiring-agent",label:"expiring",expiresAt:"2026-09-14T10:01:00.000Z"});
    // Historical agent tokens, revoked by the installation actor through the test-only writer (D3-1c).
    accounts.agentTokens.revoke(revoked.credential.id); now="2026-09-14T10:02:00.000Z";
    // Rotation replaces the installation token: the actor of the old one is no longer current.
    accounts.authentication.rotateToken("test");
    for (const actor of [installation,revoked.actor,expiring.actor]) expect(()=>importKnowledgeProject(store,identity,join(root,"missing"),join(root,"attachments"),actor)).toThrowError(expect.objectContaining({code:"invalid_credential"}));
    store.close();
  });

  it("validates nested JSON and attachment record limits",()=>{
    const root=mkdtempSync(join(tmpdir(),"knowledge-import-schema-")); roots.push(root); const f=fixture(root),destination=join(root,"export"); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.writer,{applicationVersion:"test"});
    rewriteSnapshot(destination,snapshot=>{snapshot.memories[0].tags_json="not json";}); expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.installation)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    rmSync(destination,{recursive:true}); exportKnowledgeProject(f.store,f.identity,f.project.id,destination,f.attachmentDirectory,f.writer,{applicationVersion:"test"}); rewriteSnapshot(destination,snapshot=>{const attachment=snapshot.attachments[0]; snapshot.attachments=Array.from({length:5001},(_,index)=>({...attachment,id:`attachment-${index}`})); snapshot.requiredPrincipals=[WRITER];});
    const manifestPath=join(destination,"manifest.json"),manifest=JSON.parse(readFileSync(manifestPath,"utf8")); manifest.counts.attachments=5001; writeFileSync(manifestPath,JSON.stringify(manifest)); expect(()=>importKnowledgeProject(f.store,f.identity,destination,f.attachmentDirectory,f.installation)).toThrowError(expect.objectContaining({code:"limit_exceeded"})); f.store.close();
  });

  it("rejects conflicting sizes on references sharing one declared hash", () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-import-conflict-")); roots.push(root);
    const f = fixture(root), destination = join(root, "export");
    try {
      exportKnowledgeProject(f.store, f.identity, f.project.id, destination, f.attachmentDirectory, f.writer, { applicationVersion: "test" });
      rewriteSnapshot(destination, snapshot => { snapshot.attachments.unshift({ ...snapshot.attachments[0], id: "conflicting-reference", size: 1 }); });
      const manifestPath = join(destination, "manifest.json"), manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.counts.attachments = 2; writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => importKnowledgeProject(f.store, f.identity, destination, f.attachmentDirectory, f.installation)).toThrowError(expect.objectContaining({ code: "invalid_request", message: "Conflicting attachment metadata in project snapshot." }));
      expect(f.store.exportKnowledgeProject(f.project.id)!.attachments).toHaveLength(1);
    } finally { f.store.close(); }
  });

  it("retains durable objects when database publication fails",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"knowledge-import-rollback-source-")),targetRoot=mkdtempSync(join(tmpdir(),"knowledge-import-rollback-target-")); roots.push(sourceRoot,targetRoot); const source=fixture(sourceRoot),destination=join(sourceRoot,"export"); exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.writer,{applicationVersion:"test"}); source.store.close();
    // The target knows every author (the same writer ID), so the import passes its checks and publishes the object; the
    // database publication then fails on a project that already exists there, and the published object is kept.
    const {store,identity,installation:actor}=target(targetRoot),attachments=join(targetRoot,"knowledge-attachments"),sha=createHash("sha256").update("evidence").digest("hex");
    store.saveKnowledgeProject({id:source.project.id,name:"Taken",status:"active",revision:1,createdAt:"2026-09-14T09:00:00.000Z",updatedAt:"2026-09-14T09:00:00.000Z"},actor.principalId);
    expect(()=>importKnowledgeProject(store,identity,destination,attachments,actor)).toThrowError(expect.objectContaining({code:"invalid_request",message:"Knowledge project already exists or has an invalid ID."})); expect(existsSync(join(attachments,sha.slice(0,2),sha))).toBe(true); expect(store.getKnowledgeProject(source.project.id)).toMatchObject({name:"Taken"}); store.close();
  });

  it("refuses a missing historical author before publishing any attachment",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"knowledge-import-author-source-")),targetRoot=mkdtempSync(join(tmpdir(),"knowledge-import-author-target-")); roots.push(sourceRoot,targetRoot); const source=fixture(sourceRoot),destination=join(sourceRoot,"export"); exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.writer,{applicationVersion:"test"}); source.store.close();
    // A fresh installation that never knew the writer.
    const store=new SqliteStateStore(join(targetRoot,"state.sqlite3")),{identity,installation:actor}=tokenModeIdentity(store),attachments=join(targetRoot,"knowledge-attachments");
    expect(()=>importKnowledgeProject(store,identity,destination,attachments,actor)).toThrowError(expect.objectContaining({code:"invalid_request",message:`Required historical principal is missing: ${WRITER}`}));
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
  /** The refusals of operator approval evidence (D3-2b), by reason. */
  const approvalRefused=Object.fromEntries(Object.entries({
    missing:"without its approval event in the history; the evidence is missing",
    ambiguous:"with more than one approval event at its revision; the evidence is ambiguous",
    mismatch:"that does not match its history event by project, memory, revision, author, method and time; the evidence is inconsistent",
    future:"dated after the export or the import; the evidence is from the future",
    lifetime:"outside the life of its memory; the evidence is inconsistent",
    record:"on a history event that names no memory of the project with a local method; the evidence is inconsistent",
    revision:"at a revision its memory never reached by an approval; the evidence is inconsistent",
    unrecorded:"whose memory does not carry the approval of its last write; the evidence is inconsistent",
    stale:"that its memory no longer holds after a later edit, archive or supersession; the evidence is stale",
    supersession:"kept by a supersession that its replacement and history do not show; the evidence is inconsistent",
    dropped:"whose superseded memory does not keep the approval its supersession preserved; the evidence is inconsistent",
    rewritten:"whose memory records another write at the approval's revision; the evidence is ambiguous",
  }).map(([reason,text])=>[reason,`Knowledge export records an approval by the reserved operator author ${text}.`])) as Record<"missing"|"ambiguous"|"mismatch"|"future"|"lifetime"|"record"|"revision"|"unrecorded"|"stale"|"supersession"|"dropped"|"rewritten",string>;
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
  const exported=(source:ReturnType<typeof fixture>,root:string)=>{const destination=join(root,"export"); return {destination,manifest:exportKnowledgeProject(source.store,source.identity,source.project.id,destination,source.attachmentDirectory,source.writer,{applicationVersion:"test"})};};
  const sha=createHash("sha256").update("evidence").digest("hex");
  /** A target that knows the source writer; `refused` asserts a refusal with no project, attachment or principal change. */
  const world=(root:string)=>{
    const t=target(root), attachments=join(root,"knowledge-attachments");
    const principals=()=>({accounts:t.store.listPrincipals(),operator:t.store.knowledgeThreadWriter().principal(OPERATOR),credentials:t.store.listPrincipalCredentials(OPERATOR),grants:t.store.listKnowledgeProjectGrants(OPERATOR)});
    const before=principals();
    const run=(destination:string,options?:{clock?:()=>string})=>importKnowledgeProject(t.store,t.identity,destination,attachments,t.installation,undefined,options);
    const refused=(destination:string,message:string,options?:{clock?:()=>string})=>{
      expect(()=>run(destination,options)).toThrowError(expect.objectContaining({code:"invalid_request",message}));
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
    expect(snapshot.requiredPrincipals).toEqual([WRITER,OPERATOR].sort());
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
    for (const writtenBy of [{principalId:OPERATOR,authenticationMethod:"none"},{principalId:OPERATOR,authenticationMethod:"owner_session"},{principalId:WRITER,authenticationMethod:"local_lock"},
      {principalId:WRITER,authenticationMethod:"local_socket"},{principalId:OPERATOR,authenticationMethod:"operator_session"}]) {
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
    const source=operatorSource(sourceRoot),{destination}=exported(source,sourceRoot); source.store.close();
    const w=world(targetRoot);
    const operatorRow=(snapshot:Snapshot)=>snapshot.history.find(entry=>entry.principal_id===OPERATOR)!;
    rewrite(destination,snapshot=>{operatorRow(snapshot).authentication_method="none";});
    w.refused(destination,"Knowledge export history attributes the reserved operator author inconsistently.");
    rewrite(destination,snapshot=>{const row=operatorRow(snapshot); row.authentication_method="installation_token";});
    w.refused(destination,"Knowledge export history attributes the reserved operator author inconsistently.");
    rewrite(destination,snapshot=>{const row=operatorRow(snapshot); row.authentication_method="local_socket"; snapshot.history.find(entry=>entry.principal_id===WRITER)!.authentication_method="local_lock";});
    w.refused(destination,"Knowledge export history attributes the reserved operator author inconsistently.");
    // Not a method at all: the schema refuses it before the pairing rule.
    rewrite(destination,snapshot=>{snapshot.history.find(entry=>entry.principal_id===WRITER)!.authentication_method="local_root";});
    w.refused(destination,"Knowledge project snapshot is invalid.");
    w.store.close();
  });

  it("refuses an operator approval or approval event without matching history evidence",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-approval-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-approval-target-")); roots.push(sourceRoot,targetRoot);
    const source=operatorSource(sourceRoot),{destination}=exported(source,sourceRoot); source.store.close();
    const w=world(targetRoot);
    rewrite(destination,snapshot=>{snapshot.memories[0]!.approval_json=JSON.stringify({revision:1,principalId:OPERATOR,approvedAt:AT});});
    w.refused(destination,approvalRefused.missing);
    rewrite(destination,snapshot=>{snapshot.memories[0]!.approval_json=null; snapshot.history.push({...snapshot.history.find(entry=>entry.record_kind==="memory")!,ordinal:snapshot.history.length+1,operation:"approved",principal_id:OPERATOR,authentication_method:"local_socket"});},);
    expect(()=>w.run(destination)).toThrowError(expect.objectContaining({code:"invalid_request"}));
    // With the count in the manifest kept in step, the refusal is the evidence rule's: revision 1 is the memory's creation, never an approval.
    rewrite(destination,(snapshot,manifest)=>{manifest.counts.history=snapshot.history.length;});
    w.refused(destination,approvalRefused.revision);
    w.store.close();
  });

  it("refuses a format 1 export that names the reserved ID: before schema 56 that author is ambiguous, and nothing is relabelled",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-v1-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-v1-target-")); roots.push(sourceRoot,targetRoot);
    const source=fixture(sourceRoot),{destination,manifest}=exported(source,sourceRoot); source.store.close();
    expect(manifest.formatVersion).toBe(1);
    const w=world(targetRoot), ambiguous="A version 1 knowledge export names the reserved operator ID; its author is ambiguous and is not imported.";
    const variants:Array<(snapshot:Snapshot)=>void>=[
      // A pre-56 principal called operator authored a thread with an agent token.
      snapshot=>{snapshot.threads[0]!.created_by=OPERATOR; snapshot.history.find(entry=>entry.record_kind==="thread")!.principal_id=OPERATOR;
        snapshot.history.find(entry=>entry.record_kind==="thread")!.authentication_method="agent_token"; snapshot.requiredPrincipals=[WRITER,OPERATOR].sort();},
      snapshot=>{snapshot.memories[0]!.approval_json=JSON.stringify({revision:1,principalId:OPERATOR,approvedAt:AT}); snapshot.requiredPrincipals=[WRITER,OPERATOR].sort();},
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
    const v1Source=fixture(v1Root),v1=exported(v1Source,v1Root); v1Source.store.close();
    const v2Source=operatorSource(v2Root),v2=exported(v2Source,v2Root); v2Source.store.close();
    expect([v1.manifest.formatVersion,v2.manifest.formatVersion]).toEqual([1,2]);
    const w=world(targetRoot), ambiguous="A knowledge export task state names its writer with an ID that is not exact; the writer is ambiguous and is not relabelled.";
    // The regression: format 1 with only a padded operator writer under the lock; the state's schema reads it as the reserved author.
    const padded=state({principalId:" operator ",authenticationMethod:"local_lock"});
    expect(taskCurrentStateSchema.parse(JSON.parse(padded)).writtenBy).toEqual({principalId:OPERATOR,authenticationMethod:"local_lock"});
    const writers=[{principalId:" operator ",authenticationMethod:"local_lock"},{principalId:"operator\t",authenticationMethod:"local_socket"},{principalId:`${FORMER_OWNER} `,authenticationMethod:"owner_session"},{principalId:`\n${WRITER}`,authenticationMethod:"none"}];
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
    // Positive control: the exact writer of the same format 1 export imports, and its stored state reads as that writer. The
    // writer is a historical owner session whose principal the target knows as the converted human account: nothing is relabelled.
    w.store.humanAccounts().createHumanPrincipal({id:FORMER_OWNER,kind:"human",status:"active"},"fixture");
    rewrite(v1.destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:FORMER_OWNER,authenticationMethod:"owner_session"});});
    expect(w.run(v1.destination).formatVersion).toBe(1);
    expect(taskCurrentStateSchema.parse(JSON.parse(w.store.getTaskStateJson("project-1","task-1")!)).writtenBy).toEqual({principalId:FORMER_OWNER,authenticationMethod:"owner_session"});
    w.store.close();
  });

  it("keeps local methods out of format 1 even when only a task state records one",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-v1-state-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-v1-state-target-")); roots.push(sourceRoot,targetRoot);
    const source=fixture(sourceRoot),{destination}=exported(source,sourceRoot); source.store.close();
    const w=world(targetRoot);
    for (const method of ["local_lock","local_socket"]) {
      rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:OPERATOR,authenticationMethod:method});});
      w.refused(destination,"A version 1 knowledge export names the reserved operator ID; its author is ambiguous and is not imported.");
      // Another writer with a local method breaks the state's own pairing.
      rewrite(destination,snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:WRITER,authenticationMethod:method});});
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
    const exportWith=(change:(snapshot:Snapshot)=>void,name:string)=>{const destination=join(sourceRoot,name); return {destination,run:()=>exportKnowledgeProject(changed(change),source.identity,source.project.id,destination,source.attachmentDirectory,source.writer,{applicationVersion:"test"})};};
    const refusals:Array<[string,(snapshot:Snapshot)=>void,string]>=[
      ["padded",snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:" operator ",authenticationMethod:"local_lock"});},"A knowledge export task state names its writer with an ID that is not exact; the writer is ambiguous and is not relabelled."],
      ["approval",snapshot=>{snapshot.memories[0]!.approval_json=JSON.stringify({revision:1,principalId:OPERATOR,approvedAt:AT}); snapshot.requiredPrincipals=[...snapshot.requiredPrincipals,OPERATOR].sort();},approvalRefused.missing],
      ["history",snapshot=>{snapshot.history[0]!.authentication_method="local_socket";},"Knowledge export history attributes the reserved operator author inconsistently."],
      ["history-method",snapshot=>{snapshot.history[0]!.authentication_method="local_root";},"Knowledge export history records an authentication method that Knowledge does not record."],
    ];
    // A task state the importer's schema would refuse: a writer that breaks the pairing either way, a method Knowledge does not record, or no state at all.
    const unreadable="A knowledge export task state is not readable by its own schema, which pairs its writer with its method; it is not exported.";
    const states:Array<[string,string]>=[
      ["operator-none",state({principalId:OPERATOR,authenticationMethod:"none"})],["operator-owner-session",state({principalId:OPERATOR,authenticationMethod:"owner_session"})],
      ["writer-lock",state({principalId:WRITER,authenticationMethod:"local_lock"})],["writer-socket",state({principalId:WRITER,authenticationMethod:"local_socket"})],
      ["operator-session",state({principalId:OPERATOR,authenticationMethod:"operator_session"})],["writer-unknown",state({principalId:WRITER,authenticationMethod:"local_root"})],
      ["not-json","{"],
    ];
    for (const [name,stored] of states) refusals.push([`state-${name}`,snapshot=>{snapshot.tasks[0]!.current_state_json=stored;},unreadable]);
    for (const [name,change,message] of refusals) {
      const attempt=exportWith(change,name);
      expect(attempt.run,name).toThrowError(expect.objectContaining({code:"invalid_request",message}));
      expect(existsSync(attempt.destination),name).toBe(false);
      expect(readdirSync(sourceRoot).filter(entry=>entry.includes(".partial-")),name).toEqual([]);
    }
    // Positive control: an exact writer with its own method stays format 1, as before, including a historical owner session.
    const ownState=exportWith(snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:FORMER_OWNER,authenticationMethod:"owner_session"});},"owner-state");
    expect(ownState.run().formatVersion).toBe(1);
    // The only operator provenance is a task state written under the lock: format 2, and the target imports it.
    const lock=exportWith(snapshot=>{snapshot.tasks[0]!.current_state_json=state({principalId:OPERATOR,authenticationMethod:"local_lock"});},"lock");
    expect(lock.run().formatVersion).toBe(2);
    expect((JSON.parse(readFileSync(join(lock.destination,"project.json"),"utf8")) as Snapshot).requiredPrincipals).toEqual([WRITER]);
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

  /**
   * D3-2b: an approval by the reserved operator author, written through the
   * operations content path that the operator CLI uses, transfers in format 2
   * with its history evidence. The fixture writes at AT; each later step is
   * one hour after the previous one.
   */
  const T1="2026-09-14T11:00:00.000Z", T2="2026-09-14T12:00:00.000Z", T3="2026-09-14T13:00:00.000Z";
  type Actor={principalId:string;authenticationMethod:KnowledgeProvenanceMethod};
  const writerActor:Actor={principalId:WRITER,authenticationMethod:"agent_token"};
  /** One write as `actor` at `now`, with `id` as the only new record ID it may take. */
  const operate=(store:SqliteStateStore,name:KnowledgeContentName,raw:Row,actor:Actor,now:string,id?:string)=>
    runKnowledgeContent(store,parseKnowledgeContent(name,raw),{now,id:()=>{if(id===undefined) throw new Error("no new record expected"); return id;},actor,commit(){}});
  /** The source fixture with memory-1 approved by the reserved author through `method` at T1, giving revision 2. */
  const approvedSource=(root:string,method:KnowledgeProvenanceMethod)=>{
    const source=fixture(root);
    operate(source.store,"approve_memory",{projectId:source.project.id,memoryId:"memory-1",expectedRevision:1},{principalId:OPERATOR,authenticationMethod:method},T1);
    return source;
  };
  const cited=(store:SqliteStateStore)=>[{kind:"task",id:"task-1",revision:store.getTask("project-1","task-1")!.revision}];
  /** The owner consent a task state recording memory-1 at `revision` shows on `store`, with the default accepted methods. */
  const consent=(store:SqliteStateStore,revision:number)=>{
    const task=store.getTask("project-1","task-1")!;
    const recorded=taskCurrentStateSchema.parse({...JSON.parse(state({principalId:WRITER,authenticationMethod:"agent_token"})),ownerDecision:{state:"recorded",decisionRef:{id:"memory-1",revision}}});
    return assessTaskState(task,recorded,store.taskStateFacts("project-1",task,recorded));
  };
  const approvals=(snapshot:{history:Row[]})=>snapshot.history.filter(entry=>entry.operation==="approved").map(entry=>[entry.record_id,entry.revision,entry.principal_id,entry.authentication_method,entry.created_at]);

  it("round-trips a current operator approval through each local method, with its evidence and no owner consent",()=>{
    for (const method of OPERATOR_PROVENANCE_METHODS) {
      const sourceRoot=mkdtempSync(join(tmpdir(),`operator-approved-${method}-source-`)),targetRoot=mkdtempSync(join(tmpdir(),`operator-approved-${method}-target-`)); roots.push(sourceRoot,targetRoot);
      const source=approvedSource(sourceRoot,method),{destination,manifest}=exported(source,sourceRoot);
      // Formerly refused on export and import. The approval alone names the reserved author, so the export takes format 2.
      expect(manifest.formatVersion,method).toBe(2);
      const snapshot=source.store.exportKnowledgeProject(source.project.id)!;
      expect(JSON.parse(String(snapshot.memories[0]!.approval_json)),method).toEqual({revision:2,principalId:OPERATOR,approvedAt:T1});
      expect(approvals(snapshot),method).toEqual([["memory-1",2,OPERATOR,method,T1]]);
      expect(snapshot.requiredPrincipals,method).toEqual([WRITER,OPERATOR].sort());
      const atSource=consent(source.store,2); source.store.close();
      const w=world(targetRoot);
      expect(w.run(destination).formatVersion,method).toBe(2);
      expect(w.store.exportKnowledgeProject(source.project.id),method).toEqual(snapshot);
      expect(w.principals(),method).toEqual(w.before);
      // Attribution only: the method is recorded, and owner consent accepts neither local method, before or after the transfer.
      expect(OWNER_CONSENT_METHODS.has(method),method).toBe(false);
      for (const assessment of [atSource,consent(w.store,2)]) expect(assessment,method).toMatchObject({ownerConsent:"approved_method_not_accepted",approvalMethod:method});
      w.store.close();
    }
  });

  it("keeps earlier operator approval events after an edit and after a supersession",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-approval-history-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-approval-history-target-")); roots.push(sourceRoot,targetRoot);
    const source=approvedSource(sourceRoot,"local_socket"), projectId=source.project.id, lock:Actor={principalId:OPERATOR,authenticationMethod:"local_lock"};
    // An edit at T2 clears the current approval; the approval event at revision 2 stays in the history.
    operate(source.store,"update_memory",{projectId,memoryId:"memory-1",expectedRevision:2,title:"Boundary",body:"No runtime state, edited",category:"decision",tags:["k5"],legacyId:null,sources:cited(source.store)},writerActor,T2);
    // memory-2 is approved under the lock and then superseded: it keeps that approval at an earlier revision than its own.
    operate(source.store,"create_memory",{projectId,title:"Old rule",body:"Superseded later",category:"decision",tags:[],legacyId:null,sources:cited(source.store)},writerActor,T1,"memory-2");
    operate(source.store,"approve_memory",{projectId,memoryId:"memory-2",expectedRevision:1},lock,T2);
    operate(source.store,"create_memory",{projectId,title:"New rule",body:"Replaces the old rule",category:"decision",tags:[],legacyId:null,sources:cited(source.store)},writerActor,T2,"memory-3");
    operate(source.store,"supersede_memory",{projectId,memoryId:"memory-2",expectedRevision:2,replacementId:"memory-3",replacementRevision:1},writerActor,T3);
    const snapshot=source.store.exportKnowledgeProject(projectId)!, memory=(id:string)=>snapshot.memories.find(row=>row.id===id)!;
    expect([memory("memory-1").revision,memory("memory-1").approval_json]).toEqual([3,null]);
    expect([memory("memory-2").revision,memory("memory-2").status,JSON.parse(String(memory("memory-2").approval_json))]).toEqual([3,"superseded",{revision:2,principalId:OPERATOR,approvedAt:T2}]);
    expect(approvals(snapshot)).toEqual([["memory-1",2,OPERATOR,"local_socket",T1],["memory-2",2,OPERATOR,"local_lock",T2]]);
    const {destination,manifest}=exported(source,sourceRoot); source.store.close();
    expect(manifest.formatVersion).toBe(2);
    const w=world(targetRoot);
    expect(w.run(destination).formatVersion).toBe(2);
    expect(w.store.exportKnowledgeProject(projectId)).toEqual(snapshot);
    expect(w.store.listHistory(projectId,"memory","memory-1",25,0).items.map(entry=>[entry.operation,entry.revision,entry.principalId,entry.authenticationMethod])).toContainEqual(["approved",2,OPERATOR,"local_socket"]);
    // The edit invalidated the approval: its record remains and gives no consent.
    expect(consent(w.store,3)).toMatchObject({ownerConsent:"approval_invalidated"});
    expect(w.principals()).toEqual(w.before);
    w.store.close();
  });

  /**
   * The regression of review #28: an operator approval at revision 2, cleared
   * by an edit at revision 3, restored into the export's `approval_json`
   * with the data's size and hash corrected. The memory writer never leaves
   * such an approval, so neither the import nor the export admits it.
   */
  it("refuses an operator approval the memory writer had cleared or never kept, and keeps the real ones",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-approval-stale-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-approval-stale-target-")); roots.push(sourceRoot,targetRoot);
    const source=approvedSource(sourceRoot,"local_socket"), projectId=source.project.id, lock:Actor={principalId:OPERATOR,authenticationMethod:"local_lock"}, socket:Actor={principalId:OPERATOR,authenticationMethod:"local_socket"};
    const create=(id:string,title:string,at:string)=>operate(source.store,"create_memory",{projectId,title,body:`${title} body`,category:"decision",tags:[],legacyId:null,sources:cited(source.store)},writerActor,at,id);
    const change=(id:string,expectedRevision:number)=>({projectId,memoryId:id,expectedRevision});
    // memory-1: approved at revision 2 (T1), then edited at revision 3 (T2): its approval is cleared.
    operate(source.store,"update_memory",{...change("memory-1",2),title:"Boundary",body:"No runtime state, edited",category:"decision",tags:["k5"],legacyId:null,sources:cited(source.store)},writerActor,T2);
    // memory-2: approved at revision 2 (T2) and superseded at revision 3 (T3) by memory-3, keeping that approval.
    create("memory-2","Old rule",T1); operate(source.store,"approve_memory",change("memory-2",1),lock,T2);
    create("memory-3","New rule",T2);
    operate(source.store,"supersede_memory",{...change("memory-2",2),replacementId:"memory-3",replacementRevision:1},writerActor,T3);
    // memory-4: approved at revision 2 (T1), archived at revision 3 (T2): its approval is cleared.
    create("memory-4","Archived rule",T1); operate(source.store,"approve_memory",change("memory-4",1),socket,T1); operate(source.store,"archive_memory",change("memory-4",2),writerActor,T2);
    // memory-5: approved at revision 2 (T1), edited at revision 3 (T2), superseded at revision 4 (T3): the edit cleared the approval, so the supersession keeps none.
    create("memory-5","Edited rule",T1); operate(source.store,"approve_memory",change("memory-5",1),lock,T1);
    operate(source.store,"update_memory",{...change("memory-5",2),title:"Edited rule",body:"Edited rule body, changed",category:"decision",tags:[],legacyId:null,sources:cited(source.store)},writerActor,T2);
    operate(source.store,"supersede_memory",{...change("memory-5",3),replacementId:"memory-3",replacementRevision:1},writerActor,T3);
    // Later approvals: memory-3 after it replaced two memories, and memory-6 again after an edit cleared its first approval.
    operate(source.store,"approve_memory",change("memory-3",1),socket,T3);
    create("memory-6","Reapproved rule",T1); operate(source.store,"approve_memory",change("memory-6",1),socket,T1);
    operate(source.store,"update_memory",{...change("memory-6",2),title:"Reapproved rule",body:"Reapproved rule body, changed",category:"decision",tags:[],legacyId:null,sources:cited(source.store)},writerActor,T2);
    operate(source.store,"approve_memory",change("memory-6",3),lock,T3);
    const snapshot=source.store.exportKnowledgeProject(projectId)!, row=(rows:Row[],id:string)=>rows.find(each=>each.id===id)!;
    const held=(id:string)=>{const memory=row(snapshot.memories,id); return [memory.status,memory.revision,memory.approval_json===null?null:JSON.parse(String(memory.approval_json))];};
    // What the real writer stored: approvals held only by an active memory at its last write, or kept by the supersession straight after it.
    expect(["memory-1","memory-2","memory-3","memory-4","memory-5","memory-6"].map(held)).toEqual([
      ["active",3,null],["superseded",3,{revision:2,principalId:OPERATOR,approvedAt:T2}],["active",2,{revision:2,principalId:OPERATOR,approvedAt:T3}],
      ["archived",3,null],["superseded",4,null],["active",4,{revision:4,principalId:OPERATOR,approvedAt:T3}]]);
    expect(approvals(snapshot)).toEqual([["memory-1",2,OPERATOR,"local_socket",T1],["memory-2",2,OPERATOR,"local_lock",T2],["memory-4",2,OPERATOR,"local_socket",T1],
      ["memory-5",2,OPERATOR,"local_lock",T1],["memory-3",2,OPERATOR,"local_socket",T3],["memory-6",2,OPERATOR,"local_socket",T1],["memory-6",4,OPERATOR,"local_lock",T3]]);
    // The supersession event the store recorded, which the rule reads: the memory one revision earlier, active and holding the approval.
    const superseded=snapshot.history.find(entry=>entry.record_id==="memory-2"&&entry.operation==="superseded")!;
    expect([superseded.revision,superseded.created_at,JSON.parse(String(superseded.previous_json))]).toEqual([3,T3,expect.objectContaining({revision:2,status:"active",supersededBy:null,approval:{revision:2,principalId:OPERATOR,approvedAt:T2},updatedAt:T2})]);
    const restore=(id:string,revision:number,approvedAt:string)=>(snapshot:Snapshot)=>{row(snapshot.memories,id).approval_json=JSON.stringify({revision,principalId:OPERATOR,approvedAt});};
    const event=(snapshot:Snapshot,id:string,operation:string)=>snapshot.history.find(entry=>entry.record_kind==="memory"&&entry.record_id===id&&entry.operation===operation)!;
    /** memory-1, edited after its approval, relabelled as superseded by memory-3 with its approval of revision 2 restored. */
    const relabelled=(snapshot:Snapshot)=>{const memory=row(snapshot.memories,"memory-1"); memory.status="superseded"; memory.superseded_by_json=JSON.stringify({id:"memory-3",revision:1}); restore("memory-1",2,T1)(snapshot);};
    const cases:Array<[string,(snapshot:Snapshot,manifest:Row&{counts:Record<string,number>})=>void,string]>=[
      // The reported case, then the same on an archive and on an edit before a supersession.
      ["an edit's cleared approval restored",restore("memory-1",2,T1),approvalRefused.stale],
      ["an archive's cleared approval restored",restore("memory-4",2,T1),approvalRefused.stale],
      ["an approval an edit cleared before the supersession",restore("memory-5",2,T1),approvalRefused.stale],
      ["a later re-approval's predecessor restored",restore("memory-6",2,T1),approvalRefused.stale],
      // A current approval claimed by a superseded memory: beside its supersession, or in place of it.
      ["a superseded memory's own approval beside its supersession",(snapshot,manifest)=>{restore("memory-2",3,T3)(snapshot);
        snapshot.history.push({...event(snapshot,"memory-2","approved"),ordinal:snapshot.history.length+1,revision:3,created_at:T3}); manifest.counts.history=snapshot.history.length;},approvalRefused.rewritten],
      ["a superseded memory's supersession relabelled as its approval",snapshot=>{restore("memory-2",3,T3)(snapshot);
        Object.assign(event(snapshot,"memory-2","superseded"),{operation:"approved",principal_id:OPERATOR,authentication_method:"local_lock"});},approvalRefused.stale],
      // A supersession the history and replacement do not show.
      ["an edit relabelled as a supersession in the memory only",relabelled,approvalRefused.supersession],
      ["an edit relabelled as a supersession in its history too",snapshot=>{relabelled(snapshot); event(snapshot,"memory-1","updated").operation="superseded";},approvalRefused.supersession],
      ["a memory superseded by itself",snapshot=>{row(snapshot.memories,"memory-2").superseded_by_json=JSON.stringify({id:"memory-2",revision:1});},approvalRefused.supersession],
      ["a replacement revision never reached",snapshot=>{row(snapshot.memories,"memory-2").superseded_by_json=JSON.stringify({id:"memory-3",revision:9});},approvalRefused.supersession],
      ["a supersession recorded as an edit",snapshot=>{event(snapshot,"memory-2","superseded").operation="updated";},approvalRefused.supersession],
      ["a supersession event at another time",snapshot=>{event(snapshot,"memory-2","superseded").created_at=T2;},approvalRefused.supersession],
      ["a supersession from another approval",snapshot=>{const entry=event(snapshot,"memory-2","superseded"); entry.previous_json=JSON.stringify({...JSON.parse(String(entry.previous_json)),approval:{revision:2,principalId:WRITER,approvedAt:T2}});},approvalRefused.supersession],
      // A kept approval dropped, and another write at a current approval's revision.
      ["a supersession's kept approval dropped",snapshot=>{row(snapshot.memories,"memory-2").approval_json=null;},approvalRefused.dropped],
      ["an edit beside a current approval",(snapshot,manifest)=>{snapshot.history.push({...event(snapshot,"memory-6","updated"),ordinal:snapshot.history.length+1,revision:4,created_at:T3}); manifest.counts.history=snapshot.history.length;},approvalRefused.rewritten],
    ];
    // The export refuses the reported case, an approval cleared before a supersession and a dropped kept approval before any file is written, by the same rule.
    const changed=(change:(snapshot:Snapshot)=>void)=>({schemaVersion:()=>source.store.schemaVersion(),exportKnowledgeProject:(id:string)=>{const value=source.store.exportKnowledgeProject(id)!; change(value as unknown as Snapshot); return value;}});
    for (const index of [0,2,13]) {
      const [name,change,message]=cases[index]!, destination=join(sourceRoot,`refused-${index}`);
      expect(()=>exportKnowledgeProject(changed(snapshot=>change(snapshot,{counts:{}})),source.identity,projectId,destination,source.attachmentDirectory,source.writer,{applicationVersion:"test"}),name)
        .toThrowError(expect.objectContaining({code:"invalid_request",message}));
      expect(existsSync(destination),name).toBe(false);
      expect(readdirSync(sourceRoot).filter(entry=>entry.includes(".partial-")),name).toEqual([]);
    }
    const {destination,manifest}=exported(source,sourceRoot); source.store.close();
    expect(manifest.formatVersion).toBe(2);
    const w=world(targetRoot), pristine=["project.json","manifest.json"].map(file=>[join(destination,file),readFileSync(join(destination,file))] as const);
    const reset=()=>{for (const [file,bytes] of pristine) writeFileSync(file,bytes);};
    for (const [name,change,message] of cases) {
      reset(); rewrite(destination,change);
      expect(()=>w.run(destination),name).toThrowError(expect.objectContaining({code:"invalid_request",message}));
      // No project, attachment or principal change.
      w.refused(destination,message);
    }
    // Positive control: the untouched export, with every real approval, cleared approval and kept one, imports unchanged.
    reset();
    expect(w.run(destination).formatVersion).toBe(2);
    expect(w.store.exportKnowledgeProject(projectId)).toEqual(snapshot);
    expect(w.principals()).toEqual(w.before);
    w.store.close();
  });

  it("refuses missing, ambiguous, inconsistent and future approval evidence before any file or database write",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-approval-evidence-source-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-approval-evidence-target-")); roots.push(sourceRoot,targetRoot);
    const source=approvedSource(sourceRoot,"local_lock"),{destination}=exported(source,sourceRoot); source.store.close();
    const w=world(targetRoot), pristine=["project.json","manifest.json"].map(file=>[join(destination,file),readFileSync(join(destination,file))] as const);
    const reset=()=>{for (const [file,bytes] of pristine) writeFileSync(file,bytes);};
    const event=(snapshot:Snapshot)=>snapshot.history.find(entry=>entry.operation==="approved")!;
    const approval=(snapshot:Snapshot,change:Row)=>{const memory=snapshot.memories[0]!; memory.approval_json=JSON.stringify({...JSON.parse(String(memory.approval_json)),...change});};
    const pushed=(snapshot:Snapshot,manifest:{counts:Record<string,number>},change:Row)=>{snapshot.history.push({...event(snapshot),ordinal:snapshot.history.length+1,...change}); manifest.counts.history=snapshot.history.length;};
    const later="2099-01-01T00:00:00.000Z", earlier="2026-09-14T09:00:00.000Z";
    const cases:Array<[string,(snapshot:Snapshot,manifest:Row&{counts:Record<string,number>})=>void,string]>=[
      ["no event",(snapshot,manifest)=>{snapshot.history=snapshot.history.filter(entry=>entry.operation!=="approved"); manifest.counts.history=snapshot.history.length;},approvalRefused.missing],
      ["event at another revision",snapshot=>{event(snapshot).revision=1;},approvalRefused.missing],
      ["two operator events",(snapshot,manifest)=>{pushed(snapshot,manifest,{});},approvalRefused.ambiguous],
      ["an operator and an agent event",(snapshot,manifest)=>{pushed(snapshot,manifest,{principal_id:WRITER,authentication_method:"agent_token"});},approvalRefused.ambiguous],
      ["approval relabelled to the agent",snapshot=>{approval(snapshot,{principalId:WRITER});},approvalRefused.mismatch],
      ["event relabelled to the agent",snapshot=>{Object.assign(event(snapshot),{principal_id:WRITER,authentication_method:"agent_token"});},approvalRefused.mismatch],
      ["approval time differs from its event",snapshot=>{approval(snapshot,{approvedAt:"2026-09-14T11:00:00.001Z"});},approvalRefused.mismatch],
      ["event of another project",snapshot=>{event(snapshot).project_id="project-2";},approvalRefused.mismatch],
      ["revision beyond the memory",snapshot=>{approval(snapshot,{revision:5}); event(snapshot).revision=5;},approvalRefused.mismatch],
      ["approved before the memory existed",snapshot=>{approval(snapshot,{approvedAt:earlier}); event(snapshot).created_at=earlier;},approvalRefused.lifetime],
      ["approved after the export",snapshot=>{approval(snapshot,{approvedAt:later}); event(snapshot).created_at=later; snapshot.memories[0]!.updated_at=later;},approvalRefused.future],
      ["last write's approval not carried",snapshot=>{snapshot.memories[0]!.approval_json=null;},approvalRefused.unrecorded],
      ["operator event on a thread",(snapshot,manifest)=>{pushed(snapshot,manifest,{record_kind:"thread",record_id:"thread-1"});},approvalRefused.record],
    ];
    for (const [name,change,message] of cases) {
      reset(); rewrite(destination,change);
      expect(()=>w.run(destination),name).toThrowError(expect.objectContaining({code:"invalid_request",message}));
      // No project, attachment or principal change.
      w.refused(destination,message);
    }
    // The untouched export, imported by a clock before the approval: future evidence too.
    reset();
    w.refused(destination,approvalRefused.future,{clock:()=>"2026-09-14T10:30:00.000Z"});
    // Positive control: the same export imports unchanged.
    expect(w.run(destination).formatVersion).toBe(2);
    expect(approvals(w.store.exportKnowledgeProject("project-1")!)).toEqual([["memory-1",2,OPERATOR,"local_lock",T1]]);
    w.store.close();
  });

  it("keeps format 1 as it was: no operator approval in it, and another author's approval needs no event",()=>{
    const v1Root=mkdtempSync(join(tmpdir(),"operator-approval-v1-")),v2Root=mkdtempSync(join(tmpdir(),"operator-approval-v2-")),targetRoot=mkdtempSync(join(tmpdir(),"operator-approval-format-target-")); roots.push(v1Root,v2Root,targetRoot);
    const v1Source=fixture(v1Root),v1=exported(v1Source,v1Root); v1Source.store.close();
    const v2Source=approvedSource(v2Root,"local_socket"),v2=exported(v2Source,v2Root); v2Source.store.close();
    expect([v1.manifest.formatVersion,v2.manifest.formatVersion]).toEqual([1,2]);
    const w=world(targetRoot);
    // The operator approval with its evidence labelled format 1: its local method is outside format 1.
    rewrite(v2.destination,(_snapshot,manifest)=>{manifest.formatVersion=1;});
    w.refused(v2.destination,"Knowledge project snapshot is invalid.");
    // The same approval with a closed method in its event: format 1 still names the reserved ID, and refuses it as before.
    rewrite(v2.destination,snapshot=>{snapshot.history.find(entry=>entry.operation==="approved")!.authentication_method="installation_token";});
    w.refused(v2.destination,"A version 1 knowledge export names the reserved operator ID; its author is ambiguous and is not imported.");
    // Another author's approval imports as before, with no approval event.
    rewrite(v1.destination,snapshot=>{snapshot.memories[0]!.approval_json=JSON.stringify({revision:1,principalId:WRITER,approvedAt:AT});});
    expect(w.run(v1.destination).formatVersion).toBe(1);
    expect(w.store.getMemory("project-1","memory-1")!.approval).toEqual({revision:1,principalId:WRITER,approvedAt:AT});
    w.store.close();
  });

  it("exports operator approvals by the importer's evidence rules, refusing before any file is written",()=>{
    const sourceRoot=mkdtempSync(join(tmpdir(),"operator-approval-export-")); roots.push(sourceRoot);
    const source=approvedSource(sourceRoot,"local_socket");
    const changed=(change:(snapshot:Snapshot)=>void)=>({schemaVersion:()=>source.store.schemaVersion(),exportKnowledgeProject:(id:string)=>{const snapshot=source.store.exportKnowledgeProject(id)!; change(snapshot as unknown as Snapshot); return snapshot;}});
    const event=(snapshot:Snapshot)=>snapshot.history.find(entry=>entry.operation==="approved")!;
    const attempts:Array<[string,(snapshot:Snapshot)=>void,string,string?]>=[
      ["missing",snapshot=>{snapshot.history=snapshot.history.filter(entry=>entry.operation!=="approved");},approvalRefused.missing],
      ["ambiguous",snapshot=>{snapshot.history.push({...event(snapshot),ordinal:snapshot.history.length+1});},approvalRefused.ambiguous],
      ["mismatch",snapshot=>{event(snapshot).created_at=T2;},approvalRefused.mismatch],
      ["future",()=>{},approvalRefused.future,"2026-09-14T10:30:00.000Z"],
    ];
    for (const [name,change,message,at] of attempts) {
      const destination=join(sourceRoot,name);
      expect(()=>exportKnowledgeProject(changed(change),source.identity,source.project.id,destination,source.attachmentDirectory,source.writer,{applicationVersion:"test",...(at?{clock:()=>at}:{})}),name)
        .toThrowError(expect.objectContaining({code:"invalid_request",message}));
      expect(existsSync(destination),name).toBe(false);
      expect(readdirSync(sourceRoot).filter(entry=>entry.includes(".partial-")),name).toEqual([]);
    }
    expect(exportKnowledgeProject(source.store,source.identity,source.project.id,join(sourceRoot,"valid"),source.attachmentDirectory,source.writer,{applicationVersion:"test",clock:()=>T1}).formatVersion).toBe(2);
    source.store.close();
  });
});
