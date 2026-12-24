"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeFailure, KnowledgeTask, KnowledgeTaskPriority, KnowledgeTaskStatus, KnowledgeThread } from "@/shared/contracts/knowledge";
import { KnowledgeClientError, KnowledgeWriteOutcomeError, knowledgeRequest, type KnowledgeAccess, type KnowledgeCredential } from "./knowledge-client";
import { knowledgeDraftIdentity, openKnowledgeDraftStore, type KnowledgeDraftStore } from "./installation-draft-session";
import { ChoiceField } from "./choice-field";
import { RecordConflict, type ConflictVersion } from "./record-conflict";

function retryKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** The code an editor stores for a write whose effect the client cannot rule out. */
export const WRITE_OUTCOME_UNKNOWN = "write_outcome_unknown";

/**
 * The failure an editor keeps with its draft. An uncertain write keeps the
 * draft's key: only the person's next save repeats it, with the same key, so
 * a completed write is replayed rather than written twice. A refusal the
 * client made before sending anything (`invalid_idempotency_key`) is the
 * only case that may replace the key, because no request carried it.
 */
export function editorFailure(error: unknown): KnowledgeFailure {
  if (error instanceof KnowledgeWriteOutcomeError) return { code: WRITE_OUTCOME_UNKNOWN, error: "Write outcome unknown" };
  if (error instanceof KnowledgeClientError) return error.failure;
  return { code: WRITE_OUTCOME_UNKNOWN, error: "Write outcome unknown" };
}
export const unsentKeyRefusal = (error: unknown) => error instanceof KnowledgeClientError && error.status === 0 && error.reason === "invalid_idempotency_key";
const sessionLostCode = (code: string) => code === "credential_invalid" || code === "invalid_credential";

/** The message key of a stored editor failure. */
export function editorFailureMessage(code: string): "knowledge.conflict" | "knowledge.retryConflict" | "knowledge.sessionExpired" | "knowledge.outcomeUnknown" | "knowledge.saveFailed" {
  if (code === "revision_conflict") return "knowledge.conflict";
  if (code === "idempotency_conflict") return "knowledge.retryConflict";
  if (sessionLostCode(code)) return "knowledge.sessionExpired";
  if (code === WRITE_OUTCOME_UNKNOWN) return "knowledge.outcomeUnknown";
  return "knowledge.saveFailed";
}

export type EditorMode = "thread" | "task" | "reply" | "from_thread" | "edit";
const PRIORITIES = ["now", "next", "later"] as const;
const STATUSES = ["open", "in_progress", "blocked", "done", "archived"] as const;
interface Draft { title: string; body: string; priority: KnowledgeTaskPriority; status: KnowledgeTaskStatus; expectedRevision: number; idempotencyKey: string; error: KnowledgeFailure | null }

export function KnowledgeEditor({ token, access, principalId, projectId, mode, record, onSaved, onCancel, onConflict }: {
  token: KnowledgeCredential; access: KnowledgeAccess; principalId: string; projectId: string; mode: EditorMode;
  record?: KnowledgeTask | KnowledgeThread;
  onSaved: (recordId?: string, tab?: "backlog" | "discussions") => void;
  onCancel: () => void; onConflict: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const identity = knowledgeDraftIdentity({ kind: "record", principalId, projectId, mode, recordId: record?.id });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const storeRef = useRef<KnowledgeDraftStore | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    // Installation drafts belong to one dashboard session; account drafts stay under the account principal.
    const store = openKnowledgeDraftStore(access, identity);
    storeRef.current = store;
    const timer = setTimeout(() => {
      const initial: Draft = { title: record?.title ?? "", body: record ? ("description" in record ? record.description : mode === "from_thread" ? record.body : "") : "", priority: record && "priority" in record ? record.priority : "later", status: record && "status" in record ? record.status : "open", expectedRevision: record?.revision ?? 1, idempotencyKey: retryKey(), error: null };
      try {
        const stored = store.read() as Draft | null;
        if (stored && typeof stored.title === "string" && typeof stored.body === "string" && typeof stored.idempotencyKey === "string" && Number.isInteger(stored.expectedRevision)) setDraft(stored);
        else setDraft(initial);
      } catch { setDraft(initial); }
    }, 0);
    return () => clearTimeout(timer);
    // Only a different editor identity initializes the draft. Live records do not replace local edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [access, identity]);

  const persist = (value: Draft) => {
    setDraft(value);
    storeRef.current?.write(value);
  };
  if (!draft) return <p role="status">{t("knowledge.loading")}</p>;
  const edit = (patch: Partial<Draft>) => persist({ ...draft, ...patch });
  const submit = async () => {
    const store = storeRef.current;
    if (!store) return;
    // A result reaches this editor and the dashboard only while both still belong to the session that sent it.
    const current = () => mountedRef.current && storeRef.current === store && store.live();
    persist(draft);
    setBusy(true);
    try {
      const common = { projectId, idempotencyKey: draft.idempotencyKey };
      let result: { value: { id?: string; task?: { id: string } } };
      if (mode === "thread") result = await knowledgeRequest(token, "create_thread", { ...common, title: draft.title, body: draft.body });
      else if (mode === "reply") result = await knowledgeRequest(token, "create_reply", { ...common, threadId: record!.id, body: draft.body });
      else {
        const task = { ...common, title: draft.title, description: draft.body, priority: draft.priority };
        if (mode === "edit") result = await knowledgeRequest(token, "update_task", { ...task, taskId: record!.id, status: draft.status, expectedRevision: draft.expectedRevision });
        else if (mode === "from_thread") result = await knowledgeRequest(token, "task_from_thread", { ...task, threadId: record!.id });
        else result = await knowledgeRequest(token, "create_task", task);
      }
      // Only the draft this save stored: an editor opened again meanwhile may have changed it under the same key.
      store.discardSaved(draft);
      if (!current()) return;
      onSaved(mode === "reply" ? record!.id : result.value.task?.id ?? result.value.id, mode === "reply" || mode === "thread" ? "discussions" : "backlog");
    } catch (error) {
      if (!current()) return;
      const failure = editorFailure(error);
      persist({ ...draft, ...(unsentKeyRefusal(error) ? { idempotencyKey: retryKey() } : {}), error: failure });
      if (failure.code === "revision_conflict") onConflict();
    } finally { if (mountedRef.current && storeRef.current === store) setBusy(false); }
  };
  const conflict = draft.error?.code === "revision_conflict";
  const version = (value: Pick<Draft, "title" | "body"> & Partial<Pick<Draft, "priority" | "status">>): ConflictVersion => ({
    fields: {
      [t("knowledge.recordTitle")]: value.title,
      ...(value.status && value.priority ? { [t("knowledge.status")]: t(`knowledge.${value.status}`), [t("knowledge.priority")]: t(`knowledge.${value.priority}`) } : {}),
    },
    body: value.body,
  });
  const newer = record && record.revision > draft.expectedRevision ? record : null;
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {draft.error && <Alert variant="destructive"><AlertDescription>{t(editorFailureMessage(draft.error.code))}</AlertDescription></Alert>}
    {conflict && record && <RecordConflict revision={newer?.revision ?? null} busy={busy} rebaseDisabled={!newer} note={newer ? undefined : t("knowledge.savedVersionLoading")}
      saved={version("description" in record ? { ...record, body: record.description } : record)} draft={version(draft)}
      onRebase={() => edit({ expectedRevision: record.revision, error: null })}
      onDiscard={() => { storeRef.current?.discard(); setDraft(null); onCancel(); }} />}
    {mode !== "reply" && <div className="space-y-1.5"><Label htmlFor={`${id}-title`}>{t("knowledge.recordTitle")}</Label><Input autoFocus id={`${id}-title`} required maxLength={200} value={draft.title} onChange={event => edit({ title: event.target.value })} disabled={busy} /></div>}
    <div className="space-y-1.5"><Label htmlFor={`${id}-body`}>{t("knowledge.body")}</Label><Textarea autoFocus={mode === "reply"} id={`${id}-body`} className="max-h-[50dvh] min-h-36" required maxLength={65536} value={draft.body} onChange={event => edit({ body: event.target.value })} disabled={busy} /></div>
    {mode !== "reply" && mode !== "thread" && <div className="grid gap-4 sm:grid-cols-2">
      <ChoiceField id={`${id}-priority`} label={t("knowledge.priority")} value={draft.priority} disabled={busy} options={PRIORITIES.map(value => [value, t(`knowledge.${value}`)] as const)} onChange={priority => edit({ priority })} />
      {mode === "edit" && <ChoiceField id={`${id}-status`} label={t("knowledge.status")} value={draft.status} disabled={busy} options={STATUSES.map(value => [value, t(`knowledge.${value}`)] as const)} onChange={status => edit({ status })} />}
    </div>}
    <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy || conflict}>{t(busy ? "knowledge.saving" : "knowledge.save")}</Button><Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t("knowledge.closeDraft")}</Button></div>
  </form>;
}
