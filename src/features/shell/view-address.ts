/** Every view of the workspace, by the name its address carries. */
export const VIEW_IDS = [
  "worktrees", "tests", "analysis", "resources", "logs", "configuration", "knowledge", "vault", "system", "accounts", "roles", "security",
] as const;
export type ViewId = (typeof VIEW_IDS)[number];

/** The view whose address carries no name. */
const UNNAMED_VIEW: ViewId = "worktrees";
/** What only the Knowledge view keeps in the address. */
const KNOWLEDGE_PARAMETERS = ["knowledgeProject", "knowledgeTab", "record", "knowledgeEditor"];
const ROLES_PROJECT = "rolesProject";

export interface ViewAddress {
  /** Null for an address without a view or with an unknown one: the session's first view opens. */
  view: ViewId | null;
  /** The project of the Roles view as typed in the address; the view validates it before any request. */
  rolesProject: string | null;
}

export function viewAt(search: string): ViewAddress {
  const parameters = new URLSearchParams(search);
  const requested = parameters.get("view");
  return { view: VIEW_IDS.find(id => id === requested) ?? null, rolesProject: parameters.get(ROLES_PROJECT) };
}

/** The address of `view`, from the address on screen. */
export function addressOf(view: ViewId, href: string, rolesProject: string | null = null): string {
  const url = new URL(href);
  if (view === UNNAMED_VIEW) url.searchParams.delete("view");
  else url.searchParams.set("view", view);
  if (view !== "knowledge") for (const key of KNOWLEDGE_PARAMETERS) url.searchParams.delete(key);
  if (view === "roles" && rolesProject !== null) url.searchParams.set(ROLES_PROJECT, rolesProject);
  else url.searchParams.delete(ROLES_PROJECT);
  return url.href;
}
