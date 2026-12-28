import { accessOf, UNKNOWN_ACCESS, type ConfigurationAccess } from "@/features/configuration/configuration-model";
import type { Hint } from "@/features/projects/project-management-model";
import type { ProjectId, SessionDescription } from "@/features/projects/project-reads-client";

/**
 * What the session on screen may try, from its last `session.describe`: the one source for every control and read of
 * the workspace. Hints, never a decision: the controller decides each request, so "unknown" (nothing described yet, or a
 * project beyond a truncated description) offers the control and sends the read. Only "denied" holds either back.
 */
export interface SessionAccess {
  installation(permission: InstallationPermission): Hint;
  /** Through the registration's project; a registration of no project belongs to full authority alone. */
  project(registrationId: string, permission: ProjectPermission): Hint;
  /** Whether the project, with or without a registration, grants them all. */
  onProject(projectId: string, ...permissions: ProjectPermission[]): Hint;
  /** Whether at least one project grants them all. */
  any(...permissions: ProjectPermission[]): Hint;
  configuration(registrationId: string): ConfigurationAccess;
  /** The session is described as holding less than everything, so it may use what it does not see listed. */
  readonly limited: boolean;
  /** See `actingAccount`. */
  readonly accountId: string | null;
}

export type InstallationPermission = SessionDescription["installationPermissions"][number];
export type ProjectPermission = SessionDescription["projects"][number]["permissions"][number];

const UNKNOWN: Omit<SessionAccess, "accountId"> = {
  installation: () => "unknown", project: () => "unknown", onProject: () => "unknown", any: () => "unknown", configuration: () => UNKNOWN_ACCESS, limited: false,
};

/**
 * What decides which holders of the server limit a capacity read names (`capacity.detail_read`, or `capacity.read` with
 * `claims:manage` per project). Names read under the same key may stay; under another one they may be of projects the
 * session no longer may name.
 */
export function holderRights(description: SessionDescription | null): string {
  if (description === null) return "unknown";
  if (description.fullAuthority || description.installationPermissions.includes("capacity:read")) return "installation";
  return description.projects.filter(({ permissions }) => permissions.includes("claims:manage")).map(({ projectId }) => projectId).sort().join(" ");
}

/**
 * The account the session acts for, or null when it is the installation itself: in token and open mode nobody has an
 * account, and every account and role operation answers `accounts_not_enabled`, although full authority holds the
 * permissions for them. So it says whether what concerns accounts exists for the session at all. `signedIn` is the
 * account the sign-in proved, which stands until the first description.
 */
export function actingAccount(description: SessionDescription | null, signedIn: string | null): string | null {
  if (description === null) return signedIn;
  return description.mode === "better-auth" ? description.actor.accountId : null;
}

/** `parents`: each listed registration's project, null for one of no project. `signedIn`: see `actingAccount`. */
export function sessionAccess(description: SessionDescription | null, parents: ReadonlyMap<string, ProjectId | null>, signedIn: string | null = null): SessionAccess {
  const accountId = actingAccount(description, signedIn);
  if (description === null) return { ...UNKNOWN, accountId };
  const { fullAuthority, projectsTruncated } = description;
  const granted = new Map(description.projects.map(({ projectId, permissions }) => [projectId as string, new Set<ProjectPermission>(permissions)]));
  const hint = (allowed: boolean): Hint => (allowed ? "allowed" : "denied");
  const onProject: SessionAccess["onProject"] = (projectId, ...wanted) => {
    if (fullAuthority) return "allowed";
    const permissions = granted.get(projectId);
    if (!permissions) return projectsTruncated ? "unknown" : "denied";
    return hint(wanted.every(permission => permissions.has(permission)));
  };
  return {
    limited: !fullAuthority,
    accountId,
    installation: permission => hint(fullAuthority || description.installationPermissions.includes(permission)),
    project(registrationId, permission) {
      if (fullAuthority) return "allowed";
      const parent = parents.get(registrationId);
      if (parent === undefined) return "unknown";
      if (parent === null) return "denied";
      return onProject(parent, permission);
    },
    onProject,
    any(...wanted) {
      if (fullAuthority || [...granted.values()].some(permissions => wanted.every(permission => permissions.has(permission)))) return "allowed";
      return projectsTruncated ? "unknown" : "denied";
    },
    configuration(registrationId) {
      const parent = parents.get(registrationId);
      return parent === undefined && !fullAuthority ? UNKNOWN_ACCESS : accessOf(description, parent ?? null);
    },
  };
}
