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

/** The one action this route still recognises, with its exact fields. */
const ACTION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "create-knowledge-project": ["name"],
};

/**
 * The legacy identity administration route keeps only Knowledge project
 * creation (`project.create`, a later family). Every other action is unknown
 * and refused before its fields are read or the service is called: owner
 * renewal and the agent create, list, revoke and token-list actions (D3-1a);
 * the Knowledge grant, role and runtime delegation actions (D3-1b); and the
 * agent token issue and revoke and runtime credential issue and rotation
 * (D3-1c, rows 11.8, 11.10, 11.21 and 11.22), which `account.token_issue`
 * and `account.token_revoke` replace. No retired spelling is an alias of a
 * new operation, and none falls back to another credential writer.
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
  return { project: service.createKnowledgeProject({ name: requiredString(record, "name", 120) }, actor) };
}
