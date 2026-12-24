"use client";

import { GitBranch } from "lucide-react";

import { Sidebar, SidebarContent, SidebarGroup, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ShortcutKeys } from "@/features/commands";
import { useSingleKeysEnabled } from "@/features/commands/shortcut-setting";
import { useI18n } from "@/i18n/provider";
import type { ViewId } from "./view-address";
import type { ViewDef } from "./views";

export function AppSidebar({ views, view, scope, onOpen }: {
  views: readonly ViewDef[];
  view: ViewId;
  /** The project the views show, read out with the navigation on a phone. */
  scope: string;
  onOpen: (view: ViewId) => void;
}) {
  const { t } = useI18n();
  const { state, isMobile, setOpenMobile } = useSidebar();
  const singleKeys = useSingleKeysEnabled();
  const collapsed = state === "collapsed";
  return (
    <Sidebar collapsible="icon" mobileTitle={t("dashboard.navigation")} mobileDescription={scope} closeLabel={t("common.close")}>
      <SidebarHeader className="h-14 justify-center border-b border-sidebar-border px-3 group-data-[collapsible=icon]:px-2">
        <div className="flex items-center gap-2 pr-3 text-foreground group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:pr-0">
          <GitBranch className="size-4 shrink-0 text-sidebar-primary" aria-hidden />
          <span className="truncate text-sm font-semibold group-data-[collapsible=icon]:hidden">Worktree Control</span>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <nav aria-label={t("dashboard.navigation")}>
            <SidebarMenu className="gap-0.5">
              {views.map(({ id, label, icon: Icon, key }) => (
                <SidebarMenuItem key={id}>
                  {/* Beside a readable name only the keys are news, so they wait for a pointer that stays. */}
                  <Tooltip delayDuration={collapsed ? 0 : 700}>
                    <TooltipTrigger asChild>
                      <SidebarMenuButton type="button" isActive={view === id} aria-current={view === id ? "page" : undefined} aria-label={t(label)}
                        className="max-md:h-10 data-active:[&>svg]:text-sidebar-primary" onClick={() => { onOpen(id); setOpenMobile(false); }}>
                        <Icon aria-hidden /><span>{t(label)}</span>
                      </SidebarMenuButton>
                    </TooltipTrigger>
                    {!isMobile && (collapsed || singleKeys) && (
                      <TooltipContent side="right" aria-label={singleKeys ? t("shortcuts.of", { keys: `G ${t("shortcuts.then")} ${key.toUpperCase()}` }) : t(label)}>
                        {collapsed && t(label)}
                        {singleKeys && <ShortcutKeys shortcut={`g ${key}`} />}
                      </TooltipContent>
                    )}
                  </Tooltip>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </nav>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
}
