import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { GodotWebConfig } from "../../src/shared/contracts/godot-web";
import type { LaunchPreset, Project, Reservation } from "../../src/shared/contracts";
import { CredentialQueries } from "../../src/server/infrastructure/sqlite/fixtures/credential-queries";
import { HumanAccountQueries } from "../../src/server/infrastructure/sqlite/fixtures/human-account-queries";
import { assertBeforeClaimCutover, HumanRuntimeQueries } from "../../src/server/infrastructure/sqlite/fixtures/human-runtime-queries";
import { KnowledgeAuthorityQueries } from "../../src/server/infrastructure/sqlite/fixtures/knowledge-authority-queries";
import { RuntimeAccessQueries } from "../../src/server/infrastructure/sqlite/fixtures/runtime-access-queries";
import { RuntimeMembershipQueries } from "../../src/server/infrastructure/sqlite/fixtures/runtime-membership-queries";
import type { SqliteStateStore } from "../../src/server/infrastructure/sqlite/sqlite-state-store";
import type { CredentialAuthenticatedPrincipal, KnowledgeProject } from "../../src/server/modules/identity";

export type { KnowledgeProjectGrant, KnowledgeRoleBinding } from "../../src/server/infrastructure/sqlite/fixtures/knowledge-authority-queries";
export type { RuntimeCredentialScope, RuntimeDelegation } from "../../src/server/infrastructure/sqlite/fixtures/runtime-access-queries";

/**
 * Stored rows for tests, on a store the test owns.
 *
 * No operation writes these rows this way: a registration comes from
 * `project.create`, a claim from the claim slots and an account's access from
 * its roles. A test that only needs the rows to exist writes them here, in one
 * transaction with the audit event an installation of that kind holds. Nothing
 * here decides who a caller is or what they may do.
 */
const databaseOf = (store: SqliteStateStore): Database.Database => (store as unknown as { database: Database.Database }).database;

function audit(database: Database.Database, projectId: string, event: string, actor: string, details: unknown, at: string): void {
  database.prepare("INSERT INTO audit_events(project_id, event_type, actor, details_json, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(projectId, event, actor, JSON.stringify(details), at);
}

export interface RegistrationSeed {
  name: string;
  repositoryPath: string;
  port: number;
  launchPreset?: LaunchPreset;
  /** Only with the explicit `godot-web` preset. */
  godotWeb?: GodotWebConfig | null;
  executable: string;
  args: string[];
}

/** One registration without a parent project, on any schema that has the columns. */
export function addRegistration(store: SqliteStateStore, input: RegistrationSeed): Project {
  const database = databaseOf(store), at = new Date().toISOString(), id = randomUUID(), launchPreset = input.launchPreset ?? "auto";
  database.transaction(() => {
    database.prepare(`INSERT INTO projects(id, name, repository_path, port, launch_preset, executable, args_json,
        healthcheck_path, startup_timeout_ms, created_at, updated_at, godot_web_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, '/', 45000, ?, ?, ?)`)
      .run(id, input.name, input.repositoryPath, input.port, launchPreset, input.executable, JSON.stringify(input.args), at, at,
        input.godotWeb ? JSON.stringify(input.godotWeb) : null);
    audit(database, id, "project.created", "local-user", { repositoryPath: input.repositoryPath, port: input.port, launchPreset,
      executable: input.executable, args: input.args, ...(input.godotWeb ? { godotWeb: input.godotWeb } : {}) }, at);
  })();
  return store.getProject(id)!;
}

export interface LegacyReservationSeed {
  projectId: string;
  worktreePath: string;
  kind: "human" | "agent";
  owner: string;
  reason?: string;
  ttlSeconds?: number;
  maximumLifetimeSeconds?: number;
  leaseTokenHash?: string;
  idempotencyKey?: string;
  binding?: { principalId: string; credentialId: string };
}

/**
 * An unreleased reservation of a release before schema 61. The table's own guards refuse a second one, and a store at
 * schema 61 or above is refused: a claim there is a slot, so no installation holds such a row.
 */
export function addLegacyReservation(store: SqliteStateStore, input: LegacyReservationSeed): Reservation {
  const database = databaseOf(store), now = Date.now(), at = new Date(now).toISOString(), agent = input.kind === "agent";
  assertBeforeClaimCutover(database);
  const reservation: Reservation = {
    id: randomUUID(), projectId: input.projectId, worktreePath: input.worktreePath, kind: input.kind, owner: input.owner,
    reason: input.reason ?? null, createdAt: at,
    expiresAt: agent ? new Date(now + input.ttlSeconds! * 1000).toISOString() : null,
    maximumExpiresAt: agent ? new Date(now + input.maximumLifetimeSeconds! * 1000).toISOString() : null,
  };
  database.transaction(() => {
    database.prepare(`INSERT INTO reservations(id, project_id, worktree_path, kind, owner, reason, created_at, expires_at,
        maximum_expires_at, token_hash, idempotency_key, principal_id, credential_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(reservation.id, reservation.projectId, reservation.worktreePath, reservation.kind, reservation.owner, reservation.reason, at,
        reservation.expiresAt, reservation.maximumExpiresAt, input.leaseTokenHash ?? null, input.idempotencyKey ?? null,
        input.binding?.principalId ?? null, input.binding?.credentialId ?? null);
    audit(database, input.projectId, "reservation.acquired", input.owner, reservation, at);
  })();
  return reservation;
}

/** Releases the registration's reservation as its owner did. */
export function releaseLegacyReservation(store: SqliteStateStore, projectId: string, owner: string): void {
  const database = databaseOf(store), at = new Date().toISOString();
  database.transaction(() => {
    const row = database.prepare("SELECT id FROM reservations WHERE project_id = ? AND owner = ? AND released_at IS NULL").get(projectId, owner) as { id: string } | undefined;
    if (!row) throw new Error("No active reservation of this owner.");
    database.prepare("UPDATE reservations SET released_at = ?, released_by = ? WHERE id = ?").run(at, owner, row.id);
    audit(database, projectId, "reservation.released", owner, { id: row.id }, at);
  })();
}

/** The stored machine credentials, those of earlier releases included. */
export const storedCredentials = (store: SqliteStateStore): CredentialQueries => new CredentialQueries(databaseOf(store));
/** The stored human accounts and their legacy Knowledge memberships. */
export const humanAccounts = (store: SqliteStateStore): HumanAccountQueries => new HumanAccountQueries(databaseOf(store));
/** The stored legacy runtime memberships of human accounts. */
export const runtimeMemberships = (store: SqliteStateStore): RuntimeMembershipQueries => new RuntimeMembershipQueries(databaseOf(store));
/** The stored legacy Knowledge grants, role bindings and runtime links. */
export const knowledgeAuthority = (store: SqliteStateStore): KnowledgeAuthorityQueries => new KnowledgeAuthorityQueries(databaseOf(store));
/** The stored legacy runtime delegations and scoped credentials. */
export const runtimeAccess = (store: SqliteStateStore): RuntimeAccessQueries => new RuntimeAccessQueries(databaseOf(store));
/** The stored runtime leases and request receipts of provider sessions before schema 61. */
export const providerLeases = (store: SqliteStateStore): HumanRuntimeQueries => new HumanRuntimeQueries(databaseOf(store));

/** Every stored Knowledge project by name, archived ones too. */
export const storedKnowledgeProjects = (store: SqliteStateStore): KnowledgeProject[] => databaseOf(store)
  .prepare("SELECT id, name, status, revision, created_at AS createdAt, updated_at AS updatedAt FROM knowledge_projects ORDER BY name, id").all() as KnowledgeProject[];

/** An active Knowledge project without registrations or grants, recorded under `actor`. */
export function addKnowledgeProject(store: Pick<SqliteStateStore, "saveKnowledgeProject">, name: string, actor: Pick<CredentialAuthenticatedPrincipal, "principalId">,
  at: string = new Date().toISOString(), id: string = randomUUID()): KnowledgeProject {
  const project: KnowledgeProject = { id, name, status: "active", revision: 1, createdAt: at, updatedAt: at };
  store.saveKnowledgeProject(project, actor.principalId);
  return project;
}

/**
 * The credentials whose recorded use changed since this call, read on a
 * connection of its own: the committed rows, whoever holds the store's
 * admission. No request records a use, so a caller expects none.
 */
export function watchCredentialUse(store: SqliteStateStore): () => string[] {
  const path = databaseOf(store).name;
  const read = () => {
    const database = new Database(path, { readonly: true, fileMustExist: true });
    try { return new Map(database.prepare("SELECT id, last_used_at FROM principal_credentials").raw().all() as [string, string | null][]); } finally { database.close(); }
  };
  const before = read();
  return () => [...read()].filter(([id, used]) => used !== (before.get(id) ?? null)).map(([id]) => id);
}

/** Whether `token` is the installation token the store holds now. */
export function holdsInstallationToken(store: Pick<SqliteStateStore, "getAuthenticationPolicy">, token: string): boolean {
  return store.getAuthenticationPolicy().token?.verifierHash === createHash("sha256").update(token, "utf8").digest("hex");
}

/** The author an installation of this mode writes into history rows. */
export function installationActor(store: Pick<SqliteStateStore, "getAuthenticationPolicy">): CredentialAuthenticatedPrincipal {
  const { mode, token } = store.getAuthenticationPolicy();
  if (mode === "open") return { principalId: "installation", principalKind: "installation", credentialId: "open", authenticationMethod: "none" };
  if (mode !== "token" || !token) throw new Error("The fixture store has no installation author in this mode.");
  return { principalId: "installation", principalKind: "installation", credentialId: token.id, authenticationMethod: "installation_token" };
}

/** The author an agent token writes into history rows. */
export const agentActor = (principalId: string, credentialId: string): CredentialAuthenticatedPrincipal =>
  ({ principalId, principalKind: "agent", credentialId, authenticationMethod: "agent_token" });
