"use client";

import { CircleAlert, CircleDot, CircleSlash, CircleStop, LoaderCircle, type LucideIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { RuntimePhase } from "@/shared/contracts";

const PLAIN = "border-transparent px-0 text-muted-foreground";
const LOOKS: Record<RuntimePhase | "none", { icon: LucideIcon; className: string; spin?: boolean }> = {
  none: { icon: CircleSlash, className: PLAIN },
  stopped: { icon: CircleStop, className: PLAIN },
  starting: { icon: LoaderCircle, className: "text-foreground", spin: true },
  running: { icon: CircleDot, className: "border-success-foreground/25 bg-success text-success-foreground" },
  stopping: { icon: LoaderCircle, className: "text-foreground", spin: true },
  failed: { icon: CircleAlert, className: "border-destructive/25 text-destructive" },
};

/** The state of a managed server as an icon and a word; a server at rest stays quiet. */
export function RuntimeBadge({ phase, noServer = false }: { phase: RuntimePhase; noServer?: boolean }) {
  const { t } = useI18n();
  const { icon: Icon, className, spin } = LOOKS[noServer ? "none" : phase];
  return (
    <Badge variant="outline" className={className}>
      <Icon aria-hidden className={cn(spin && "animate-spin motion-reduce:animate-none")} />
      {noServer ? t("project.noServer") : t(`phase.${phase}`)}
    </Badge>
  );
}
