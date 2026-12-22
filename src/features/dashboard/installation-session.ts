import type { ControllerDashboardResponse, ProjectSnapshot } from "@/shared/contracts";
import type { ClaimedRegistrationStatus, ProjectId, ProjectListItem, ProjectReadCredential, ProjectStatusResult, RegistrationSummary, SessionDescription } from "@/features/projects/project-reads-client";

/**
 * The installation dashboard's session and its join of the project registry
 * with the aggregate snapshot. Pure functions; `useDashboard` owns requests.
 *
 * The registry (`project.list`, read with the session's own credential) decides
 * which registrations the dashboard shows and supplies their summary fields.
 * The aggregate `GET /api/dashboard` still supplies the fields that later
 * families own (runtime details, configuration, tests, storage, worktree
 * metadata and diagnostics; see the deferral inventory of the phase P delivery
 * plan). It supplies nothing about claims: the claim of each registration is the
 * registry's (`registrationViews`), never the aggregate's retired `reservation`. Snapshots are joined by registration ID: a legacy snapshot's
 * `project.id` is the registration ID, never a Knowledge project ID. A project
 * whose registrations the list truncated is completed by `expandTruncated`
 * before the join.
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

/**
 * The parent each listed registration had in the registry read that produced
 * the cards: its project's ID, or null for a parentless item. Built from the
 * items after `expandTruncated`, so a registration beyond a project's first 16
 * keeps its parent. A card's detach passes it to project management, which
 * reads that project again and confirms only what the fresh read shows; a
 * registration not listed here has no known parent.
 */
export function registrationParents(items: readonly ProjectListItem[]): ReadonlyMap<string, ProjectId | null> {
  const parents = new Map<string, ProjectId | null>();
  for (const item of items) {
    for (const registration of item.registrations) {
      if (!parents.has(registration.registrationId)) parents.set(registration.registrationId, item.projectId);
    }
  }
  return parents;
}

/** The catalogue's registration bound (contract: project reads), across every project of one listing. */
export const MAX_LISTED_REGISTRATIONS = 5000;

export interface ExpandOptions {
  /** True once the session that started the read was replaced; the expansion then ends without a result. */
  stopped: () => boolean;
  /** A failure that ends the whole bootstrap (a refused credential, a cancellation); any other failure leaves the project incomplete. */
  fatal: (cause: unknown) => boolean;
}

/**
 * Completes, one project at a time and in list order, the registrations of
 * every project that `project.list` truncated, with `read` (every compact
 * `project.status` page of that project, under the session's credential and
 * tab binding). Nothing else is read: a complete project, a parentless
 * registration and a project without registrations keep their list entry.
 *
 * The list decides access. Only a project the list released is expanded, and
 * the expansion can show nothing the session may not read, since it is the
 * session's own authorized read; the aggregate never fills a gap. A project
 * stays `registrationsTruncated`, with the list's own first registrations,
 * when its read fails without ending the bootstrap (a refusal, a changed
 * project, a lost binding, a transport failure), when its answer is not for
 * that project or not complete, or when its registrations would take the
 * listing past `MAX_LISTED_REGISTRATIONS`; once the bound is reached no further
 * project is read. A registration already listed under another item (a move
 * between the reads) stays with that item and leaves the expanded project
 * marked truncated, so every registration ID appears at most once and the join
 * reports the project as incomplete. Resolves null when `stopped`.
 */
export async function expandTruncated(items: readonly ProjectListItem[], read: (projectId: string) => Promise<ProjectStatusResult>,
  options: ExpandOptions): Promise<ProjectListItem[] | null> {
  const owner = new Map<string, number>();
  items.forEach((item, index) => { for (const registration of item.registrations) owner.set(registration.registrationId, index); });
  const result = [...items];
  let exhausted = false;
  for (const [index, item] of items.entries()) {
    if (exhausted || item.projectId === null || !item.registrationsTruncated) continue;
    if (options.stopped()) return null;
    let expanded: ProjectStatusResult;
    try {
      expanded = await read(item.projectId);
    } catch (cause) {
      if (options.stopped()) return null;
      if (options.fatal(cause)) throw cause;
      continue;
    }
    if (options.stopped()) return null;
    if (expanded.projectId !== item.projectId || expanded.registrationsTruncated) continue;
    const own = expanded.registrations.filter(registration => (owner.get(registration.registrationId) ?? index) === index);
    if (owner.size - item.registrations.length + own.length > MAX_LISTED_REGISTRATIONS) {
      exhausted = true;
      continue;
    }
    for (const registration of item.registrations) owner.delete(registration.registrationId);
    for (const registration of own) owner.set(registration.registrationId, index);
    result[index] = { ...item, registrations: own, registrationsTruncated: own.length !== expanded.registrations.length };
  }
  return result;
}

/** Most projects whose claim detail one bootstrap reads, one `project.status` each. */
export const MAX_CLAIM_DETAIL_PROJECTS = 25;

/**
 * Reads, one project at a time and in list order, the detail `project.status` of every project with a
 * claimed registration (`read`: every detail page of that project, under the session's credential and tab
 * binding), for the claim ID, pin, expiry and holder kind that only the detail releases. A parentless
 * registration has no status and carries its own claim fields in the list. Nothing else is read, and at most
 * `MAX_CLAIM_DETAIL_PROJECTS` projects are: the claim of one beyond that shows without detail, and the
 * dashboard then offers no renew, release or force release for it until a later read.
 *
 * The result holds only registrations the list showed under that project. A failure that does not end the
 * bootstrap (a refusal, a changed project, a transport failure) leaves that project without detail; a refused
 * credential or a cancellation ends it, as for the expansion. Resolves null when `stopped`.
 */
export async function readClaimDetails(items: readonly ProjectListItem[], read: (projectId: string) => Promise<ProjectStatusResult>,
  options: ExpandOptions): Promise<Map<string, ClaimedRegistrationStatus> | null> {
  const details = new Map<string, ClaimedRegistrationStatus>();
  let projects = 0;
  for (const item of items) {
    if (item.projectId === null || !item.registrations.some(registration => registration.claim !== "none")) continue;
    if (projects >= MAX_CLAIM_DETAIL_PROJECTS) break;
    projects += 1;
    if (options.stopped()) return null;
    let status: ProjectStatusResult;
    try {
      status = await read(item.projectId);
    } catch (cause) {
      if (options.stopped()) return null;
      if (options.fatal(cause)) throw cause;
      continue;
    }
    if (options.stopped()) return null;
    if (status.projectId !== item.projectId || status.compact) continue;
    const listed = new Set(item.registrations.map(registration => registration.registrationId));
    for (const registration of status.registrations) {
      if (listed.has(registration.registrationId) && "selectedWorktreePath" in registration) details.set(registration.registrationId, registration);
    }
  }
  return details;
}
