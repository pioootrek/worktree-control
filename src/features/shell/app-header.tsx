"use client";

import { RotateCcw, ShieldOff, Unplug, type LucideIcon } from "lucide-react";
import type { ReactNode, Ref } from "react";

import { Badge } from "@/components/ui/badge";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { CommandPaletteButton } from "@/features/commands";
import type { RefreshFailure } from "@/features/dashboard/use-dashboard";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/** Where the user is, what must not be missed, and the way to everything else. */
export function AppHeader({ title, titleRef, project, open, failure, restoring, menu }: {
  title: string;
  titleRef: Ref<HTMLHeadingElement>;
  /** The project choice, for a view it applies to. */
  project: ReactNode;
  /** The installation asks nobody to sign in. */
  open: boolean;
  failure: RefreshFailure | null;
  /** An accepted restore stops the controller. */
  restoring: boolean;
  menu: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <header className="sticky top-0 z-30 flex min-h-14 min-w-0 flex-wrap items-center gap-x-2 border-b bg-background px-2 py-1.5 sm:px-4">
      <SidebarTrigger aria-label={t("dashboard.toggleNavigation")} />
      <div className="@container flex min-w-0 flex-1 items-center gap-3">
        <h1 ref={titleRef} tabIndex={-1} className={cn("min-w-0 truncate text-sm font-semibold outline-none", project && "max-sm:sr-only")}>{title}</h1>
        {project}
      </div>
      <div className="flex max-w-full min-w-0 flex-wrap items-center justify-end gap-1.5">
        {open && <StateBadge icon={ShieldOff} text={t("shell.openMode")} />}
        {failure && <StateBadge icon={Unplug} text={t(failure === "connectionLost" ? "shell.disconnected" : "shell.outOfDate")} />}
        {restoring && <Badge variant="outline"><RotateCcw aria-hidden /><span className="max-md:sr-only">{t("backups.restoring.badge")}</span></Badge>}
        {/* With large text the words of the button are cut before the page gets wider than the screen. */}
        <div className="flex min-w-0 [&>button]:min-w-0 [&>button]:shrink [&>button]:justify-start [&>button]:overflow-hidden"><CommandPaletteButton /></div>
        {menu}
      </div>
      {project && <p className="w-full truncate px-1.5 pt-0.5 text-xs font-medium text-muted-foreground sm:hidden" aria-hidden>{title}</p>}
    </header>
  );
}

function StateBadge({ icon: Icon, text }: { icon: LucideIcon; text: string }) {
  return <Badge variant="outline" className="border-destructive/30 text-destructive"><Icon aria-hidden /><span className="max-md:sr-only">{text}</span></Badge>;
}
