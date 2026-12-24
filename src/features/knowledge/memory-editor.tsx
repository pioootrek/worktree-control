"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeMemory, KnowledgeSource } from "@/shared/contracts/knowledge-memory";
import type { KnowledgeFailure } from "@/shared/contracts/knowledge";
import { knowledgeRequest, type KnowledgeAccess, type KnowledgeCredential } from "./knowledge-client";
import { knowledgeDraftIdentity, openKnowledgeDraftStore, type KnowledgeDraftStore } from "./installation-draft-session";
import { ChoiceField } from "./choice-field";
import { editorFailure, editorFailureMessage, unsentKeyRefusal } from "./knowledge-editor";
import { sourceText } from "./memory-source";
import { RecordConflict, type ConflictVersion } from "./record-conflict";

export const knowledgeRetryKey = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");
const CATEGORIES = ["decision", "question", "note"] as const;
const SOURCE_KINDS = ["task", "thread", "reply", "memory", "external"] as const;
const splitTags = (tags: string) => tags.split(",").map(tag => tag.trim()).filter(Boolean);
type Draft = { title: string; body: string; category: KnowledgeMemory["category"]; tags: string; legacyId: string; sources: KnowledgeSource[]; revision: number; key: string; error: KnowledgeFailure | null };

export function MemoryEditor({ token, access, principalId, projectId, record, onSaved, onClose, onConflict }: {
  token: KnowledgeCredential; access: KnowledgeAccess; principalId: string; projectId: string; record?: KnowledgeMemory;
  onSaved: (id: string) => void; onClose: () => void; onConflict: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const identity = knowledgeDraftIdentity({ kind: "memory", principalId, projectId, recordId: record?.id });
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
      const initial: Draft = { title: record?.title ?? "", body: record?.body ?? "", category: record?.category ?? "decision", tags: record?.tags.join(", ") ?? "", legacyId: record?.legacyId ?? "", sources: record?.sources ?? [{ kind: "task", id: "", revision: 1 }], revision: record?.revision ?? 1, key: knowledgeRetryKey(), error: null };
      try {
        const stored = store.read() as Draft | null;
        setDraft(stored && typeof stored.title === "string" && typeof stored.body === "string" && typeof stored.key === "string" && Array.isArray(stored.sources) ? stored : initial);
      } catch { setDraft(initial); }
    }, 0);
    return () => clearTimeout(timer);
    // Live revisions must not replace a user's pending draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [access, identity]);
  const persist = (value: Draft) => { setDraft(value); storeRef.current?.write(value); };
  if (!draft) return <p role="status">{t("knowledge.loading")}</p>;
  const edit = (patch: Partial<Draft>) => persist({ ...draft, ...patch });
  const conflict = draft.error?.code === "revision_conflict";
  const submit = async () => {
    const store = storeRef.current;
    if (!store) return;
    // A result reaches this editor and the panel only while both still belong to the session that sent it.
    const current = () => mountedRef.current && storeRef.current === store && store.live();
    setBusy(true); persist(draft);
    try {
      const input = { projectId, idempotencyKey: draft.key, title: draft.title, body: draft.body, category: draft.category,
        tags: splitTags(draft.tags), legacyId: draft.legacyId.trim() || null, sources: draft.sources };
      const result = record
        ? await knowledgeRequest<{ value: KnowledgeMemory }>(token, "update_memory", { ...input, memoryId: record.id, expectedRevision: draft.revision })
        : await knowledgeRequest<{ value: KnowledgeMemory }>(token, "create_memory", input);
      // Only the draft this save stored: an editor opened again meanwhile may have changed it under the same key.
      store.discardSaved(draft);
      if (!current()) return;
      onSaved(result.value.id);
    } catch (error) {
      if (!current()) return;
      persist({ ...draft, ...(unsentKeyRefusal(error) ? { key: knowledgeRetryKey() } : {}), error: editorFailure(error) });
      onConflict();
    } finally { if (mountedRef.current && storeRef.current === store) setBusy(false); }
  };
  const version = (value: Pick<Draft, "title" | "body" | "category" | "sources">, tags: readonly string[], legacyId: string | null): ConflictVersion => ({
    fields: {
      [t("knowledge.recordTitle")]: value.title,
      [t("knowledge.category")]: t(`knowledge.${value.category}`),
      [t("knowledge.historyField.tags")]: tags.join(", "),
      [t("knowledge.legacyId")]: legacyId ?? "",
      [t("knowledge.sources")]: value.sources.map(source => sourceText(source, t)).join("\n"),
    },
    body: value.body,
  });
  const newer = record && record.revision > draft.revision ? record : null;
  const discard = () => { storeRef.current?.discard(); setDraft(null); onClose(); };
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {record?.approval && <p className="text-sm text-muted-foreground">{t("knowledge.approvalHelp")}</p>}
    {draft.error && <Alert variant="destructive"><AlertDescription>{t(editorFailureMessage(draft.error.code))}</AlertDescription></Alert>}
    {draft.error?.code === "idempotency_conflict" && <div className="space-y-2">
      <p className="text-sm">{t("knowledge.discardDraftHelp")}</p>
      <Button type="button" variant="outline" disabled={busy} onClick={discard}>{t("knowledge.discardDraft")}</Button>
    </div>}
    {/* A changed source refuses the save as well, so the draft can be kept without a newer saved revision. */}
    {conflict && <RecordConflict revision={newer?.revision ?? null} busy={busy} note={t("knowledge.sourceConflict")}
      saved={version(record ?? draft, record?.tags ?? [], record?.legacyId ?? null)} draft={version(draft, splitTags(draft.tags), draft.legacyId.trim())}
      onRebase={() => edit({ revision: record?.revision ?? draft.revision, error: null })} onDiscard={discard} />}
    <div className="space-y-1.5"><Label htmlFor={`${id}-title`}>{t("knowledge.recordTitle")}</Label><Input id={`${id}-title`} autoFocus required maxLength={200} disabled={busy} value={draft.title} onChange={e => edit({ title: e.target.value })} /></div>
    <div className="space-y-1.5"><Label htmlFor={`${id}-body`}>{t("knowledge.body")}</Label><Textarea id={`${id}-body`} className="max-h-[50dvh] min-h-32" required maxLength={65536} disabled={busy} value={draft.body} onChange={e => edit({ body: e.target.value })} /></div>
    <div className="grid gap-4 sm:grid-cols-3">
      <ChoiceField id={`${id}-category`} label={t("knowledge.category")} value={draft.category} disabled={busy} options={CATEGORIES.map(value => [value, t(`knowledge.${value}`)] as const)} onChange={category => edit({ category })} />
      <div className="min-w-0 space-y-1.5"><Label htmlFor={`${id}-tags`}>{t("knowledge.tags")}</Label><Input id={`${id}-tags`} disabled={busy} value={draft.tags} onChange={e => edit({ tags: e.target.value })} /></div>
      <div className="min-w-0 space-y-1.5"><Label htmlFor={`${id}-legacy`}>{t("knowledge.legacyId")}</Label><Input id={`${id}-legacy`} maxLength={160} disabled={busy} value={draft.legacyId} onChange={e => edit({ legacyId: e.target.value })} /></div>
    </div>
    <fieldset className="space-y-3 border-t pt-4" disabled={busy}><legend className="sr-only">{t("knowledge.sources")}</legend>
      <div className="flex items-center justify-between gap-2"><p aria-hidden className="text-sm font-medium">{t("knowledge.sources")}</p>
        <Button type="button" variant="outline" size="sm" disabled={draft.sources.length >= 20} onClick={() => edit({ sources: [...draft.sources, { kind: "task", id: "", revision: 1 }] })}><Plus aria-hidden />{t("knowledge.addSource")}</Button></div>
      {draft.sources.map((source, index) => <SourceFields key={index} id={`${id}-${index}`} source={source} busy={busy}
        onChange={value => edit({ sources: draft.sources.map((item, at) => at === index ? value : item) })}
        onRemove={draft.sources.length === 1 ? undefined : () => edit({ sources: draft.sources.filter((_, at) => at !== index) })} />)}
    </fieldset>
    <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy || conflict}>{t(busy ? "knowledge.saving" : "knowledge.save")}</Button><Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t("knowledge.closeDraft")}</Button></div>
  </form>;
}

function SourceFields({ id, source, busy, onChange, onRemove }: { id: string; source: KnowledgeSource; busy: boolean; onChange: (source: KnowledgeSource) => void; onRemove?: () => void }) {
  const { t } = useI18n();
  const kinds: readonly KnowledgeSource["kind"][] = source.kind === "repository" ? [...SOURCE_KINDS, "repository"] : SOURCE_KINDS;
  return <div className="grid items-end gap-3 border-l pl-3 sm:grid-cols-[9rem_minmax(0,1fr)_minmax(0,10rem)_auto]">
    <ChoiceField id={`${id}-kind`} label={t("knowledge.sourceKind")} value={source.kind} disabled={busy}
      options={kinds.map(kind => [kind, kind === "repository" ? "repository" : t(`knowledge.source.${kind}`)] as const)}
      onChange={kind => { if (kind !== source.kind && kind !== "repository") onChange(kind === "external" ? { kind, url: "", label: "" } : { kind, id: "", revision: 1 }); }} />
    {source.kind === "external" ? <>
      <div className="space-y-1.5"><Label htmlFor={`${id}-url`}>{t("knowledge.sourceUrl")}</Label><Input id={`${id}-url`} type="url" required value={source.url} onChange={e => onChange({ ...source, url: e.target.value })} /></div>
      <div className="space-y-1.5"><Label htmlFor={`${id}-label`}>{t("knowledge.sourceLabel")}</Label><Input id={`${id}-label`} required value={source.label} onChange={e => onChange({ ...source, label: e.target.value })} /></div>
    </> : source.kind === "repository" ? <p className="font-mono text-xs break-all sm:col-span-2">{sourceText(source, t)}</p> : <>
      <div className="space-y-1.5"><Label htmlFor={`${id}-source`}>{t("knowledge.sourceId")}</Label><Input id={`${id}-source`} className="font-mono" required value={source.id} onChange={e => onChange({ ...source, id: e.target.value })} /></div>
      <div className="space-y-1.5"><Label htmlFor={`${id}-revision`}>{t("knowledge.sourceRevision")}</Label><Input id={`${id}-revision`} type="number" min={1} required value={source.revision} onChange={e => onChange({ ...source, revision: Number(e.target.value) })} /></div>
    </>}
    <Button type="button" variant="ghost" size="icon" aria-label={t("knowledge.removeSource")} disabled={!onRemove} onClick={onRemove}><X aria-hidden /></Button>
  </div>;
}
