import type { ProjectView } from "@/shared/contracts";

/** Aggregate and Godot replies expose only registration metadata and the deferred Godot settings. */
export function redactProject(project: ProjectView): ProjectView {
  return {
    id: project.id,
    name: project.name,
    repositoryPath: project.repositoryPath,
    port: project.port,
    godotWeb: project.godotWeb,
    selectedWorktreePath: project.selectedWorktreePath,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}
