export const knowledgePermissions = [
  "knowledge:read", "knowledge:write", "knowledge:approve", "knowledge:export", "knowledge:import",
  "attachments:read", "attachments:write",
] as const;
export type KnowledgePermission = typeof knowledgePermissions[number];
