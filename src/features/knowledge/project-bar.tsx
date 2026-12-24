"use client";

import { RefreshCw } from "lucide-react";
import { Combobox } from "@/components/combobox";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeTab, useKnowledge } from "./use-knowledge";

/** The project, its three collections and the refresh. */
export function ProjectBar({ model, onNavigate }: { model: ReturnType<typeof useKnowledge>; onNavigate: (tab: KnowledgeTab, projectId: string) => void }) {
  const { t } = useI18n();
  const { selection, project, projects, projectOffset, setProjectOffset } = model;
  const options = projects.items.map(item => ({ value: item.id, label: `${item.name}${item.status === "archived" ? ` · ${t("knowledge.archived")}` : ""}` }));
  // A link may name a project of another page of the list.
  if (selection.projectId && !options.some(option => option.value === selection.projectId)) {
    options.unshift({ value: selection.projectId, label: project?.id === selection.projectId ? project.name : t("knowledge.linkedProject") });
  }
  return <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b pb-3">
    <div className="flex w-full min-w-0 items-center gap-1 sm:w-auto">
      <Combobox label={t("knowledge.project")} items={options} value={selection.projectId || null} disabled={!options.length} placeholder={t("knowledge.noProjects")}
        onValueChange={projectId => onNavigate(selection.tab, projectId)} className="flex-1 sm:w-64 sm:flex-none [&>span:first-of-type]:sr-only" />
      {selection.projectId && <CopyButton value={selection.projectId} label={t("knowledge.copyProjectId")} showValue />}
    </div>
    {(projectOffset > 0 || projects.nextOffset !== null) && <div className="flex gap-1">
      <Button size="sm" variant="ghost" disabled={projectOffset === 0} onClick={() => setProjectOffset(Math.max(0, projectOffset - 25))}>{t("knowledge.previousProjects")}</Button>
      <Button size="sm" variant="ghost" disabled={projects.nextOffset === null} onClick={() => setProjectOffset(projects.nextOffset!)}>{t("knowledge.nextProjects")}</Button>
    </div>}
    <Tabs value={selection.tab} onValueChange={value => onNavigate(value as KnowledgeTab, selection.projectId)}>
      <TabsList aria-label={t("knowledge.title")}>
        <TabsTrigger value="backlog">{t("knowledge.backlog")}</TabsTrigger>
        <TabsTrigger value="discussions">{t("knowledge.discussions")}</TabsTrigger>
        <TabsTrigger value="memory">{t("knowledge.memory")}</TabsTrigger>
      </TabsList>
    </Tabs>
    <Button variant="ghost" className="ml-auto" onClick={model.reload}><RefreshCw aria-hidden />{t("knowledge.refresh")}</Button>
  </div>;
}
