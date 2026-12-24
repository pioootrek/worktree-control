"use client";

import { type ReactNode, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { knowledgeSourceHref } from "@/shared/contracts/knowledge-links";
import type { KnowledgeTaskSummary, KnowledgeThreadSummary } from "@/shared/contracts/knowledge";
import { moveInList } from "./list-keyboard";
import { useRecordCommands } from "./record-commands";
import { recordDate } from "./record-date";
import { TaskStatus } from "./task-status";
import type { useKnowledge } from "./use-knowledge";

const PAGE_SIZE = 25;

/** One page of tasks or discussions; arrows move between the rows and Enter opens one. */
export function RecordList({ model, failed, emptyAction, onOpen }: {
  model: ReturnType<typeof useKnowledge>;
  /** The read failed and no other part of the view says so. */
  failed: boolean;
  /** Undefined while nothing narrows the list. */
  emptyAction?: ReactNode; onOpen: (recordId: string) => void;
}) {
  const { t } = useI18n();
  const { selection, rows, offset, setOffset, loading, error, total, project } = model;
  const tasks = selection.tab === "backlog";
  // The project arrives with the first page of its records.
  const reading = loading || project?.id !== selection.projectId;
  useRecordCommands(useMemo(() => rows.items.map(row => ({
    key: row.id, value: row.id, title: recordTitle(row), ...("status" in row ? { hint: t(`knowledge.${row.status}`) } : {}),
  })), [rows, t]), onOpen);
  return <>
    <div className="@container min-h-0 flex-1 overflow-y-auto overscroll-contain outline-offset-[-2px]" tabIndex={0} role="region" aria-label={t("knowledge.results")} aria-busy={loading} data-knowledge-list-scroll>
      {rows.items.length > 0 && <ul className="divide-y" aria-label={t(tasks ? "knowledge.backlog" : "knowledge.discussions")} onKeyDown={event => moveInList(event, "a[data-record-id]")}>
        {rows.items.map(row => <li key={row.id}>
          <RecordRow row={row} open={row.id === selection.recordId} href={knowledgeSourceHref(selection.projectId, { kind: tasks ? "task" : "thread", id: row.id, revision: row.revision })} onOpen={() => onOpen(row.id)} />
        </li>)}
      </ul>}
      {failed && <div className="p-3"><ViewFailed title={t("knowledge.loadFailed")} onRetry={model.reload} /></div>}
      {!rows.items.length && !error && (reading ? <div className="p-3"><ViewLoading shape="text" label={t("knowledge.loading")} /></div>
        : emptyAction || (model.counts?.all ?? 0) > 0 ? <ViewEmpty title={t("knowledge.empty")} action={emptyAction} />
        : <ViewEmpty title={t(tasks ? "knowledge.emptyTasks" : "knowledge.emptyDiscussions")} description={t(tasks ? "knowledge.emptyTasksHelp" : "knowledge.emptyDiscussionsHelp")} />)}
    </div>
    {(offset > 0 || rows.nextOffset !== null || Boolean(total)) && <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-2 border-t px-3 py-1 text-xs text-muted-foreground tabular-nums">
      {total !== null && <span className="mr-auto">{t("knowledge.resultCount", { count: total })}</span>}
      {(offset > 0 || rows.nextOffset !== null) && <>
        <Button size="sm" variant="ghost" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>{t("knowledge.previous")}</Button>
        <span>{t("knowledge.pageNumber", { page: Math.floor(offset / PAGE_SIZE) + 1 })}</span>
        <Button size="sm" variant="ghost" disabled={rows.nextOffset === null || loading} onClick={() => setOffset(rows.nextOffset!)}>{t("knowledge.nextPage")}</Button>
      </>}
    </div>}
  </>;
}

const recordTitle = (row: KnowledgeTaskSummary | KnowledgeThreadSummary) => ("presentation" in row ? row.presentation?.displayTitle : undefined) ?? row.title;

function RecordRow({ row, open, href, onOpen }: { row: KnowledgeTaskSummary | KnowledgeThreadSummary; open: boolean; href: string; onOpen: () => void }) {
  const { t, locale } = useI18n();
  const presentation = "presentation" in row ? row.presentation : undefined;
  const title = recordTitle(row);
  const updated = recordDate(row.updatedAt, locale);
  return <a data-record-id={row.id} aria-label={title} aria-current={open ? "true" : undefined} href={href}
    className={cn("grid gap-x-4 gap-y-1.5 border-l-2 border-l-transparent px-3 py-2.5 outline-offset-[-2px] hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring @2xl:grid-cols-[minmax(0,1fr)_auto] @2xl:items-center",
      open && "border-l-primary bg-primary/10")}
    onClick={event => { if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return; event.preventDefault(); onOpen(); }}>
    <span className="min-w-0 space-y-0.5">
      <span className="block text-sm leading-snug font-medium break-words">{title}</span>
      {presentation?.preview && <span className="line-clamp-2 text-sm break-words text-muted-foreground">{presentation.preview}</span>}
    </span>
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {"status" in row && <span className="@2xl:w-52 @2xl:[&>span]:grid @2xl:[&>span]:grid-cols-[7.5rem_auto]"><TaskStatus status={row.status} priority={row.priority} /></span>}
      {presentation?.imported && <span>{t("knowledge.importedDiscussion")}</span>}
      {presentation && <span>{t("knowledge.replyCount", { count: presentation.replyCount })}</span>}
      {updated && !presentation?.imported && <time dateTime={row.updatedAt} className="ml-auto tabular-nums @2xl:w-24 @2xl:text-right">{updated}</time>}
    </span>
  </a>;
}
