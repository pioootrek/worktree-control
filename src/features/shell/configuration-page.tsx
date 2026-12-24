"use client";

import { useEffect } from "react";

import { ViewEmpty } from "@/components/view-state";
import { offered } from "@/features/configuration/configuration-model";
import { ConfigurationView } from "@/features/configuration/configuration-view";
import { useI18n } from "@/i18n/provider";
import type { ViewProps } from "./view-props";

export function ConfigurationPage({ workspace, actions, selected, testForm, setTestForm, openProjectDialog }: ViewProps) {
  const { t } = useI18n();
  const id = selected?.project.id;
  // The presets are read for this view only while it shows the registration they were asked for.
  useEffect(() => () => setTestForm(null), [id, setTestForm]);

  if (!selected) return <ViewEmpty title={t("shell.chooseProject")} description={t("shell.chooseProjectHint")} />;
  const { project, runtime, configuration, configurationFailure, presets, presetsFailure, discovery, godotWeb } = selected;
  const { access, registryParents, refreshConfiguration, refreshWorktrees } = workspace;
  const { session, access: may, mappingVersion } = actions.configurationFor(project.id);
  const asked = testForm === project.id;

  return (
    <ConfigurationView
      registration={{ registrationId: project.id, name: project.name, repositoryPath: project.repositoryPath, phase: runtime.phase }}
      mappingVersion={mappingVersion(project.id)}
      access={may}
      session={session}
      configuration={configuration}
      configurationFailure={configurationFailure}
      loading={offered(may.read) && configuration === null && configurationFailure === null}
      onRefresh={() => refreshConfiguration(project.id)}
      presets={{
        discovery: presets, failure: presetsFailure,
        loading: asked && (discovery.loading || (presets === null && presetsFailure === null)),
        // The first time the open form alone reads them; after that only a new scan does.
        discover: () => { if (asked) refreshWorktrees([project.id]); else setTestForm(project.id); },
      }}
      godotWeb={godotWeb}
      system={actions.systemSession}
      browse={actions.systemSession}
      onDetach={openProjectDialog && offered(access.project(project.id, "project:manage"))
        ? trigger => openProjectDialog("detach", { registrationId: project.id, projectId: registryParents.get(project.id) ?? null, trigger })
        : undefined}
    />
  );
}
