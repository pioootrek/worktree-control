import type { KnowledgeFailure } from "@/shared/contracts/knowledge";
import { KnowledgeError } from "./knowledge-error";

export function knowledgeFailure(error: unknown): { status: number; body: KnowledgeFailure } {
  if (error instanceof KnowledgeError) {
    const status = error.code === "not_found" ? 404 : error.code.endsWith("conflict") ? 409 : error.code === "limit_exceeded" ? 413 : 400;
    return { status, body: { code: error.code, error: error.message, ...(error.currentRevision === undefined ? {} : { currentRevision: error.currentRevision }), ...(error.details ? { details: error.details } : {}) } };
  }
  return { status: 500, body: { code: "internal_error", error: "Knowledge operation failed." } };
}
