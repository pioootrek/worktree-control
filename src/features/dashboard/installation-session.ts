import type { ReadFailure } from "@/features/projects/project-management-model";
import type { ProjectId, ProjectListItem, ProjectReadCredential, ProjectStatusResult, SessionDescription } from "@/features/projects/project-reads-client";
import type { Outcome } from "@/features/projects/read-outcome";
import { hasPlacement, type RegistrationEntry } from "@/features/projects/registration-snapshot";
import { covers, type Scope } from "./refresh-plan";

/**
 * The installation's credential, and the registry as every session shows it: `project.list` decides which registrations are shown and
 * gives their summaries, `project.status` replaces a project's summaries with detail entries and completes a project
 * the list truncated. A parentless registration has no status; its list entry carries the detail. Pure functions;
 * `useWorkspace` owns the requests.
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

const entriesOf = (items: readonly ProjectListItem[]): RegistrationEntry[] => items.flatMap(item => item.registrations as RegistrationEntry[]);

/** Whether a detail read earlier still describes what the list now says of the registration. */
const agrees = (detail: RegistrationEntry, listed: RegistrationEntry) => detail.phase === listed.phase && detail.worktreePath === listed.worktreePath
  && detail.claim === listed.claim && detail.claimWorktreePath === listed.claimWorktreePath && detail.mappingVersion === listed.mappingVersion;

/**
 * A new listing with the detail entries of the previous registry that still agree with it. An entry left without
 * placement has to be read (`projectsToRead`).
 */
export function relist(listed: readonly ProjectListItem[], previous: readonly ProjectListItem[]): ProjectListItem[] {
  const known = new Map(entriesOf(previous).map(entry => [entry.registrationId, entry]));
  return listed.map(item => ({
    ...item,
    registrations: (item.registrations as RegistrationEntry[]).map(entry => {
      const detail = known.get(entry.registrationId);
      return !hasPlacement(entry) && detail && hasPlacement(detail) && agrees(detail, entry) ? { ...detail, ...entry } : entry;
    }),
  }));
}

/**
 * The registry read before, without the projects whose rights the session has gained or lost since: their detail
 * carries fields that depend on them (repository, failed output, claim), so it is read again.
 */
export function withSameRights(items: readonly ProjectListItem[], before: SessionDescription | null, now: SessionDescription): ProjectListItem[] {
  if (before === null || before.fullAuthority && now.fullAuthority) return [...items];
  const rights = (of: SessionDescription, id: ProjectId | null) => JSON.stringify([...of.projects.find(({ projectId }) => projectId === id)?.permissions ?? []].sort());
  return items.filter(({ projectId }) => rights(before, projectId) === rights(now, projectId));
}

/** `items` without the projects the session may no longer read. One beyond a truncated description stays: nothing says it is gone. */
export function withReadable(items: readonly ProjectListItem[], now: SessionDescription): ProjectListItem[] {
  if (now.fullAuthority) return [...items];
  return items.filter(({ projectId }) => {
    const described = now.projects.find(project => project.projectId === projectId);
    return described ? described.permissions.includes("project:read") : now.projectsTruncated && projectId !== null;
  });
}

/**
 * The projects whose status a refresh reads: those of the wanted registrations, those with an entry without placement
 * and those the list truncated.
 */
export function projectsToRead(items: readonly ProjectListItem[], wanted: Scope): ProjectId[] {
  return items.flatMap(item => (item.projectId !== null && (item.registrationsTruncated
    || (item.registrations as RegistrationEntry[]).some(entry => covers(wanted, entry.registrationId) || !hasPlacement(entry))) ? [item.projectId] : []));
}

/**
 * Whether a detail refresh needs the list as well: a parentless registration's detail is only there, and an unknown
 * one may have been added.
 */
export function needsList(items: readonly ProjectListItem[], wanted: Scope): boolean {
  if (wanted === "all") return true;
  const parents = registrationParents(items);
  return [...wanted].some(id => (parents.get(id) ?? null) === null);
}

/** The catalogue's registration bound (contract: project reads), across every project of one listing. */
export const MAX_LISTED_REGISTRATIONS = 5000;

export interface CompletedListing {
  items: ProjectListItem[];
  /** Why a registration's detail is missing or old, for those whose status read failed. */
  failures: Map<string, ReadFailure>;
  /** Names of the projects whose registrations are not all listed. */
  incomplete: string[];
}

/**
 * The listing with the status answers of the projects read. The list decides access: only a project it released was
 * read. A project keeps the list's own entries when its read failed, or when its answer is for another project, not
 * complete, or would take the listing past `MAX_LISTED_REGISTRATIONS`; one the list truncated then stays incomplete.
 * A registration already listed under another item (a move between the reads) stays with that item, so every
 * registration ID appears at most once.
 */
export function completeListing(items: readonly ProjectListItem[], reads: ReadonlyMap<string, Outcome<ProjectStatusResult>>): CompletedListing {
  const owner = new Map<string, number>();
  items.forEach((item, index) => { for (const entry of item.registrations) owner.set(entry.registrationId, index); });
  const failures = new Map<string, ReadFailure>();
  const completed = items.map((item, index): ProjectListItem => {
    const read = item.projectId === null ? undefined : reads.get(item.projectId);
    if (!read) return item;
    const answer = read.ok && read.value.projectId === item.projectId && !read.value.registrationsTruncated ? read.value : null;
    const own = answer?.registrations.filter(entry => (owner.get(entry.registrationId) ?? index) === index) ?? [];
    if (!answer || owner.size - item.registrations.length + own.length > MAX_LISTED_REGISTRATIONS) {
      for (const entry of item.registrations) failures.set(entry.registrationId, read.ok ? "failed" : read.failure);
      return item;
    }
    for (const entry of item.registrations) owner.delete(entry.registrationId);
    for (const entry of own) owner.set(entry.registrationId, index);
    return { ...item, registrations: own, registrationsTruncated: own.length !== answer.registrations.length };
  });
  const incomplete = [...new Set(completed.filter(item => item.registrationsTruncated).map(item => item.name))];
  return { items: completed, failures, incomplete };
}

/**
 * The parent each listed registration had in the registry read that produced
 * the cards: its project's ID, or null for a parentless item. A card's detach
 * passes it to project management, which reads that project again and confirms
 * only what the fresh read shows; a registration not listed here has no known
 * parent.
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

/** A project as the listing names it, with the registrations it shows there; `projectId` is null for a registration of no project. */
export interface ListedProject {
  projectId: ProjectId | null;
  name: string;
  archived: boolean;
  registrationIds: readonly string[];
}

/** The listed projects by name, also those without a registration; the registrations of no project come last. */
export function listedProjects(items: readonly ProjectListItem[]): ListedProject[] {
  const listed = new Set<string>();
  return items.map(({ projectId, name, status, registrations }): ListedProject => ({
    projectId, name, archived: status === "archived",
    registrationIds: (registrations as RegistrationEntry[]).map(entry => entry.registrationId as string).filter(id => !listed.has(id) && listed.add(id)),
  })).sort((a, b) => Number(a.projectId === null) - Number(b.projectId === null) || BY_NAME.compare(a.name, b.name));
}

const BY_NAME = new Intl.Collator("en", { sensitivity: "base", numeric: true });
/** Every listed registration once, by name; the registry's own order follows IDs, which say nothing to a person. */
export function listedEntries(items: readonly ProjectListItem[]): RegistrationEntry[] {
  return [...new Map(entriesOf(items).reverse().map(entry => [entry.registrationId, entry])).values()].reverse()
    .sort((a, b) => BY_NAME.compare(a.name, b.name));
}
