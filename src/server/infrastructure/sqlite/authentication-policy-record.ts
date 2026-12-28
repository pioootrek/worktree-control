import type Database from "better-sqlite3";
import { parseStrictProviderJson, validateAuthenticationPolicy, type AuthenticationMode, type InstallationTokenRecord } from "../../modules/authentication";
import { UpgradeError } from "./upgrade-contract";

/**
 * The historical reader of the stored authentication policy
 * (`controller_settings`, key `authentication`). A released database may hold
 * the retired mode `legacy`, which migration 25 wrote on every installation
 * older than it. Validation of any schema (`validateDatabase`, so backups,
 * restores, the fence and the upgrade) and the upgrade's conversion
 * (`authentication-upgrade-acts.ts`) read it here. Ordinary access reads
 * through {@link activePolicy}, which refuses it.
 */
export interface HistoricalAuthenticationPolicy {
  mode: AuthenticationMode | "legacy";
  token: InstallationTokenRecord | null;
  generation: number;
  requiresTokenGeneration?: true;
}
export interface ActiveAuthenticationPolicy extends HistoricalAuthenticationPolicy { mode: AuthenticationMode }

/**
 * The first target whose upgrade converts a legacy policy to token mode, and
 * from which a completed database never holds one. A lower target keeps the
 * historical policy. Written out, because the conversion has no schema step.
 */
export const AUTHENTICATION_CONVERSION_TARGET = 63;

const MODES = new Set(["legacy", "open", "token", "better-auth"]);

/**
 * The shape every schema from step 25 on is validated with. It throws on a
 * malformed value. `requiresTokenGeneration` is only `true`, and only in mode
 * `token` without a token: no other policy may carry it.
 */
export function parseStoredPolicy(value: string): HistoricalAuthenticationPolicy {
  const parsed = JSON.parse(value) as Partial<HistoricalAuthenticationPolicy>;
  const token = parsed.token;
  const validToken = token === null || (
    typeof token === "object" && token !== undefined
    && typeof token.id === "string" && typeof token.prefix === "string"
    && typeof token.verifierHash === "string" && typeof token.createdAt === "string"
  );
  const validMarker = !Object.hasOwn(parsed, "requiresTokenGeneration")
    || (parsed.requiresTokenGeneration === true && parsed.mode === "token" && token === null);
  if (!MODES.has(parsed.mode as string) || !validToken || !validMarker || !Number.isInteger(parsed.generation) || parsed.generation! < 0) {
    throw new Error("Zapisana polityka uwierzytelniania jest nieprawidłowa.");
  }
  return parsed as HistoricalAuthenticationPolicy;
}

/** The stored policy of any schema from step 25 on, `legacy` included; throws when it is missing or malformed. */
export function readStoredPolicy(database: Database.Database): HistoricalAuthenticationPolicy {
  const row = database.prepare("SELECT value_json FROM controller_settings WHERE key = 'authentication'")
    .get() as { value_json: string } | undefined;
  if (!row) throw new Error("Brak zapisanej polityki uwierzytelniania.");
  return parseStoredPolicy(row.value_json);
}

/** The policy as ordinary access may use it. A `legacy` one is refused: it is never read as another mode. */
export function activePolicy(policy: HistoricalAuthenticationPolicy): ActiveAuthenticationPolicy {
  if (policy.mode === "legacy") throw new Error("The stored authentication mode is the retired legacy mode; ordinary access refuses it.");
  return policy as ActiveAuthenticationPolicy;
}

/**
 * The strict reading the upgrade decides on: JSON text without duplicate or
 * unknown fields, a token record as `auth token generate` writes it and a safe
 * generation, by the authentication module's own validator. A legacy policy
 * has exactly the fields of an ordinary one. Throws without a stored value.
 */
export function readStrictStoredPolicy(database: Database.Database): HistoricalAuthenticationPolicy {
  const value = database.prepare("SELECT value_json FROM controller_settings WHERE key = 'authentication'").pluck().get();
  if (typeof value !== "string") throw new Error("The stored authentication policy is missing or not text.");
  const parsed = parseStrictProviderJson(value, { maxDepth: 4, maxFields: 16 }) as { mode?: unknown } | null;
  if (parsed?.mode !== "legacy") return validateAuthenticationPolicy(parsed);
  // Checked as mode `open`, which like `legacy` may keep a dormant token and never carries the marker.
  return { ...validateAuthenticationPolicy({ ...parsed, mode: "open" }), mode: "legacy" };
}

/**
 * From {@link AUTHENTICATION_CONVERSION_TARGET} the upgrade leaves no legacy
 * policy, so a database completed there that holds one was built by an
 * unreleased integration build. The ordinary admission and the upgrade refuse
 * it, and nothing converts or rewrites it.
 */
export function refuseCompletedLegacyPolicy(database: Database.Database, target: number): void {
  if (target >= AUTHENTICATION_CONVERSION_TARGET && readStoredPolicy(database).mode === "legacy") {
    throw new UpgradeError("upgrade_authentication_unsupported", "none", false, "current");
  }
}
