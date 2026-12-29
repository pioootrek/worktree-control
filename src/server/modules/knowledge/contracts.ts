import type { KnowledgeTaskPage } from "@/shared/contracts/knowledge";
import type { KnowledgeMemory, KnowledgeSearchHit, KnowledgeSearchOptions } from "@/shared/contracts/knowledge-memory";
import type { AuthenticatedPrincipal, KnowledgeProject, KnowledgeProjectRuntimeLink } from "@/server/modules/identity";

import type { KnowledgeRecordKind, KnowledgeThread, KnowledgeReply, KnowledgeReplyPage, KnowledgeTask, KnowledgeRelation, KnowledgeRelationDestination, KnowledgeHistoryEntry, KnowledgeMutationResult, KnowledgePage, KnowledgeFilters } from "@/shared/contracts/knowledge";
import type { KnowledgeAttachment, KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import type { KnowledgeTaskStateView, TaskCurrentState } from "@/shared/contracts/knowledge-task-state";
import type { KnowledgeProvenanceMethod } from "@/shared/contracts/operator-provenance";
import type { TaskStateFacts } from "./task-state-assessment";
export type { KnowledgeRecordKind, KnowledgeTaskStatus, KnowledgeTaskPriority, KnowledgeRelationType, KnowledgeThread, KnowledgeReply, KnowledgeTask, KnowledgeRelation, KnowledgeHistoryEntry, KnowledgeMutationResult, KnowledgePage, KnowledgePageOptions, KnowledgeHistoryOptions, KnowledgeFilters } from "@/shared/contracts/knowledge";

/**
 * The legacy Knowledge write context: the store consults and writes
 * `knowledge_idempotency` under the caller's key and request hash.
 */
export interface KnowledgeLegacyMutationContext {
  via?: never;
  actor: AuthenticatedPrincipal;
  projectId: string;
  idempotencyKey: string;
  requestHash: string;
}

/**
 * The context of a write by the shared operations runner, which alone owns
 * retention and retries: the store neither reads nor writes
 * `knowledge_idempotency`, never replays, and records the actor verbatim as
 * history provenance (including the reserved operator author). Only trusted
 * server code builds it from an admitted authority; no transport input is
 * parsed into it.
 */
export interface KnowledgeOperationsMutationContext {
  via: "operations";
  projectId: string;
  actor: { principalId: string; authenticationMethod: KnowledgeProvenanceMethod };
  idempotencyKey?: never;
  requestHash?: never;
}

export type KnowledgeMutationContext = KnowledgeLegacyMutationContext | KnowledgeOperationsMutationContext;

export interface KnowledgeRuntimeLinkResult {
  link: KnowledgeProjectRuntimeLink;
  project: KnowledgeProject;
}

/**
 * Where the imported records of one Hub source of a project come from: the ID
 * the project had when the source was imported, from which the records' IDs
 * are derived. Metadata, never authority: it opens nothing under the old ID.
 */
export type KnowledgeImportOrigin = {
  project_id: string;
  source_id: string;
  derivation_project_id: string;
};
export interface KnowledgeProjectSnapshot {
  project: Record<string, unknown>;
  threads: Array<Record<string, unknown>>;
  replies: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  memories: Array<Record<string, unknown>>;
  relations: Array<Record<string, unknown>>;
  history: Array<Record<string, unknown>>;
  attachments: Array<Record<string, unknown>>;
  importSources: Array<Record<string, unknown>>;
  /** Absent, never empty, when the project has none. A source without any record has an origin too. */
  importOrigins?: KnowledgeImportOrigin[];
  requiredPrincipals: string[];
}
export interface KnowledgeProjectExportManifest {
  /** 1, or 2 when the project names the reserved operator author or has import origins (see `KNOWLEDGE_EXPORT_FORMAT_VERSIONS`). */
  formatVersion: 1 | 2;
  applicationVersion: string;
  schemaVersion: number;
  createdAt: string;
  projectId: string;
  data: { file: "project.json"; size: number; sha256: string };
  attachments: Array<{ file: string; size: number; sha256: string }>;
  /** `importOrigins` is counted only when the project has any. */
  counts: Record<string, number>;
}

export interface KnowledgeStore {
  saveAttachment(attachment: KnowledgeAttachment, context: KnowledgeMutationContext, admit?: () => void): KnowledgeMutationResult<KnowledgeAttachment>;
  getAttachment(projectId: string, id: string): KnowledgeAttachment | null;
  listAttachments(projectId: string, recordKind: KnowledgeAttachment["recordKind"], recordId: string, limit: number, offset: number): KnowledgePage<KnowledgeAttachment>;
  attachmentBytesForProject(projectId: string): number;
  attachmentCountForProject(projectId: string): number;
  attachmentLargestFileForProject(projectId: string): number;
  attachmentTargetExists(projectId: string, recordKind: KnowledgeAttachment["recordKind"], recordId: string): boolean;
  getMemory(projectId: string, id: string): KnowledgeMemory | null;
  getReply(projectId: string, id: string): KnowledgeReply | null;
  listMemories(projectId: string, limit: number, offset: number, query: string, includeInactive: boolean, taskId?: string): KnowledgePage<KnowledgeMemory>;
  listSupersededPredecessors(projectId: string, replacementId: string, limit: number): KnowledgePage<KnowledgeMemory>;
  saveMemory(memory: KnowledgeMemory, expectedRevision: number | null, operation: string, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeMemory>;
  searchKnowledge(projectId: string, limit: number, offset: number, options: KnowledgeSearchOptions): KnowledgePage<KnowledgeSearchHit>;
  createTask(task: KnowledgeTask, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeTask>;
  getKnowledgeProject(id: string): KnowledgeProject | null;
  hasRuntimeProject(id: string): boolean;
  getRuntimeLinkOwner(runtimeProjectId: string): string | null;
  findIdempotentResult<T>(operation: string, context: KnowledgeMutationContext): KnowledgeMutationResult<T> | null;
  listThreads(projectId: string, limit: number, offset: number, filters?: KnowledgeFilters): KnowledgePage<KnowledgeThread>;
  getThread(projectId: string, id: string): KnowledgeThread | null;
  listReplies(projectId: string, threadId: string, limit: number, offset: number, targetReplyId?: string): KnowledgeReplyPage;
  listRelations(projectId: string, recordKind: KnowledgeRecordKind, recordId: string, limit: number, offset: number): KnowledgePage<KnowledgeRelation>;
  relationDestinations(projectId: string, endpoints: Array<{kind: KnowledgeRecordKind; id: string}>): Array<KnowledgeRelationDestination | null>;
  getTask(projectId: string, id: string): KnowledgeTask | null;
  listTasks(projectId: string, limit: number, offset: number, filters?: KnowledgeFilters): KnowledgeTaskPage<KnowledgeTask>;
  listHistory(projectId: string, recordKind: KnowledgeHistoryEntry["recordKind"], recordId: string, limit: number, offset: number, includeComparison?: boolean): KnowledgePage<KnowledgeHistoryEntry>;
  createThread(thread: KnowledgeThread, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeThread>;
  createReply(reply: KnowledgeReply, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeReply>;
  createTaskFromThread(task: KnowledgeTask, relation: KnowledgeRelation, context: KnowledgeMutationContext): KnowledgeMutationResult<{ task: KnowledgeTask; relation: KnowledgeRelation }>;
  updateTask(task: KnowledgeTask, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeTask>;
  /** Raw stored JSON: undefined when the task is missing, null when no state was recorded. */
  getTaskStateJson(projectId: string, taskId: string): string | null | undefined;
  updateTaskState(task: KnowledgeTask, state: TaskCurrentState, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<{ task: KnowledgeTask; state: TaskCurrentState }>;
  taskStateFacts(projectId: string, task: KnowledgeTask, state: TaskCurrentState): TaskStateFacts;
  taskSystemFacts(projectId: string, taskId: string): KnowledgeTaskStateView["systemFacts"];
  /** True when every revision after `sinceRevision` is a state write, which keeps a citation of the task current. */
  taskChangedOnlyByState(projectId: string, taskId: string, sinceRevision: number): boolean;
  updateKnowledgeProject(project: KnowledgeProject, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeProject>;
  setKnowledgeProjectRuntimeLink(link: KnowledgeProjectRuntimeLink, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeRuntimeLinkResult>;
}

/** The active project an import adds to, or null to create the bundle's project. */
export type ProjectImportDestination = { readonly projectId: string } | null;
/** Who runs the import and when: the author of its own history row. The records keep their authors. */
export interface ProjectImportScope {
  destination: ProjectImportDestination;
  /** The installation's attachment policy, for what an existing project would hold afterwards. */
  limits: KnowledgeAttachmentLimits;
  author: { principalId: string; authenticationMethod: string };
  at: string;
}
export type ProjectRecordCounts = Record<"threads" | "replies" | "tasks" | "memories" | "relations" | "attachments" | "importSources", number>;
/** `present`: records the destination already held with the same content. Import origins are not records and are not counted. */
export interface ProjectImportCounts { added: ProjectRecordCounts; present: ProjectRecordCounts }
