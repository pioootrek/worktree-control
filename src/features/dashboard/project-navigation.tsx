/** What a view shows of the projects, which decides what is read for it (`refresh-plan.ts`). */
export type ProjectSection = "worktrees" | "tests" | "analysis" | "resources" | "logs" | "workers" | "configuration" | "knowledge" | "vault" | "exports" | "backups" | "system" | "accounts" | "roles" | "security";

/** The choice of every registration in place of one; no registration can have this ID. */
export const ALL_PROJECTS = "__all_projects__";
