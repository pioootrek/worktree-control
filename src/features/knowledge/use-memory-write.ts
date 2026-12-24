"use client";

import { useEffect, useState } from "react";
import type { KnowledgeInput, KnowledgeOperation } from "@/shared/contracts/knowledge";
import type { KnowledgeMemory } from "@/shared/contracts/knowledge-memory";
import { knowledgeRequest, KnowledgeClientError, KnowledgeWriteOutcomeError, type KnowledgeCredential } from "./knowledge-client";
import { knowledgeRetryKey } from "./memory-editor";

type MemoryWrite = "approve_memory" | "archive_memory" | "restore_memory" | "supersede_memory";
type WriteFailure = "knowledge.conflict" | "knowledge.approveRelogin" | "knowledge.sessionExpired" | "knowledge.saveFailed" | "knowledge.outcomeUnknown";

function failureMessage(error: unknown): WriteFailure {
  if (error instanceof KnowledgeWriteOutcomeError) return "knowledge.outcomeUnknown";
  if (!(error instanceof KnowledgeClientError)) return "knowledge.saveFailed";
  if (error.failure.code === "revision_conflict") return "knowledge.conflict";
  if (error.reason === "fresh_login_required") return "knowledge.approveRelogin";
  return error.failure.code === "invalid_credential" ? "knowledge.sessionExpired" : "knowledge.saveFailed";
}

/**
 * The writes of one open memory. `onHold` hears whether another write has to
 * wait: one is on its way, or its outcome is unknown and only a retry with the
 * same key may follow.
 */
export function useMemoryWrite({ token, projectId, record, onDone, onHold }: {
  token: KnowledgeCredential; projectId: string; record: KnowledgeMemory | null; onDone: () => void; onHold: (held: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<WriteFailure | null>(null);
  const [pending, setPending] = useState<{ operation: KnowledgeOperation; input: KnowledgeInput<KnowledgeOperation> } | null>(null);
  const held = busy || pending !== null;
  useEffect(() => { onHold(held); return () => onHold(false); }, [held, onHold]);

  const send = async (prepare: () => Promise<NonNullable<typeof pending>>) => {
    setBusy(true); setError(null);
    try {
      const attempt = pending ?? await prepare();
      setPending(attempt);
      await knowledgeRequest(token, attempt.operation, attempt.input);
      setPending(null);
    } catch (failure) {
      // A definite refusal releases the key. An uncertain outcome keeps the attempt: only the person's retry repeats it, with the same key.
      if (failure instanceof KnowledgeClientError) setPending(null);
      setError(failureMessage(failure));
    } finally { setBusy(false); onDone(); }
  };
  const write = (operation: MemoryWrite, replacementId = "") => {
    if (!record) return;
    const common = { projectId, memoryId: record.id, expectedRevision: record.revision, idempotencyKey: knowledgeRetryKey() };
    void send(async () => {
      if (operation !== "supersede_memory") return { operation, input: common };
      const target = await knowledgeRequest<KnowledgeMemory>(token, "memory", { projectId, memoryId: replacementId });
      return { operation, input: { ...common, replacementId: target.id, replacementRevision: target.revision } };
    });
  };
  /** Repeats the write whose outcome is unknown. */
  const retry = pending && !busy ? () => { void send(async () => pending); } : null;
  return { held, error, write, retry };
}
