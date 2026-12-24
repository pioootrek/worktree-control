"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Value } from "@/components/value";
import { ViewFailed, ViewLoading } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { knowledgeSourceHref } from "@/shared/contracts/knowledge-links";
import type { KnowledgeMemory } from "@/shared/contracts/knowledge-memory";
import { knowledgeRequest, type KnowledgeAccess, type KnowledgeCredential } from "./knowledge-client";
import type { KnowledgeApprovalHint } from "./knowledge-hints";
import { MemoryEditorDialog } from "./memory-editor-dialog";
import { MemoryHistory } from "./memory-history";
import { sourceText } from "./memory-source";
import { ReaderBar } from "./reader-bar";
import { RecordAttachments } from "./record-attachments";
import { recordDate } from "./record-date";
import { RecordReference } from "./record-reference";
import { useMemoryWrite } from "./use-memory-write";

const linkClass = "underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring";

/**
 * One open memory. Its owner mounts it anew for every record, so an answer, a
 * pending write or a replacement typed for one record never reaches another.
 */
export function MemoryReader({ token, access, principalId, projectId, recordId, writable, approval, changeVersion, version, expanded, onExpandedChange, onChanged, onHold, onSelect, onClose }: {
  token: KnowledgeCredential; access: KnowledgeAccess; principalId: string; projectId: string; recordId: string;
  writable: boolean; approval: KnowledgeApprovalHint | "unavailable";
  /** Reported changes of the project, and the view's own request to read again. */
  changeVersion: number; version: number;
  expanded: boolean; onExpandedChange: (expanded: boolean) => void;
  onChanged: () => void; onHold: (held: boolean) => void; onSelect: (id: string) => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const [record, setRecord] = useState<KnowledgeMemory | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [documentOpen, setDocumentOpen] = useState(false);
  const readerRef = useRef<HTMLElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const headingFocusedRef = useRef(false);
  const { held, error, write, retry } = useMemoryWrite({ token, projectId, record, onDone: onChanged, onHold });
  useEffect(() => {
    const abort = new AbortController();
    void knowledgeRequest<KnowledgeMemory>(token, "memory", { projectId, memoryId: recordId }, abort.signal)
      .then(memory => { if (!abort.signal.aborted) { setRecord(memory); setFailed(false); } })
      .catch(() => { if (!abort.signal.aborted) { setRecord(null); setFailed(true); } });
    return () => abort.abort();
  }, [token, projectId, recordId, version, changeVersion]);
  useEffect(() => {
    // A document has a heading of its own to focus, and closing it returns to its link.
    if (documentOpen) headingFocusedRef.current = true;
    if (!record || documentOpen || headingFocusedRef.current || new URLSearchParams(window.location.search).has("document") || !window.matchMedia("(max-width: 1023px)").matches) return;
    headingFocusedRef.current = true;
    readerRef.current?.querySelector<HTMLElement>("h3")?.focus();
  }, [record, documentOpen]);

  const active = record?.status === "active";
  const approvable = approval === "allowed" && active && !record?.approval;
  const approvalHelp = active && !record?.approval && (approval === "relogin" || approval === "denied");
  const approvalHelpId = `memory-approval-help-${recordId}`;
  return <article ref={readerRef} tabIndex={-1} className="flex min-w-0 flex-col outline-none lg:min-h-0" data-memory-detail>
    <ReaderBar expanded={expanded} onExpandedChange={onExpandedChange} onClose={onClose}>
      {record && !documentOpen && <>
        <Button ref={editRef} variant="outline" disabled={!writable || !active || held} onClick={() => setEditing(true)}><Pencil aria-hidden />{t("knowledge.editMemory")}</Button>
        <Button variant={approvable ? "default" : "outline"} disabled={!approvable || held} aria-describedby={approvalHelp ? approvalHelpId : undefined} onClick={() => write("approve_memory")}>{t("knowledge.approve")}</Button>
        <Button variant="ghost" disabled={!writable || record.status === "superseded" || held} onClick={() => write(record.status === "archived" ? "restore_memory" : "archive_memory")}>{t(record.status === "archived" ? "knowledge.restoreMemory" : "knowledge.archiveMemory")}</Button>
      </>}
    </ReaderBar>
    <div tabIndex={0} role="region" aria-label={t("knowledgeLayout.reader")} className="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain" data-memory-detail-scroll>
      <div className="mx-auto max-w-3xl space-y-5 px-4 py-5 sm:px-6">
        {!record && (failed ? <ViewFailed title={t("knowledge.loadFailed")} onRetry={onChanged} /> : <ViewLoading shape="text" label={t("knowledge.loading")} />)}
        {record && error && <p role="alert" className="text-sm text-destructive">{t(error)}</p>}
        {retry && <Button variant="outline" onClick={retry}>{t("knowledge.retryOperation")}</Button>}
        {record && approvalHelp && !documentOpen && <p id={approvalHelpId} className="text-sm text-muted-foreground">{t(approval === "relogin" ? "knowledge.approveRelogin" : "knowledge.approveNotPermitted")}</p>}
        {record && (documentOpen ? <h3 tabIndex={-1} className="text-base leading-snug font-semibold break-words">{record.title}</h3> : <MemoryText memory={record} projectId={projectId} />)}
        {record && <RecordAttachments token={token} projectId={projectId} recordId={recordId} recordKind="memory" changeVersion={changeVersion} presentation="documents" onDocumentChange={setDocumentOpen} />}
        {record && !documentOpen && <>
          {active && <Supersede disabled={!writable || held} onSupersede={id => write("supersede_memory", id)} />}
          <MemoryDetails memory={record} projectId={projectId} />
          <MemoryHistory token={token} principalId={principalId} projectId={projectId} recordId={recordId} changeVersion={changeVersion + version} />
        </>}
      </div>
    </div>
    {record && <MemoryEditorDialog open={editing} trigger={() => editRef.current} token={token} access={access} principalId={principalId} projectId={projectId} record={record}
      onClose={() => setEditing(false)} onConflict={onChanged} onSaved={id => { setEditing(false); onChanged(); onSelect(id); }} />}
  </article>;
}

/** What the memory says and how far it can be trusted. */
function MemoryText({ memory, projectId }: { memory: KnowledgeMemory; projectId: string }) {
  const { t, locale } = useI18n();
  const imported = memory.reading?.kind === "imported-note" ? memory.reading : undefined;
  const approved = memory.approval?.revision === memory.revision;
  const standing = approved ? "knowledge.approved" : memory.approval && memory.status === "superseded" ? "knowledge.previouslyApproved" : "knowledge.proposed";
  const updated = recordDate(memory.updatedAt, locale);
  return <>
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <Badge variant="outline" className={memory.status === "active" ? approved ? "border-transparent bg-success text-success-foreground" : "" : "text-muted-foreground"}>{t(`knowledge.${memory.status}`)} · {t(standing)}</Badge>
        <span className="text-muted-foreground">{t(`knowledge.${memory.category}`)}</span>
        {memory.tags.map(tag => <Badge key={tag} variant="secondary" className="max-w-full"><span className="truncate">{tag}</span></Badge>)}
      </div>
      <h3 tabIndex={-1} className="text-xl leading-tight font-semibold tracking-tight break-words">{memory.title}</h3>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {imported && <span>{t("knowledge.importedNote")}</span>}
        <span>{t("knowledge.attribution", { author: memory.createdBy, revision: memory.revision })}</span>
        {updated && <span>{t("knowledge.updatedAt", { date: updated })}</span>}
        <RecordReference projectId={projectId} kind="memory" id={memory.id} />
      </div>
      {memory.approval && <p className="text-sm break-words">{t("knowledge.approvedBy", { author: memory.approval.principalId, revision: memory.approval.revision })}</p>}
    </div>
    <p className="text-base leading-7 whitespace-pre-wrap break-words">{imported && imported.bodyFormat !== "text" ? imported.summary || t("knowledge.importedSummaryFallback") : memory.body}</p>
  </>;
}

function Supersede({ disabled, onSupersede }: { disabled: boolean; onSupersede: (replacementId: string) => void }) {
  const { t } = useI18n();
  const id = useId();
  const [replacement, setReplacement] = useState("");
  return <div className="flex flex-wrap items-end gap-2 border-t pt-4">
    <div className="min-w-56 flex-1 space-y-1.5"><Label htmlFor={id}>{t("knowledge.replacementId")}</Label><Input id={id} className="font-mono" value={replacement} onChange={event => setReplacement(event.target.value)} /></div>
    <Button variant="outline" disabled={disabled || !replacement.trim()} onClick={() => onSupersede(replacement)}>{t("knowledge.supersede")}</Button>
  </div>;
}

function MemoryDetails({ memory, projectId }: { memory: KnowledgeMemory; projectId: string }) {
  const { t } = useI18n();
  const original = memory.reading?.kind === "imported-note" && memory.reading.bodyFormat !== "text";
  return <>
    <details className="border-t pt-4 text-sm"><summary className="w-fit cursor-pointer font-medium">{t("knowledgeLayout.moreDetails")}</summary>
      <div className="space-y-3 pt-3">
        {memory.legacyId && <Value kind="id" label={t("knowledge.legacyId")} value={memory.legacyId} />}
        {memory.supersededBy && <a className={`block break-all ${linkClass}`} href={knowledgeSourceHref(projectId, { kind: "memory", ...memory.supersededBy })}>{t("knowledge.replacement")}: {memory.supersededBy.id} · r{memory.supersededBy.revision}</a>}
        <div className="space-y-1.5"><h4 className="font-medium">{t("knowledge.sources")}</h4>
          <ul className="space-y-1">{memory.sources.map((source, index) => <li className="break-all" key={index}>{source.kind === "repository" || source.kind === "reply" ? sourceText(source, t)
            : <a className={linkClass} href={knowledgeSourceHref(projectId, source)}>{source.kind === "external" ? source.label : sourceText(source, t)}</a>}</li>)}</ul>
        </div>
      </div>
    </details>
    {original && <details className="border-t pt-4 text-sm"><summary className="w-fit cursor-pointer font-medium">{t("knowledge.originalPayload")}</summary>
      <pre className="mt-3 max-h-80 max-w-full overflow-auto rounded-md bg-muted/50 p-3 text-xs break-all whitespace-pre-wrap">{memory.body}</pre>
    </details>}
  </>;
}
