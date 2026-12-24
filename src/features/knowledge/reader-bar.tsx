"use client";

import type { ReactNode } from "react";
import { ArrowLeft, Expand, Shrink, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n/provider";

/** The line above an open record: the way back, what can be done with the record, and the size of the reader. */
export function ReaderBar({ backLink, onClose, expanded, onExpandedChange, children }: {
  /** Replaces closing when the record was opened from another list. */
  backLink?: ReactNode;
  onClose: () => void; expanded: boolean; onExpandedChange: (expanded: boolean) => void; children?: ReactNode;
}) {
  const { t } = useI18n();
  const SizeIcon = expanded ? Shrink : Expand;
  return <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-1.5">
    {backLink ?? <Button variant="ghost" className="lg:hidden" onClick={onClose}><ArrowLeft aria-hidden />{t("knowledge.backToList")}</Button>}
    {children}
    <span className="ml-auto hidden items-center gap-1 lg:flex">
      <Button variant="ghost" aria-pressed={expanded} onClick={() => onExpandedChange(!expanded)}>
        <SizeIcon aria-hidden />{t(expanded ? "knowledgeLayout.showList" : "knowledgeLayout.expandReader")}
      </Button>
      {!backLink && <Tooltip>
        <TooltipTrigger asChild><Button variant="ghost" size="icon" aria-label={t("knowledgeLayout.closeReader")} onClick={onClose}><X aria-hidden /></Button></TooltipTrigger>
        <TooltipContent>{t("knowledgeLayout.closeReader")} (Esc)</TooltipContent>
      </Tooltip>}
    </span>
  </div>;
}
