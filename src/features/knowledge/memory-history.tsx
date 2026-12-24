"use client";

import { useEffect, useRef, useState } from "react";
import { DiffView, FieldDiffView } from "@/components/diff-view";
import { Button } from "@/components/ui/button";
import { ViewFailed, ViewLoading } from "@/components/view-state";
import type { Translate } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeHistoryEntry, KnowledgeMemoryHistorySnapshot, KnowledgePage } from "@/shared/contracts/knowledge";
import { knowledgeRequest, type KnowledgeCredential } from "./knowledge-client";
import { credentialKey } from "./knowledge-hints";
import { sourceText } from "./memory-source";
import { recordDate } from "./record-date";

type Props = { token: KnowledgeCredential; principalId: string; projectId: string; recordId: string; changeVersion: number };
type Field = keyof KnowledgeMemoryHistorySnapshot;
/** The body is compared line by line on its own. */
const fields: Field[] = ["title", "category", "status", "tags", "legacyId", "sources", "approval", "supersededBy"];

export function MemoryHistory({ token, principalId, projectId, recordId, changeVersion }: Props) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<KnowledgePage<KnowledgeHistoryEntry>>({ items: [], nextOffset: null });
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const requestKey = JSON.stringify([credentialKey(token), principalId, projectId, recordId, offset, changeVersion, retry]);
  const [settledKey, setSettledKey] = useState("");
  const loading = open && settledKey !== requestKey;
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const retryRef = useRef<HTMLDivElement>(null);
  const focusPageRef = useRef(false);
  const focusRetryRef = useRef(false);
  const focusPageErrorRef = useRef(false);
  useEffect(() => {
    if (!open || settledKey === requestKey) return;
    const abort = new AbortController();
    void knowledgeRequest<KnowledgePage<KnowledgeHistoryEntry>>(token, "history", { projectId, recordKind: "memory", recordId, offset, includeComparison: true }, abort.signal)
      .then(result => { if (!abort.signal.aborted) { setPage(result); setLoaded(true); setError(false); setSettledKey(requestKey); } })
      .catch(() => { if (!abort.signal.aborted) { focusPageErrorRef.current = focusPageRef.current; focusPageRef.current = false; setError(true); setSettledKey(requestKey); } });
    return () => abort.abort();
  }, [open, settledKey, requestKey, token, projectId, recordId, offset]);
  useEffect(() => {
    if (open && error && !loading && (focusPageErrorRef.current || focusRetryRef.current)) { focusPageErrorRef.current = false; focusRetryRef.current = false; retryRef.current?.querySelector<HTMLElement>("button")?.focus(); }
    if (!open || loading || !loaded || error) return;
    if (focusPageRef.current) { focusPageRef.current = false; (listRef.current?.querySelector<HTMLElement>("[data-history-entry]") ?? summaryRef.current)?.focus(); }
    else if (focusRetryRef.current) { focusRetryRef.current = false; summaryRef.current?.focus(); }
  }, [open, loading, loaded, error, page]);
  const move = (next: number) => { focusPageRef.current = true; setOffset(next); setLoaded(false); setPage({ items: [], nextOffset: null }); };
  return <details className="border-t pt-4 text-sm" open={open} onToggle={event => { if (!event.currentTarget.open) { focusPageRef.current = false; focusRetryRef.current = false; focusPageErrorRef.current = false; } setOpen(event.currentTarget.open); }}>
    <summary ref={summaryRef} className="cursor-pointer font-medium">{t("knowledge.history")}</summary>
    <div className="space-y-3 pt-3">
      {loading && (!loaded || error) && <ViewLoading shape="text" label={t("knowledge.historyLoading")} />}
      {error && !loading && <div ref={retryRef}><ViewFailed title={t("knowledge.historyFailed")} onRetry={() => { focusRetryRef.current = true; setRetry(value => value + 1); }} /></div>}
      {!loading && !error && loaded && page.items.length === 0 && <p className="text-sm text-muted-foreground">{t("knowledge.historyEmpty")}</p>}
      {!error && <ol ref={listRef} className="divide-y">{page.items.map(entry => <HistoryItem key={entry.id} entry={entry} locale={locale} t={t} />)}</ol>}
      {!error && (offset > 0 || page.nextOffset !== null) && <nav aria-label={t("knowledge.historyPages")} className="flex flex-wrap gap-2"><Button size="sm" variant="outline" disabled={loading || offset === 0} onClick={() => move(Math.max(0, offset - 25))}>{t("knowledge.previous")}</Button><Button size="sm" variant="outline" disabled={loading || page.nextOffset === null} onClick={() => move(page.nextOffset!)}>{t("knowledge.nextPage")}</Button></nav>}
    </div>
  </details>;
}

function HistoryItem({ entry, locale, t }: { entry: KnowledgeHistoryEntry; locale: string; t: Translate }) {
  const comparison = entry.comparison;
  const restored = entry.operation === "updated" && comparison?.before?.status === "archived" && comparison.after.status === "active";
  const operation = restored ? "restored" : entry.operation;
  const when = recordDate(entry.createdAt, locale, true);
  return <li data-history-entry tabIndex={-1} className="min-w-0 space-y-2 py-3 focus-visible:outline-2 focus-visible:outline-ring">
    <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1"><strong className="font-medium">{t(`knowledge.historyOperation.${operation}` as "knowledge.historyOperation.updated")}</strong><span className="font-mono text-xs text-muted-foreground">r{entry.revision}</span><time dateTime={when ? entry.createdAt : undefined} className="text-xs text-muted-foreground">{when || t("knowledge.historyUnknownDate")}</time></p>
    <p className="break-words text-xs text-muted-foreground">{t("knowledge.historyRecordedBy", { principal: entry.principalId.length > 160 ? `${entry.principalId.slice(0, 160)}…` : entry.principalId })}</p>
    <details><summary className="cursor-pointer">{t("knowledge.historyCompare")}</summary>
      {comparison ? <Comparison before={comparison.before} after={comparison.after} revision={entry.revision} locale={locale} t={t} />
        : <p className="mt-2 text-muted-foreground">{t("knowledge.historyUnavailable")}</p>}
    </details>
    <details><summary className="cursor-pointer text-xs text-muted-foreground">{t("knowledge.historyOriginal")}</summary><pre className="mt-2 max-h-60 max-w-full overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 p-2 text-xs">{entry.previousJson === null ? t("knowledge.historyNoPrevious") : entry.previousJson.slice(0, 65536)}</pre>{entry.previousJson && entry.previousJson.length > 65536 && <p className="text-xs text-muted-foreground">{t("knowledge.historyOriginalTruncated")}</p>}</details>
  </li>;
}

function Comparison({ before, after, revision, locale, t }: { before: KnowledgeMemoryHistorySnapshot | null; after: KnowledgeMemoryHistorySnapshot; revision: number; locale: string; t: Translate }) {
  const changed = fields.filter(field => before === null || JSON.stringify(before[field]) !== JSON.stringify(after[field]));
  const bodyChanged = before === null || before.body !== after.body;
  if (!changed.length && !bodyChanged) return <p className="mt-2 text-muted-foreground">{t("knowledge.historyNoFieldChange")}</p>;
  const record = (snapshot: KnowledgeMemoryHistorySnapshot | null) => Object.fromEntries(changed.map(field => [field, snapshot && fieldText(snapshot, field, t, locale)]));
  return <div className="mt-3 space-y-3">
    {changed.length > 0 && <FieldDiffView label={t("knowledge.revisionFields", { revision })} before={record(before)} after={record(after)} fieldLabel={name => t(`knowledge.historyField.${name}` as "knowledge.historyField.title")} />}
    {bodyChanged && <DiffView label={t("knowledge.revisionBody", { revision })} before={before?.body ?? ""} after={after.body} />}
  </div>;
}

/** A field in the words its reader sees, or null when the revision has no value there. */
function fieldText(snapshot: KnowledgeMemoryHistorySnapshot, field: Field, t: Translate, locale: string): string | null {
  if (field === "category" || field === "status") return t(`knowledge.${snapshot[field]}`);
  if (field === "tags") return snapshot.tags.join(", ") || null;
  if (field === "sources") return snapshot.sources.map(source => sourceText(source, t)).join("\n") || null;
  if (field === "approval") return snapshot.approval && `${snapshot.approval.principalId} · r${snapshot.approval.revision} · ${recordDate(snapshot.approval.approvedAt, locale, true) || snapshot.approval.approvedAt}`;
  if (field === "supersededBy") return snapshot.supersededBy && `${snapshot.supersededBy.id} · r${snapshot.supersededBy.revision}`;
  return snapshot[field];
}
