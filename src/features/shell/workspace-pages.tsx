"use client";

import { offered, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { DevVaultDashboard } from "@/features/dev-vault/dev-vault-dashboard";
import { KnowledgeDashboard } from "@/features/knowledge/knowledge-dashboard";
import { LogsDashboard } from "@/features/logs/logs-dashboard";
import { AllProjectsWorktrees } from "@/features/projects/all-projects-worktrees";
import { ProjectCard } from "@/features/projects/project-card";
import { ResourcesDashboard } from "@/features/storage/resources-dashboard";
import { TelemetryDashboard } from "@/features/telemetry/telemetry-dashboard";
import { TestsDashboard } from "@/features/verification/tests-dashboard";
import type { ViewProps } from "./view-props";

export function WorktreesPage({ workspace, actions, all, selected, shown, openLogs }: ViewProps) {
  const { access, refreshWorktrees, setError } = workspace;
  if (all) return <AllProjectsWorktrees snapshots={shown} access={access} controlsFor={actions.controlsFor} onDiscover={refreshWorktrees} setError={setError} onOpenLogs={openLogs} />;
  if (!selected) return null;
  const { id, name } = selected.project;
  return <ProjectCard key={id} snapshot={selected} access={access} controls={actions.controlsFor(id, name)} system={actions.systemSession} onDiscover={() => refreshWorktrees([id])} onOpenLogs={openLogs} />;
}

export function TestsPage({ workspace, actions, all, shown, selectionKey, setTestForm }: ViewProps) {
  const { access, data, observedAt, refreshTests, refreshWorktrees, setError } = workspace;
  return <TestsDashboard key={selectionKey} snapshots={shown} access={access} aggregate={all} now={observedAt} configurationFor={actions.configurationFor} enqueue={actions.enqueue}
    session={actions.testRunSession} onTestsChanged={refreshTests} onDiscover={refreshWorktrees} onShowForm={setTestForm} setError={setError} queue={data.testQueue} />;
}

export function AnalysisPage({ workspace, actions, all, selected, selectionKey }: ViewProps) {
  return <TelemetryDashboard key={selectionKey} snapshot={selected} aggregate={all} session={actions.testRunSession}
    access={selected && workspace.access.project(selected.project.id, "tests:read")} />;
}

export function ResourcesPage({ workspace, actions, all, shown, selectionKey, resources }: ViewProps) {
  return <ResourcesDashboard key={selectionKey} snapshots={shown} access={workspace.access} aggregate={all} view={resources.view} setView={resources.setView}
    session={actions.systemSession} views={workspace.registryViews} onDiscover={workspace.refreshWorktrees} />;
}

/** The log view offers a stopped server's lines when a discovery shows a launch or failed; without any, it is not known. */
const forLogs = (snapshot: ConfiguredSnapshot): ConfiguredSnapshot =>
  snapshot.discovery.result === null ? { ...snapshot, discovery: { ...snapshot.discovery, result: "unavailable" } } : snapshot;

export function LogsPage({ workspace, actions, all, shown, selectionKey }: ViewProps) {
  const readable = shown.filter(({ project }) => offered(workspace.access.project(project.id, "logs:read")));
  return <LogsDashboard key={selectionKey} snapshots={readable.map(forLogs)} aggregate={all} session={actions.systemSession} />;
}

/** Mounted with the session's own credential and coordination handle; a refresh of the session changes no prop. */
export function KnowledgePage({ workspace: { knowledge, knowledgeChange } }: ViewProps) {
  return knowledge && <KnowledgeDashboard credential={knowledge.credential} coordination={knowledge.coordination} access={knowledge.access} change={knowledgeChange} onSessionLost={knowledge.onSessionLost} />;
}

export function VaultPage({ all, selected }: ViewProps) {
  return <DevVaultDashboard snapshot={selected} aggregate={all} />;
}
