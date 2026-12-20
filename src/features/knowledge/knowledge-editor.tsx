"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeFailure, KnowledgeTask, KnowledgeTaskPriority, KnowledgeTaskStatus, KnowledgeThread } from "@/shared/contracts/knowledge";
import { KnowledgeClientError, KnowledgeWriteOutcomeError, knowledgeRequest, type KnowledgeAccess, type KnowledgeCredential } from "./knowledge-client";
import { knowledgeDraftIdentity, openKnowledgeDraftStore, type KnowledgeDraftStore } from "./installation-draft-session";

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

export const fieldClass = "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
export type EditorMode = "thread" | "task" | "reply" | "from_thread" | "edit";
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
  return <form className="space-y-4 rounded-xl border border-border p-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <h3 className="text-lg font-semibold">{t(mode === "reply" ? "knowledge.reply" : mode === "edit" ? "knowledge.edit" : mode === "from_thread" ? "knowledge.fromThread" : mode === "thread" ? "knowledge.addDiscussion" : "knowledge.addTask")}</h3>
    {draft.error && <Alert variant="destructive"><AlertDescription>{t(editorFailureMessage(draft.error.code))}</AlertDescription></Alert>}
    {conflict && record && <div className="space-y-2">
      <p>{t("knowledge.savedVersion", { revision: record.revision })}</p>
      <p className="font-medium">{record.title}</p>
      <p className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">{"description" in record ? record.description : record.body}</p>
      <Button type="button" variant="outline" disabled={busy || record.revision <= draft.expectedRevision} onClick={() => edit({ expectedRevision: record.revision, error: null })}>{t("knowledge.rebaseDraft")}</Button>
    </div>}
    {mode !== "reply" && <div className="space-y-2"><Label htmlFor={`${id}-title`}>{t("knowledge.recordTitle")}</Label><Input autoFocus id={`${id}-title`} required maxLength={200} value={draft.title} onChange={event => edit({ title: event.target.value })} disabled={busy} /></div>}
    <div className="space-y-2"><Label htmlFor={`${id}-body`}>{t("knowledge.body")}</Label><textarea autoFocus={mode === "reply"} id={`${id}-body`} className={`${fieldClass} min-h-36`} required maxLength={65536} value={draft.body} onChange={event => edit({ body: event.target.value })} disabled={busy} /></div>
    {mode !== "reply" && mode !== "thread" && <div className="flex flex-wrap gap-4">
      <div className="space-y-2"><Label htmlFor={`${id}-priority`}>{t("knowledge.priority")}</Label><select id={`${id}-priority`} className={fieldClass} value={draft.priority} disabled={busy} onChange={event => edit({ priority: event.target.value as KnowledgeTaskPriority })}>{(["now", "next", "later"] as const).map(value => <option key={value} value={value}>{t(`knowledge.${value}`)}</option>)}</select></div>
      {mode === "edit" && <div className="space-y-2"><Label htmlFor={`${id}-status`}>{t("knowledge.status")}</Label><select id={`${id}-status`} className={fieldClass} value={draft.status} disabled={busy} onChange={event => edit({ status: event.target.value as KnowledgeTaskStatus })}>{(["open", "in_progress", "blocked", "done", "archived"] as const).map(value => <option key={value} value={value}>{t(`knowledge.${value}`)}</option>)}</select></div>}
    </div>}
    <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy || conflict}>{t(busy ? "knowledge.saving" : "knowledge.save")}</Button><Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t("knowledge.closeDraft")}</Button></div>
  </form>;
}
