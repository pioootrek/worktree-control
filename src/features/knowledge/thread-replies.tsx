"use client";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { KnowledgeReplyPage } from "@/shared/contracts/knowledge";
import { recordDate } from "./record-date";
import { RecordReference } from "./record-reference";

const PAGE_SIZE = 25;

/** The replies of one discussion. `cited` names the one a link points at. */
export function ThreadReplies({ projectId, threadId, page, offset, cited, onPage }: {
  projectId: string; threadId: string; page: KnowledgeReplyPage; offset: number; cited?: string; onPage: (offset: number) => void;
}) {
  const { t, locale } = useI18n();
  const recorded = (value: string) => recordDate(value, locale, true) || t("knowledge.historicalDateMissing");
  return <section className="space-y-3" aria-label={t("knowledge.replies")}>
    <h4 data-replies-heading tabIndex={-1} className="scroll-mt-24 text-sm font-medium">{t("knowledge.replies")}</h4>
    {cited && page.targetFound === false && <p role="alert" className="rounded-md border px-3 py-2 text-sm">{t("knowledge.replyUnavailable")}</p>}
    {page.items.some(reply => reply.historicalImport?.sourceOrder === "verified") && <p className="text-xs text-muted-foreground">{t("knowledge.sourceOrderExplanation")}</p>}
    {page.items.map(reply => {
      const source = reply.historicalImport;
      const selected = reply.id === cited && Boolean(page.targetFound);
      return <div key={reply.id} data-reply-id={reply.id} tabIndex={-1}
        className={cn("scroll-mt-24 space-y-1.5 border-t pt-3 outline-offset-2", selected && "rounded-md border border-primary bg-primary/10 px-3 pb-3 focus-visible:outline-2 focus-visible:outline-ring")}>
        {selected && <p className="text-xs font-medium">{t("knowledge.selectedReply")}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <p className="min-w-0 break-words" data-historical-import={source ? "" : undefined}>{!source ? t("knowledge.nativeReplyAttribution", { author: reply.createdBy, date: recorded(reply.createdAt) })
            : source.sourceAttribution === "unverified" ? t("knowledge.sourceAttributionUnverified")
            : t("knowledge.historicalImport", { author: source.sourceAuthor ?? t("knowledge.historicalAuthorMissing"), date: source.sourceDateStatus === "missing" ? t("knowledge.historicalDateMissing") : source.sourceDate ?? t("knowledge.historicalDateMissing") })}
            {source?.sourceDateStatus === "invalid" ? ` · ${t("knowledge.historicalDateInvalid")}` : ""}</p>
          <RecordReference projectId={projectId} kind="reply" id={reply.id} threadId={threadId} />
        </div>
        {source?.sourceOrder === "unverified" && <p className="text-xs text-muted-foreground">{t("knowledge.sourceOrderUnverified")}</p>}
        <p className="text-base leading-7 whitespace-pre-wrap break-words">{reply.body}</p>
        {source && <details className="text-xs text-muted-foreground"><summary className="w-fit cursor-pointer">{t("knowledge.replyDetails")}</summary>
          <p className="mt-1 break-words">{t("knowledge.replyRecordedBy", { author: reply.createdBy, date: recorded(reply.createdAt), revision: reply.revision })}</p>
        </details>}
      </div>;
    })}
    {(offset > 0 || page.nextOffset !== null) && <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - PAGE_SIZE))}>{t("knowledge.previousReplies")}</Button>
      <Button size="sm" variant="outline" disabled={page.nextOffset === null} onClick={() => onPage(page.nextOffset!)}>{t("knowledge.nextReplies")}</Button>
    </div>}
  </section>;
}
