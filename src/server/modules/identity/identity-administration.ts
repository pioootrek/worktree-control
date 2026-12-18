import type { IdentityService } from "./identity-service";
import type { AuthenticatedPrincipal } from "./contracts";

type JsonRecord = Record<string, unknown>;
function jsonRecord(value: unknown): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Oczekiwano obiektu JSON.");
  return value as JsonRecord;
}

function requiredString(record: JsonRecord, key: string, max: number): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new Error(`Nieprawidłowe pole ${key}.`);
  return value;
}

function optionalString(record: JsonRecord, key: string, max: number): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) throw new Error(`Nieprawidłowe pole ${key}.`);
  return value;
}

/**
 * The only actions this route still recognises, each with its exact fields.
 * Every other action, including the removed Knowledge grant and role and
 * runtime delegation actions (disposition rows 11.12 to 11.20, replaced by
 * `role.grant`, `role.revoke` and `role.list`), is refused before its fields
 * are read or the service is called: no fallback writes a grant.
 */
const ACTION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "issue-runtime-credential": ["principalId", "label", "expiresAt", "projects"],
  "rotate-runtime-credential": ["credentialId", "label", "expiresAt", "projects"],
  "issue-agent-token": ["principalId", "label", "expiresAt"],
  "revoke-token": ["credentialId"],
  "create-knowledge-project": ["name"],
};

/**
 * The legacy identity administration actions that remain until their
 * families move to the shared operations: token issue and revoke and the
 * runtime credential actions, which every caller is refused (D3-1c), and
 * Knowledge project creation (`project.create`). Owner renewal, the agent
 * create, list, revoke and token-list actions (D3-1a), and the Knowledge
 * grant, role and runtime delegation actions (D3-1b) were replaced by the
 * account and role operations and are unknown actions here.
 */
export function identityAdministration(
  service: IdentityService,
  actor: AuthenticatedPrincipal,
  value: unknown,
): unknown {
  const record = jsonRecord(value);
  const action = requiredString(record, "action", 80);
  const fields = Object.hasOwn(ACTION_FIELDS, action) ? ACTION_FIELDS[action]! : undefined;
  if (!fields) throw new Error("Nieobsługiwana operacja zarządzania tożsamością.");
  if (Object.keys(record).some((key) => key !== "action" && !fields.includes(key))) throw new Error("Żądanie zawiera nieobsługiwane pole.");
  // The runtime credential actions validate their own strict schemas; every caller is refused.
  const runtimeInput = () => Object.fromEntries(Object.entries(record).filter(([key]) => key !== "action"));
  switch (action) {
    case "issue-runtime-credential":
      return service.issueRuntimeCredential(runtimeInput(), actor);
    case "rotate-runtime-credential":
      return service.rotateRuntimeCredential(runtimeInput(), actor);
    case "issue-agent-token":
      return service.issueAgentToken({
        principalId: requiredString(record, "principalId", 160),
        label: requiredString(record, "label", 120),
        expiresAt: optionalString(record, "expiresAt", 40),
      }, actor);
    case "revoke-token":
      service.revokeCredential(requiredString(record, "credentialId", 160), actor);
      return { revoked: true };
    case "create-knowledge-project":
      return { project: service.createKnowledgeProject({ name: requiredString(record, "name", 120) }, actor) };
    default:
      throw new Error("Nieobsługiwana operacja zarządzania tożsamością.");
  }
}
