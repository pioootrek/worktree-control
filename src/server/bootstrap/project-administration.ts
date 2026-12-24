import type { AggregateDashboardResponse as DashboardResponse, AggregateProjectSnapshot as ProjectSnapshot, ProjectView, RuntimeSnapshot } from "@/shared/contracts";
import { redactProject } from "../modules/environments";
import type { DatabaseAdmission } from "../database-admission";

export interface ProjectAdministrationDependencies {
  service: { dashboard(): Promise<DashboardResponse> };
  admission: DatabaseAdmission;
  maintenance(): boolean;
}

/**
 * The project overview of the local `doctor` report over the owner-only admin socket, until
 * D3-8b. Operating-system permissions are the credential, as for offline CLI access with the
 * controller lock, so `doctor` also reaches a running controller in an account mode.
 *
 * Every other action was retired with no alias: `add` and `remove` (D3-3b), and the Godot Web
 * configuration and rebuild (D3-8a), now `godot_web.configure` and `godot_web.rebuild`. Each is
 * an unknown action here, refused before any service call.
 */
export function projectAdminHandler({ service, admission, maintenance }: ProjectAdministrationDependencies) {
  return (body: unknown): Promise<unknown> => admission.run(async () => {
    if (maintenance()) throw new Error("Controller is in maintenance.");
    if (!isOverviewRequest(body)) throw new Error("Invalid project administration request.");
    return projectOverview(await service.dashboard());
  });
}

/** Runtime state without its retained log tail. */
export type RuntimeSummary = Omit<RuntimeSnapshot, "logs">;

/** Project fields in the unpaginated overview. A Godot Web configuration can be 64 KiB per project, so it is left out. */
export type OverviewProject = Omit<ProjectView, "godotWeb">;

export interface ProjectOverviewEntry extends Pick<ProjectSnapshot, "discoveryError"> {
  project: OverviewProject;
  runtime: RuntimeSummary;
}

function runtimeSummary(runtime: RuntimeSnapshot): RuntimeSummary {
  return {
    phase: runtime.phase,
    pid: runtime.pid,
    worktreePath: runtime.worktreePath,
    startedAt: runtime.startedAt,
    error: runtime.error,
    failure: runtime.failure,
    resources: runtime.resources,
  };
}

function overviewProject(project: ProjectView): OverviewProject {
  const { godotWeb: _godotWeb, ...overview } = redactProject(project);
  void _godotWeb;
  return overview;
}

/** The fields `doctor` reads. Test history, runtime logs and environment data stay out of the reply. */
function projectOverview(dashboard: DashboardResponse): { projects: ProjectOverviewEntry[] } {
  return {
    projects: dashboard.projects.map(({ project, runtime, discoveryError }) => ({
      project: overviewProject(project),
      runtime: runtimeSummary(runtime),
      ...(discoveryError ? { discoveryError } : {}),
    })),
  };
}

function isOverviewRequest(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  return Object.keys(record).sort().join(",") === "action,command" && record.command === "project" && record.action === "dashboard";
}
