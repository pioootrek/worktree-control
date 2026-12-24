"use client";

import { RefreshCw } from "lucide-react";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeTab, useKnowledge } from "./use-knowledge";

/** The project, its three collections and the refresh. */
export function ProjectBar({ model, onNavigate }: { model: ReturnType<typeof useKnowledge>; onNavigate: (tab: KnowledgeTab, projectId: string) => void }) {
  const { t } = useI18n();
  const { selection, project, projects, projectOffset, setProjectOffset } = model;
  const options = projects.items.map(item => ({ id: item.id, name: `${item.name}${item.status === "archived" ? ` · ${t("knowledge.archived")}` : ""}` }));
  // A link may name a project of another page of the list.
  if (selection.projectId && !options.some(option => option.id === selection.projectId)) {
    options.unshift({ id: selection.projectId, name: project?.id === selection.projectId ? project.name : t("knowledge.linkedProject") });
  }
  return <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b pb-3">
    <div className="flex w-full min-w-0 items-center gap-1 sm:w-auto">
      <Label htmlFor="knowledge-project" className="sr-only">{t("knowledge.project")}</Label>
      <Select value={selection.projectId} disabled={!options.length} onValueChange={projectId => { if (projectId && projectId !== selection.projectId) onNavigate(selection.tab, projectId); }}>
        <SelectTrigger id="knowledge-project" className="min-w-0 flex-1 font-medium sm:w-64 sm:flex-none">
          <SelectValue placeholder={t("knowledge.noProjects")}>{options.find(option => option.id === selection.projectId)?.name}</SelectValue>
        </SelectTrigger>
        <SelectContent>{options.map(option => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}</SelectContent>
      </Select>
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
