import { isLegacyKnowledgeOperation, legacyKnowledgeSchemas, knowledgeRequestLimit, type LegacyKnowledgeRequest } from "@/shared/contracts/knowledge";
import { createHash, randomUUID } from "node:crypto";

import type { AuthenticatedPrincipal, IdentityService, KnowledgeProject } from "@/server/modules/identity";
import type { KnowledgeMutationContext, KnowledgeMutationResult, KnowledgeRuntimeLinkResult, KnowledgeStore } from "./contracts";

import { KnowledgeError } from "./knowledge-error";
export { KnowledgeError } from "./knowledge-error";
export type { KnowledgeErrorCode } from "./knowledge-error";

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
 * The three operations left on the legacy `/api/knowledge` routers and `/mcp`
 * tools until D3-3: project archive, restore and runtime linking. Knowledge
 * content (D3-2b) and attachments (D3-2c) run on the operations path through
 * `runKnowledgeContent` and `runKnowledgeAttachment`. The constructor keeps
 * its positional shape for existing compositions: `id` is no longer read
 * here, and the former sixth attachment argument is gone.
 */
export class KnowledgeService {
  constructor(
    protected readonly store: KnowledgeStore,
    protected readonly identity: Pick<IdentityService, "authorizeKnowledge" | "describeIdentity" | "authorizeKnowledgeRuntimeLink">,
    protected readonly clock: () => string = () => new Date().toISOString(),
    protected readonly id: () => string = randomUUID,
    private readonly changed: (projectId: string) => void = () => undefined,
  ) {}

  /**
   * The legacy envelope of `/api/knowledge` (both authenticators) and of the
   * legacy `/mcp` tools. Only `legacyKnowledgeSchemas` is served: a retired or
   * unknown name, an attachment name included (D3-2c), is the same
   * `invalid_request`, before the size check, input parsing, authorization or
   * any store access.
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
      case "archive_project": return this.archiveProject(request.input.projectId, request.input.expectedRevision, request.input, actor);
      case "restore_project": return this.restoreProject(request.input.projectId, request.input.expectedRevision, request.input, actor);
      case "link_runtime": return this.setRuntimeLink(request.input.projectId, request.input.runtimeProjectId, request.input.expectedRevision, request.input, actor);
    }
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
