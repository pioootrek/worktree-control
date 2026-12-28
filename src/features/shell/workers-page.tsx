"use client";

import { useCallback, useEffect, useMemo } from "react";

import { Button } from "@/components/ui/button";
import { ViewEmpty } from "@/components/view-state";
import { offered } from "@/features/configuration/configuration-model";
import { useI18n } from "@/i18n/provider";
import { WorkersView } from "./lazy-parts";
import type { ViewProps } from "./view-props";

/** Workers belong to a project, which the chosen registration names. */
export function WorkersPage(props: ViewProps) {
  const { selected, openProjectDialog, workspace: { access, data, registryParents, registryProjects } } = props;
  const { t } = useI18n();
  if (!selected) {
    return data.projects.length === 0 ? <ViewEmpty title={t("shell.noProjects")} /> : <ViewEmpty title={t("shell.chooseProject")} description={t("workers.chooseHint")} />;
  }
  const projectId = registryParents.get(selected.project.id) ?? null;
  if (projectId === null) {
    return (
      <ViewEmpty title={t("workers.noProject", { name: selected.project.name })} description={t("workers.noProjectHint")} action={openProjectDialog && (
        <Button type="button" variant="outline" onClick={event => openProjectDialog("manage", { registrationId: selected.project.id, projectId: null, trigger: event.currentTarget })}>{t("project.manage")}</Button>
      )} />
    );
  }
  if (!offered(access.onProject(projectId, "tests:run"))) return <ViewEmpty title={t("workers.denied")} description={t("workers.deniedHint")} />;
  const listed = registryProjects.find(project => project.projectId === projectId);
  return <ProjectWorkers key={projectId} {...props} selected={selected} project={{ projectId, name: listed?.name ?? selected.project.name, archived: listed?.archived ?? false }} />;
}

function ProjectWorkers({ session, workspace: { access, knowledge, notify }, selected, project, testForm, setTestForm, openView }: ViewProps & {
  selected: NonNullable<ViewProps["selected"]>;
  project: { projectId: string; name: string; archived: boolean };
}) {
  const { project: { id }, presets, presetsFailure, discovery } = selected;
  // The presets are read for this view only while it shows the registration they were asked for.
  useEffect(() => () => setTestForm(null), [id, setTestForm]);
  const asked = testForm === id;
  const discover = useCallback(() => setTestForm(id), [id, setTestForm]);
  const known = useMemo(() => ({
    ids: [...new Set((presets?.worktrees ?? []).flatMap(tree => tree.presets.map(preset => preset.id)))],
    loading: asked && (discovery.loading || (presets === null && presetsFailure === null)), failed: presetsFailure !== null, discover,
  }), [asked, discover, discovery.loading, presets, presetsFailure]);
  const { projectId } = project;
  const { accountId } = access;
  const places = {
    roles: accountId !== null && offered(access.onProject(projectId, "roles:manage")) ? () => openView("roles", { rolesProject: projectId }) : null,
    accounts: accountId !== null && offered(access.installation("accounts:manage")) ? () => openView("accounts") : null,
    reauthenticate: accountId !== null ? () => session.end("signOut") : null,
  };
  if (!knowledge) return null;
  return (
    <WorkersView credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost} notify={notify}
      owner={accountId !== null ? `account:${accountId}` : "installation"} mode={knowledge.mode} project={project} manage={offered(access.installation("workers:manage"))} presets={known} places={places} />
  );
}
