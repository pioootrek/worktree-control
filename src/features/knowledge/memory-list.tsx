"use client";

import { type ReactNode, type RefObject, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import type { Translate } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { KnowledgePage } from "@/shared/contracts/knowledge";
import { knowledgeSourceHref } from "@/shared/contracts/knowledge-links";
import type { KnowledgeSearchHit } from "@/shared/contracts/knowledge-memory";
import { moveInList } from "./list-keyboard";
import { memoryResultHref, memoryResultKey, type MemorySearchState } from "./memory-navigation";
import { useRecordCommands } from "./record-commands";
import { recordDate } from "./record-date";

const PAGE_SIZE = 25;
/** The states worth a word in a row; active is the ordinary one. */
const ROW_STATUSES = ["archived", "superseded", "open", "in_progress", "blocked", "done"] as const;

/** One page of search results from every kind of record; arrows move between the rows and Enter opens one. */
export function MemoryList({ page, state, search, principalId, projectId, recordId, listRef, emptyAction, onRetry, onPage, onOpen }: {
  page: KnowledgePage<KnowledgeSearchHit>; state: "loading" | "failed" | "ready";
  search: MemorySearchState; principalId: string; projectId: string; recordId: string; listRef: RefObject<HTMLDivElement | null>;
  /** Undefined while nothing narrows the list. */
  emptyAction?: ReactNode;
  onRetry: () => void; onPage: (offset: number) => void; onOpen: (row: KnowledgeSearchHit) => void;
}) {
  const { t } = useI18n();
  const { offset } = search;
  useRecordCommands(useMemo(() => page.items.map(row => (
    { key: memoryResultKey(row.kind, row.id), value: row, title: resultTitle(row, t), hint: t(`knowledge.source.${row.kind}`) }
  )), [page, t]), onOpen);
  return <>
    <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-offset-[-2px]" tabIndex={0} role="region" aria-label={t("knowledge.results")} aria-busy={state === "loading"}>
      {page.items.length > 0 && <ul className="divide-y" onKeyDown={event => moveInList(event, "a[data-result-key]")}>{page.items.map(row => {
        const href = knowledgeSourceHref(projectId, { kind: row.kind, id: row.id, revision: row.revision }, row.threadId ?? undefined);
        return <MemoryRow key={`${row.kind}:${row.id}`} row={row} open={row.id === recordId} searched={Boolean(search.query)}
          href={href && memoryResultHref(href, search, principalId, projectId, memoryResultKey(row.kind, row.id))} onOpen={() => onOpen(row)} />;
      })}</ul>}
      {state === "failed" && <div className="p-3"><ViewFailed title={t("knowledge.loadFailed")} onRetry={onRetry} /></div>}
      {!page.items.length && state === "loading" && <div className="p-3"><ViewLoading shape="text" label={t("knowledge.loading")} /></div>}
      {!page.items.length && state === "ready" && (emptyAction ? <ViewEmpty title={t("knowledge.empty")} action={emptyAction} />
        : <ViewEmpty title={t("knowledge.emptyMemory")} description={t("knowledge.emptyMemoryHelp")} />)}
    </div>
    {(offset > 0 || page.nextOffset !== null) && <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-end gap-x-2 border-t px-3 py-1 text-xs text-muted-foreground tabular-nums">
      <Button size="sm" variant="ghost" disabled={!offset} onClick={() => onPage(Math.max(0, offset - PAGE_SIZE))}>{t("knowledge.previous")}</Button>
      <span>{t("knowledge.pageNumber", { page: Math.floor(offset / PAGE_SIZE) + 1 })}</span>
      <Button size="sm" variant="ghost" disabled={page.nextOffset === null} onClick={() => onPage(page.nextOffset!)}>{t("knowledge.nextPage")}</Button>
    </div>}
  </>;
}

const resultTitle = (row: KnowledgeSearchHit, t: Translate) => (row.kind === "reply" ? t("knowledge.replyInThread", { title: row.title }) : row.title);

function MemoryRow({ row, open, searched, href, onOpen }: { row: KnowledgeSearchHit; open: boolean; searched: boolean; href: string; onOpen: () => void }) {
  const { t, locale } = useI18n();
  const title = resultTitle(row, t);
  const imported = row.kind === "memory" && row.reading?.kind === "imported-note";
  const summary = !searched && imported && row.reading?.bodyFormat !== "text" ? row.reading?.summary || t("knowledge.importedSummaryFallback") : row.excerpt;
  const status = ROW_STATUSES.find(value => value === row.status);
  const updated = recordDate(row.updatedAt, locale);
  return <li className={cn("relative border-l-2 border-l-transparent px-3 py-2.5 has-[a:hover]:bg-muted/60", open && "border-l-primary bg-primary/10")}>
    {/* The link covers the whole row; its outline is drawn around the row as well. */}
    {href ? <a data-result-key={memoryResultKey(row.kind, row.id)} aria-current={open ? "true" : undefined} href={href}
      className="block text-sm leading-snug font-medium break-words outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:outline-offset-[-2px] focus-visible:after:outline-ring"
      onClick={event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault(); onOpen();
      }}>{title}</a> : <span className="block text-sm font-medium break-words">{title} · {t("knowledge.relationUnavailable")}</span>}
    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>{t(imported ? "knowledge.importedNote" : `knowledge.source.${row.kind}`)}</span>
      {status && <span>{t(`knowledge.${status}`)}</span>}
      {searched && row.matchSource && row.matchSource !== "body" && <span>{t(row.matchSource === "title" ? "knowledge.searchTitleMatch" : "knowledge.searchMetadataMatch")}</span>}
      {updated && <time dateTime={row.updatedAt} className="ml-auto tabular-nums">{updated}</time>}
    </p>
    <p data-search-excerpt className={cn("mt-1 text-sm break-words text-muted-foreground", !searched && "line-clamp-2")}>{summary}</p>
  </li>;
}
