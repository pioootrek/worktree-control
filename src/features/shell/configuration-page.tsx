"use client";

import { useEffect } from "react";

import { ViewEmpty } from "@/components/view-state";
import { offered } from "@/features/configuration/configuration-model";
import { ConfigurationView } from "@/features/configuration/configuration-view";
import { RegistrationValues } from "@/features/configuration/registration-values";
import { useI18n } from "@/i18n/provider";
import type { ViewProps } from "./view-props";

export function ConfigurationPage(props: ViewProps) {
  const { workspace: { access, data, knowledge }, selected } = props;
  const { t } = useI18n();
  const may = { read: access.any("secrets:read"), write: access.any("secrets:write") };
  // A role with values alone lists no project, so a session with roles may name a registration it does not see.
  const byId = access.limited && knowledge && (offered(may.read) || offered(may.write)) ? knowledge : null;
  const unlisted = data.projects.length === 0;

  return (
    <div className="grid min-w-0 gap-8">
      {selected ? <SelectedConfiguration {...props} selected={selected} />
        : unlisted ? !byId && <ViewEmpty title={t("shell.noProjects")} />
          : <ViewEmpty title={t("shell.chooseProject")} description={t("shell.chooseProjectHint")} />}
      {byId && <RegistrationValues credential={byId.credential} coordination={byId.coordination} onSessionLost={byId.onSessionLost} access={may} startsOpen={unlisted} />}
    </div>
  );
}

function SelectedConfiguration({ workspace, actions, selected, testForm, setTestForm, openProjectDialog }: ViewProps & { selected: NonNullable<ViewProps["selected"]> }) {
  const { project, runtime, configuration, configurationFailure, presets, presetsFailure, discovery, godotWeb } = selected;
  // The presets are read for this view only while it shows the registration they were asked for.
  useEffect(() => () => setTestForm(null), [project.id, setTestForm]);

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
      browse={offered(access.installation("projects:create")) ? actions.systemSession : null}
      onDetach={openProjectDialog && offered(access.project(project.id, "project:manage"))
        ? trigger => openProjectDialog("detach", { registrationId: project.id, projectId: registryParents.get(project.id) ?? null, trigger })
        : undefined}
    />
  );
}
