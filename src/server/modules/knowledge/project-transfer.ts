import { createHash } from "node:crypto";
import { constants, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { AuthenticatedPrincipal, IdentityService } from "@/server/modules/identity";
import type { KnowledgeProjectExportManifest, KnowledgeProjectSnapshot } from "./contracts";
import type { KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import { DEFAULT_ATTACHMENT_LIMITS, assertAttachmentCapacity, attachmentLimits } from "./attachment-policy";
import { KnowledgeError } from "./knowledge-error";
import { publishKnowledgeAttachment } from "./durable-attachments";
import { isKnowledgeExportFormatVersion, KNOWLEDGE_EXPORT_FORMAT_MINIMUM_SCHEMA, parseKnowledgeProjectExportManifest, parseKnowledgeProjectSnapshot, type KnowledgeExportFormatVersion, type ParsedKnowledgeProjectExportManifest } from "./project-transfer-schema";
import { KNOWLEDGE_PROVENANCE_METHODS, OPERATOR_PRINCIPAL_ID, OPERATOR_PROVENANCE_METHODS, operatorProvenanceConsistent } from "@/shared/contracts/operator-provenance";
import { taskCurrentStateSchema } from "@/shared/contracts/knowledge-task-state";

interface TransferStore {
  schemaVersion(): number;
  exportKnowledgeProject(projectId: string): KnowledgeProjectSnapshot | null;
  importKnowledgeProject(snapshot: KnowledgeProjectSnapshot): void;
  /** The first of `ids` with no principal row, or null. Read-only; the import checks every author and task-state writer before any attachment or data effect. */
  missingKnowledgePrincipal(ids: readonly string[]): string | null;
}
const MAX_FILE_BYTES = 10 * 1024 * 1024, MAX_DATA_BYTES = 64 * 1024 * 1024, MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
function checkAttachments(snapshot: KnowledgeProjectSnapshot, limits: KnowledgeAttachmentLimits) {
  assertAttachmentCapacity(limits, { bytes: 0, files: 0 }, { bytes: snapshot.attachments.reduce((sum, item) => sum + Number(item.size), 0), files: snapshot.attachments.length }, snapshot.attachments.map(item => ({ filename: String(item.filename), size: Number(item.size) })));
}
const hashData = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
function safe(root: string, file: string): string {
  const target=resolve(root,file), base=resolve(root); if(!file||file.startsWith(sep)||target===base||!target.startsWith(base+sep)) throw new KnowledgeError("invalid_request","Export contains an unsafe path.");
  let current=base; for(const part of target.slice(base.length+1).split(sep).slice(0,-1)){current=join(current,part); if(existsSync(current)&&lstatSync(current).isSymbolicLink()) throw new KnowledgeError("invalid_request","Export path contains a symlink.");}
  if(existsSync(base)&&(lstatSync(base).isSymbolicLink()||!lstatSync(base).isDirectory())) throw new KnowledgeError("invalid_request","Export root is unsafe."); return target;
}
function readRegular(path: string, maximum=MAX_FILE_BYTES): Buffer { const info=lstatSync(path); if(info.isSymbolicLink()||!info.isFile()||info.size>maximum) throw new KnowledgeError("limit_exceeded","Export contains an unsafe or oversized file."); const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW); try{return readFileSync(fd);} finally{closeSync(fd);} }
function canonical(value: unknown): string { if(Array.isArray(value)) return `[${value.map(canonical).join(",")}]`; if(value&&typeof value==="object") return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>`${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`; return JSON.stringify(value); }
function validateRelations(snapshot: KnowledgeProjectSnapshot): void {
  const ids:Record<string,Set<unknown>>={thread:new Set(snapshot.threads.map(row=>row.id)),reply:new Set(snapshot.replies.map(row=>row.id)),task:new Set(snapshot.tasks.map(row=>row.id)),memory:new Set(snapshot.memories.map(row=>row.id))};
  const relationIds=new Set(snapshot.relations.map(row=>row.id));
  for(const reply of snapshot.replies) if(!ids.thread.has(reply.thread_id)) throw new KnowledgeError("invalid_request","Reply references a missing thread.");
  for(const relation of snapshot.relations){const source=ids[String(relation.source_kind)],target=ids[String(relation.target_kind)]; if(!source?.has(relation.source_id)||!target?.has(relation.target_id)) throw new KnowledgeError("invalid_request","Relation references a missing record.");}
  for(const attachment of snapshot.attachments) if(!ids[String(attachment.record_kind)]?.has(attachment.record_id)) throw new KnowledgeError("invalid_request","Attachment references a missing record.");
  for(const memory of snapshot.memories){
    const sources=JSON.parse(String(memory.sources_json)) as Array<{kind?:unknown;id?:unknown}>; if(!Array.isArray(sources)) throw new KnowledgeError("invalid_request","Memory sources are invalid.");
    for(const source of sources) if(source.kind!=="external"&&source.kind!=="repository"&&!ids[String(source.kind)]?.has(source.id)) throw new KnowledgeError("invalid_request","Memory references a missing source.");
    if(memory.superseded_by_json){const replacement=JSON.parse(String(memory.superseded_by_json)) as {id?:unknown}; if(!ids.memory.has(replacement.id)) throw new KnowledgeError("invalid_request","Memory replacement is missing.");}
  }
  for(const entry of snapshot.history){const kind=String(entry.record_kind); if(kind==="project"?entry.record_id!==snapshot.project.id:kind==="relation"?!relationIds.has(entry.record_id):!ids[kind]?.has(entry.record_id)) throw new KnowledgeError("invalid_request","History references a missing record.");}
  const required=new Set<string>(); for(const rows of [snapshot.threads,snapshot.replies,snapshot.tasks,snapshot.memories,snapshot.relations,snapshot.attachments]) for(const row of rows) if(typeof row.created_by==="string") required.add(row.created_by);
  for(const entry of snapshot.history) if(typeof entry.principal_id==="string") required.add(entry.principal_id);
  for(const memory of snapshot.memories) if(memory.approval_json){const approval=JSON.parse(String(memory.approval_json)) as {principalId:string}; required.add(approval.principalId);}
  if(canonical([...required].sort())!==canonical([...new Set(snapshot.requiredPrincipals)].sort())) throw new KnowledgeError("invalid_request","Required principals do not match project authorship.");
}

const isLocalMethod = (method: unknown) => (OPERATOR_PROVENANCE_METHODS as readonly unknown[]).includes(method);

/** What one pass over a snapshot's provenance finds. Read after the importer's schema, or on export after {@link validateExportedProvenance}, has validated the nested task states. */
interface ProvenanceScan {
  /**
   * Every author the target must already hold: the declared required
   * principals, then each task-state writer they leave out. Exports never
   * listed writers there, and adding them would break older importers'
   * exact comparison, so the writers are checked beside the list.
   */
  readonly authors: readonly string[];
  /** The reserved ID as any author, or a local method in any history row or task state. */
  readonly namesOperator: boolean;
  /** A task-state writer ID that the stored state's schema would trim into another ID. */
  readonly ambiguousWriter: boolean;
  /** A history row whose author and method break the pairing in either direction. */
  readonly inconsistentHistory: boolean;
}

/**
 * One pass over a snapshot's authorship: record creators, history principals
 * and methods, memory approvers, task-state writers and methods, and the
 * declared required principals. Each nested JSON value is parsed once in this pass.
 */
function scanProvenance(snapshot: KnowledgeProjectSnapshot): ProvenanceScan {
  const named = new Set<unknown>(snapshot.requiredPrincipals);
  let localMethod = false, inconsistentHistory = false, ambiguousWriter = false;
  for (const rows of [snapshot.threads, snapshot.replies, snapshot.tasks, snapshot.memories, snapshot.relations, snapshot.attachments]) for (const row of rows) named.add(row.created_by);
  for (const entry of snapshot.history) {
    named.add(entry.principal_id);
    if (isLocalMethod(entry.authentication_method)) localMethod = true;
    if (!operatorProvenanceConsistent(entry.principal_id, entry.authentication_method)) inconsistentHistory = true;
  }
  for (const memory of snapshot.memories) {
    if (typeof memory.approval_json !== "string") continue;
    named.add(storedApproval(memory.approval_json)?.principalId);
  }
  const authors = [...snapshot.requiredPrincipals], listed = new Set<string>(authors);
  for (const task of snapshot.tasks) {
    if (typeof task.current_state_json !== "string") continue;
    const writer = (JSON.parse(task.current_state_json) as { writtenBy?: { principalId?: unknown; authenticationMethod?: unknown } }).writtenBy;
    const id = writer?.principalId;
    named.add(id);
    if (isLocalMethod(writer?.authenticationMethod)) localMethod = true;
    // The stored state's schema trims the writer ID on every read, so a padded ID would be read as another principal: refused, never relabelled.
    if (typeof id !== "string" || id !== id.trim()) ambiguousWriter = true;
    else if (!listed.has(id)) { listed.add(id); authors.push(id); }
  }
  return { authors, namesOperator: localMethod || named.has(OPERATOR_PRINCIPAL_ID), ambiguousWriter, inconsistentHistory };
}

/** A memory's stored approval, or null when the value is not one. The importer's schema has already read it; an export reads the store's value. */
function storedApproval(stored: string): { revision: number; principalId: string; approvedAt: string } | null {
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const { revision, principalId, approvedAt } = value as Record<string, unknown>;
  return Number.isSafeInteger(revision) && typeof principalId === "string" && typeof approvedAt === "string" ? { revision: revision as number, principalId, approvedAt } : null;
}

const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : Number.NaN;
const approvalRefusal = (reason: string) => new KnowledgeError("invalid_request", `Knowledge export records an approval by the reserved operator author ${reason}.`);

/** A JSON object stored as text, or null when the value is not one. */
function storedObject(stored: unknown): Record<string, unknown> | null {
  if (typeof stored !== "string") return null;
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return null; }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Whether `memory`, superseded at its current revision, shows the one
 * supersession the memory writer (`knowledge-memory-service.ts`) records:
 * a different memory of the project as its replacement, at a revision that
 * replacement reached by then; the memory's only history event at its
 * current revision, `superseded`, of the project and at the memory's last
 * update; and that event's previous state, as the store records it, is the
 * same memory one revision earlier, active, unchanged in content and
 * holding `approval`, which was its last write. Read only for a memory that
 * carries an approval by the reserved author.
 */
function realSupersession(memory: Record<string, unknown>, approval: { revision: number; principalId: string; approvedAt: string }, projectId: unknown,
  memories: ReadonlyMap<unknown, Record<string, unknown>>, writes: (memoryId: unknown, revision: unknown) => ReadonlyArray<Record<string, unknown>>): boolean {
  const current = memory.revision, replacedBy = storedObject(memory.superseded_by_json);
  const replacement = replacedBy ? memories.get(replacedBy.id) : undefined;
  const replacedAt = replacedBy?.revision, reached = replacement?.revision;
  if (typeof current !== "number" || !replacement || replacement.id === memory.id || replacement.project_id !== projectId
    || typeof replacedAt !== "number" || !Number.isSafeInteger(replacedAt) || replacedAt < 1 || typeof reached !== "number" || replacedAt > reached
    || !(time(replacement.created_at) <= time(memory.updated_at))) return false;
  const found = writes(memory.id, current), event = found[0];
  if (found.length !== 1 || !event || event.operation !== "superseded" || event.project_id !== projectId || event.created_at !== memory.updated_at) return false;
  const previous = storedObject(event.previous_json);
  if (!previous) return false;
  let tags: unknown, sources: unknown;
  try { tags = JSON.parse(String(memory.tags_json)); sources = JSON.parse(String(memory.sources_json)); } catch { return false; }
  return previous.id === memory.id && previous.projectId === projectId && previous.status === "active" && previous.supersededBy === null && previous.revision === current - 1
    && previous.title === memory.title && previous.body === memory.body && previous.category === memory.category && previous.legacyId === memory.legacy_id
    && previous.createdBy === memory.created_by && previous.createdAt === memory.created_at && previous.updatedAt === approval.approvedAt
    && canonical(previous.tags) === canonical(tags) && canonical(previous.sources) === canonical(sources) && canonical(previous.approval) === canonical(approval);
}

/**
 * The approvals of the reserved operator author, checked after
 * {@link validateProvenance} (so every history row already pairs the
 * reserved ID with a local method and the reverse, and format 1 names no
 * reserved author) and before any file or database write. `latest` gives
 * the latest moment the evidence may carry: the export's creation, and on
 * import also the importer's clock. It is read only for an operator
 * approval, so a project without one is checked as before.
 *
 * The memory writer (`knowledge-memory-service.ts`) records one history
 * event per memory revision. An approval sets the memory's approval at the
 * new revision; a supersession, from an active memory, keeps the approval
 * the memory held; every other write (edit, archive, restore) clears it. So
 * a memory holds an approval only while it is active and the approval was
 * its last write, or once superseded straight after that approval.
 *
 * - A current approval by the reserved author has exactly one `approved`
 *   history event of its memory at its revision, and that event matches it by
 *   project, memory, revision, author and time and records a local method.
 *   No event is missing evidence; more than one, by any author, is ambiguous,
 *   and so is another write of the memory at that revision.
 * - That approval is held by an active memory at its revision, or by a
 *   memory superseded at the next revision through a real supersession
 *   ({@link realSupersession}). An archived memory, an active memory written
 *   again since, or a memory edited between the approval and its
 *   supersession holds none: such an approval is stale.
 * - Every `approved` event by the reserved author is one approval of a memory
 *   of this project, the only write of the memory at its revision, at a
 *   revision the memory reached after its creation (2 or later, at most the
 *   current revision). When that is the current revision the approval was the
 *   memory's last write, so the memory carries it; when the memory was
 *   superseded at the next revision, it keeps it. An earlier event stays valid
 *   after a later edit, archive, restore, approval or supersession: history
 *   is preserved.
 * - Approval times lie between the memory's creation and its last update,
 *   and none is later than `latest`.
 *
 * Other authors' approvals keep their earlier rules unless an operator event
 * shares their revision, which makes them ambiguous. Imported approvals stay
 * attribution only: the owner consent assessment accepts neither local method.
 */
function validateOperatorApprovals(snapshot: KnowledgeProjectSnapshot, latest: () => number): void {
  const projectId = snapshot.project.id;
  const key = (memoryId: unknown, revision: unknown) => JSON.stringify([memoryId, revision]);
  // Every memory history event by revision, and the `approved` events among them.
  const events = new Map<string, Array<Record<string, unknown>>>(), written = new Map<string, Array<Record<string, unknown>>>();
  const add = (map: Map<string, Array<Record<string, unknown>>>, at: string, entry: Record<string, unknown>) => { const list = map.get(at); if (list) list.push(entry); else map.set(at, [entry]); };
  for (const entry of snapshot.history) {
    if (entry.record_kind !== "memory") continue;
    const at = key(entry.record_id, entry.revision);
    add(written, at, entry);
    if (entry.operation === "approved") add(events, at, entry);
  }
  const writes = (memoryId: unknown, revision: unknown) => written.get(key(memoryId, revision)) ?? [];
  const memories = new Map<unknown, Record<string, unknown>>(snapshot.memories.map(memory => [memory.id, memory]));
  const withinMemory = (memory: Record<string, unknown>, at: unknown) => {
    const moment = time(at);
    if (Number.isNaN(moment) || moment > latest()) throw approvalRefusal("dated after the export or the import; the evidence is from the future");
    if (!(time(memory.created_at) <= moment && moment <= time(memory.updated_at))) throw approvalRefusal("outside the life of its memory; the evidence is inconsistent");
  };
  const soleWrite = (memoryId: unknown, revision: unknown) => {
    if (writes(memoryId, revision).length !== 1) throw approvalRefusal("whose memory records another write at the approval's revision; the evidence is ambiguous");
  };
  for (const memory of snapshot.memories) {
    if (typeof memory.approval_json !== "string") continue;
    const approval = storedApproval(memory.approval_json);
    if (approval === null) throw new KnowledgeError("invalid_request", "A knowledge export memory approval is not readable.");
    const found = events.get(key(memory.id, approval.revision)) ?? [];
    if (approval.principalId !== OPERATOR_PRINCIPAL_ID && !found.some(entry => entry.principal_id === OPERATOR_PRINCIPAL_ID)) continue;
    if (found.length === 0) throw approvalRefusal("without its approval event in the history; the evidence is missing");
    if (found.length > 1) throw approvalRefusal("with more than one approval event at its revision; the evidence is ambiguous");
    const event = found[0]!, current = memory.revision;
    if (approval.principalId !== OPERATOR_PRINCIPAL_ID || event.principal_id !== OPERATOR_PRINCIPAL_ID || !isLocalMethod(event.authentication_method)
      || memory.project_id !== projectId || event.project_id !== projectId || event.record_id !== memory.id || event.revision !== approval.revision
      || event.created_at !== approval.approvedAt || typeof current !== "number" || approval.revision < 2 || approval.revision > current) {
      throw approvalRefusal("that does not match its history event by project, memory, revision, author, method and time; the evidence is inconsistent");
    }
    soleWrite(memory.id, approval.revision);
    // Held by the active memory it was the last write of, or kept by a supersession straight after it.
    if (memory.status === "superseded" && approval.revision === current - 1) {
      if (!realSupersession(memory, approval, projectId, memories, writes)) {
        throw approvalRefusal("kept by a supersession that its replacement and history do not show; the evidence is inconsistent");
      }
    } else if (memory.status !== "active" || approval.revision !== current) {
      throw approvalRefusal("that its memory no longer holds after a later edit, archive or supersession; the evidence is stale");
    }
    withinMemory(memory, approval.approvedAt);
  }
  for (const entry of snapshot.history) {
    if (entry.operation !== "approved" || entry.principal_id !== OPERATOR_PRINCIPAL_ID) continue;
    const memory = entry.record_kind === "memory" ? memories.get(entry.record_id) : undefined;
    if (!memory || memory.project_id !== projectId || entry.project_id !== projectId || !isLocalMethod(entry.authentication_method)) {
      throw approvalRefusal("on a history event that names no memory of the project with a local method; the evidence is inconsistent");
    }
    if ((events.get(key(entry.record_id, entry.revision))?.length ?? 0) > 1) throw approvalRefusal("with more than one approval event at its revision; the evidence is ambiguous");
    const revision = entry.revision, current = memory.revision;
    if (typeof revision !== "number" || typeof current !== "number" || revision < 2 || revision > current) {
      throw approvalRefusal("at a revision its memory never reached by an approval; the evidence is inconsistent");
    }
    soleWrite(entry.record_id, revision);
    const carried = typeof memory.approval_json === "string" && storedApproval(memory.approval_json)?.revision === revision;
    // The approval was the memory's last write: the memory must carry it, matched above.
    if (revision === current && !carried) {
      throw approvalRefusal("whose memory does not carry the approval of its last write; the evidence is inconsistent");
    }
    // A supersession straight after the approval keeps it, so the superseded memory carries it too.
    if (revision === current - 1 && memory.status === "superseded" && writes(entry.record_id, current).some(write => write.operation === "superseded") && !carried) {
      throw approvalRefusal("whose superseded memory does not keep the approval its supersession preserved; the evidence is inconsistent");
    }
    withinMemory(memory, entry.created_at);
  }
}

/**
 * The provenance rules of a transfer, checked by the export before it writes
 * anything and by the import after the schema and before any attachment or
 * data effect (S2-2). Imported authorship is attribution only: it never
 * authenticates, approves, grants, requests or creates a principal.
 *
 * - A task-state writer ID is exact: one the stored state's schema would trim
 *   is ambiguous and refused, in any version. With it exact, that schema's
 *   pairing check (`knowledge-task-state.ts`) pairs the exact writer.
 * - Version 1 never names the reserved operator ID nor records a local
 *   method, in history or in a task state: before schema 56 that ID could
 *   belong to any principal, so such an author is ambiguous and the import is
 *   refused rather than relabelled as the reserved operator.
 * - Version 2 pairs the reserved ID with a local method and a local method
 *   with the reserved ID, in history and (by the schema) in task states.
 * - Version 2 admits an approval by the reserved operator author only with
 *   matching, unambiguous history evidence ({@link validateOperatorApprovals}).
 *   It records who approved through the local boundary and never establishes
 *   owner consent.
 */
function validateProvenance(scan: ProvenanceScan, version: KnowledgeExportFormatVersion): void {
  if (scan.ambiguousWriter) throw new KnowledgeError("invalid_request", "A knowledge export task state names its writer with an ID that is not exact; the writer is ambiguous and is not relabelled.");
  if (version === 1 && scan.namesOperator) {
    throw new KnowledgeError("invalid_request", "A version 1 knowledge export names the reserved operator ID; its author is ambiguous and is not imported.");
  }
  if (scan.inconsistentHistory) throw new KnowledgeError("invalid_request", "Knowledge export history attributes the reserved operator author inconsistently.");
}

/**
 * The provenance the importer's snapshot schema reads before its provenance
 * scan, checked on the store's snapshot before an export scans it: every
 * history method is one Knowledge records, and every task state is read by
 * the stored state's own schema (`taskCurrentStateSchema`), which admits only
 * those methods and pairs the writer with its method in both directions. The
 * scan then pairs the exact writer ID. The version's narrower set of format 1
 * is the scan's rule.
 */
function validateExportedProvenance(snapshot: KnowledgeProjectSnapshot): void {
  for (const entry of snapshot.history) if (!(KNOWLEDGE_PROVENANCE_METHODS as readonly unknown[]).includes(entry.authentication_method)) {
    throw new KnowledgeError("invalid_request", "Knowledge export history records an authentication method that Knowledge does not record.");
  }
  for (const task of snapshot.tasks) {
    const stored: unknown = task.current_state_json;
    if (stored === null || stored === undefined) continue;
    let readable = false;
    try { readable = typeof stored === "string" && taskCurrentStateSchema.safeParse(JSON.parse(stored)).success; } catch { /* Not JSON: unreadable. */ }
    if (!readable) throw new KnowledgeError("invalid_request", "A knowledge export task state is not readable by its own schema, which pairs its writer with its method; it is not exported.");
  }
}

/** The format an export of `snapshot` created at `createdAt` takes, after refusing what the importer of that format would refuse. */
function exportFormat(snapshot: KnowledgeProjectSnapshot, createdAt: string): KnowledgeExportFormatVersion {
  validateExportedProvenance(snapshot);
  const scan = scanProvenance(snapshot), version = scan.namesOperator ? 2 : 1;
  validateProvenance(scan, version);
  validateOperatorApprovals(snapshot, () => latestEvidence(createdAt));
  return version;
}

/** The latest moment approval evidence may carry: no later than any of `moments`. */
function latestEvidence(...moments: string[]): number {
  const latest = Math.min(...moments.map(time));
  if (Number.isNaN(latest)) throw new KnowledgeError("invalid_request", "Knowledge transfer time is not readable.");
  return latest;
}

export function exportKnowledgeProject(store: Pick<TransferStore,"schemaVersion"|"exportKnowledgeProject">, identity: Pick<IdentityService,"authorizeKnowledge">, projectId: string, destination: string,
  attachmentDirectory: string, actor: AuthenticatedPrincipal, options: {applicationVersion:string;clock?:()=>string;limits?:KnowledgeAttachmentLimits}): KnowledgeProjectExportManifest {
  const limits = attachmentLimits(options.limits ?? DEFAULT_ATTACHMENT_LIMITS);
  identity.authorizeKnowledge(actor,projectId,"knowledge:export",{allowArchived:true}); identity.authorizeKnowledge(actor,projectId,"attachments:read",{allowArchived:true});
  if(existsSync(destination)) throw new KnowledgeError("invalid_request","Export destination already exists.");
  const snapshot=store.exportKnowledgeProject(projectId); if(!snapshot) throw new KnowledgeError("not_found","Knowledge project not found.");
  // Version 2 only when the project names the reserved operator author. Every other export stays format 1, which a build
  // from before schema 56 reads as long as the manifest's source schema is within that build's own ceiling.
  const createdAt = (options.clock ?? (() => new Date().toISOString()))();
  const formatVersion: KnowledgeExportFormatVersion = exportFormat(snapshot, createdAt);
  checkAttachments(snapshot, limits);
  mkdirSync(dirname(destination),{recursive:true}); const staging=mkdtempSync(join(dirname(destination),`.${basename(destination)}.partial-`));
  try {
    const serialized=Buffer.from(canonical(snapshot)); const data={file:"project.json" as const,size:serialized.byteLength,sha256:hashData(serialized)};
    if (data.size > MAX_DATA_BYTES) throw new KnowledgeError("limit_exceeded", "Knowledge project metadata exceeds 64 MiB transfer limit.");
    writeFileSync(join(staging,data.file),serialized,{mode:0o600});
    const unique=new Map<string,number>(); for(const row of snapshot.attachments){if(typeof row.sha256!=="string"||typeof row.size!=="number") throw new KnowledgeError("invalid_request","Invalid attachment metadata."); const previous=unique.get(row.sha256); if(previous!==undefined&&previous!==row.size) throw new KnowledgeError("invalid_request","Conflicting attachment metadata."); unique.set(row.sha256,row.size);}

    const attachments=[...unique].sort(([a],[b])=>a.localeCompare(b)).map(([sha256,size])=>{const file=join(sha256.slice(0,2),sha256), source=safe(attachmentDirectory,file), target=safe(join(staging,"attachments"),file); const bytes=readRegular(source,limits.fileBytes); if(bytes.byteLength!==size||hashData(bytes)!==sha256) throw new KnowledgeError("invalid_request","Attachment integrity check failed."); mkdirSync(dirname(target),{recursive:true}); copyFileSync(source,target); return {file,size,sha256};});
    const counts=Object.fromEntries((["threads","replies","tasks","memories","relations","history","attachments","importSources"] as const).map(key=>[key,snapshot[key].length]));
    const manifest:KnowledgeProjectExportManifest={formatVersion,applicationVersion:options.applicationVersion,schemaVersion:store.schemaVersion(),createdAt,projectId,data,attachments,counts};
    const manifestJson = JSON.stringify(manifest,null,2);
    if (Buffer.byteLength(manifestJson) > MAX_MANIFEST_BYTES) throw new KnowledgeError("limit_exceeded", "Knowledge project manifest exceeds 4 MiB transfer limit.");
    writeFileSync(join(staging,"manifest.json"),manifestJson,{mode:0o600}); renameSync(staging,destination); return manifest;
  } catch(error){rmSync(staging,{recursive:true,force:true}); throw error;}
}

/**
 * Imports an export directory as a new project. Every check, provenance and
 * operator approval evidence included, runs before the first attachment or
 * database write. `options.clock` is the importer's time (default: now):
 * approval evidence later than it, or than the export's creation, is refused.
 */
export function importKnowledgeProject(store: TransferStore, identity: Pick<IdentityService,"requireOwnerSession">, source: string, attachmentDirectory: string, actor: AuthenticatedPrincipal, configuredLimits: KnowledgeAttachmentLimits = DEFAULT_ATTACHMENT_LIMITS,
  options: { clock?: () => string } = {}): KnowledgeProjectExportManifest {
  const limits = attachmentLimits(configuredLimits);
  identity.requireOwnerSession(actor);
  let manifest:ParsedKnowledgeProjectExportManifest; try { manifest=parseKnowledgeProjectExportManifest(JSON.parse(readRegular(safe(source,"manifest.json"),MAX_MANIFEST_BYTES).toString("utf8"))); } catch(error) { if(error instanceof KnowledgeError) throw error; throw new KnowledgeError("invalid_request","Invalid knowledge export manifest."); }
  const formatVersion = manifest.formatVersion;
  if(!isKnowledgeExportFormatVersion(formatVersion)||manifest.schemaVersion>store.schemaVersion()) throw new KnowledgeError("invalid_request","Unsupported knowledge export version.");
  const minimumSchema = KNOWLEDGE_EXPORT_FORMAT_MINIMUM_SCHEMA[formatVersion];
  if(manifest.schemaVersion<minimumSchema) throw new KnowledgeError("invalid_request",`Knowledge export format ${formatVersion} requires source schema ${minimumSchema} or later.`);
  if(!manifest.data||manifest.data.file!=="project.json"||!Number.isSafeInteger(manifest.data.size)||manifest.data.size<1||manifest.data.size>MAX_DATA_BYTES||!/^[a-f0-9]{64}$/.test(manifest.data.sha256)) throw new KnowledgeError("invalid_request","Invalid knowledge export data manifest.");
  const dataPath=safe(source,manifest.data.file); if(lstatSync(dataPath).size!==manifest.data.size) throw new KnowledgeError("invalid_request","Knowledge export size does not match its manifest.");
  const dataBytes=readRegular(dataPath,MAX_DATA_BYTES); if(hashData(dataBytes)!==manifest.data.sha256) throw new KnowledgeError("invalid_request","Knowledge export integrity check failed.");
  let snapshot:KnowledgeProjectSnapshot; try { snapshot=parseKnowledgeProjectSnapshot(JSON.parse(dataBytes.toString("utf8")),formatVersion); } catch { throw new KnowledgeError("invalid_request","Knowledge project snapshot is invalid."); } if(snapshot.project.id!==manifest.projectId) throw new KnowledgeError("invalid_request","Manifest project ID does not match the snapshot.");
  if(snapshot.project.status!=="active") throw new KnowledgeError("invalid_request","Archived knowledge projects cannot be imported.");
  const arrays=["threads","replies","tasks","memories","relations","history","attachments","importSources"] as const; for(const key of arrays) if(!Array.isArray(snapshot[key])||snapshot[key].length!==(manifest.counts[key]??0)) throw new KnowledgeError("invalid_request",`Knowledge export count mismatch: ${key}`);
  if(!Array.isArray(snapshot.requiredPrincipals)||snapshot.requiredPrincipals.some(id=>typeof id!=="string")) throw new KnowledgeError("invalid_request","Required principals are invalid."); validateRelations(snapshot);
  const scan=scanProvenance(snapshot); validateProvenance(scan, formatVersion);
  validateOperatorApprovals(snapshot, () => latestEvidence(manifest.createdAt, (options.clock ?? (() => new Date().toISOString()))()));
  // Every author, each task-state writer included, must already exist: an import never creates, authenticates or binds a principal. Checked before any attachment is published.
  const missing=store.missingKnowledgePrincipal(scan.authors); if(missing!==null) throw new KnowledgeError("invalid_request",`Required historical principal is missing: ${missing}`);
  checkAttachments(snapshot, limits);
  if(!Array.isArray(manifest.attachments)||manifest.attachments.length>limits.projectFiles||manifest.attachments.some(item=>!Number.isSafeInteger(item.size)||item.size<1||item.size>limits.fileBytes)) throw new KnowledgeError("limit_exceeded","Knowledge import object manifest exceeds attachment limits.");
  const declared=new Map(manifest.attachments.map(item=>[item.sha256,item.size])); const referenced=new Map(snapshot.attachments.map(item=>[String(item.sha256),Number(item.size)])); if(canonical([...declared].sort())!==canonical([...referenced].sort())) throw new KnowledgeError("invalid_request","Attachment manifest does not match project metadata.");
  if (snapshot.attachments.some(item => declared.get(String(item.sha256)) !== Number(item.size)))
    throw new KnowledgeError("invalid_request", "Conflicting attachment metadata in project snapshot.");
  for (const item of manifest.attachments) {
    if (!/^[a-f0-9]{64}$/.test(item.sha256) || item.file !== join(item.sha256.slice(0,2), item.sha256))
      throw new KnowledgeError("invalid_request", "Invalid attachment manifest entry.");
    const sourcePath = safe(join(source, "attachments"), item.file);
    publishKnowledgeAttachment(attachmentDirectory, item, { path: sourcePath });
  }
  store.importKnowledgeProject(snapshot);
  return { ...manifest, formatVersion };
}
