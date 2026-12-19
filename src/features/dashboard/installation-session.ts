import type { ControllerDashboardResponse, ProjectSnapshot } from "@/shared/contracts";
import type { ProjectListItem, ProjectReadCredential, RegistrationSummary, SessionDescription } from "@/features/projects/project-reads-client";

/**
 * The installation dashboard's session and its join of the project registry
 * with the aggregate snapshot. Pure functions; `useDashboard` owns requests.
 *
 * The registry (`project.list`, read with the session's own credential) decides
 * which registrations the dashboard shows and supplies their summary fields.
 * The aggregate `GET /api/dashboard` still supplies the fields that later
 * families own (runtime details, reservation, configuration, tests, storage,
 * worktree metadata and diagnostics; see the deferral inventory of the phase P
 * delivery plan). Snapshots are joined by registration ID: a legacy snapshot's
 * `project.id` is the registration ID, never a Knowledge project ID.
 */

/** In-memory marker of an open-mode session. It is never sent as a credential to the operations surface. */
export const OPEN_ACCESS = "open-mode";

/**
 * The controller's installation bearer grammar (`wsi_<uuid>_<64 hex>`), also
 * enforced by the project reads client. Checked here first so that a token of
 * another kind (a pairing token, an agent or owner token, a typo) is refused
 * locally before the dashboard sends it anywhere.
 */
const INSTALLATION_TOKEN = /^wsi_[0-9a-f-]{36}_[0-9a-f]{64}$/;

/** The one credential the installation dashboard may use for a token, or null when it may not use it at all. */
export function installationCredential(token: string): ProjectReadCredential | null {
  if (token === OPEN_ACCESS) return { kind: "open" };
  return token.length === 105 && INSTALLATION_TOKEN.test(token) ? { kind: "installation", token } : null;
}

/**
 * The aggregate must describe the same installation mode as the session. An
 * aggregate without an authentication block (an older answer) is accepted; one
 * naming another mode is a race with a mode change or a foreign answer.
 */
export function aggregateMatchesSession(session: SessionDescription, dashboard: ControllerDashboardResponse): boolean {
  return dashboard.authentication === undefined || dashboard.authentication.mode === session.mode;
}

export interface RegistryJoin {
  /** Aggregate snapshots of listed registrations, in aggregate order, with the registry's summary fields. */
  projects: ProjectSnapshot[];
  /**
   * Names of what the dashboard cannot show completely: a project whose
   * registrations the registry truncated, and a listed registration that the
   * aggregate does not describe. Empty when the view is complete.
   */
  incomplete: string[];
}

/**
 * Joins registry items with aggregate snapshots by registration ID. A snapshot
 * whose registration is not listed is dropped: the registry decides visibility,
 * so the aggregate can never add a registration. A project without
 * registrations contributes nothing; a parentless registration is joined like
 * any other.
 */
export function joinRegistry(items: readonly ProjectListItem[], snapshots: readonly ProjectSnapshot[]): RegistryJoin {
  const listed = new Map<string, RegistrationSummary>();
  const incomplete: string[] = [];
  const note = (name: string) => { if (!incomplete.includes(name)) incomplete.push(name); };
  for (const item of items) {
    if (item.registrationsTruncated) note(item.name);
    for (const registration of item.registrations) listed.set(registration.registrationId, registration);
  }
  const joined = new Set<string>();
  const projects: ProjectSnapshot[] = [];
  for (const snapshot of snapshots) {
    const summary = listed.get(snapshot.project.id);
    if (!summary || joined.has(summary.registrationId)) continue;
    joined.add(summary.registrationId);
    projects.push({ ...snapshot, project: { ...snapshot.project, name: summary.name, port: summary.port } });
  }
  for (const summary of listed.values()) if (!joined.has(summary.registrationId)) note(summary.name);
  return { projects, incomplete };
}
