"use client";

import { FolderCog, FolderGit2, Layers } from "lucide-react";
import { type Ref, useMemo } from "react";

import { Combobox, type ComboboxItem } from "@/components/combobox";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { ALL_PROJECTS } from "@/features/dashboard/project-selection";
import type { RegistrationViews } from "@/features/projects/registry-claims";
import type { Translate } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";

/** What is worth knowing about a registration before choosing it: archived, or a server that is not simply stopped. */
export function registrationState({ project, runtime }: Pick<ConfiguredSnapshot, "project" | "runtime">, views: RegistrationViews, t: Translate): string | undefined {
  if (views.get(project.id)?.archived) return t("projectManage.archived");
  return runtime.phase === "stopped" ? undefined : t(`projectManage.phase.${runtime.phase}`);
}

/** `value` is a registration or `ALL_PROJECTS`. */
export function ProjectCombobox({ projects, views, value, onChoose, onManage, triggerRef }: {
  projects: readonly ConfiguredSnapshot[];
  views: RegistrationViews;
  value: string | null;
  onChoose: (value: string) => void;
  /** Left out while project management cannot be opened. */
  onManage?: () => void;
  triggerRef: Ref<HTMLButtonElement>;
}) {
  const { t } = useI18n();
  const items = useMemo<ComboboxItem[]>(() => [
    { value: ALL_PROJECTS, label: t("projectSwitcher.all"), icon: Layers },
    ...projects.map(snapshot => ({
      value: snapshot.project.id, label: snapshot.project.name, icon: FolderGit2, state: registrationState(snapshot, views, t),
      ...(snapshot.project.repositoryPath ? { detail: snapshot.project.repositoryPath } : {}),
    })),
  ], [projects, t, views]);
  return (
    <Combobox label={t("projectSwitcher.label")} items={items} value={value} onValueChange={onChoose} placeholder={t("projectSwitcher.none")} triggerRef={triggerRef}
      action={onManage && { label: t("project.manage"), icon: FolderCog, run: onManage }}
      // The label stays readable for assistive technology; a phone has no room for it.
      className="h-8 min-w-0 shrink max-sm:[&>span:first-of-type]:sr-only" />
  );
}
