"use client";

import { FolderCog, FolderGit2, Layers, RefreshCw } from "lucide-react";
import { type Ref, useMemo } from "react";

import { Combobox, type ComboboxGroup, type ComboboxItem } from "@/components/combobox";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { ListedProject } from "@/features/dashboard/installation-session";
import { ALL_PROJECTS } from "@/features/dashboard/project-navigation";
import type { RegistrationViews } from "@/features/projects/registry-claims";
import type { Translate } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";

/** The group of the registrations that belong to no project. */
const NO_PROJECT = "none";

/** What is worth knowing about a registration before choosing it: archived, or a server that is not simply stopped. */
export function registrationState({ project, runtime }: Pick<ConfiguredSnapshot, "project" | "runtime">, views: RegistrationViews, t: Translate): string | undefined {
  if (views.get(project.id)?.archived) return t("projectManage.archived");
  return runtime.phase === "stopped" ? undefined : t(`projectManage.phase.${runtime.phase}`);
}

/** The registrations under the project each belongs to. `value` is a registration or `ALL_PROJECTS`. */
export function ProjectCombobox({ projects, groups: listed, views, value, onChoose, onRefresh, onManage, triggerRef }: {
  projects: readonly ConfiguredSnapshot[];
  /** Every listed project, also one without a registration. */
  groups: readonly ListedProject[];
  views: RegistrationViews;
  value: string | null;
  onChoose: (value: string) => void;
  /** Reads the list again. */
  onRefresh: () => void;
  /** Left out while project management cannot be opened. */
  onManage?: () => void;
  triggerRef: Ref<HTMLButtonElement>;
}) {
  const { t } = useI18n();
  const groups = useMemo<ComboboxGroup[]>(() => listed.map(({ projectId, name, archived }) => ({
    id: projectId ?? NO_PROJECT, label: projectId === null ? t("shell.withoutProject") : name,
    note: archived ? `${t("projectManage.archived")}. ${t("shell.projectWithoutRegistration")}` : t("shell.projectWithoutRegistration"),
  })).filter(({ id }, index, all) => all.findIndex(group => group.id === id) === index), [listed, t]);
  const parents = useMemo(() => new Map(listed.flatMap(({ projectId, registrationIds }) => registrationIds.map(id => [id, projectId ?? NO_PROJECT] as const))), [listed]);
  const items = useMemo<ComboboxItem[]>(() => [
    { value: ALL_PROJECTS, label: t("projectSwitcher.all"), icon: Layers },
    ...projects.map(snapshot => ({
      group: parents.get(snapshot.project.id), value: snapshot.project.id, label: snapshot.project.name, icon: FolderGit2, state: registrationState(snapshot, views, t),
      ...(snapshot.project.repositoryPath ? { detail: snapshot.project.repositoryPath } : {}),
    })),
  ], [parents, projects, t, views]);
  // The project on screen may be chosen too: that corrects an address that names an unknown one.
  return (
    <Combobox label={t("projectSwitcher.label")} items={items} value={value} onValueChange={onChoose} reportsSame placeholder={t("projectSwitcher.none")} triggerRef={triggerRef}
      groups={groups} actions={[
        { label: t("shell.refreshList"), icon: RefreshCw, run: onRefresh },
        ...(onManage ? [{ label: t("project.manage"), icon: FolderCog, run: onManage }] : []),
      ]}
      // The label stays readable for assistive technology; a phone and a narrow header have no room for it.
      className="h-8 min-w-0 shrink max-sm:[&>span:first-of-type]:sr-only @max-md:[&>span:first-of-type]:sr-only" />
  );
}
