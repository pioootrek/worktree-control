"use client";

import { useMemo } from "react";

import { offered } from "@/features/configuration/configuration-model";
import { ExportsView } from "./lazy-parts";
import type { ViewProps } from "./view-props";

export function ExportsPage({ workspace: { access, knowledge, notify, registryProjects } }: ViewProps) {
  const projects = useMemo(() => new Map(registryProjects.map(({ projectId, name, archived }) => [
    projectId as string, { name, archived: archived && offered(access.onProject(projectId as string, "knowledge:export", "attachments:read")) },
  ])), [access, registryProjects]);
  if (!knowledge) return null;
  return (
    <ExportsView credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost} notify={notify} projects={projects}
      schedules={offered(access.any("knowledge:export", "attachments:read"))} recovery={offered(access.installation("backups:manage"))} />
  );
}
