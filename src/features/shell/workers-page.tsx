"use client";

import { useCallback, useEffect, useMemo } from "react";

import { Button } from "@/components/ui/button";
import { ViewEmpty } from "@/components/view-state";
import { offered } from "@/features/configuration/configuration-model";
import type { ListedProject } from "@/features/dashboard/installation-session";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { useI18n } from "@/i18n/provider";
import { RemoteHistory, WorkersView } from "./lazy-parts";
import type { ViewProps } from "./view-props";

/** The projects whose tests on workers the session may see, also those without a registration on this installation. */
export const withRemoteHistory = (projects: readonly ListedProject[], access: SessionAccess) => projects.flatMap(({ projectId, name, archived }) =>
  (projectId !== null && offered(access.onProject(projectId, "tests:run")) ? [{ projectId: projectId as string, name, archived }] : []));

/** Workers belong to a project, which the chosen registration names. Without one, only what was sent to them is shown. */
export function WorkersPage(props: ViewProps) {
  const { selected, openProjectDialog, workspace: { access, data, knowledge, notify, registryParents, registryProjects } } = props;
  const { t } = useI18n();
  const projects = useMemo(() => withRemoteHistory(registryProjects, access), [access, registryProjects]);
  if (!selected) {
    return (
      <>
        {/* Without any registration the shell says what is missing. */}
        {data.projects.length > 0 && <ViewEmpty title={t("shell.chooseProject")} description={t("workers.chooseHint")} />}
        {knowledge && projects.length > 0 && (
          <RemoteHistory credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost} mode={knowledge.mode} manages={managesWorkers(access)} projects={projects} notify={notify} />
        )}
      </>
    );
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

/** Known, and not only not refused yet: an unknown right is no reason to offer to cancel what others sent. */
const managesWorkers = (access: SessionAccess) => access.installation("workers:manage") === "allowed";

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
      owner={accountId !== null ? `account:${accountId}` : "installation"} mode={knowledge.mode} project={project} manage={offered(access.installation("workers:manage"))} manages={managesWorkers(access)} presets={known} places={places} />
  );
}
