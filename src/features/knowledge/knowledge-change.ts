/** Counts the Knowledge changes the event stream reported: one counter for every project and one per project named. */
export interface KnowledgeChange { all: number; projects: ReadonlyMap<string, number> }

export const NO_KNOWLEDGE_CHANGE: KnowledgeChange = Object.freeze({ all: 0, projects: new Map<string, number>() });

/** Any Knowledge project may have changed. */
export const everyProjectChanged = (change: KnowledgeChange): KnowledgeChange => ({ ...change, all: change.all + 1 });

export function projectsChanged(change: KnowledgeChange, projectIds: readonly string[]): KnowledgeChange {
  const projects = new Map(change.projects);
  for (const id of projectIds) projects.set(id, (projects.get(id) ?? 0) + 1);
  return { ...change, projects };
}

/** Grows with every change that concerns the project, however many changes of others arrived with it. */
export const knowledgeVersion = (change: KnowledgeChange, projectId: string): number => change.all + (change.projects.get(projectId) ?? 0);
