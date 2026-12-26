"use client";

import { ChevronRight, Download, MessagesSquare } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Value } from "@/components/value";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { ViewSearch } from "@/features/commands";
import { useI18n } from "@/i18n/provider";
import type { UserBackupResult, UserExportResultDto } from "@/shared/contracts/user-backup-results";
import { downloadExport } from "./download-export";
import { markWords, searchContent, searchWords, type FoundThread } from "./exports-model";
import { ExportsFailure, refusedForGood, type ExportsSession } from "./use-exports-session";
import { PLACES } from "./use-focus-place";

/** How many discussions, or replies of one, are put on the page at a time. */
const STEP = 50;
/** A longer text is cut until the user asks for all of it. */
const TEXT = 4_000;

/** What one export holds, read when it opens and dropped when it closes. The texts stay in the state of this component. */
export function ExportPreview({ session, result, projectName, onRefused, onClose }: {
  session: ExportsSession;
  result: UserExportResultDto;
  projectName: string;
  /** The file is gone or the operator no longer allows it, so the lists behind are out of date. */
  onRefused: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [artifact, setArtifact] = useState<UserBackupResult<"user_backup.artifact"> | null>(null);
  const [failure, setFailure] = useState<ExportsFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(STEP);
  const [origin] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const title = useRef<HTMLHeadingElement>(null);
  const { executionId } = result;
  const refused = useRef(onRefused);
  useEffect(() => { refused.current = onRefused; }, [onRefused]);

  useEffect(() => {
    const controller = new AbortController();
    session.read("user_backup.artifact", { executionId }, controller.signal).then(setArtifact, (cause: unknown) => {
      if (controller.signal.aborted) return;
      if (!(cause instanceof ExportsFailure)) throw cause;
      setFailure(cause);
      if (refusedForGood(cause)) refused.current();
    });
    return () => controller.abort();
  }, [attempt, executionId, session]);

  const words = useMemo(() => searchWords(query), [query]);
  const found = useMemo(() => (artifact ? searchContent(artifact.data, query) : []), [artifact, query]);
  const empty = artifact !== null && artifact.data.threads.length + artifact.data.replies.length === 0;

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent closeLabel={t("common.close")} className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-3xl" data-export-preview
        onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}
        onCloseAutoFocus={event => { event.preventDefault(); (origin?.isConnected ? origin : document.querySelector<HTMLElement>(PLACES.resultsTab))?.focus(); }}>
        <SheetHeader className="border-b pr-12">
          <SheetTitle ref={title} tabIndex={-1} className="wrap-anywhere outline-none">{t("exports.preview.title", { project: artifact?.data.project.name ?? projectName })}</SheetTitle>
          <SheetDescription>{new Date(result.dueAt).toLocaleString(locale, { dateStyle: "long", timeStyle: "short" })}{artifact && ` · ${t("exports.preview.counts", { threads: artifact.data.threads.length, replies: artifact.data.replies.length })}`}</SheetDescription>
          <Value kind="id" value={executionId} label={t("exports.preview.id")} className="mt-1 w-fit max-w-full" />
          {artifact && !empty && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <ViewSearch className="min-w-48 flex-1" value={query} onChange={event => { setQuery(event.target.value); setShown(STEP); }} placeholder={t("exports.preview.search")} aria-label={t("exports.preview.search")} />
              <Button type="button" variant="outline" onClick={() => downloadExport(artifact)}><Download aria-hidden />{t("exports.download")}</Button>
            </div>
          )}
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {artifact === null ? (failure === null ? <ViewLoading shape="text" /> : <ViewFailed title={t("exports.preview.unread")} detail={failure.message} {...(refusedForGood(failure) ? {} : { onRetry: () => { setFailure(null); setAttempt(count => count + 1); } })} />)
            : empty ? <ViewEmpty title={t("exports.preview.empty")} />
              : (
                <div className="grid min-w-0 gap-3">
                  <p role="status" className={words.length === 0 ? "sr-only" : "text-sm text-muted-foreground"}>
                    {words.length === 0 ? "" : found.length === 0 ? t("exports.preview.noMatch", { query: query.trim() }) : t("exports.preview.found", { threads: found.length, replies: found.reduce((sum, item) => sum + item.found.length, 0) })}
                  </p>
                  <ol className="grid min-w-0 gap-2">
                    {found.slice(0, shown).map(item => <Discussion key={`${item.thread?.id ?? ""} ${words.join(" ")}`} item={item} words={words} />)}
                  </ol>
                  {found.length > shown && <Button type="button" variant="outline" size="sm" className="justify-self-center" onClick={() => setShown(count => count + STEP)}>{t("exports.preview.more", { count: found.length - shown })}</Button>}
                </div>
              )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** One discussion: closed to its title, or open with what the search found. */
function Discussion({ item: { thread, replies, found }, words }: { item: FoundThread; words: readonly string[] }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(words.length > 0);
  const [shown, setShown] = useState(STEP);
  const time = (at: string) => { const value = new Date(at); return Number.isNaN(value.getTime()) ? at : value.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }); };
  return (
    <li className="min-w-0 rounded-lg border" data-export-thread={thread?.id ?? ""}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <h3>
          <CollapsibleTrigger className="group flex w-full items-start gap-2 rounded-lg px-3 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium wrap-anywhere">{thread ? <Marked text={thread.title} words={words} /> : t("exports.preview.orphans")}</span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                {thread && <span>{time(thread.updatedAt)}</span>}
                <span className="inline-flex items-center gap-1"><MessagesSquare aria-hidden className="size-3.5" />{words.length > 0 && found.length < replies.length ? t("exports.preview.repliesFound", { found: found.length, count: replies.length }) : t("exports.preview.replies", { count: replies.length })}</span>
              </span>
            </span>
          </CollapsibleTrigger>
        </h3>
        <CollapsibleContent className="grid min-w-0 gap-3 border-t px-3 py-3 sm:pl-9">
          {thread && thread.body !== "" && <Body text={thread.body} words={words} />}
          {found.length > 0 && (
            <ol className="grid min-w-0 gap-3">
              {found.slice(0, shown).map(reply => (
                <li key={reply.id} className="grid min-w-0 gap-1 border-l-2 pl-3">
                  <time dateTime={reply.createdAt} className="text-xs text-muted-foreground">{time(reply.createdAt)}</time>
                  <Body text={reply.body} words={words} />
                </li>
              ))}
            </ol>
          )}
          {found.length > shown && <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => setShown(count => count + STEP)}>{t("exports.preview.moreReplies", { count: found.length - shown })}</Button>}
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Body({ text, words }: { text: string; words: readonly string[] }) {
  const { t } = useI18n();
  const [whole, setWhole] = useState(false);
  // A search may have found something after the cut.
  const cut = !whole && words.length === 0 && text.length > TEXT;
  return (
    <div className="min-w-0">
      <p className="max-w-prose text-sm whitespace-pre-wrap wrap-anywhere"><Marked text={cut ? `${text.slice(0, TEXT)}…` : text} words={words} /></p>
      {cut && <Button type="button" variant="link" size="sm" className="h-auto px-0 text-foreground" onClick={() => setWhole(true)}>{t("exports.preview.whole")}</Button>}
    </div>
  );
}

function Marked({ text, words }: { text: string; words: readonly string[] }) {
  return markWords(text, words).map((part, index) => (part.hit ? <mark key={index} className="rounded-xs bg-primary/30 text-inherit">{part.text}</mark> : part.text));
}
