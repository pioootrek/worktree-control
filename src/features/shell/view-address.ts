import { ALL_PROJECTS } from "@/features/dashboard/project-navigation";

/** Every view of the workspace, by the name its address carries. */
export const VIEW_IDS = [
  "worktrees", "tests", "analysis", "resources", "logs", "workers", "configuration", "knowledge", "vault", "exports", "backups", "system", "accounts", "roles", "security",
] as const;
export type ViewId = (typeof VIEW_IDS)[number];

/** The view whose address carries no name. */
const UNNAMED_VIEW: ViewId = "worktrees";
/** What only the Knowledge view keeps in the address. */
const KNOWLEDGE_TAB = "knowledgeTab";
const KNOWLEDGE_PARAMETERS = ["knowledgeProject", KNOWLEDGE_TAB, "record", "knowledgeEditor"];
const ROLES_PROJECT = "rolesProject";
const PROJECT = "project";
/** "All projects" in the address; no registration ID has this form. */
const EVERY_PROJECT = "*";

export interface ViewAddress {
  /** Null for an address without a view or with an unknown one: the session's first view opens. */
  view: ViewId | null;
  /** The registration (or `ALL_PROJECTS`) as typed in the address. It is only compared with the listed ones, never sent. */
  project: string | null;
  /** The project of the Roles view as typed in the address; the view validates it before any request. */
  rolesProject: string | null;
}

export function viewAt(search: string): ViewAddress {
  const parameters = new URLSearchParams(search);
  const requested = parameters.get("view");
  const project = parameters.get(PROJECT);
  return {
    view: VIEW_IDS.find(id => id === requested) ?? null,
    project: project === EVERY_PROJECT ? ALL_PROJECTS : project,
    rolesProject: parameters.get(ROLES_PROJECT),
  };
}

function setProject(url: URL, project: string | null): void {
  if (project === null) url.searchParams.delete(PROJECT);
  else url.searchParams.set(PROJECT, project === ALL_PROJECTS ? EVERY_PROJECT : project);
}

/** What an address says beside its view. `project` is left out for a view that is not about one. */
export interface AddressDetails {
  project?: string | null;
  rolesProject?: string | null;
  /** The part of Knowledge to open; without it the view keeps its own. */
  knowledgeTab?: "memory";
}

/** The address of `view`, from the address on screen. */
export function addressOf(view: ViewId, href: string, { project = null, rolesProject = null, knowledgeTab }: AddressDetails = {}): string {
  const url = new URL(href);
  if (view === UNNAMED_VIEW) url.searchParams.delete("view");
  else url.searchParams.set("view", view);
  setProject(url, project);
  if (view !== "knowledge") for (const key of KNOWLEDGE_PARAMETERS) url.searchParams.delete(key);
  else if (knowledgeTab) url.searchParams.set(KNOWLEDGE_TAB, knowledgeTab);
  if (view === "roles" && rolesProject !== null) url.searchParams.set(ROLES_PROJECT, rolesProject);
  else url.searchParams.delete(ROLES_PROJECT);
  return url.href;
}

/** The same address naming `project`, or none. */
export function withProject(href: string, project: string | null): string {
  const url = new URL(href);
  setProject(url, project);
  return url.href;
}
