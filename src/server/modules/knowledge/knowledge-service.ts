import { isLegacyKnowledgeOperation, legacyKnowledgeSchemas, knowledgeRequestLimit, type LegacyKnowledgeRequest } from "@/shared/contracts/knowledge";
import { createHash, randomUUID } from "node:crypto";

import type { AuthenticatedPrincipal, IdentityService, KnowledgeProject } from "@/server/modules/identity";
import type { KnowledgeMutationContext, KnowledgeMutationResult, KnowledgeRuntimeLinkResult, KnowledgeStore } from "./contracts";

import { KnowledgeError } from "./knowledge-error";
export { KnowledgeError } from "./knowledge-error";
export type { KnowledgeErrorCode } from "./knowledge-error";
import type { KnowledgeAttachmentService } from "./attachment-service";

export interface KnowledgeWriteOptions { idempotencyKey: string }

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function canonicalHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

/**
 * The eight operations left on the legacy `/api/knowledge` routers and `/mcp`
 * tools (D3-2b): project archive, restore and runtime linking, and the
 * attachment family. Knowledge content runs through `runKnowledgeContent` on
 * the operations path; the direct content methods this class carried before
 * D3-2b are gone. The constructor keeps its positional shape for existing
 * compositions: `id` is no longer read here.
 */
export class KnowledgeService {
  constructor(
    protected readonly store: KnowledgeStore,
    protected readonly identity: Pick<IdentityService, "authorizeKnowledge" | "describeIdentity" | "authorizeKnowledgeRuntimeLink">,
    protected readonly clock: () => string = () => new Date().toISOString(),
    protected readonly id: () => string = randomUUID,
    private readonly changed: (projectId: string) => void = () => undefined,
    private readonly attachments?: KnowledgeAttachmentService,
  ) {}

  /**
   * The legacy envelope of `/api/knowledge` (both authenticators) and of the
   * legacy `/mcp` tools. Only `legacyKnowledgeSchemas` is served: a retired or
   * unknown name is the same `invalid_request`, before the size check, input
   * parsing, authorization or any store access (D3-2b).
   */
  execute(value: unknown, actor: AuthenticatedPrincipal) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new KnowledgeError("invalid_request", "Invalid knowledge request.");
    const envelope = value as Record<string, unknown>;
    const operation = envelope.operation;
    if (Object.keys(envelope).some(key => key !== "operation" && key !== "input") || !isLegacyKnowledgeOperation(operation)) throw new KnowledgeError("invalid_request", "Invalid knowledge operation.");
    const requestLimit = knowledgeRequestLimit(operation);
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > requestLimit) throw new KnowledgeError("limit_exceeded", "Knowledge request exceeds its operation limit.");
    const parsed = legacyKnowledgeSchemas[operation].safeParse(envelope.input);
    if (!parsed.success) throw new KnowledgeError("invalid_request", "Invalid knowledge input.");
    const request = { operation, input: parsed.data } as LegacyKnowledgeRequest;
    return this.dispatch(request, actor);
  }

  private dispatch(request: LegacyKnowledgeRequest, actor: AuthenticatedPrincipal) {
    switch (request.operation) {
      case "attachment_policy": return this.requireAttachments().policy(request.input.projectId, actor);
      case "check_attachment_batch": return this.requireAttachments().checkBatch(request.input.projectId, request.input.recordKind, request.input.recordId, request.input.files, actor, request.input.evidence);
      case "attachments": return this.requireAttachments().list(request.input.projectId, request.input.recordKind, request.input.recordId, actor,request.input.limit,request.input.offset);
      case "attachment": { const result = this.requireAttachments().download(request.input.projectId, request.input.attachmentId, actor); return { attachment: result.attachment, disposition: result.disposition, dataBase64: Buffer.from(result.data).toString("base64") }; }
      case "create_attachment": {
        const data = Buffer.from(request.input.dataBase64, "base64");
        if (data.toString("base64") !== request.input.dataBase64) throw new KnowledgeError("invalid_request", "Attachment requires canonical padded base64.");
        return this.notify(request.input.projectId, this.requireAttachments().upload(request.input.projectId, request.input.recordKind, request.input.recordId, { filename: request.input.filename, mediaType: request.input.mediaType, data, sha256: request.input.sha256, idempotencyKey: request.input.idempotencyKey }, actor));
      }
      case "archive_project": return this.archiveProject(request.input.projectId, request.input.expectedRevision, request.input, actor);
      case "restore_project": return this.restoreProject(request.input.projectId, request.input.expectedRevision, request.input, actor);
      case "link_runtime": return this.setRuntimeLink(request.input.projectId, request.input.runtimeProjectId, request.input.expectedRevision, request.input, actor);
    }
  }

  private requireAttachments(): KnowledgeAttachmentService {
    if (!this.attachments) throw new KnowledgeError("invalid_request", "Attachment service is unavailable.");
    return this.attachments;
  }

  protected notify<T>(projectId: string, result: KnowledgeMutationResult<T>): KnowledgeMutationResult<T> {
    if (!result.replayed) this.changed(projectId);
    return result;
  }

  archiveProject(projectId: string, expectedRevision: number, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeProject> {
    return this.setProjectStatus(projectId, "archived", expectedRevision, options, actor);
  }

  restoreProject(projectId: string, expectedRevision: number, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeProject> {
    return this.setProjectStatus(projectId, "active", expectedRevision, options, actor);
  }

  private setProjectStatus(projectId: string, status: KnowledgeProject["status"], expectedRevision: number, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeProject> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    this.revision(expectedRevision);
    const operation = status === "active" ? "project.restore" : "project.archive";
    const context = this.context(operation, projectId, { expectedRevision }, options, actor);
    const replay = this.store.findIdempotentResult<KnowledgeProject>(operation, context);
    if (replay) return replay;
    const current = this.store.getKnowledgeProject(projectId);
    if (!current) throw new KnowledgeError("not_found", "Nie znaleziono projektu wiedzy.");
    if (status === "archived" && current.status !== "active") throw new KnowledgeError("invalid_request", "Projekt wiedzy jest już zarchiwizowany.");
    const project = { ...current, status, revision: expectedRevision + 1, updatedAt: this.clock() };
    return this.notify(projectId, this.store.updateKnowledgeProject(project, expectedRevision, context));
  }

  setRuntimeLink(projectId: string, runtimeProjectId: string | null, expectedRevision: number, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeRuntimeLinkResult> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    this.revision(expectedRevision);
    this.identity.authorizeKnowledgeRuntimeLink(actor);
    const context = this.context("project.runtime_link", projectId, { runtimeProjectId, expectedRevision }, options, actor);
    const replay = this.store.findIdempotentResult<KnowledgeRuntimeLinkResult>("project.runtime_link", context);
    if (replay) return replay;
    this.requireActiveProject(projectId);
    if (runtimeProjectId !== null) {
      if (!this.store.hasRuntimeProject(runtimeProjectId)) throw new KnowledgeError("not_found", "Nie znaleziono projektu runtime.");
      const owner = this.store.getRuntimeLinkOwner(runtimeProjectId);
      if (owner !== null && owner !== projectId) throw new KnowledgeError("invalid_request", "Projekt runtime jest już powiązany z innym projektem wiedzy.");
    }
    const now = this.clock();
    const link = { projectId, runtimeProjectId, linkedAt: now, unlinkedAt: runtimeProjectId === null ? now : null };
    return this.notify(projectId, this.store.setKnowledgeProjectRuntimeLink(link, expectedRevision, context));
  }

  protected context(operation: string, projectId: string, payload: unknown, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationContext {
    const key = options.idempotencyKey.trim();
    if (!key || key.length > 200) throw new KnowledgeError("invalid_request", "Klucz idempotencji musi mieć od 1 do 200 znaków.");
    return { actor, projectId, idempotencyKey: key, requestHash: canonicalHash({ operation, projectId, payload }) };
  }

  protected requireActiveProject(projectId: string): void {
    if (this.store.getKnowledgeProject(projectId)?.status !== "active") throw new KnowledgeError("invalid_request", "Projekt wiedzy jest zarchiwizowany.");
  }

  private revision(value: number): void {
    if (!Number.isInteger(value) || value < 1) throw new KnowledgeError("invalid_request", "Oczekiwana rewizja musi być dodatnia.");
  }
}
