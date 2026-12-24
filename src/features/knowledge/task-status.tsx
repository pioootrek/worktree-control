import { Archive, Circle, CircleCheck, CircleDashed, CirclePause, SignalHigh, SignalLow, SignalMedium } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeTaskPriority, KnowledgeTaskStatus } from "@/shared/contracts/knowledge";
import { cn } from "@/lib/utils";

const STATUS = {
  open: { icon: Circle, className: "text-foreground" },
  in_progress: { icon: CircleDashed, className: "border-primary/60 bg-primary/10 text-foreground" },
  blocked: { icon: CirclePause, className: "border-warning-foreground/40 bg-warning text-warning-foreground" },
  done: { icon: CircleCheck, className: "border-transparent bg-success text-success-foreground" },
  archived: { icon: Archive, className: "text-muted-foreground" },
};
const PRIORITY = { now: SignalHigh, next: SignalMedium, later: SignalLow };

export function TaskStatus({ status, priority }: { status: KnowledgeTaskStatus; priority: KnowledgeTaskPriority }) {
  const { t } = useI18n();
  const { icon: StatusIcon, className } = STATUS[status];
  const PriorityIcon = PRIORITY[priority];
  return <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
    <Badge variant="outline" className={className}><StatusIcon aria-hidden />{t(`knowledge.${status}`)}</Badge>
    <span className={cn("inline-flex items-center gap-1", priority === "now" ? "font-medium text-foreground" : "text-muted-foreground")}>
      <PriorityIcon aria-hidden className="size-3.5" />{t(`knowledge.${priority}`)}
    </span>
  </span>;
}
