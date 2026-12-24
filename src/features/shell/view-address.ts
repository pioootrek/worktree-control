/** Every view of the workspace, by the name its address carries. */
export const VIEW_IDS = ["worktrees", "tests", "analysis", "resources", "logs", "configuration", "knowledge", "vault", "system", "accounts"] as const;
export type ViewId = (typeof VIEW_IDS)[number];

export const FIRST_VIEW: ViewId = "worktrees";
/** What only the Knowledge view keeps in the address. */
const KNOWLEDGE_PARAMETERS = ["knowledgeProject", "knowledgeTab", "record", "knowledgeEditor"];

/** The view an address names; the first one for an address without a view or with an unknown one. */
export function viewAt(search: string): ViewId {
  const requested = new URLSearchParams(search).get("view");
  return VIEW_IDS.find(id => id === requested) ?? FIRST_VIEW;
}

/** The address of `view`, from the address on screen. */
export function addressOf(view: ViewId, href: string): string {
  const url = new URL(href);
  if (view === FIRST_VIEW) url.searchParams.delete("view");
  else url.searchParams.set("view", view);
  if (view !== "knowledge") for (const key of KNOWLEDGE_PARAMETERS) url.searchParams.delete(key);
  return url.href;
}
