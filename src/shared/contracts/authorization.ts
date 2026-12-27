export const knowledgePermissions = [
  "knowledge:read", "knowledge:write", "knowledge:approve", "knowledge:export", "knowledge:import",
  "attachments:read", "attachments:write",
] as const;
export type KnowledgePermission = typeof knowledgePermissions[number];
export type SubjectKind = "human" | "agent" | "worker" | "installation";
export type KnowledgeRole = "reader" | "operator" | "manager";
export interface KnowledgeRoleBinding {
  principalId: string;
  projectId: string;
  role: KnowledgeRole;
  revision: number;
  updatedAt: string;
  revokedAt: string | null;
}
