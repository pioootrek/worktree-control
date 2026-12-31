// test-tier: heavy (durable SQLite migrations)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { createControllerBackup } from "../../controller-backup";
import type { AuthenticatedPrincipal } from "../../modules/identity";
import { LEGACY_INSTALLATION_ACTOR, seedLegacyAgent, seedLegacyOwner, seedLegacyOwnerKnowledge } from "./fixtures/legacy-identity";
import { legacyAgentTokens, legacyKnowledgeAccess } from "./fixtures/token-mode-identity";
import type { SqliteStateStore } from "./sqlite-state-store";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { SecurityFence, SecurityFenceError, securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence, quarantineAuthority } from "./security-maintenance";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { hashFile } from "./backup-validation";
import { schemaTarget, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { applyMappingQuarantine, planMappingQuarantine } from "./mapping-structure-migration";
import { MAPPING_STORED_COLUMNS } from "./mapping-upgrade-acts";
import { TestRunQueries } from "./test-run-queries";
import { predictRecovery } from "./test-run-recovery-prediction";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup, type UpgradeBackupSource } from "./upgrade-maintenance";
import { canonicalJson, normaliseUpgradeDecisions, upgradePlanPath, validateUpgradeProposal, type UpgradeAct, type UpgradePlan } from "./upgrade-plan";
import { ROLE_REVISION_VERSION } from "./role-revision-migration";
import { AUTHENTICATION_CONVERSION_TARGET } from "./authentication-policy-record";
import { ACCOUNT_FIRST_ADMIN_BY_OPERATOR, ACCOUNT_ROLE_GRANTS_TARGET } from "./account-upgrade-acts";
import {
  AUTHORITY_ACT_DOMAIN, AUTHORITY_AUTHENTICATION_TARGET, AUTHORITY_FIRST_ADMIN_BY_OPERATOR, AUTHORITY_KEPT, AUTHORITY_KEPT_AUTHENTICATION_STATED, AUTHORITY_KEPT_CONVERTED_OWNERS, AUTHORITY_NO_ADMIN_GRANT, AUTHORITY_OWNER_LIMIT, AUTHORITY_ROLE_GRANTS_TARGET,
  AUTHORITY_STORED_COLUMNS, AUTHORITY_TEXT_COLUMNS, describeAuthority, GRANT_ADMIN,
  normaliseAuthorityDecisions, proposeAuthority, REISSUE_CREDENTIALS, REISSUE_CREDENTIALS_RETIRED_OWNER, RELEASE_RUNNING_WORK, RESET_PAYLOADS, REVOKE_CREDENTIALS, REVOKE_OLD_GRANTS, type AuthorityReview,
} from "./authority-upgrade-acts";
import { CREDENTIAL_KINDS, INSTANT_CHARACTERS, OLD_GRANT_TABLES, resetInstant, REVISED_GRANT_TABLES } from "./authority-reset";
import { exact, plain } from "./fixtures/exact-rows";
import { legacyRemote } from "./fixtures/legacy-remote";
import { createFencedAt49, openStoreAt49, RELEASED_SCHEMA_VERSION, schemaAt49 } from "./fixtures/released-schema";
import { emptyTelemetry } from "../../modules/verification";
import { legacySourceEvidence } from "../../test-source-attribution";
import { validateDatabase } from "./database-validation";
import type { TestRun } from "@/shared/contracts";
import type { KnowledgeRole, KnowledgeRoleBinding } from "./fixtures/knowledge-authority-queries";
import type { RuntimeDelegation } from "./fixtures/runtime-access-queries";
import { addLegacyReservation, addRegistration, humanAccounts, knowledgeAuthority, providerLeases, releaseLegacyReservation, runtimeAccess, runtimeMemberships, storedCredentials } from "../../../../tests/support/stored-state";

const TARGET = 52;
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "authority-acts-")); roots.push(root); return root; };

/** Historical time of every fixture write that takes a clock. */
const PAST = "2025-03-01T10:00:00.000Z";
/** A synthetic installation token record of the shape strict policy validation accepts. */
const INSTALLATION_TOKEN_ID = "11111111-1111-4111-8111-111111111111";
const INSTALLATION_TOKEN = { id: INSTALLATION_TOKEN_ID, prefix: `wsi_${INSTALLATION_TOKEN_ID}`, verifierHash: "9".repeat(64), createdAt: PAST };
const EARLIER = "2025-02-01T09:00:00.000Z";
const RECEIPT = "00000000-0000-4000-8000-000000000000";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const planFile = (paths: AppPaths) => upgradePlanPath(canonical(paths));
const read = <T,>(paths: AppPaths, operation: (database: Database.Database) => T) => {
  const database = unmanagedFixtureDatabase(paths.databasePath, { readonly: true });
  try { return operation(database); } finally { database.close(); }
};
/**
 * Whether `database` is open on the installation's own file, by device and inode. The upgrade first runs its whole
 * transaction on a private copy of the backup, so a fault meant for after the pending witness names its file.
 */
const onSource = (paths: AppPaths, database: Database.Database) => {
  if (database.memory) return false;
  const source = statSync(paths.databasePath), opened = statSync(database.name, { throwIfNoEntry: false });
  return opened !== undefined && opened.dev === source.dev && opened.ino === source.ino;
};
/** The database and WAL bytes, the witness and the plan file: what a refusal must leave unchanged. */
const files = (paths: AppPaths) => {
  const wal = `${paths.databasePath}-wal`;
  return { database: sha(readFileSync(paths.databasePath)), wal: !existsSync(wal) || lstatSync(wal).size === 0 ? "empty" : sha(readFileSync(wal)),
    witness: existsSync(witnessFile(paths)) ? readFileSync(witnessFile(paths), "utf8") : "missing", plan: existsSync(planFile(paths)) ? readFileSync(planFile(paths), "utf8") : "missing" };
};
/** A raw write outside any owner, then a confirmed witness for the result: the fence trusts the database again. */
const tamper = (paths: AppPaths, operation: (database: Database.Database) => void) => {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try { operation(database); SecurityFence.attach(canonical(paths), database, true); } finally { database.close(); }
};
/** Rows the genuine schema refuses by CHECK, written with enforcement off. */
const unchecked = (database: Database.Database, sql: string) => { database.pragma("ignore_check_constraints = ON"); try { database.exec(sql); } finally { database.pragma("ignore_check_constraints = OFF"); } };
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
/** `auth fence resume` at 52 of a database whose witness is removed first when it is still trusted. */
const resume = (paths: AppPaths) => {
  if (maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, TARGET).trusted) rmSync(witnessFile(paths));
  return maintainSqliteSecurityFence(paths, { action: "resume", expect: maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, TARGET).preflight, mode: "token" }, HANDOFF, TARGET);
};
const inspect = (paths: AppPaths, decisions?: unknown) => inspectSqliteUpgrade(paths, TARGET, decisions);
const review = (inspection: ReturnType<typeof inspect>) => inspection.review!.authority as AuthorityReview;

async function stepBackup(source: UpgradeBackupSource, destination: string, schemaVersion: number) {
  mkdirSync(destination, { mode: 0o700 }); mkdirSync(join(destination, "attachments"), { mode: 0o700 });
  const file = join(destination, "state.sqlite3");
  closeSync(openSync(file, "wx", 0o600)); await source.backup(file); chmodSync(file, 0o600);
  const snapshot = new Database(file, { fileMustExist: true });
  try { snapshot.pragma("journal_mode = DELETE"); } finally { snapshot.close(); }
  const manifest = { formatVersion: 1, applicationVersion: "test", createdAt: new Date().toISOString(), database: { file: "state.sqlite3", ...hashFile(file), schemaVersion }, attachments: [] };
  writeFileSync(join(destination, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
  return { root: destination, manifest };
}
const backups = (paths: AppPaths, calls: string[] = []): UpgradeBackup => async (source, context) => {
  const destination = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  calls.push(destination);
  if (context.schemaVersion <= SUPPORTED_SCHEMA_VERSION) {
    return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory, schemaCeiling: TARGET }) };
  }
  return stepBackup(source, destination, context.schemaVersion);
};
const apply = (paths: AppPaths, expect: string, backup: UpgradeBackup = backups(paths)) => applySqliteUpgrade(paths, { expect }, backup, TARGET);
async function failure(operation: () => Promise<unknown> | unknown) {
  try { await operation(); } catch (error) {
    const { name, code, nextStep, committed, state, details } = error as { name: string; code: string; nextStep: string; committed: boolean; state?: string; details?: { findings: Array<{ table: string; id: string; problem: string }>; count: number; truncated: boolean } };
    return { name, code, nextStep, committed, state, details };
  }
  throw new Error("expected a refusal");
}

// ---------------------------------------------------------------------------
// The schema-49 fixture

const run = (id: string, phase: string, queuedAt: string, actor = "local-cli", project = "registration-a") => `INSERT INTO test_runs(id,project_id,worktree_path,worktree_head,worktree_branch,worktree_dirty,preset_id,preset_name,adapter,actor,phase,queue_position,executable,args_json,cwd,queued_at)
  VALUES('${id}','${project}','/code/project','head','main',0,'node:test','test','node','${actor}','${phase}',${phase === "queued" ? 1 : "NULL"},'pnpm','["test"]','/code/project','${queuedAt}');`;
/** 51 finished runs of one registration: with the queued and running runs interrupted, recovery trims the oldest 3. */
const HISTORY = Array.from({ length: 51 }, (_, index) => `history-${String(index).padStart(2, "0")}`);
const RECENT = () => new Date(Date.now() - 60_000).toISOString();
/** Material of the authentication provider, which the upgrade keeps and the quarantine clears. */
const PROVIDER = (owner: string) => `INSERT INTO authentication_ba_user(id,name,email,emailVerified,createdAt,updatedAt,twoFactorEnabled) VALUES('subject','Owner','owner@fixture.invalid',0,'now','now',1);
  INSERT INTO authentication_ba_account(id,accountId,providerId,userId,password,accessToken,createdAt,updatedAt) VALUES('account','subject','credential','subject','password-hash','access','now','now');
  INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','subject','${owner}','active','${PAST}',NULL);
  INSERT INTO authentication_account_policies VALUES('better-auth','subject',1,1,1,1,'${PAST}');
  INSERT INTO authentication_ba_two_factor(id,secret,backupCodes,userId,verified) VALUES('factor','ciphertext','codes','subject',1);
  INSERT INTO authentication_ba_session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES('session','2030-01-01T00:00:00.000Z','token-session','now','now','subject');
  INSERT INTO authentication_ba_verification(id,identifier,value,expiresAt,createdAt,updatedAt) VALUES('verification','owner@fixture.invalid','value','2030-01-01T00:00:00.000Z','now','now');
  INSERT INTO authentication_ba_passkey(id,name,publicKey,userId,credentialID,counter,deviceType,backedUp,transports,createdAt,aaguid) VALUES('passkey','Key','public-key','subject','credential-trusted',0,'singleDevice',0,'internal','now',NULL),
    ('passkey-staged','Staged','public-key-staged','subject','credential-staged',0,'singleDevice',0,'internal','now',NULL);
  INSERT INTO authentication_passkey_trust(credential_id,native_id,provider_id,subject,handle,fingerprint,verified_uv,trusted_at) VALUES('credential-trusted','passkey','better-auth','subject','handle','fingerprint-trusted',1,'${PAST}');
  INSERT INTO authentication_passkey_staged(credential_id,native_id,capability,provider_id,subject,handle,fingerprint,generation,policy_revision,session_id,original_deadline,deadline)
    VALUES('credential-staged','passkey-staged','capability-staged','better-auth','subject','handle','fingerprint-staged',1,1,'session','2030-01-01T00:00:00.000Z',1893456000000);
  INSERT INTO authentication_session_evidence(session_id,provider_id,subject,method,authenticated_at,original_deadline,generation,policy_revision,credential,credential_binding,attempt_id)
    VALUES('session','better-auth','subject','password','${PAST}','2030-01-01T00:00:00.000Z',1,1,NULL,NULL,'attempt-evidence');
  INSERT INTO authentication_session_issuance(session_id,state,original_deadline) VALUES('session','may_publish','2030-01-01T00:00:00.000Z');
  INSERT INTO authentication_factor_contexts(capability,provider_id,purpose,subject,principal_id,session_id,native_id,handle,credential,binding,generation,policy_revision,authenticated_at,original_deadline,deadline,used)
    VALUES('capability-login','better-auth','totp_login','subject','${owner}','session',NULL,NULL,NULL,NULL,1,1,'${PAST}','2030-01-01T00:00:00.000Z',1893456000000,0);
  INSERT INTO authentication_factor_receipts(attempt_id,provider_id,capability,purpose,subject,principal_id,credential,binding,generation,policy_revision,epoch,deadline,state,session_id)
    VALUES('receipt-charged','better-auth','capability-login','totp_login','subject','${owner}',NULL,NULL,1,1,1,1893456000000,'charged','session'),
    ('receipt-succeeded','better-auth','capability-login','totp_login','subject','${owner}',NULL,NULL,1,1,1,1893456000000,'succeeded','session');`;
/** The authentication provider's tables the fixture fills, each kept by the upgrade and cleared or changed by the quarantine. */
const PROVIDER_TABLES = ["authentication_account_policies", "authentication_ba_account", "authentication_ba_passkey", "authentication_ba_session", "authentication_ba_two_factor",
  "authentication_ba_user", "authentication_ba_verification", "authentication_factor_contexts", "authentication_factor_receipts", "authentication_passkey_staged",
  "authentication_passkey_trust", "authentication_provider_subjects", "authentication_session_evidence", "authentication_session_issuance"];
/** A provider session's keys and deadline, for the human lease and the human test requester. */
const humanSession = () => ({ principalId: "human-a", sessionKey: "1".repeat(64), evidenceKey: "2".repeat(64), generation: 1, deadline: new Date(Date.now() + 86_400_000).toISOString() });
/** The input an earlier release took for a Knowledge role binding. */
const setKnowledgeRoleSchema = z.object({
  principalId: z.string().min(1).max(160), projectId: z.string().min(1).max(160),
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1), role: z.enum(["reader", "operator", "manager"]),
}).strict();
/**
 * A legacy Knowledge role binding as an earlier release stored it, through the
 * store's own compare-and-swap writer (its transaction and audit event, no raw
 * SQL): the input has that release's shape; the role goes only to an active
 * agent holding an active grant on an active project, and never `manager`; a
 * stale revision writes nothing. The actor is the recorded author and the
 * binding's time is the given clock's.
 */
function legacyKnowledgeRole(store: SqliteStateStore, actor: AuthenticatedPrincipal, clock: () => string,
  input: { principalId: string; projectId: string; role: KnowledgeRole; expectedRevision: number }): KnowledgeRoleBinding {
  const parsed = setKnowledgeRoleSchema.parse(input);
  const principal = store.getPrincipal(parsed.principalId), project = store.getKnowledgeProject(parsed.projectId);
  const grant = knowledgeAuthority(store).getKnowledgeProjectGrant(parsed.principalId, parsed.projectId);
  if (parsed.role === "manager") throw new Error("A synthetic role is never manager.");
  if (principal?.kind !== "agent" || principal.status !== "active" || project?.status !== "active" || !grant || grant.revokedAt !== null) {
    throw new Error("A synthetic role needs an active agent with an active grant on an active project.");
  }
  const binding: KnowledgeRoleBinding = { principalId: parsed.principalId, projectId: parsed.projectId, role: parsed.role, revision: parsed.expectedRevision + 1, updatedAt: clock(), revokedAt: null };
  if (!knowledgeAuthority(store).saveKnowledgeRoleBinding(binding, parsed.expectedRevision, actor.principalId)) throw new Error("Stale synthetic role revision.");
  return binding;
}

/** Finished runs the store writes with their requesters and summaries: the oldest two are trimmed, the newest two kept. */
const REQUESTED = { "history-00": "agent", "history-01": "human", "history-49": "human", "history-50": "agent" } as const;

interface Ids {
  owner: string; agent: string; agentB: string; worker: string; workerPrincipal: string; human: string;
  registrationA: string; registrationB: string; registrationC: string; knowledge: string; remote: string;
  activeAgentToken: string; revokedAgentToken: string; scopedToken: string; workerToken: string; ownerSession: string;
}
/**
 * A schema-49 installation with authority of every old kind, built through
 * the product's write paths (worker tokens, a worker, a human account; a
 * runtime membership; remote principal and worker grants; reservations;
 * remote requests), some already revoked or released, all with historical
 * times. The agents' tokens, whose issue and revocation D3-1c moved to the
 * account operations, are fixture writers through the test-only
 * {@link legacyAgentTokens}, with the installation actor as author. What only the retired owner session wrote comes from the
 * test-only legacy seed (the owner, its session, agents) or the fixture
 * writers with the owner as author (its Knowledge grant and manager role; the
 * owner-sponsored runtime delegations and the scoped credential). The agents'
 * Knowledge grants and role bindings, whose administration D3-1b retired, are
 * fixture writers through the test-only {@link legacyKnowledgeAccess}
 * and {@link legacyKnowledgeRole}, with the installation actor as author and
 * the removed writers' checks. Raw rows only where no product path
 * writes them: remote attempts in arbitrary phases, test runs with their
 * requesters, and the authentication provider's tables.
 */
function authorityWorld(options: { owner?: boolean } = {}): { paths: AppPaths; ids: Ids } {
  const paths = resolveAppPaths(join(temporary(), "data"));
  const store = openStoreAt49(paths.databasePath);
  const ids = {} as Ids;
  try {
    const registrationA = addRegistration(store, { name: "alpha", repositoryPath: "/code/alpha", port: 4801, executable: "node", args: [] }).id;
    const registrationB = addRegistration(store, { name: "beta", repositoryPath: "/code/beta", port: 4802, executable: "node", args: [] }).id;
    const registrationC = addRegistration(store, { name: "gamma", repositoryPath: "/code/gamma", port: 4803, executable: "node", args: [] }).id;
    Object.assign(ids, { registrationA, registrationB, registrationC });
    if (options.owner === false) return { paths, ids };
    // The owner and its session as the removed bootstrap wrote them (the test-only legacy seed: no product writer creates
    // them since D3-1a); the administration that remains is the installation actor's, as the owner session's once was.
    const bootstrapped = seedLegacyOwner(ownedFixtureDatabase(store), { at: PAST });
    const owner: AuthenticatedPrincipal = LEGACY_INSTALLATION_ACTOR;
    const agent = seedLegacyAgent(ownedFixtureDatabase(store), owner.principalId), agentB = seedLegacyAgent(ownedFixtureDatabase(store), owner.principalId);
    const agentTokens = legacyAgentTokens(store, owner, () => PAST);
    const activeAgentToken = agentTokens.issue({ principalId: agent, label: "active" }).credential.id;
    const revokedAgentToken = agentTokens.issue({ principalId: agent, label: "revoked" }).credential.id;
    agentTokens.revoke(revokedAgentToken);
    // A worker principal and its token as the writers removed in D3-12 stored them.
    const workerPrincipal = randomUUID(), workerToken = randomUUID();
    store.savePrincipal({ id: workerPrincipal, kind: "worker", status: "active" }, owner.principalId);
    storedCredentials(store).saveCredential({ id: workerToken, principalId: workerPrincipal, kind: "worker_token", label: "worker", tokenPrefix: `wts_${workerToken}`,
      verifierHash: sha(`wts_${workerToken}_${randomBytes(32).toString("hex")}`), status: "active", expiresAt: null, createdAt: PAST, revokedAt: null, lastUsedAt: null }, owner.principalId);
    const remote = legacyRemote(ownedFixtureDatabase(store));
    remote.worker("worker-a", workerPrincipal, "Worker A");
    humanAccounts(store).createHumanPrincipal({ id: "human-a", kind: "human", status: "active" }, "fixture");
    // Knowledge: grants of the owner and both agents (one revoked), role bindings (one revoked). The owner's grant and
    // manager role are written as the owner-session administration wrote them. The agents' grants and role, whose
    // administration D3-1b retired, go through the store's writers by the installation actor, at the historical time.
    const knowledge = seedLegacyOwnerKnowledge(store, bootstrapped.principalId, { name: "Knowledge", permissions: ["knowledge:read", "knowledge:write"], at: PAST }).id;
    const legacy = legacyKnowledgeAccess(store, owner, () => PAST);
    const role = (input: Parameters<typeof legacyKnowledgeRole>[3]) => legacyKnowledgeRole(store, owner, () => PAST, input);
    for (const principalId of [agent, agentB]) legacy.grant(principalId, knowledge, ["knowledge:read", "knowledge:write"]);
    expect(knowledgeAuthority(store).saveKnowledgeRoleBinding({ principalId: bootstrapped.principalId, projectId: knowledge, role: "manager", revision: 1, updatedAt: PAST, revokedAt: null }, 0, bootstrapped.principalId)).toBe(true);
    // The removed writers' refusals, before any write: manager for an agent, a stale revision, a role without an active grant.
    expect(() => role({ principalId: agentB, projectId: knowledge, role: "manager", expectedRevision: 0 })).toThrow("A synthetic role is never manager.");
    role({ principalId: agentB, projectId: knowledge, role: "reader", expectedRevision: 0 });
    expect(() => role({ principalId: agentB, projectId: knowledge, role: "reader", expectedRevision: 0 })).toThrow("Stale synthetic role revision.");
    expect(() => legacy.revokeRole(agentB, knowledge, 0)).toThrow("Stale synthetic role revision.");
    legacy.revokeRole(agentB, knowledge, 1);
    legacy.revokeGrant(agentB, knowledge);
    expect(() => legacy.revokeGrant(agentB, knowledge)).toThrow("No active synthetic grant.");
    expect(() => role({ principalId: agentB, projectId: knowledge, role: "reader", expectedRevision: 2 })).toThrow("A synthetic role needs an active agent with an active grant on an active project.");
    // Runtime: delegations (one revoked), a scoped credential naming registration A, a human membership. The owner session
    // sponsored and wrote the delegations and the scoped credential; no product path issues them since D3-1a (the runtime
    // administration refuses every caller, the installation included), so they are the store's own compare-and-swap and
    // scoped issuance writers with the owner as sponsor and author, at the historical time, as the old builds wrote them.
    const delegate = (projectId: string, actions: RuntimeDelegation["actions"], revision: number, revokedAt: string | null = null) => expect(runtimeAccess(store).saveRuntimeDelegation(
      { principalId: agent, projectId, sponsorId: bootstrapped.principalId, actions, revision, expiresAt: null, updatedAt: PAST, revokedAt }, revision - 1, bootstrapped.principalId)).toBe(true);
    delegate(registrationA, ["projects:read", "claims:manage"], 1);
    delegate(registrationB, ["projects:read"], 1);
    delegate(registrationB, ["projects:read"], 2, PAST);
    const scopedToken = randomUUID(), scopedBearer = `wts_${scopedToken}_${randomBytes(32).toString("hex")}`;
    runtimeAccess(store).issueScopedCredential({ id: scopedToken, principalId: agent, kind: "agent_token", label: "scoped", tokenPrefix: `wts_${scopedToken}`, verifierHash: sha(scopedBearer),
      status: "active", expiresAt: null, createdAt: PAST, revokedAt: null, lastUsedAt: null }, [{ credentialId: scopedToken, projectId: registrationA, actions: ["projects:read"], createdAt: PAST }], bootstrapped.principalId);
    runtimeMemberships(store).saveRuntimeMembership({ principalId: "human-a", scope: { kind: "runtime-project", id: registrationA }, role: "reader", permissions: ["projects:read"], expectedRevision: 0 }, "fixture", PAST);
    runtimeMemberships(store).saveRuntimeMembership({ principalId: "human-a", scope: { kind: "runtime-project", id: registrationB }, role: "reader", permissions: ["projects:read"], expectedRevision: 0 }, "fixture", EARLIER);
    runtimeMemberships(store).saveRuntimeMembership({ principalId: "human-a", scope: { kind: "runtime-project", id: registrationB }, expectedRevision: 1 }, "fixture", PAST);
    // Remote: an identity, principal grants (one revoked), worker bindings (one revoked), requests in every phase.
    remote.identity("remote-a", "Remote A");
    remote.principalGrant(agent, "remote-a", ["submit", "read"]);
    remote.principalGrant(agentB, "remote-a", ["read"], EARLIER);
    remote.workerGrant("worker-a", "remote-a", registrationA, ["node:test"]);
    for (const phase of ["pending", "assigned", "completed", "cancelled"] as const) {
      remote.request({ id: `request-${phase}`, identity: "remote-a", workerId: "worker-a", requestedBy: agent, key: `key-${phase}`, phase, at: PAST });
    }
    // Reservations: an active claim on A, a released one on B, then an agent lease on B (its principal and
    // credential bound) and a provider-bound human lease on C with its lease row.
    addLegacyReservation(store, { projectId: registrationA, worktreePath: "/code/alpha", kind: "human", owner: "fixture" });
    addLegacyReservation(store, { projectId: registrationB, worktreePath: "/code/beta", kind: "human", owner: "fixture" });
    releaseLegacyReservation(store, registrationB, "fixture");
    addLegacyReservation(store, { projectId: registrationB, worktreePath: "/code/beta", kind: "agent", owner: "agent:mcp:lease", ttlSeconds: 600, maximumLifetimeSeconds: 3600,
      leaseTokenHash: "b".repeat(64), idempotencyKey: "lease-key", binding: { principalId: agent, credentialId: activeAgentToken } });
    providerLeases(store).claim({ ...humanSession(), membershipRevision: 1, permissions: ["projects:read"] as const },
      { projectId: registrationC, worktreePath: "/code/gamma", reason: "fixture", key: "claim-key", fingerprint: "3".repeat(64), ttlSeconds: 600 });
    // A real installation token and a mode other than the default.
    store.saveAuthenticationPolicy({ mode: "open", token: INSTALLATION_TOKEN, generation: 3 }, "authentication.fixture", "fixture");
    // Runs the store writes with their summaries: requested history on A (agent and human requesters), on C a run whose
    // summary is not final (the recovery interrupts it) and a recent finished run whose summary is kept.
    const saved = (id: string, projectId: string, queuedAt: string, overrides: Partial<TestRun> = {}): TestRun => ({
      id, projectId, worktreePath: "/code/project", worktreeHead: "head", worktreeBranch: "main", worktreeDirty: false, presetId: "node:test", presetName: "test",
      adapter: "node", actor: "local-cli", phase: "passed", queuePosition: null, executable: "pnpm", args: ["test"], cwd: "/code/project", queuedAt, startedAt: queuedAt,
      finishedAt: queuedAt, exitCode: 0, signal: null, error: null, logs: [], environmentMode: "inherit-server-profile", environmentProfile: "legacy", inheritedServerProfile: null,
      environmentVariableNames: [], source: legacySourceEvidence(), ...overrides,
    });
    store.saveTestRun(saved("finalizing-run", registrationC, RECENT(), { phase: "cancelled", telemetry: emptyTelemetry("observed") }));
    store.saveTestRun(saved("recent-run", registrationC, RECENT()));
    // Saved last and at the time of their history: every save prunes summaries by age across all registrations, so none
    // after them may run at today's time; the recovery then prunes them by age.
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2025-01-01T01:00:00.000Z"));
    for (const [id, kind] of Object.entries(REQUESTED)) {
      const queuedAt = `2025-01-01T00:00:${id.slice(-2)}.000Z`;
      if (kind === "agent") {
        store.saveTestRun(saved(id, registrationA, queuedAt, { actor: "agent:mcp:fixture" }), undefined,
          { principalId: agent, credentialId: activeAgentToken, projectId: registrationA, sessionOwner: "agent:mcp:fixture", reservationId: null, leaseTokenHash: null });
      } else {
        const session = humanSession();
        store.saveTestRun(saved(id, registrationA, queuedAt, { actor: "human:test:human-a" }), `human-${id}`, { kind: "human", projectId: registrationA, sessionOwner: "human:test:human-a",
          authority: { ...session, membershipRevision: 1, permissions: ["tests:run"] as const }, reference: { ...session, nativeSessionId: "native-session" }, reservationId: null, fingerprint: "4".repeat(64) });
      }
    }
    vi.useRealTimers();
    Object.assign(ids, { owner: bootstrapped.principalId, agent, agentB, worker: "worker-a", workerPrincipal, human: "human-a", knowledge, remote: "remote-a",
      activeAgentToken, revokedAgentToken, scopedToken, workerToken, ownerSession: bootstrapped.credentialId });
  } finally { store.close(); }
  tamper(paths, database => {
    const attempts = ["assigned", "preparing", "running", "succeeded", "failed", "cancel_requested", "cancelled", "uncertain"];
    for (const [index, phase] of attempts.entries()) {
      database.prepare(`INSERT INTO remote_verification_attempts(id,request_id,worker_id,sequence,phase,version,accepted_at,last_reported_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(`attempt-${phase}`, "request-assigned", "worker-a", index + 1, phase, 2, PAST, PAST);
    }
    // The rest of A's history, beyond what the store's own trimming keeps.
    database.exec([...HISTORY.filter(id => !(id in REQUESTED)).map(id => run(id, "passed", `2025-01-01T00:00:${id.slice(-2)}.000Z`, "local-cli", ids.registrationA)),
      run("queued-run", "queued", RECENT(), "local-cli", ids.registrationA), run("running-run", "running", RECENT(), "local-cli", ids.registrationA)].join("\n"));
    // A revoked credential without a revocation time: the reset sets one, as the quarantine always did.
    database.prepare("UPDATE principal_credentials SET status='revoked',revoked_at=NULL WHERE id=?").run(ids.workerToken);
    database.exec(PROVIDER(ids.owner));
  });
  return { paths, ids };
}
/** A copy of a database file (and its WAL) for a twin run. */
function copy(paths: AppPaths): string {
  const target = join(temporary(), "twin.sqlite3");
  copyFileSync(paths.databasePath, target);
  if (existsSync(`${paths.databasePath}-wal`)) copyFileSync(`${paths.databasePath}-wal`, `${target}-wal`);
  return target;
}
const at = (target: number) => (database: Database.Database) => { inspectSchema(database, target); };
const upgradeTime = (database: Database.Database) => database.prepare("SELECT created_at FROM controller_audit_events WHERE event_type='authentication.upgrade_applied' ORDER BY id DESC LIMIT 1").pluck().get() as string;
const grantsOf = (database: Database.Database) => database.prepare("SELECT account_id,role,scope_kind,project_id,granted_at FROM account_grants ORDER BY rowid").all();

// ---------------------------------------------------------------------------

describe("authority acts: the domain", () => {
  it("follows the mapping domain from 52 on, takes no decision and has four act kinds with fixed reset payloads", () => {
    expect(AUTHORITY_ACT_DOMAIN).toMatchObject({ name: "authority", minimumTarget: 52, decisionKeys: [] });
    expect(AUTHORITY_ACT_DOMAIN.kinds.map(kind => kind.kind)).toEqual([REVOKE_OLD_GRANTS, REVOKE_CREDENTIALS, RELEASE_RUNNING_WORK, GRANT_ADMIN]);
    expect(normaliseAuthorityDecisions({})).toEqual({});
    expect(() => normaliseAuthorityDecisions({ grant: "x" })).toThrowError(expect.objectContaining({ code: "upgrade_decisions_invalid" }));
    // Through the plan's normalisation: mapping keys go to the mapping domain, any other key is refused.
    expect(normaliseUpgradeDecisions({}, TARGET)).toEqual({ mapping: { links: [], bindings: [], isolate: { registrations: [], remoteIdentities: [] } }, authority: {} });
    expect(() => normaliseUpgradeDecisions({ admin: "someone" }, TARGET)).toThrowError(expect.objectContaining({ code: "upgrade_decisions_invalid" }));
    expect(normaliseUpgradeDecisions({}, 51)).toEqual({ mapping: { links: [], bindings: [], isolate: { registrations: [], remoteIdentities: [] } } });
    expect(OLD_GRANT_TABLES).toEqual(["knowledge_project_grants", "knowledge_role_bindings", "runtime_delegations", "runtime_human_memberships", "remote_principal_project_grants", "remote_worker_project_grants"]);
    expect(CREDENTIAL_KINDS).toEqual(["agent_token", "owner_session", "worker_token"]);
    for (const [kind, payload] of Object.entries(RESET_PAYLOADS)) {
      const entry = AUTHORITY_ACT_DOMAIN.kinds.find(candidate => candidate.kind === kind)!;
      expect(entry.payload.safeParse(payload).success, kind).toBe(true);
      expect(entry.payload.safeParse({ ...payload, extra: 1 }).success, kind).toBe(false);
    }
    expect(AUTHORITY_ACT_DOMAIN.kinds[0].payload.safeParse({ tables: [...OLD_GRANT_TABLES].reverse() }).success).toBe(false);
    expect(AUTHORITY_ACT_DOMAIN.kinds[1].payload.safeParse({ kinds: ["agent_token"] }).success).toBe(false);
  });

  it("enumerates every credential kind the schema allows and revokes all of them", () => {
    const database = new Database(":memory:");
    try {
      initializeSchema(database);
      const sql = database.prepare("SELECT sql FROM sqlite_master WHERE name='principal_credentials'").pluck().get() as string;
      const kinds = /kind TEXT NOT NULL CHECK\(kind IN \(([^)]*)\)\)/.exec(sql)![1].split(",").map(entry => entry.trim().replaceAll("'", "")).sort();
      expect(kinds).toEqual([...CREDENTIAL_KINDS]);
    } finally { database.close(); }
  });
});

describe("authority acts: apply at target 52 from schema 49", () => {
  /** What an apply from 49 may change; every other table, row and value is byte-identical. */
  const CHANGED: Readonly<Record<string, readonly string[]>> = {
    knowledge_project_grants: ["revoked_at"], knowledge_role_bindings: ["revoked_at", "revision", "updated_at"], runtime_delegations: ["revoked_at", "revision", "updated_at"],
    runtime_human_memberships: ["revoked_at", "revision", "updated_at"], remote_principal_project_grants: ["revoked_at"], remote_worker_project_grants: ["revoked_at"],
    principal_credentials: ["status", "revoked_at"], reservations: ["released_at"], remote_verification_requests: ["phase", "updated_at"],
    remote_verification_attempts: ["phase", "version", "last_reported_at"], security_checkpoint: ["epoch"],
  };
  const MAPPED = { projects: ["parent_project_id", "incarnation", "mapping_version"], remote_project_identities: ["parent_project_id", "incarnation", "mapping_version"] } as Record<string, string[]>;
  const APPEND_ONLY = ["knowledge_projects", "controller_audit_events", "schema_migrations"];
  const CREATED = ["account_grants", "project_mapping_clock", "project_mapping_journal", "upgrade_marker"];
  /** Checked on their own below: the runs the recovery interrupts and trims, their summaries and requesters. */
  const RUNS = ["test_runs", "test_run_summaries", "test_summary_coverage", "test_run_requesters", "human_test_run_requesters", "sqlite_sequence"];

  it("revokes, releases and interrupts exactly as planned, grants admin to the owner, and keeps everything else byte-identical", async () => {
    const { paths, ids } = authorityWorld();
    const before = read(paths, exact);
    const inspection = inspect(paths);
    expect(inspection.plan!.acts.map(act => act.kind).slice(-4)).toEqual([REVOKE_OLD_GRANTS, REVOKE_CREDENTIALS, RELEASE_RUNNING_WORK, GRANT_ADMIN]);
    expect(inspection.plan!.acts.at(-1)).toEqual({ kind: GRANT_ADMIN, payload: { accountId: ids.owner } });
    // Every mapping act precedes every authority act.
    const authority = new Set(AUTHORITY_ACT_DOMAIN.kinds.map(kind => kind.kind));
    const first = inspection.plan!.acts.findIndex(act => authority.has(act.kind));
    expect(inspection.plan!.acts.slice(first).every(act => authority.has(act.kind))).toBe(true);
    expect(first).toBeGreaterThan(0);
    expect(inspection.plan!.format).toBe(2);
    expect(inspection.plan!.steps.map(step => step.version)).toEqual([50, 51, 52]);
    const planned = review(inspection);
    await apply(paths, inspection.planHash!);
    const after = read(paths, exact);
    const time = read(paths, upgradeTime);

    expect(Object.keys(after).filter(table => !(table in before)).sort()).toEqual(CREATED);
    for (const [table, rows] of Object.entries(before)) {
      if (RUNS.includes(table)) continue;
      const later = after[table], allowed = CHANGED[table] ?? [];
      for (const [rowid, row] of Object.entries(rows)) {
        expect(later[rowid], `${table} ${rowid}`).toBeDefined();
        expect(Object.fromEntries(Object.entries(later[rowid]).filter(([column]) => column in row && !allowed.includes(column))), `${table} ${rowid}`)
          .toEqual(Object.fromEntries(Object.entries(row).filter(([column]) => !allowed.includes(column))));
        expect(Object.keys(later[rowid]).filter(column => !(column in row)), table).toEqual(MAPPED[table] ?? []);
      }
      if (!APPEND_ONLY.includes(table)) expect(Object.keys(later).filter(rowid => !(rowid in rows)), table).toEqual([]);
    }
    // The six tables: every row revoked; an earlier revocation time is kept; revisions advance where the quarantine advances them.
    for (const table of OLD_GRANT_TABLES) {
      expect(Object.keys(before[table]).length, table).toBeGreaterThan(0);
      for (const [rowid, row] of Object.entries(before[table])) {
        const later = after[table][rowid];
        expect(plain(later.revoked_at), `${table} ${rowid}`).toBe(row.revoked_at === "null" ? time : plain(row.revoked_at));
        if (REVISED_GRANT_TABLES.includes(table)) {
          expect(plain(later.revision)).toBe((plain(row.revision) as number) + 1);
          expect(plain(later.updated_at)).toBe(time);
        }
      }
    }
    expect(Object.values(before.knowledge_project_grants).some(row => row.revoked_at !== "null")).toBe(true);
    // Credential scopes are byte-identical (inert rows); their credentials are revoked.
    expect(after.runtime_credential_scopes).toEqual(before.runtime_credential_scopes);
    expect(Object.keys(before.runtime_credential_scopes)).toHaveLength(1);
    // Every credential of the three kinds revoked, an earlier revocation time kept.
    for (const [rowid, row] of Object.entries(before.principal_credentials)) {
      expect(plain(after.principal_credentials[rowid].status)).toBe("revoked");
      expect(plain(after.principal_credentials[rowid].revoked_at)).toBe(row.revoked_at === "null" ? time : plain(row.revoked_at));
    }
    expect(new Set(Object.values(before.principal_credentials).map(row => plain(row.kind)))).toEqual(new Set(CREDENTIAL_KINDS));
    read(paths, database => {
      // The installation token, the mode and every table of the authentication provider are byte-identical (the comparison above), and present.
      expect(JSON.parse(database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").pluck().get() as string)).toHaveProperty("mode");
      expect(database.prepare("SELECT password FROM authentication_ba_account").pluck().get()).toBe("password-hash");
      expect(database.prepare("SELECT count(*) FROM authentication_ba_session").pluck().get()).toBe(1);
      // Reservations released; remote work cancelled as the quarantine cancels it.
      expect(database.prepare("SELECT count(*) FROM reservations WHERE released_at IS NULL").pluck().get()).toBe(0);
      expect(database.prepare("SELECT id,phase FROM remote_verification_requests ORDER BY id").all()).toEqual([
        { id: "request-assigned", phase: "cancelled" }, { id: "request-cancelled", phase: "cancelled" }, { id: "request-completed", phase: "completed" }, { id: "request-pending", phase: "cancelled" }]);
      expect(database.prepare("SELECT id,phase,version FROM remote_verification_attempts ORDER BY sequence").all()).toEqual([
        { id: "attempt-assigned", phase: "cancel_requested", version: 3 }, { id: "attempt-preparing", phase: "cancel_requested", version: 3 }, { id: "attempt-running", phase: "cancel_requested", version: 3 },
        { id: "attempt-succeeded", phase: "succeeded", version: 2 }, { id: "attempt-failed", phase: "failed", version: 2 }, { id: "attempt-cancel_requested", phase: "cancel_requested", version: 2 },
        { id: "attempt-cancelled", phase: "cancelled", version: 2 }, { id: "attempt-uncertain", phase: "uncertain", version: 2 }]);
      // Queued and running runs, and the run whose summary was not final, interrupted with terminal summaries; the oldest three finished runs trimmed with their requesters.
      expect(database.prepare("SELECT id,phase,queue_position FROM test_runs WHERE id IN ('queued-run','running-run','finalizing-run') ORDER BY id").all())
        .toEqual([{ id: "finalizing-run", phase: "interrupted", queue_position: null }, { id: "queued-run", phase: "interrupted", queue_position: null }, { id: "running-run", phase: "interrupted", queue_position: null }]);
      expect(database.prepare("SELECT run_id,terminal FROM test_run_summaries WHERE run_id IN ('queued-run','running-run','finalizing-run') ORDER BY run_id").all())
        .toEqual([{ run_id: "finalizing-run", terminal: 1 }, { run_id: "queued-run", terminal: 1 }, { run_id: "running-run", terminal: 1 }]);
      expect(database.prepare("SELECT id FROM test_runs WHERE id LIKE 'history-%' ORDER BY id").pluck().all()).toEqual(HISTORY.slice(3));
      expect(database.prepare("SELECT run_id FROM test_run_requesters ORDER BY run_id").pluck().all()).toEqual(["history-50"]);
      expect(database.prepare("SELECT run_id FROM human_test_run_requesters ORDER BY run_id").pluck().all()).toEqual(["history-49"]);
      // Historical summaries older than the 30-day horizon are pruned (the trimmed runs' too), a recent one is kept, and the accounting follows every row.
      expect(database.prepare("SELECT run_id FROM test_run_summaries WHERE run_id LIKE 'history-%'").pluck().all()).toEqual([]);
      expect(database.prepare("SELECT run_id FROM test_run_summaries ORDER BY run_id").pluck().all()).toEqual(["finalizing-run", "queued-run", "recent-run", "running-run"]);
      expect(database.prepare(`SELECT c.project_id,c.records,c.bytes,c.evicted FROM test_summary_coverage c ORDER BY c.project_id`).all()).toEqual(
        database.prepare(`SELECT p.id AS project_id,count(s.run_id) AS records,coalesce(sum(s.bytes),0) AS bytes,CASE p.id WHEN ? THEN 4 ELSE 0 END AS evicted
          FROM projects p JOIN test_summary_coverage c ON c.project_id=p.id LEFT JOIN test_run_summaries s ON s.project_id=p.id GROUP BY p.id ORDER BY p.id`).all(ids.registrationA));
      // Every claim released, the agent lease and the provider-bound human lease included; their rows stay (the lease row byte-identical, above).
      expect(database.prepare("SELECT kind,provider_bound,principal_id IS NOT NULL AS bound,released_at IS NOT NULL AS released FROM reservations ORDER BY kind,provider_bound").all()).toEqual([
        { kind: "agent", provider_bound: 0, bound: 1, released: 1 }, { kind: "human", provider_bound: 0, bound: 0, released: 1 },
        { kind: "human", provider_bound: 0, bound: 0, released: 1 }, { kind: "human", provider_bound: 1, bound: 0, released: 1 }]);
      expect(database.prepare("SELECT count(*) FROM human_runtime_leases").pluck().get()).toBe(1);
      // The installation token and the non-default mode are kept.
      expect(JSON.parse(database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").pluck().get() as string))
        .toEqual({ mode: "open", token: INSTALLATION_TOKEN, generation: 3 });
      expect(() => validateDatabase(database, TARGET)).not.toThrow();
      // Exactly one new grant: admin on the installation, for the owner, with the run's time.
      expect(grantsOf(database)).toEqual([{ account_id: ids.owner, role: "admin", scope_kind: "installation", project_id: null, granted_at: time }]);
      expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").get()).toEqual({ state: "complete", plan_hash: inspection.planHash });
      expect(inspectSchema(database, TARGET).version).toBe(52);
      // The mapping acts' effects as before: every registration and identity parented.
      for (const table of ["projects", "remote_project_identities"]) expect(database.prepare(`SELECT count(*) FROM ${table} WHERE parent_project_id IS NULL`).pluck().get()).toBe(0);
    });
    // Kept runs and their requesters are byte-identical; only the three interrupted runs changed and the three oldest are gone.
    const runIds = (rows: Record<string, Record<string, string>>) => Object.values(rows).map(row => plain(row.id) as string).sort();
    expect(runIds(after.test_runs)).toEqual(runIds(before.test_runs).filter(id => !HISTORY.slice(0, 3).includes(id)));
    for (const [rowid, row] of Object.entries(before.test_runs)) {
      const id = plain(row.id) as string;
      if (["queued-run", "running-run", "finalizing-run"].includes(id) || HISTORY.slice(0, 3).includes(id)) continue;
      expect(after.test_runs[rowid], id).toEqual(row);
    }
    expect(Object.values(after.test_run_requesters)).toEqual(Object.values(before.test_run_requesters).filter(row => plain(row.run_id) === "history-50"));
    expect(Object.values(after.human_test_run_requesters)).toEqual(Object.values(before.human_test_run_requesters).filter(row => plain(row.run_id) === "history-49"));
    // The recent summary is byte-identical; the provider's tables are byte-identical and populated (the upgrade keeps provider authentication).
    expect(Object.values(after.test_run_summaries).filter(row => plain(row.run_id) === "recent-run")).toEqual(Object.values(before.test_run_summaries).filter(row => plain(row.run_id) === "recent-run"));
    for (const table of PROVIDER_TABLES) {
      expect(Object.keys(before[table]).length, table).toBeGreaterThan(0);
      expect(after[table], table).toEqual(before[table]);
    }
    for (const table of ["human_runtime_leases", "human_test_run_intents", "controller_settings"]) expect(after[table], table).toEqual(before[table]);
    // The review counted what happened.
    expect(planned.testRuns).toEqual({ queued: 1, running: 1, unfinishedSummaries: 1, interrupts: 3, trimmed: 3 });
    expect(planned.reservations).toEqual({ active: 3, released: 1, releases: 3 });
  }, 30_000);

  it("states the review in counts, IDs, kinds and statuses, and the operator's lines say what the upgrade does and keeps", () => {
    const { paths, ids } = authorityWorld();
    const inspection = inspect(paths);
    const authority = review(inspection);
    expect(authority.grantTables).toEqual([
      { table: "knowledge_project_grants", rows: 3, alreadyRevoked: 1, revokes: 2, revisionAdvances: false },
      { table: "knowledge_role_bindings", rows: 2, alreadyRevoked: 1, revokes: 1, revisionAdvances: true },
      { table: "runtime_delegations", rows: 2, alreadyRevoked: 1, revokes: 1, revisionAdvances: true },
      { table: "runtime_human_memberships", rows: 2, alreadyRevoked: 1, revokes: 1, revisionAdvances: true },
      { table: "remote_principal_project_grants", rows: 2, alreadyRevoked: 1, revokes: 1, revisionAdvances: false },
      { table: "remote_worker_project_grants", rows: 1, alreadyRevoked: 0, revokes: 1, revisionAdvances: false },
    ]);
    expect(authority.credentialScopes).toEqual({ rows: 1, inert: 1, credentials: { before: { active: 1, revoked: 0, missing: 0 }, after: { active: 0, revoked: 1, missing: 0 } } });
    expect(authority.credentials).toEqual([
      { kind: "agent_token", active: 2, revoked: 1, revokedWithoutTime: 0, revokes: 2 },
      { kind: "owner_session", active: 1, revoked: 0, revokedWithoutTime: 0, revokes: 1 },
      { kind: "worker_token", active: 0, revoked: 1, revokedWithoutTime: 1, revokes: 0 },
    ]);
    expect(authority.remoteRequests).toEqual({ phases: { pending: 1, assigned: 1, completed: 1, cancelled: 1 }, cancels: 2 });
    expect(authority.remoteAttempts).toEqual({ phases: { assigned: 1, preparing: 1, running: 1, succeeded: 1, failed: 1, cancel_requested: 1, cancelled: 1, uncertain: 1 }, cancels: 3 });
    expect(authority.owners).toEqual([{ id: ids.owner, status: "active" }]);
    expect(authority.admin).toEqual({ decision: "grant", accountId: ids.owner });
    const lines = inspection.acts!.join("\n");
    // Rows already revoked keep their revocation time; where revisions advance, theirs advance too.
    expect(lines).toContain("Revoke knowledge_project_grants: 3 row(s), 1 already revoked (revocation time preserved), 2 revoked by this plan.");
    expect(lines).toContain("Revoke knowledge_role_bindings: 2 row(s), 1 already revoked (revocation time preserved; their revision still advances), 1 revoked by this plan; every row's revision advances.");
    for (const statement of ["This upgrade is one-way", "Every listed token stops working", "Rights must be granted again", "Running work is interrupted",
      "does not prove that a remote process stopped", AUTHORITY_KEPT, `Grant admin on the installation to owner account ${ids.owner}.`]) expect(lines).toContain(statement);
    // No token hash, token prefix, password or provider material reaches the plan file.
    const file = readFileSync(planFile(paths), "utf8");
    read(paths, database => {
      for (const value of database.prepare("SELECT verifier_hash FROM principal_credentials UNION ALL SELECT token_prefix FROM principal_credentials").pluck().all() as string[]) expect(file).not.toContain(value);
    });
    for (const secret of ["password-hash", "token-session", "ciphertext", "owner@fixture.invalid"]) expect(file).not.toContain(secret);
  });
});

describe("authority acts: apply to the version this release supports", () => {
  it("applies the plan of an installation with active claims, releases them and counts them as planned", async () => {
    // Step 61 releases what is active between the two computations of the plan, which must still agree.
    const { paths, ids } = authorityWorld();
    const inspection = inspectSqliteUpgrade(paths, SUPPORTED_SCHEMA_VERSION);
    expect(review(inspection).reservations).toEqual({ active: 3, released: 1, releases: 3 });
    const mapping = inspection.review!.mapping as { registrations: Array<{ id: string; inventory: { reservations: number; activeReservations: number } }> };
    const inventory = (id: string) => mapping.registrations.find(entry => entry.id === id)!.inventory;
    expect(inventory(ids.registrationA)).toMatchObject({ reservations: 1, activeReservations: 1 });
    expect(inventory(ids.registrationB)).toMatchObject({ reservations: 2, activeReservations: 1 });
    await expect(applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), SUPPORTED_SCHEMA_VERSION))
      .resolves.toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    expect(read(paths, database => database.prepare("SELECT released_by,count(*) AS n FROM reservations GROUP BY released_by ORDER BY released_by").all()))
      .toEqual([{ released_by: "fixture", n: 1 }, { released_by: "system:claim-cutover", n: 3 }]);
  }, 30_000);

  it("keeps a claim that an owner with the name of step 61 released long ago apart from the claims that step releases", async () => {
    const { paths, ids } = authorityWorld();
    tamper(paths, database => expect(database.prepare("UPDATE reservations SET released_by='system:claim-cutover' WHERE released_at IS NOT NULL").run().changes).toBe(1));
    const inspection = inspectSqliteUpgrade(paths, SUPPORTED_SCHEMA_VERSION);
    expect(review(inspection).reservations).toEqual({ active: 3, released: 1, releases: 3 });
    const mapping = inspection.review!.mapping as { registrations: Array<{ id: string; inventory: { reservations: number; activeReservations: number } }> };
    expect(mapping.registrations.find(entry => entry.id === ids.registrationB)!.inventory).toMatchObject({ reservations: 2, activeReservations: 1 });
    await expect(applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), SUPPORTED_SCHEMA_VERSION))
      .resolves.toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    expect(read(paths, database => database.prepare("SELECT released_by,count(*) AS n,count(DISTINCT released_at) AS instants FROM reservations GROUP BY released_by").all()))
      .toEqual([{ released_by: "system:claim-cutover", n: 4, instants: 2 }]);
  }, 30_000);

  it("names the refusal behind an uncertain outcome, by its code and findings", async () => {
    const { paths, ids } = authorityWorld();
    const inspection = inspectSqliteUpgrade(paths, SUPPORTED_SCHEMA_VERSION);
    const exec = Database.prototype.exec;
    let released = 0;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, source: string) {
      const result = exec.call(this, source);
      // A claim that ends between the two computations of the plan, for another reason than step 61. Step 60 is late
      // enough for a fenced write (step 54 replaced the historical triggers) and early enough for step 61 not to see it.
      if (released === 0 && source.includes("CREATE TABLE registration_claim_slots") && onSource(paths, this)) {
        released = this.prepare("UPDATE reservations SET released_at=?,released_by='fixture' WHERE project_id=? AND released_at IS NULL").run(PAST, ids.registrationA).changes;
      }
      return result;
    } as typeof exec);
    expect(await failure(() => applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), SUPPORTED_SCHEMA_VERSION))).toMatchObject({
      code: "upgrade_outcome_uncertain", nextStep: "auth fence resume", committed: false, state: "fenced",
      details: { count: 2, truncated: false, findings: [{ table: "upgrade", id: "upgrade_plan_unproposed" }, { table: "plan", id: "review" }] },
    });
    expect(released).toBe(1);
  }, 30_000);

  it("changes no stored value the plan reads between its two computations, except the claims it counts as planned", () => {
    // A step that changes another of these columns needs the same care as step 61, or no installation holding such rows can upgrade.
    const { paths, ids } = authorityWorld();
    const listed = new Map<string, Set<string>>();
    for (const { table, columns, ...entry } of [...AUTHORITY_STORED_COLUMNS, ...MAPPING_STORED_COLUMNS]) {
      const { since, mapped } = entry as { since?: number; mapped?: boolean };
      if (since !== undefined || mapped) continue;
      const names = listed.get(table) ?? new Set<string>();
      for (const [column, , added] of columns as ReadonlyArray<readonly [string, string, boolean?]>) if (!added) names.add(column);
      listed.set(table, names);
    }
    const database = unmanagedFixtureDatabase(copy(paths));
    database.prepare("INSERT INTO knowledge_project_runtime_links(knowledge_project_id,runtime_project_id,linked_at,unlinked_at) VALUES(?,?,?,NULL)").run(ids.knowledge, ids.registrationA, PAST);
    database.prepare("INSERT INTO dev_environment_vaults VALUES(?,1,?)").run(ids.registrationA, "FAKE_CIPHERTEXT_".repeat(4));
    database.prepare("INSERT INTO knowledge_threads VALUES('thread',?,'T','B',1,?,?,?)").run(ids.knowledge, ids.owner, PAST, PAST);
    database.prepare("INSERT INTO knowledge_replies VALUES('reply',?,'thread','B',1,?,?,?)").run(ids.knowledge, ids.owner, PAST, PAST);
    database.prepare("INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at) VALUES('task',?,'t','d','open','later',1,?,?,?)").run(ids.knowledge, ids.owner, PAST, PAST);
    database.prepare("INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES(?,'project',?,'updated',NULL,?,'owner_session',2,?)")
      .run(ids.knowledge, ids.knowledge, ids.owner, PAST);
    const values = (table: string, column: string) => database.prepare(`SELECT "${column}" FROM "${table}"`).pluck().all().map(value => JSON.stringify(value)).sort();
    const dump = () => new Map([...listed].flatMap(([table, columns]) => {
      const present = new Set(database.prepare("SELECT name FROM pragma_table_info(?)").pluck().all(table) as string[]);
      return [...columns].filter(column => present.has(column)).map(column => [`${table}.${column}`, values(table, column)] as const);
    }));
    try {
      const before = dump();
      let after: ReturnType<typeof dump> | undefined;
      expect(() => initializeSchema(database, false, at(SUPPORTED_SCHEMA_VERSION), { target: SUPPORTED_SCHEMA_VERSION, acts: () => { after = dump(); throw new Error("rollback"); } })).toThrow("rollback");
      expect(after).toBeDefined();
      expect([...before].filter(([column, stored]) => canonicalJson(after!.get(column) ?? null) !== canonicalJson(stored)).map(([column]) => column).sort())
        // Step 63 moves a request's project; the plan reads it from the new column from then on.
        .toEqual(["remote_verification_requests.project_id", "reservations.released_at"]);
      // Empty here, so not covered; the plan counts them by their project alone.
      expect([...listed.keys()].filter(table => values(table, [...listed.get(table)!][0]).length === 0).sort())
        .toEqual(["knowledge_attachments", "knowledge_import_batches", "knowledge_memories"]);
    } finally { database.close(); }
  }, 30_000);
});

describe("authority acts: the admin rule", () => {
  it.each([
    ["no owner", "no_owner", () => authorityWorld({ owner: false }).paths],
    ["one owner that is revoked", "owner_not_active", () => { const { paths } = authorityWorld(); tamper(paths, database => database.exec("UPDATE remote_principals SET status='revoked' WHERE kind='owner'")); return paths; }],
    ["several owners", "several_owners", () => { const { paths } = authorityWorld(); tamper(paths, database => database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('owner-second','owner','active')")); return paths; }],
    ["several owners of which one is revoked", "several_owners", () => { const { paths } = authorityWorld(); tamper(paths, database => database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('owner-second','owner','revoked')")); return paths; }],
  ] as const)("grants no admin with %s, states the reason and that the first admin is created later", async (_name, reason, build) => {
    const paths = build();
    const inspection = inspect(paths);
    expect(review(inspection).admin).toEqual({ decision: "none", reason });
    expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(GRANT_ADMIN);
    expect(inspection.plan!.acts.slice(-3).map(act => act.kind)).toEqual([REVOKE_OLD_GRANTS, REVOKE_CREDENTIALS, RELEASE_RUNNING_WORK]);
    expect(inspection.acts!.join("\n")).toContain("No account will hold admin after the upgrade");
    expect(inspection.acts!.join("\n")).toContain("The first admin is created later by the local operator.");
    await apply(paths, inspection.planHash!);
    read(paths, database => expect(grantsOf(database)).toEqual([]));
  });

  it("grants admin to the single active owner only", async () => {
    const { paths, ids } = authorityWorld();
    const inspection = inspect(paths);
    expect(review(inspection).admin).toEqual({ decision: "grant", accountId: ids.owner });
    await apply(paths, inspection.planHash!);
    read(paths, database => expect(grantsOf(database)).toEqual([expect.objectContaining({ account_id: ids.owner, role: "admin", scope_kind: "installation", project_id: null })]));
  });

  it("re-checks the rule when the act executes", () => {
    const database = unmanagedFixtureDatabase();
    try {
      initializeSchema(database, true, at(TARGET), { target: TARGET });
      database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('owner-a','owner','active')");
      const grant = AUTHORITY_ACT_DOMAIN.kinds.find(kind => kind.kind === GRANT_ADMIN)!;
      const context = { source: 49, target: TARGET, planHash: "0".repeat(64), receipt: RECEIPT, at: PAST };
      const attempt = (accountId: string) => database.transaction(() => grant.execute(database, { accountId }, context))();
      expect(() => attempt("someone-else")).toThrow(/Upgrade act grant_admin/);
      database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('owner-b','owner','active')");
      expect(() => attempt("owner-a")).toThrow(/Upgrade act grant_admin/);
      database.exec("DELETE FROM remote_principals WHERE id='owner-b'; UPDATE remote_principals SET status='revoked' WHERE id='owner-a'");
      expect(() => attempt("owner-a")).toThrow(/Upgrade act grant_admin/);
      database.exec("UPDATE remote_principals SET status='active' WHERE id='owner-a'");
      attempt("owner-a");
      expect(() => attempt("owner-a")).toThrow(/Upgrade act grant_admin/);
      expect(grantsOf(database)).toEqual([{ account_id: "owner-a", role: "admin", scope_kind: "installation", project_id: null, granted_at: PAST }]);
    } finally { database.close(); }
  });
});

describe("authority acts: the operator's lines by target", () => {
  /** A fixed review: every count distinct where a line prints it, so a swapped or dropped value changes the text. */
  const fixedReview = (owners: AuthorityReview["owners"], admin: AuthorityReview["admin"]): AuthorityReview => ({
    grantTables: OLD_GRANT_TABLES.map(table => ({ table, rows: 2, alreadyRevoked: 1, revokes: 1, revisionAdvances: REVISED_GRANT_TABLES.includes(table) })),
    credentialScopes: { rows: 1, inert: 1, credentials: { before: { active: 1, revoked: 0, missing: 0 }, after: { active: 0, revoked: 1, missing: 0 } } },
    credentials: [
      { kind: "agent_token", active: 2, revoked: 1, revokedWithoutTime: 0, revokes: 2 },
      { kind: "owner_session", active: 1, revoked: 0, revokedWithoutTime: 0, revokes: 1 },
      { kind: "worker_token", active: 0, revoked: 1, revokedWithoutTime: 1, revokes: 0 },
    ],
    reservations: { active: 3, released: 1, releases: 3 },
    remoteRequests: { phases: { pending: 1, assigned: 1, completed: 1, cancelled: 1 }, cancels: 2 },
    remoteAttempts: { phases: { assigned: 1, preparing: 1, running: 1, succeeded: 1, failed: 1, cancel_requested: 1, cancelled: 1, uncertain: 1 }, cancels: 3 },
    testRuns: { queued: 1, running: 1, unfinishedSummaries: 1, interrupts: 3, trimmed: 3 },
    owners, admin,
  });
  const resetActs: UpgradeAct[] = [
    { kind: REVOKE_OLD_GRANTS, payload: RESET_PAYLOADS[REVOKE_OLD_GRANTS] },
    { kind: REVOKE_CREDENTIALS, payload: RESET_PAYLOADS[REVOKE_CREDENTIALS] },
    { kind: RELEASE_RUNNING_WORK, payload: RESET_PAYLOADS[RELEASE_RUNNING_WORK] },
  ];
  const GRANTED = fixedReview([{ id: "owner-a", status: "active" }], { decision: "grant", accountId: "owner-a" });
  const GRANTED_ACTS: UpgradeAct[] = [...resetActs, { kind: GRANT_ADMIN, payload: { accountId: "owner-a" } }];
  const NONE = fixedReview([], { decision: "none", reason: "no_owner" });
  /** The lines every target prints alike, around the credential, owner, admin and kept lines; written out, not built from the module's constants. */
  const lines = (reissue: string, owners: string, admin: string, kept: string) => [
    "This upgrade is one-way: it revokes every right and credential of the old authorization model, and nothing revoked here can be revived.",
    "Revoke knowledge_project_grants: 2 row(s), 1 already revoked (revocation time preserved), 1 revoked by this plan.",
    "Revoke knowledge_role_bindings: 2 row(s), 1 already revoked (revocation time preserved; their revision still advances), 1 revoked by this plan; every row's revision advances.",
    "Revoke runtime_delegations: 2 row(s), 1 already revoked (revocation time preserved; their revision still advances), 1 revoked by this plan; every row's revision advances.",
    "Revoke runtime_human_memberships: 2 row(s), 1 already revoked (revocation time preserved; their revision still advances), 1 revoked by this plan; every row's revision advances.",
    "Revoke remote_principal_project_grants: 2 row(s), 1 already revoked (revocation time preserved), 1 revoked by this plan.",
    "Revoke remote_worker_project_grants: 2 row(s), 1 already revoked (revocation time preserved), 1 revoked by this plan.",
    "Credential scopes: 1 row(s) stay as inert rows; they name 1 credential(s) (before: 1 active, 0 revoked; after: 0 active, 1 revoked).",
    "Revoke every one of the agent tokens: 2 active, revoked by this plan; 1 already revoked.",
    "Revoke every one of the owner-session credentials: 1 active, revoked by this plan; 0 already revoked.",
    "Revoke every one of the worker tokens: 0 active, revoked by this plan; 1 already revoked (1 without a revocation time, which this plan sets).",
    reissue,
    "Running work is interrupted: 3 active claim(s) or reservation(s) released (1 already released); 2 remote request(s) cancelled (pending 1, assigned 1); 3 remote attempt(s) set to cancel_requested (assigned 1, preparing 1, running 1).",
    "Test runs: 3 interrupted (1 queued, 1 running, 1 with an unfinished summary); history trimming then deletes 3 old run(s).",
    "Attribution and history stay. Interrupting work here does not prove that a remote process stopped.",
    owners,
    admin,
    "Rights must be granted again: no old grant, role binding, delegation, membership or worker binding is carried over or rebuilt.",
    kept,
  ];
  const HISTORICAL_REISSUE = "Every listed token stops working: agents, workers and owner sessions must be issued new credentials.";
  const HISTORICAL_KEPT = "Kept unchanged: the installation token, the authentication mode, accounts, passwords, factors and history.";
  const HISTORICAL_GRANTED = lines(HISTORICAL_REISSUE, "Owner principals: owner-a (active).", "Grant admin on the installation to owner account owner-a.", HISTORICAL_KEPT);
  const HISTORICAL_NONE = lines(HISTORICAL_REISSUE, "Owner principals: none.", "No account will hold admin after the upgrade: no principal of kind owner exists. The first admin is created later by the local operator.", HISTORICAL_KEPT);
  const CONVERTED_REISSUE = "Every listed token stops working: agents and workers must be issued new credentials. Owner sessions are never issued again: a former owner signs in as a human account through the authentication provider.";
  const CONVERTED_KEPT = "Kept unchanged: the installation token, the authentication mode, passwords, factors and history. "
    + "Accounts keep their IDs and statuses; the only change to an account is the conversion of owner principals to human accounts stated in the account lines.";
  const NO_GRANT = "No operation of this release grants admin: an installation without an admin keeps none until a later release adds admin grants.";
  const FIRST_ADMIN = "In better-auth mode the local operator can list, create and disable accounts and appoints the first admin: "
    + "read the human account with worktree-control account get HUMAN_ID, then run worktree-control admin-role grant HUMAN_ID --expected-revision REV "
    + "with that response's account.adminRevision as REV.";

  it.each([52, 53, 54, 55, 56])("prints exactly the historical lines at target %s", target => {
    expect(describeAuthority(GRANTED_ACTS, GRANTED, target)).toEqual(HISTORICAL_GRANTED);
    expect(describeAuthority(resetActs, NONE, target)).toEqual(HISTORICAL_NONE);
  });

  it("prints the historical lines without a target", () => {
    expect(describeAuthority(GRANTED_ACTS, GRANTED)).toEqual(HISTORICAL_GRANTED);
    expect(describeAuthority(resetActs, NONE)).toEqual(HISTORICAL_NONE);
  });

  const OTHER_NONE: ReadonlyArray<readonly [AuthorityReview["owners"], string]> = [
    [[{ id: "owner-a", status: "revoked" }], "the only owner principal is not active"],
    [[{ id: "owner-a", status: "active" }, { id: "owner-b", status: "revoked" }], "more than one principal of kind owner exists"],
  ];
  const noneOf = (owners: AuthorityReview["owners"]) => fixedReview(owners, { decision: "none", reason: owners.length === 1 ? "owner_not_active" : "several_owners" });
  const GRANTED_CONVERTED = lines(CONVERTED_REISSUE, "Owner principals: owner-a (active).",
    "Grant admin on the installation to account owner-a, the single active owner principal, which this upgrade converts to a human account.", CONVERTED_KEPT);

  it("at target 57 names the admin as the converted human account, promises no first admin and no longer keeps accounts unchanged", () => {
    expect(describeAuthority(GRANTED_ACTS, GRANTED, 57)).toEqual(GRANTED_CONVERTED);
    expect(describeAuthority(resetActs, NONE, 57)).toEqual(lines(CONVERTED_REISSUE, "Owner principals: none.",
      `No account will hold admin after the upgrade: no principal of kind owner exists. ${NO_GRANT}`, CONVERTED_KEPT));
    for (const [owners, reason] of OTHER_NONE) {
      const text = describeAuthority(resetActs, noneOf(owners), 57);
      expect(text).toContain(`No account will hold admin after the upgrade: ${reason}. ${NO_GRANT}`);
      expect(text.join("\n")).not.toMatch(/first admin|local operator|Grant admin|admin-role|adminRevision/);
    }
  });

  it("from target 58 tells how the local operator appoints the first admin by an explicit grant, and grants nothing itself", () => {
    expect(describeAuthority(GRANTED_ACTS, GRANTED, 58)).toEqual(GRANTED_CONVERTED);
    expect(describeAuthority(resetActs, NONE, 58)).toEqual(lines(CONVERTED_REISSUE, "Owner principals: none.",
      `No account will hold admin after the upgrade: no principal of kind owner exists. ${FIRST_ADMIN}`, CONVERTED_KEPT));
    for (const [owners, reason] of OTHER_NONE) {
      const text = describeAuthority(resetActs, noneOf(owners), 58);
      expect(text).toEqual(lines(CONVERTED_REISSUE, `Owner principals: ${owners.map(owner => `${owner.id} (${owner.status})`).join(", ")}.`,
        `No account will hold admin after the upgrade: ${reason}. ${FIRST_ADMIN}`, CONVERTED_KEPT));
      // No grant is written or promised: the only admin line is the refusal, and the operator's grant is explicit.
      expect(text.join("\n")).not.toMatch(/Grant admin|later release|automatic|derived from/);
    }
    // A granting plan names no operator step: the plan's own grant is the admin.
    expect(describeAuthority(GRANTED_ACTS, GRANTED, 58).join("\n")).not.toMatch(/admin-role|adminRevision|first admin/);
  });

  it("from target 63 leaves the authentication mode and the installation token to the authentication lines, and changes no other line", () => {
    const stated = "Kept unchanged: passwords, factors and history. The authentication lines state the authentication mode and the installation token. "
      + "Accounts keep their IDs and statuses; the only change to an account is the conversion of owner principals to human accounts stated in the account lines.";
    expect(AUTHORITY_KEPT_AUTHENTICATION_STATED).toBe(stated);
    expect(AUTHORITY_AUTHENTICATION_TARGET).toBe(AUTHENTICATION_CONVERSION_TARGET);
    expect(describeAuthority(GRANTED_ACTS, GRANTED, 62)).toEqual(GRANTED_CONVERTED);
    expect(describeAuthority(GRANTED_ACTS, GRANTED, 63)).toEqual(GRANTED_CONVERTED.map(line => line === CONVERTED_KEPT ? stated : line));
    expect(describeAuthority(resetActs, NONE, 63)).toEqual(describeAuthority(resetActs, NONE, 62).map(line => line === CONVERTED_KEPT ? stated : line));
  });

  it("keeps the exported constants equal to the written-out lines and the role-grants target at step 58 in both domains", () => {
    expect([REISSUE_CREDENTIALS, AUTHORITY_KEPT, REISSUE_CREDENTIALS_RETIRED_OWNER, AUTHORITY_KEPT_CONVERTED_OWNERS, AUTHORITY_NO_ADMIN_GRANT, AUTHORITY_FIRST_ADMIN_BY_OPERATOR])
      .toEqual([HISTORICAL_REISSUE, HISTORICAL_KEPT, CONVERTED_REISSUE, CONVERTED_KEPT, NO_GRANT, FIRST_ADMIN]);
    // The two domains state the same operator step, from the same target, which is the role administration's step.
    expect(ACCOUNT_FIRST_ADMIN_BY_OPERATOR).toBe(FIRST_ADMIN);
    expect([AUTHORITY_ROLE_GRANTS_TARGET, ACCOUNT_ROLE_GRANTS_TARGET]).toEqual([ROLE_REVISION_VERSION, ROLE_REVISION_VERSION]);
    expect(ROLE_REVISION_VERSION).toBe(58);
  });

  type Owner = { id: string; status: "active" | "revoked" };
  /** A fenced released 49 with the given owners, a human beside them and the installation principal; synthetic only. */
  const ownersAt49 = (owners: readonly Owner[]) => {
    const paths = resolveAppPaths(join(temporary(), "data"));
    createFencedAt49(paths.databasePath);
    tamper(paths, database => database.exec(`INSERT OR IGNORE INTO remote_principals(id,kind,status) VALUES('installation','installation','active');
      INSERT INTO remote_principals(id,kind,status) VALUES ${[...owners.map(owner => `('${owner.id}','owner','${owner.status}')`), "('human-1','human','active')"].join(",")};`));
    return paths;
  };
  const kindsOf = (paths: AppPaths) => read(paths, database => database.prepare("SELECT id,kind,status FROM remote_principals WHERE id IN ('owner-1','owner-2','human-1') ORDER BY id").all());

  it("in the composed review at 57 names the sole active owner's grant as the converted human account and agrees with the account lines and the outcome", async () => {
    const paths = ownersAt49([{ id: "owner-1", status: "active" }]);
    const inspection = inspectSqliteUpgrade(paths, 57);
    expect(inspection).toMatchObject({ state: "upgrade_needed", target: 57 });
    expect(review(inspection).admin).toEqual({ decision: "grant", accountId: "owner-1" });
    const acts = inspection.acts!;
    expect(acts).toContain("Grant admin on the installation to account owner-1, the single active owner principal, which this upgrade converts to a human account.");
    expect(acts).toContain(CONVERTED_KEPT);
    expect(acts).toContain(CONVERTED_REISSUE);
    expect(acts).not.toContain(HISTORICAL_KEPT);
    expect(acts).not.toContain("Grant admin on the installation to owner account owner-1.");
    expect(acts.join("\n")).not.toMatch(/first admin|No account will hold admin/);
    // The account domain states the same conversion and the same single grant.
    expect(acts.some(line => line.startsWith("Convert every owner principal to an ordinary human account") && line.endsWith(": owner-1 (active)."))).toBe(true);
    expect(acts).toContain("The single active former owner owner-1 holds the installation admin grant this plan writes.");
    await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), 57);
    read(paths, database => expect(grantsOf(database)).toEqual([expect.objectContaining({ account_id: "owner-1", role: "admin", scope_kind: "installation", project_id: null })]));
    expect(kindsOf(paths)).toEqual([{ id: "human-1", kind: "human", status: "active" }, { id: "owner-1", kind: "human", status: "active" }]);
  }, 30_000);

  it.each([
    ["no owner", 57, [], "no principal of kind owner exists"],
    ["one revoked owner", 57, [{ id: "owner-1", status: "revoked" }], "the only owner principal is not active"],
    ["several owners, one active", 57, [{ id: "owner-2", status: "active" }, { id: "owner-1", status: "revoked" }], "more than one principal of kind owner exists"],
    ["several owners, one active", 58, [{ id: "owner-2", status: "active" }, { id: "owner-1", status: "revoked" }], "more than one principal of kind owner exists"],
  ] as const)("in the composed review with %s at %s grants nothing and names only the operator's explicit grant from 58", async (_name, target, owners, reason) => {
    const paths = ownersAt49(owners);
    const inspection = inspectSqliteUpgrade(paths, target);
    expect(inspection).toMatchObject({ state: "upgrade_needed", target });
    expect(review(inspection).admin.decision).toBe("none");
    expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(GRANT_ADMIN);
    const acts = inspection.acts!;
    expect(acts).toContain(`No account will hold admin after the upgrade: ${reason}. ${target >= 58 ? FIRST_ADMIN : NO_GRANT}`);
    expect(acts).toContain(CONVERTED_KEPT);
    expect(acts).not.toContain(HISTORICAL_KEPT);
    expect(acts.join("\n")).not.toMatch(/first admin is created|creates the first admin|Grant admin on the installation/);
    expect(acts.join("\n")).not.toMatch(target >= 58 ? /later release adds admin grants/ : /admin-role|adminRevision/);
    await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), target);
    read(paths, database => expect(grantsOf(database)).toEqual([]));
    const converted = [...(owners as readonly Owner[])].sort((a, b) => a.id < b.id ? -1 : 1).map(owner => ({ id: owner.id, kind: "human", status: owner.status }));
    expect(kindsOf(paths)).toEqual([{ id: "human-1", kind: "human", status: "active" }, ...converted]);
  }, 30_000);
});

describe("authority acts: the same reset as the quarantine", () => {
  /** Tables both write, compared exactly; and the tables only the quarantine changes. */
  const SHARED = [...OLD_GRANT_TABLES, "runtime_credential_scopes", "principal_credentials", "reservations", "remote_verification_requests", "remote_verification_attempts",
    "test_runs", "test_run_summaries", "test_summary_coverage", "test_run_requesters", "human_test_run_requesters"];
  const QUARANTINE_ONLY = ["authentication_account_policies", "authentication_ba_account", "authentication_ba_passkey", "authentication_ba_session", "authentication_ba_two_factor", "authentication_ba_user",
    "authentication_ba_verification", "authentication_factor_contexts", "authentication_factor_receipts", "authentication_passkey_staged", "authentication_passkey_trust",
    "authentication_session_evidence", "authentication_session_issuance", "controller_audit_events", "controller_settings", "project_mapping_clock", "projects", "remote_project_identities",
    "sqlite_sequence", "upgrade_marker"];

  it("produces identical rows in every shared table on twin databases, and differs exactly where only the quarantine acts", () => {
    const { paths } = authorityWorld();
    const original = read(paths, exact);
    const upgraded = unmanagedFixtureDatabase(copy(paths)), quarantined = unmanagedFixtureDatabase(copy(paths));
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date());
    try {
      const context = { source: 49, target: TARGET, planHash: "0".repeat(64), receipt: RECEIPT, at: new Date().toISOString() };
      initializeSchema(upgraded, false, at(TARGET), { target: TARGET, acts: current => {
        for (const kind of AUTHORITY_ACT_DOMAIN.kinds.filter(entry => entry.kind !== GRANT_ADMIN)) kind.execute(current, RESET_PAYLOADS[kind.kind as keyof typeof RESET_PAYLOADS], context);
      } });
      initializeSchema(quarantined, false, at(TARGET), { target: TARGET, acts: current => quarantineAuthority(current, RECEIPT, "token", TARGET) });
      const left = exact(upgraded), right = exact(quarantined);
      for (const table of SHARED) expect(left[table], table).toEqual(right[table]);
      // The checkpoint's epoch is random on every covered write.
      const differing = Object.keys(left).filter(table => table !== "security_checkpoint" && canonicalJson(left[table]) !== canonicalJson(right[table])).sort();
      expect(differing).toEqual(QUARANTINE_ONLY);
      // What only the quarantine does, explicitly; the upgrade's acts leave each as it was.
      const both = (sql: string) => [upgraded.prepare(sql).all(), quarantined.prepare(sql).all()];
      expect(both("SELECT password,accessToken FROM authentication_ba_account")).toEqual([[{ password: "password-hash", accessToken: "access" }], [{ password: null, accessToken: null }]]);
      for (const table of ["authentication_ba_session", "authentication_ba_two_factor", "authentication_ba_verification", "authentication_passkey_trust", "authentication_passkey_staged",
        "authentication_session_evidence", "authentication_session_issuance"]) expect(both(`SELECT count(*) AS n FROM ${table}`), table).toEqual([[{ n: 1 }], [{ n: 0 }]]);
      expect(both("SELECT count(*) AS n FROM authentication_ba_passkey")).toEqual([[{ n: 2 }], [{ n: 0 }]]);
      expect(both("SELECT used FROM authentication_factor_contexts")).toEqual([[{ used: 0 }], [{ used: 1 }]]);
      expect(both("SELECT attempt_id,state FROM authentication_factor_receipts ORDER BY attempt_id")).toEqual([
        [{ attempt_id: "receipt-charged", state: "charged" }, { attempt_id: "receipt-succeeded", state: "succeeded" }],
        [{ attempt_id: "receipt-charged", state: "failed" }, { attempt_id: "receipt-succeeded", state: "succeeded" }]]);
      // Both release every claim and keep the human lease row; the upgrade keeps the token and the mode, the quarantine clears the token.
      expect(both("SELECT count(*) AS n FROM reservations WHERE released_at IS NULL")).toEqual([[{ n: 0 }], [{ n: 0 }]]);
      expect(both("SELECT count(*) AS n FROM human_runtime_leases")).toEqual([[{ n: 1 }], [{ n: 1 }]]);
      expect(both("SELECT twoFactorEnabled FROM authentication_ba_user")).toEqual([[{ twoFactorEnabled: 1 }], [{ twoFactorEnabled: 0 }]]);
      expect(both("SELECT generation,totp_selected FROM authentication_account_policies")).toEqual([[{ generation: 1, totp_selected: 1 }], [{ generation: 2, totp_selected: 0 }]]);
      const settings = both("SELECT value_json FROM controller_settings WHERE key='authentication'").map(rows => JSON.parse((rows[0] as { value_json: string }).value_json));
      expect(settings[1]).toMatchObject({ mode: "token", token: null, generation: settings[0].generation + 1 });
      expect(settings[0]).toMatchObject({ mode: "open", token: { id: INSTALLATION_TOKEN.id }, generation: 3 });
      expect(both("SELECT count(*) AS n FROM controller_audit_events WHERE event_type='authentication.security_quarantined'")).toEqual([[{ n: 0 }], [{ n: 1 }]]);
      expect(both("SELECT count(*) AS n FROM projects WHERE mapping_version<>0")).toEqual([[{ n: 0 }], [{ n: 3 }]]);
      // The upgrade's acts left the provider tables, settings and mapping exactly as the source had them.
      for (const table of QUARANTINE_ONLY.filter(name => name in original && !["controller_audit_events", "sqlite_sequence", "projects", "remote_project_identities"].includes(name))) {
        expect(left[table], table).toEqual(original[table]);
      }
    } finally { upgraded.close(); quarantined.close(); }
  });
});

describe("authority acts: the quarantine after the extraction", () => {
  /**
   * `quarantineAuthority` as it was before the reset statements were extracted
   * (integration branch at 27e79d1e), copied as a literal: the refactored
   * quarantine must have exactly its effects.
   */
  function quarantineBefore(database: Database.Database, receipt: string, mode: "token" | "open" | "better-auth", target?: number): void {
    const version = schemaTarget(target);
    const now = new Date().toISOString();
    const old=JSON.parse((database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get() as {value_json:string}).value_json);
    if(!Number.isSafeInteger(old.generation) || old.generation>=Number.MAX_SAFE_INTEGER
      || database.prepare("SELECT 1 FROM authentication_account_policies WHERE generation>=9007199254740991 OR policy_revision>=9007199254740991 LIMIT 1").get()) throw new SecurityFenceError("security_fence_recovery_required");
    const mapping = version >= 51 ? planMappingQuarantine(database) : undefined;
    if (mapping === null) throw new SecurityFenceError("security_fence_recovery_required");
    database.exec(`
    UPDATE principal_credentials SET status='revoked', revoked_at=coalesce(revoked_at,'${now}');
    UPDATE knowledge_project_grants SET revoked_at=coalesce(revoked_at,'${now}');
    UPDATE knowledge_role_bindings SET revoked_at=coalesce(revoked_at,'${now}'),revision=revision+1,updated_at='${now}';
    UPDATE runtime_delegations SET revoked_at=coalesce(revoked_at,'${now}'),revision=revision+1,updated_at='${now}';
    UPDATE runtime_human_memberships SET revoked_at=coalesce(revoked_at,'${now}'),revision=revision+1,updated_at='${now}';
    UPDATE remote_principal_project_grants SET revoked_at=coalesce(revoked_at,'${now}');
    UPDATE remote_worker_project_grants SET revoked_at=coalesce(revoked_at,'${now}');
    UPDATE authentication_ba_account SET password=NULL,accessToken=NULL,refreshToken=NULL,idToken=NULL;
    DELETE FROM authentication_session_issuance;
    DELETE FROM authentication_session_evidence;
    DELETE FROM authentication_ba_session;
    DELETE FROM authentication_ba_verification;
    DELETE FROM authentication_passkey_staged;
    DELETE FROM authentication_passkey_trust;
    DELETE FROM authentication_ba_passkey;
    DELETE FROM authentication_ba_two_factor;
    UPDATE authentication_ba_user SET twoFactorEnabled=0;
    UPDATE authentication_account_policies SET generation=generation+1,policy_revision=policy_revision+1,totp_selected=0,passkey_selected=0,updated_at='${now}';
    UPDATE authentication_factor_contexts SET used=1;
    UPDATE authentication_factor_receipts SET state='failed' WHERE state='charged';
    UPDATE reservations SET released_at=coalesce(released_at,'${now}');
    UPDATE remote_verification_requests SET phase='cancelled',updated_at='${now}' WHERE phase IN ('pending','assigned');
    UPDATE remote_verification_attempts SET phase='cancel_requested',version=version+1,last_reported_at='${now}' WHERE phase IN ('assigned','preparing','running');
  `);
    if (version >= 50) database.prepare("UPDATE upgrade_marker SET state='pending',changed_at=?,plan_hash=NULL WHERE singleton=1").run(now);
    if (mapping) applyMappingQuarantine(database, mapping);
    database.prepare("UPDATE controller_settings SET value_json=?,updated_at=? WHERE key='authentication'")
      .run(JSON.stringify({mode,generation:old.generation+1,token:null}),now);
    new TestRunQueries(database).markInterruptedTestRuns();
    database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('authentication.security_quarantined','local-cli',?,?)")
      .run(JSON.stringify({receipt,mode}),now);
  }

  it.each([[RELEASED_SCHEMA_VERSION], [50], [51]] as const)("has exactly the pre-extraction effects at target %s, compared by storage class and bytes", target => {
    const { paths } = authorityWorld();
    const left = unmanagedFixtureDatabase(copy(paths)), right = unmanagedFixtureDatabase(copy(paths));
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date());
    try {
      const version = target ?? 49;
      initializeSchema(left, false, at(version), { target, acts: current => quarantineBefore(current, RECEIPT, "token", target) });
      initializeSchema(right, false, at(version), { target, acts: current => quarantineAuthority(current, RECEIPT, "token", target) });
      const a = exact(left), b = exact(right);
      delete a.security_checkpoint; delete b.security_checkpoint;
      // The step-50 marker's initial row takes SQLite's clock, which the fake timer does not move; the quarantine rewrites it with its own time.
      expect(Object.keys(a)).toEqual(Object.keys(b));
      for (const table of Object.keys(a)) expect(a[table], table).toEqual(b[table]);
      expect(left.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(right.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all());
    } finally { left.close(); right.close(); }
  });

  it("runs the reset statements in the quarantine's order, around its own", () => {
    const { paths } = authorityWorld();
    const database = unmanagedFixtureDatabase(copy(paths)), statements: string[] = [];
    try {
      const exec = database.exec.bind(database);
      let recording = false;
      Object.assign(database, { exec: (source: string) => { if (recording) statements.push(source); return exec(source); } });
      initializeSchema(database, false, undefined, { target: RELEASED_SCHEMA_VERSION, acts: current => { recording = true; try { quarantineAuthority(current, RECEIPT, "token", RELEASED_SCHEMA_VERSION); } finally { recording = false; } } });
      const order = statements.join("\n").split("\n").map(line => line.trim()).filter(line => /^(UPDATE|DELETE)/.test(line)).map(line => line.split(" ")[0] + " " + line.split(" ")[line.startsWith("DELETE") ? 2 : 1].replace(/;$/, ""));
      expect(order).toEqual([
        "UPDATE principal_credentials", ...OLD_GRANT_TABLES.map(table => `UPDATE ${table}`),
        "UPDATE authentication_ba_account", "DELETE authentication_session_issuance", "DELETE authentication_session_evidence", "DELETE authentication_ba_session",
        "DELETE authentication_ba_verification", "DELETE authentication_passkey_staged", "DELETE authentication_passkey_trust", "DELETE authentication_ba_passkey",
        "DELETE authentication_ba_two_factor", "UPDATE authentication_ba_user", "UPDATE authentication_account_policies", "UPDATE authentication_factor_contexts",
        "UPDATE authentication_factor_receipts", "UPDATE reservations", "UPDATE remote_verification_requests", "UPDATE remote_verification_attempts",
      ]);
    } finally { database.close(); }
  });

  /**
   * One recorded call: `exec` (each statement of the batch, whitespace
   * collapsed) or a prepared statement's method, with its bindings. Both
   * quarantines run the same production recovery (`markInterruptedTestRuns`,
   * the base's code), so its reads and writes appear in both traces alike.
   * Not captured: the work of triggers (the fence's) and of foreign keys, the
   * statements better-sqlite3 issues for its own transactions and savepoints,
   * and anything inside SQL functions; `exec` batches are split on `;`, which
   * holds for the quarantine's batches (no `;` inside a literal), not for SQL
   * in general. The state comparison above covers what the trace does not.
   */
  type Trace = Array<[call: string, sql: string, parameters: unknown[]]>;
  const squash = (sql: string) => sql.replace(/\s+/g, " ").trim();
  /** Records every `exec` and every prepared statement's `run`, `get`, `all` and `iterate` on this connection while `recording()` holds. */
  function record(database: Database.Database, trace: Trace, recording: () => boolean): void {
    const exec = database.exec.bind(database), prepare = database.prepare.bind(database);
    Object.assign(database, {
      exec: (source: string) => {
        if (recording()) for (const statement of source.split(";").map(squash).filter(Boolean)) trace.push(["exec", statement, []]);
        return exec(source);
      },
      prepare: (source: string) => {
        const statement = prepare(source);
        for (const method of ["run", "get", "all", "iterate"] as const) {
          const original = (statement[method] as (...parameters: unknown[]) => unknown).bind(statement);
          Object.assign(statement, { [method]: (...parameters: unknown[]) => { if (recording()) trace.push([method, squash(source), parameters]); return original(...parameters); } });
        }
        return statement;
      },
    });
  }
  /** Every table the quarantine writes, with the rows its statement changes: the fixture holds at least one of each, so no statement is a no-op. */
  const WRITTEN: ReadonlyArray<[string, string]> = [
    ["principal_credentials", "1"], ...OLD_GRANT_TABLES.map(table => [table, "1"] as [string, string]),
    ["authentication_ba_account", "password IS NOT NULL"], ["authentication_session_issuance", "1"], ["authentication_session_evidence", "1"], ["authentication_ba_session", "1"],
    ["authentication_ba_verification", "1"], ["authentication_passkey_staged", "1"], ["authentication_passkey_trust", "1"], ["authentication_ba_passkey", "1"],
    ["authentication_ba_two_factor", "1"], ["authentication_ba_user", "twoFactorEnabled=1"], ["authentication_account_policies", "1"], ["authentication_factor_contexts", "used=0"],
    ["authentication_factor_receipts", "state='charged'"], ["reservations", "released_at IS NULL"], ["remote_verification_requests", "phase IN ('pending','assigned')"],
    ["remote_verification_attempts", "phase IN ('assigned','preparing','running')"], ["controller_settings", "key='authentication'"],
    ["test_runs", "phase IN ('queued','running')"], ["test_run_summaries", "terminal=0"], ["test_summary_coverage", "1"], ["test_run_requesters", "1"], ["human_test_run_requesters", "1"],
    ["projects", "1"], ["remote_project_identities", "1"],
  ];

  it.each([[RELEASED_SCHEMA_VERSION], [50], [51]] as const)("issues exactly the pre-extraction statements, in order and with their bindings, at target %s", target => {
    const { paths } = authorityWorld();
    read(paths, database => {
      for (const [table, where] of WRITTEN) expect(database.prepare(`SELECT count(*) FROM ${table} WHERE ${where}`).pluck().get(), `${table} WHERE ${where}`).toBeGreaterThan(0);
    });
    // A fixed clock; the quarantine takes no random value (the fence triggers' epoch is SQL's own, compared by state above).
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-15T10:00:00.000Z"));
    const version = target ?? 49;
    const traces: [Trace, Trace] = [[], []];
    for (const [index, quarantine] of [quarantineBefore, quarantineAuthority].entries()) {
      const database = unmanagedFixtureDatabase(copy(paths));
      let recording = false;
      try {
        record(database, traces[index], () => recording);
        initializeSchema(database, false, at(version), { target, acts: current => { recording = true; try { quarantine(current, RECEIPT, "token", target); } finally { recording = false; } } });
      } finally { database.close(); }
    }
    expect(traces[1]).toEqual(traces[0]);
    // The trace holds the statements and predicates a reordering or a changed value would alter.
    const sql = traces[0].map(([, statement]) => statement);
    expect(sql).toContain("UPDATE authentication_factor_contexts SET used=1");
    const settings = sql.findIndex(statement => statement.startsWith("UPDATE controller_settings SET value_json=?"));
    const recovery = sql.findIndex(statement => statement.startsWith("SELECT * FROM test_runs WHERE phase IN ('queued', 'running')"));
    expect(settings).toBeGreaterThan(0);
    expect(recovery).toBeGreaterThan(settings);
    expect(traces[0].some(([call, statement, parameters]) => call === "run" && statement.startsWith("INSERT INTO test_runs") && parameters.length === 29)).toBe(true);
  });

  it.each(["+010000-01-01T00:00:00.000Z", "-000001-06-01T00:00:00.000Z"])("does what the pre-extraction quarantine does at target 49 with the clock at the extended year %s", instant => {
    const { paths } = authorityWorld();
    const left = unmanagedFixtureDatabase(copy(paths)), right = unmanagedFixtureDatabase(copy(paths));
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(instant));
    try {
      expect(new Date().toISOString()).toBe(instant);
      initializeSchema(left, false, at(49), { target: RELEASED_SCHEMA_VERSION, acts: current => quarantineBefore(current, RECEIPT, "token", RELEASED_SCHEMA_VERSION) });
      initializeSchema(right, false, at(49), { target: RELEASED_SCHEMA_VERSION, acts: current => quarantineAuthority(current, RECEIPT, "token", RELEASED_SCHEMA_VERSION) });
      const a = exact(left), b = exact(right);
      delete a.security_checkpoint; delete b.security_checkpoint;
      expect(Object.keys(b)).toEqual(Object.keys(a));
      for (const table of Object.keys(a)) expect(b[table], table).toEqual(a[table]);
      expect(right.prepare("SELECT revoked_at FROM principal_credentials WHERE revoked_at=?").pluck().all(instant).length).toBeGreaterThan(0);
    } finally { left.close(); right.close(); }
  });

  it("writes into the SQL exactly the spellings toISOString produces, and nothing else", () => {
    const boundaries = [-8.64e15, 8.64e15, 0, ...["-000001-01-01T00:00:00.000Z", "-000001-12-31T23:59:59.999Z", "0000-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z", "+010000-01-01T00:00:00.000Z"].map(Date.parse)];
    let seed = 7;
    const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    for (const time of [...boundaries, ...Array.from({ length: 2000 }, () => Math.round((random() * 2 - 1) * 8.64e15))]) {
      const spelling = new Date(time).toISOString();
      expect(resetInstant(spelling), spelling).toBe(spelling);
      expect(INSTANT_CHARACTERS.test(spelling), spelling).toBe(true);
    }
    for (const refused of ["2025-01-01T00:00:00Z", "+002025-01-01T00:00:00.000Z", "-000000-01-01T00:00:00.000Z", "2025-02-30T00:00:00.000Z", "2025-01-01T00:00:00.000+00:00",
      "2025-01-01 00:00:00.000Z", "2025-01-01T00:00:00.000Z'", "x", ""]) expect(() => resetInstant(refused), refused).toThrow("canonical instant");
  });
});

/**
 * Stored values on which the test-run recovery of `release_running_work` cannot
 * be carried out at some clock (it throws, or the database refuses one of its
 * writes), or which its predictor cannot represent exactly, each with the row
 * a stop names (an ID that is not printable text is named by its rowid).
 */
const BY_ROWID = expect.stringMatching(/^rowid \d+$/);
const UNRECOVERABLE: ReadonlyArray<[string, (ids: Ids) => string, string, (ids: Ids) => unknown]> = [
  ["a queued run's source of JSON null", () => "UPDATE test_runs SET source_json='null' WHERE id='queued-run'", "test_runs", () => "queued-run"],
  ["a queued run's source of an empty object", () => "UPDATE test_runs SET source_json='{}' WHERE id='queued-run'", "test_runs", () => "queued-run"],
  ["a queued run's source of a number", () => "UPDATE test_runs SET source_json='5' WHERE id='queued-run'", "test_runs", () => "queued-run"],
  ["a running run's telemetry of JSON null", () => "UPDATE test_runs SET telemetry_json='null' WHERE id='running-run'", "test_runs", () => "running-run"],
  ["telemetry whose summary exceeds the record budget", () => `UPDATE test_runs SET telemetry_json='{"padding":"${"x".repeat(9000)}"}' WHERE id='running-run'`, "test_runs", () => "running-run"],
  ["a receipt payload the history trimming reads that is not JSON", () => "INSERT INTO remote_worker_receipts(attempt_id,payload_json) VALUES('attempt-succeeded','{not json')", "remote_worker_receipts", () => "attempt-succeeded"],
  ["a stored summary row of another registration", ids => `INSERT INTO test_run_summaries(run_id,project_id,queued_at,terminal,bytes,summary_json) VALUES('queued-run','${ids.registrationB}','${PAST}',0,2,'{}')`,
    "test_runs", () => "queued-run"],
  ["summary accounting an eviction would take below zero", ids => `UPDATE test_summary_coverage SET records=0 WHERE project_id='${ids.registrationA}'`, "test_summary_coverage", ids => ids.registrationA],
  ["a run ID that is text but not UTF-8", () => "UPDATE test_runs SET id=CAST(x'80' AS TEXT) WHERE id='history-10'", "test_runs", () => BY_ROWID],
  ["a summary's run ID that is text but not UTF-8", () => "UPDATE test_run_summaries SET run_id=CAST(x'80' AS TEXT) WHERE run_id='recent-run'", "test_run_summaries", () => BY_ROWID],
  ["a summary's run ID that is a BLOB", () => "UPDATE test_run_summaries SET run_id=CAST(run_id AS BLOB) WHERE run_id='recent-run'", "test_run_summaries", () => "<blob>"],
  ["an accounting counter above 2^53", ids => `UPDATE test_summary_coverage SET records=9007199254740993 WHERE project_id='${ids.registrationA}'`, "test_summary_coverage", ids => ids.registrationA],
  ["a real-valued accounting counter", ids => `UPDATE test_summary_coverage SET records=4.5 WHERE project_id='${ids.registrationA}'`, "test_summary_coverage", ids => ids.registrationA],
  ["a principal ID that is text but not UTF-8", () => "INSERT INTO remote_principals(id,kind,status) VALUES(CAST(x'6180' AS TEXT),'agent','active')", "remote_principals", () => BY_ROWID],
];

describe("authority acts: whole-plan validation", () => {
  const writePlan = (paths: AppPaths, payload: unknown) => {
    const hash = sha(canonicalJson(payload));
    writeFileSync(planFile(paths), JSON.stringify({ payload, sha256: hash }), { mode: 0o600 });
    return hash;
  };
  const indexOf = (plan: UpgradePlan, kind: string) => plan.acts.findIndex(act => act.kind === kind);
  type Mutation = (plan: UpgradePlan, ids: Ids) => UpgradePlan;
  const MUTATIONS: Array<[string, Mutation, (paths: AppPaths) => void]> = [
    ["a plan without the grant revocation", plan => { plan.acts.splice(indexOf(plan, REVOKE_OLD_GRANTS), 1); return plan; }, () => undefined],
    ["a plan without the credential revocation", plan => { plan.acts.splice(indexOf(plan, REVOKE_CREDENTIALS), 1); return plan; }, () => undefined],
    ["a plan without the release of running work", plan => { plan.acts.splice(indexOf(plan, RELEASE_RUNNING_WORK), 1); return plan; }, () => undefined],
    ["an admin grant for another account (a human)", (plan, ids) => { plan.acts[indexOf(plan, GRANT_ADMIN)] = { kind: GRANT_ADMIN, payload: { accountId: ids.human } }; return plan; }, () => undefined],
    ["an admin grant for a non-owner (an agent), review forged to match", (plan, ids) => {
      plan.acts[indexOf(plan, GRANT_ADMIN)] = { kind: GRANT_ADMIN, payload: { accountId: ids.agent } };
      (plan.review.authority as AuthorityReview).admin = { decision: "grant", accountId: ids.agent };
      return plan;
    }, () => undefined],
    ["an admin grant when there are several owners", (plan, ids) => {
      plan.acts.push({ kind: GRANT_ADMIN, payload: { accountId: ids.owner } });
      (plan.review.authority as AuthorityReview).admin = { decision: "grant", accountId: ids.owner };
      return plan;
    }, paths => tamper(paths, database => database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('owner-second','owner','active')"))],
    ["authority acts out of their order", plan => { const a = indexOf(plan, REVOKE_OLD_GRANTS), b = indexOf(plan, REVOKE_CREDENTIALS); [plan.acts[a], plan.acts[b]] = [plan.acts[b], plan.acts[a]]; return plan; }, () => undefined],
    ["the admin grant before the reset acts", plan => { const grant = plan.acts.splice(indexOf(plan, GRANT_ADMIN), 1)[0]; plan.acts.splice(indexOf(plan, REVOKE_OLD_GRANTS), 0, grant); return plan; }, () => undefined],
    ["a review whose revocation counts do not match the database", plan => { (plan.review.authority as AuthorityReview).grantTables[0].revokes += 1; return plan; }, () => undefined],
    ["a review whose trimming count does not match the database", plan => { (plan.review.authority as AuthorityReview).testRuns.trimmed = 0; return plan; }, () => undefined],
    ["a plan with a duplicated authority act", plan => { const index = indexOf(plan, REVOKE_CREDENTIALS); plan.acts.splice(index + 1, 0, structuredClone(plan.acts[index])); return plan; }, () => undefined],
    ["a plan that omits the admin act when one is due", plan => { plan.acts.splice(indexOf(plan, GRANT_ADMIN), 1); return plan; }, () => undefined],
  ];

  it.each(MUTATIONS)("refuses %s before the backup with nothing changed, and again inside the transaction", async (_name, mutate, prepare) => {
    const { paths, ids } = authorityWorld();
    prepare(paths);
    const genuine = inspect(paths).plan!;
    const payload = mutate(JSON.parse(JSON.stringify(genuine)) as UpgradePlan, ids);
    const hash = writePlan(paths, payload);
    const before = files(paths), calls: string[] = [];
    expect(await failure(() => apply(paths, hash, backups(paths, calls)))).toMatchObject({ code: "upgrade_plan_unproposed", nextStep: "upgrade inspect", committed: false });
    expect(calls).toEqual([]);
    expect(files(paths)).toEqual(before);
    const database = unmanagedFixtureDatabase(copy(paths));
    try {
      expect(() => initializeSchema(database, false, at(TARGET), { target: TARGET, acts: current => validateUpgradeProposal(current, payload, TARGET) }))
        .toThrowError(expect.objectContaining({ code: "upgrade_plan_unproposed" }));
      expect(inspectSchema(database).version).toBe(49);
      expect(() => initializeSchema(database, false, at(TARGET), { target: TARGET, acts: current => { validateUpgradeProposal(current, genuine, TARGET); throw new Error("rollback"); } })).toThrow("rollback");
    } finally { database.close(); }
  });

  it.each(UNRECOVERABLE)("refuses a plan written before %s appears, at the validation before the backup, with nothing changed", async (_name, sql, table, id) => {
    const { paths, ids } = authorityWorld();
    const genuine = inspect(paths).plan!;
    tamper(paths, database => unchecked(database, sql(ids)));
    // The plan as inspect wrote it, rebased on the changed database so that only the validation can refuse it.
    const base = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, TARGET).preflight;
    const hash = writePlan(paths, { ...genuine, base });
    const before = files(paths), calls: string[] = [];
    const refusal = await failure(() => apply(paths, hash, backups(paths, calls)));
    expect(refusal).toMatchObject({ code: "upgrade_plan_unproposed", nextStep: "upgrade inspect", committed: false });
    expect(refusal.details!.findings[0]).toMatchObject({ table, id: id(ids) });
    expect(calls).toEqual([]);
    expect(files(paths)).toEqual(before);
  });

  it("refuses authority acts before the mapping acts as an invalid plan, and inside the transaction as unproposed", async () => {
    const { paths } = authorityWorld();
    const genuine = inspect(paths).plan!;
    const authority = new Set(AUTHORITY_ACT_DOMAIN.kinds.map(kind => kind.kind));
    const payload = { ...genuine, acts: [...genuine.acts.filter(act => authority.has(act.kind)), ...genuine.acts.filter(act => !authority.has(act.kind))] };
    const hash = writePlan(paths, payload);
    const before = files(paths), calls: string[] = [];
    expect(await failure(() => apply(paths, hash, backups(paths, calls)))).toMatchObject({ code: "upgrade_plan_invalid", nextStep: "upgrade inspect", committed: false });
    expect(calls).toEqual([]);
    expect(files(paths)).toEqual(before);
    const database = unmanagedFixtureDatabase(copy(paths));
    try {
      expect(() => initializeSchema(database, false, at(TARGET), { target: TARGET, acts: current => validateUpgradeProposal(current, payload, TARGET) }))
        .toThrowError(expect.objectContaining({ code: "upgrade_plan_unproposed" }));
    } finally { database.close(); }
  });

  it("refuses authority decisions in a plan and a domain missing from it", async () => {
    const { paths } = authorityWorld();
    const genuine = inspect(paths).plan!;
    for (const payload of [{ ...genuine, decisions: { ...genuine.decisions, authority: { admin: "x" } } }, { ...genuine, decisions: { mapping: genuine.decisions.mapping } }]) {
      const hash = writePlan(paths, payload);
      expect(await failure(() => apply(paths, hash))).toMatchObject({ code: "upgrade_plan_invalid", committed: false });
    }
  });
});

describe("authority acts: stops write no plan and change nothing", () => {
  async function stops(paths: AppPaths, code: string) {
    const before = files(paths);
    const refusal = await failure(() => inspect(paths));
    expect(refusal).toMatchObject({ name: "UpgradeError", code, nextStep: "upgrade inspect", committed: false });
    expect(files(paths)).toEqual(before);
    expect(before.plan).toBe("missing");
    return refusal.details!;
  }
  it("lists every column it reads with a storage class", () => {
    expect(AUTHORITY_STORED_COLUMNS.map(entry => entry.table)).toEqual(["remote_principals", "principal_credentials", ...OLD_GRANT_TABLES, "runtime_credential_scopes",
      "reservations", "remote_verification_requests", "remote_verification_attempts", "test_runs", "test_run_summaries", "test_summary_coverage"]);
  });
  // Columns the mapping domain also reads (it runs first) are refused by it first; these are read by the authority pass only.
  it.each([
    ["a BLOB revocation time of a credential", (db: Database.Database) => db.exec("UPDATE principal_credentials SET revoked_at=CAST('2025-01-01' AS BLOB) WHERE revoked_at IS NOT NULL"), "principal_credentials"],
    ["a BLOB credential kind", (db: Database.Database) => unchecked(db, "UPDATE principal_credentials SET kind=CAST('agent_token' AS BLOB) WHERE kind='worker_token'"), "principal_credentials"],
    ["a real revision of a delegation", (db: Database.Database) => db.exec("UPDATE runtime_delegations SET revision=1.5 WHERE revoked_at IS NULL"), "runtime_delegations"],
    ["a BLOB attempt phase", (db: Database.Database) => unchecked(db, "UPDATE remote_verification_attempts SET phase=CAST('running' AS BLOB) WHERE id='attempt-running'"), "remote_verification_attempts"],
    ["a BLOB queue time of a run", (db: Database.Database) => db.exec("UPDATE test_runs SET queued_at=CAST(queued_at AS BLOB) WHERE id='history-10'"), "test_runs"],
  ] as const)("refuses %s as malformed", async (_name, mutate, table) => {
    const { paths } = authorityWorld();
    tamper(paths, mutate);
    const details = await stops(paths, "upgrade_authority_malformed");
    expect(details.findings.map(finding => finding.table)).toContain(table);
  });
  it.each([
    ["a principal of unknown kind", "INSERT INTO remote_principals(id,kind,status) VALUES('robot-1','robot','active')", "remote_principals"],
    ["a principal of unknown status", "UPDATE remote_principals SET status='suspended' WHERE kind='agent'", "remote_principals"],
    ["a role binding whose revision cannot advance", "UPDATE knowledge_role_bindings SET revision=9007199254740991 WHERE revoked_at IS NULL", "knowledge_role_bindings"],
    ["a live attempt whose version cannot advance", "UPDATE remote_verification_attempts SET version=9007199254740991 WHERE id='attempt-preparing'", "remote_verification_attempts"],
    ["a queued run with stored JSON the recovery cannot read", "UPDATE test_runs SET args_json='not json' WHERE id='queued-run'", "test_runs"],
  ] as const)("refuses %s as malformed", async (_name, sql, table) => {
    const { paths } = authorityWorld();
    tamper(paths, database => unchecked(database, sql));
    const details = await stops(paths, "upgrade_authority_malformed");
    expect(details.findings[0].table).toBe(table);
  });
  it.each(UNRECOVERABLE)("refuses %s at inspect, naming the row and no stored value, with nothing written", async (_name, sql, table, id) => {
    const { paths, ids } = authorityWorld();
    tamper(paths, database => unchecked(database, sql(ids)));
    const details = await stops(paths, "upgrade_authority_malformed");
    expect(details.findings[0]).toMatchObject({ table, id: id(ids) });
    for (const finding of details.findings) expect(finding.problem).not.toMatch(/not json|padding|xxxx/);
  });
  it("finds nothing to stop in healthy defaults: empty lists and SQL NULL source and telemetry", () => {
    const { paths } = authorityWorld();
    tamper(paths, database => database.exec("UPDATE test_runs SET args_json='[]',logs_json='[]',environment_variable_names_json='[]',source_json=NULL,telemetry_json=NULL WHERE id IN ('queued-run','running-run')"));
    expect(review(inspect(paths)).testRuns).toEqual({ queued: 1, running: 1, unfinishedSummaries: 1, interrupts: 3, trimmed: 3 });
  });
  it("refuses a malformed value of an old grant table in its own pass too, when called directly", () => {
    const { paths } = authorityWorld();
    const database = unmanagedFixtureDatabase(copy(paths));
    try {
      database.exec("UPDATE knowledge_project_grants SET revoked_at=CAST('2025-01-01' AS BLOB) WHERE revoked_at IS NOT NULL");
      expect(() => proposeAuthority(database, { schemaVersion: 49, source: 49, target: TARGET }, {}, null, true))
        .toThrowError(expect.objectContaining({ code: "upgrade_authority_malformed", details: expect.objectContaining({ findings: [expect.objectContaining({ table: "knowledge_project_grants" })] }) }));
    } finally { database.close(); }
  });
  it("refuses a run's project ID that is text but not UTF-8 in its own pass, when called directly", () => {
    // Through inspect the database's own foreign-key validation refuses such a row first: no registration has that ID.
    const { paths } = authorityWorld();
    const database = unmanagedFixtureDatabase(copy(paths));
    try {
      database.pragma("foreign_keys = OFF");
      database.exec("UPDATE test_runs SET project_id=CAST(x'80' AS TEXT) WHERE id='history-10'");
      expect(() => proposeAuthority(database, { schemaVersion: 49, source: 49, target: TARGET }, {}, null, true)).toThrowError(expect.objectContaining({
        code: "upgrade_authority_malformed", details: expect.objectContaining({ findings: [{ table: "test_runs", id: "history-10", problem: "project_id is not valid UTF-8 text" }] }) }));
    } finally { database.close(); }
  });
  it("refuses grants of the new model stored while the upgrade is needed", async () => {
    const { paths, ids } = authorityWorld();
    await apply(paths, inspect(paths).planHash!);
    resume(paths);
    read(paths, database => expect(grantsOf(database)).toEqual([]));
    tamper(paths, database => database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(ids.owner, PAST));
    const details = await stops(paths, "upgrade_authority_unexpected");
    expect(details.findings).toEqual([{ table: "account_grants", id: ids.owner, problem: expect.stringContaining("upgrade is needed") }]);
  }, 30_000);
  it("refuses more owners than its bound, never truncating (the fence's own bound refuses first through the protocol)", () => {
    const database = unmanagedFixtureDatabase();
    try {
      schemaAt49(database);
      const insert = database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'owner','active')");
      for (let index = 0; index <= AUTHORITY_OWNER_LIMIT; index++) insert.run(`owner-${String(index).padStart(3, "0")}`);
      const context = { schemaVersion: 49, source: 49, target: TARGET };
      expect(() => proposeAuthority(database, context, {}, null, true)).toThrowError(expect.objectContaining({ code: "upgrade_plan_bounds" }));
      database.prepare("DELETE FROM remote_principals WHERE id=?").run(`owner-${String(AUTHORITY_OWNER_LIMIT).padStart(3, "0")}`);
      const proposal = proposeAuthority(database, context, {}, null, true);
      expect(proposal.review.owners).toHaveLength(AUTHORITY_OWNER_LIMIT);
      expect(proposal.review.admin).toEqual({ decision: "none", reason: "several_owners" });
    } finally { database.close(); }
  });
});

/** The reviewers' scenario: the only owner, active, whose ID is stored as the bytes 6f 80 (text, not UTF-8). */
const INVALID_OWNER = "INSERT INTO remote_principals(id,kind,status) VALUES(CAST(x'6f80' AS TEXT),'owner','active')";
/**
 * A raw write outside any owner, with no witness confirmed for the result. The
 * fence's owner identity reads each owner ID exactly or not at all, so no
 * witness can be confirmed for an owner stored as invalid UTF-8 (`tamper`
 * refuses): the fence trusts nothing, and the upgrade's own refusal of the ID
 * is reached only by its pass called directly.
 */
const corrupt = (paths: AppPaths, operation: (database: Database.Database) => void) => {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try { operation(database); } finally { database.close(); }
};
const ownerRowid = (database: Database.Database) => database.prepare("SELECT rowid FROM remote_principals WHERE kind='owner'").pluck().get() as number;
/** The refusal of such an ID: one finding naming the row by its rowid, no stored byte in it. */
const unreadable = (rowid: number) => ({ count: 1, truncated: false, findings: [{ table: "remote_principals", id: `rowid ${rowid}`, problem: "id is not valid UTF-8 text" }] });
/**
 * Inspect and apply at 52 of a database whose owner the fence cannot read: inspect reports it fenced with no plan or
 * review, apply with the genuine plan is refused at recognition, before the plan is read or a backup taken, and
 * nothing changes (the database, its WAL, the witness and the plan file in place).
 */
async function fencedAt52(paths: AppPaths, planHash: string) {
  const before = files(paths), calls: string[] = [];
  expect(JSON.parse(before.plan).sha256).toBe(planHash);
  const inspected = inspect(paths);
  expect(inspected).toMatchObject({ state: "fenced", nextStep: "auth fence resume", schemaVersion: 49, target: TARGET });
  for (const key of ["plan", "planHash", "acts", "review", "decisions", "projectIds"]) expect(inspected).not.toHaveProperty(key);
  expect(files(paths)).toEqual(before);
  const refusal = await failure(() => apply(paths, planHash, backups(paths, calls)));
  expect(refusal).toEqual({ name: "UpgradeError", code: "upgrade_wrong_state", nextStep: "auth fence resume", committed: false, state: "fenced", details: undefined });
  expect(calls).toEqual([]);
  expect(files(paths)).toEqual(before);
  read(paths, database => expect(database.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(49));
}
describe("authority acts: identifiers that do not read back exactly", () => {
  it("refuses an owner stored as CAST(x'6f80' AS TEXT): fenced at inspect and apply with nothing written, and the pass itself refuses the ID by its rowid", async () => {
    const { paths } = authorityWorld({ owner: false });
    const genuine = inspect(paths);
    expect(genuine.state).toBe("upgrade_needed");
    corrupt(paths, database => database.exec(INVALID_OWNER));
    read(paths, database => {
      // What the plan would have granted: the string read back, whose UTF-8 is other bytes and names no principal.
      const row = database.prepare("SELECT id,hex(id) AS bytes FROM remote_principals WHERE kind='owner'").get() as { id: string; bytes: string };
      expect(row).toEqual({ id: "o\uFFFD", bytes: "6F80" });
      expect(Buffer.from(row.id, "utf8").toString("hex")).toBe("6fefbfbd");
      expect(database.prepare("SELECT count(*) FROM remote_principals WHERE id=?").pluck().get(row.id)).toBe(0);
    });
    await fencedAt52(paths, genuine.planHash!);
    const database = unmanagedFixtureDatabase(copy(paths));
    try {
      const context = { schemaVersion: 49, source: 49, target: TARGET };
      expect(await failure(() => proposeAuthority(database, context, {}, null, true))).toEqual({
        name: "UpgradeError", code: "upgrade_authority_malformed", nextStep: "upgrade inspect", committed: false, state: undefined, details: unreadable(ownerRowid(database)) });
      // The same spelling stored as its own UTF-8 reads back exactly, and is the account granted.
      database.prepare("UPDATE remote_principals SET id=? WHERE kind='owner'").run("o\uFFFD");
      const proposal = proposeAuthority(database, context, {}, null, true);
      expect(proposal.review.admin).toEqual({ decision: "grant", accountId: "o\uFFFD" });
      expect(proposal.acts.at(-1)).toEqual({ kind: GRANT_ADMIN, payload: { accountId: "o\uFFFD" } });
    } finally { database.close(); }
  });

  it("refuses a plan written before such an owner appears: fenced at apply with nothing changed, and the validation before the backup refuses it by the owner's rowid", async () => {
    const { paths } = authorityWorld({ owner: false });
    const genuine = inspect(paths);
    expect(genuine.plan!.acts.map(act => act.kind)).not.toContain(GRANT_ADMIN);
    // The control: the same validation accepts the plan on the database it was written for.
    const control = unmanagedFixtureDatabase(copy(paths));
    try { expect(() => validateUpgradeProposal(control, genuine.plan!, 49)).not.toThrow(); } finally { control.close(); }
    corrupt(paths, database => database.exec(INVALID_OWNER));
    await fencedAt52(paths, genuine.planHash!);
    // The validation apply runs at the source before the backup, reached only on a trusted fence, called directly.
    const database = unmanagedFixtureDatabase(copy(paths));
    try {
      expect(await failure(() => validateUpgradeProposal(database, genuine.plan!, 49))).toEqual({
        name: "UpgradeError", code: "upgrade_plan_unproposed", nextStep: "upgrade inspect", committed: false, state: undefined, details: unreadable(ownerRowid(database)) });
    } finally { database.close(); }
  });

  it("refuses an owner with credentials and grants whose ID no longer reads back in its own pass (ownership's foreign-key validation refuses it first)", async () => {
    const { paths, ids } = authorityWorld();
    const genuine = inspect(paths);
    expect(genuine.state).toBe("upgrade_needed");
    const append = (database: Database.Database) => {
      database.pragma("foreign_keys = OFF");
      database.prepare("UPDATE remote_principals SET id=CAST(CAST(id AS BLOB) || x'80' AS TEXT) WHERE id=?").run(ids.owner);
    };
    const database = unmanagedFixtureDatabase(copy(paths));
    try {
      append(database);
      expect(database.prepare("PRAGMA foreign_key_check").all()).not.toEqual([]);
      expect(await failure(() => proposeAuthority(database, { schemaVersion: 49, source: 49, target: TARGET }, {}, null, true))).toEqual({
        name: "UpgradeError", code: "upgrade_authority_malformed", nextStep: "upgrade inspect", committed: false, state: undefined, details: unreadable(ownerRowid(database)) });
    } finally { database.close(); }
    corrupt(paths, append);
    const before = files(paths), calls: string[] = [];
    expect(JSON.parse(before.plan).sha256).toBe(genuine.planHash);
    // The opening's validation runs before the fence's verdict: inspect and apply both stop there, with no backup.
    expect(() => inspect(paths)).toThrow(/foreign key check failed/);
    expect(files(paths)).toEqual(before);
    await expect(apply(paths, genuine.planHash!, backups(paths, calls))).rejects.toThrow(/foreign key check failed/);
    expect(calls).toEqual([]);
    expect(files(paths)).toEqual(before);
  });

  it("lists the identifiers it requires to read back exactly", () => {
    expect(AUTHORITY_TEXT_COLUMNS.map(entry => [entry.table, entry.key, [...entry.columns]])).toEqual([["remote_principals", "id", ["id"]]]);
  });
});

describe("authority acts: the test-run recovery's prediction", () => {
  const DAY = 86_400_000;
  it("reviews only what does not depend on the time: the same review with the clock 31 days and a year ahead", () => {
    const { paths } = authorityWorld();
    const database = unmanagedFixtureDatabase(copy(paths));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const context = { schemaVersion: 49, source: 49, target: TARGET };
      const start = Date.now();
      const at = (offset: number) => {
        vi.setSystemTime(new Date(start + offset));
        return { review: proposeAuthority(database, context, {}, null, true).review, evicted: predictRecovery(database, new Date().toISOString()).evictions.map(entry => entry.runId) };
      };
      const now = at(0), month = at(31 * DAY), year = at(366 * DAY);
      expect(month.review).toEqual(now.review);
      expect(year.review).toEqual(now.review);
      expect(now.review.testRuns).toEqual({ queued: 1, running: 1, unfinishedSummaries: 1, interrupts: 3, trimmed: 3 });
      // What the time does change, the pruning by age, is not reviewed: the recent summary is evicted a month later, not now.
      expect(now.evicted).not.toContain("recent-run");
      expect(month.evicted).toContain("recent-run");
      expect(year.evicted).toContain("recent-run");
    } finally { database.close(); }
  });

  it.each([
    ["deletes a run it did not predict", (database: Database.Database) => database.prepare("DELETE FROM test_runs WHERE id='history-40'").run()],
    ["leaves an interrupted run in another phase", (database: Database.Database) => database.prepare("UPDATE test_runs SET phase='failed' WHERE id='queued-run'").run()],
  ] as const)("aborts the upgrade when the real recovery %s, and after resume inspect and apply succeed", async (_name, fault) => {
    const { paths, ids } = authorityWorld();
    const noted = inspect(paths).planHash!;
    const before = read(paths, exact);
    // A disagreement between the recovery and its predictor (a rule changed on one side only), injected after the real recovery.
    const original = TestRunQueries.prototype.markInterruptedTestRuns;
    let faults = 0;
    vi.spyOn(TestRunQueries.prototype, "markInterruptedTestRuns").mockImplementation(function (this: TestRunQueries) {
      original.call(this);
      const { database } = this as unknown as { database: Database.Database };
      if (!onSource(paths, database)) return;
      faults++;
      fault(database);
    });
    expect(await failure(() => apply(paths, noted))).toMatchObject({ code: "upgrade_outcome_uncertain", nextStep: "auth fence resume", committed: false, state: "fenced" });
    expect(faults).toBe(1);
    vi.restoreAllMocks();
    expect({ ...read(paths, exact), security_checkpoint: undefined }).toEqual({ ...before, security_checkpoint: undefined });
    read(paths, database => expect(inspectSchema(database).version).toBe(49));
    resume(paths);
    const inspection = inspect(paths);
    await apply(paths, inspection.planHash!);
    read(paths, database => expect(grantsOf(database)).toEqual([expect.objectContaining({ account_id: ids.owner, role: "admin" })]));
  }, 30_000);
});

describe("authority acts: interrupted apply and resume", () => {
  it("rolls back everything, mapping acts and structural steps included, when an authority act fails; after resume, inspect and apply succeed", async () => {
    const { paths, ids } = authorityWorld();
    const noted = inspect(paths).planHash!;
    const before = read(paths, exact);
    let failed = 0;
    const exec = Database.prototype.exec;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, source: string) {
      // The second authority act: the grant revocation and every mapping act already ran.
      if (source.includes("UPDATE principal_credentials SET status='revoked'") && onSource(paths, this)) { failed++; throw new Error("fixture act fault"); }
      return exec.call(this, source);
    } as typeof exec);
    expect(await failure(() => apply(paths, noted))).toMatchObject({ code: "upgrade_outcome_uncertain", nextStep: "auth fence resume", committed: false, state: "fenced" });
    expect(failed).toBe(1);
    vi.restoreAllMocks();
    expect({ ...read(paths, exact), security_checkpoint: undefined }).toEqual({ ...before, security_checkpoint: undefined });
    read(paths, database => expect(inspectSchema(database).version).toBe(49));
    resume(paths);
    const inspection = inspect(paths);
    expect(review(inspection).admin).toEqual({ decision: "grant", accountId: ids.owner });
    await apply(paths, inspection.planHash!);
    read(paths, database => expect(grantsOf(database)).toEqual([expect.objectContaining({ account_id: ids.owner, role: "admin" })]));
  }, 30_000);

  /** Faults every run of the transaction meets, whatever file it is on; the first run is the rehearsal's. */
  const DETERMINISTIC: Array<[string, (database: Database.Database, source: string, ids: Ids) => void, string[]]> = [
    ["the plan check after the steps refuses", (database, source, ids) => {
      if (source.includes("CREATE TABLE registration_claim_slots")) {
        database.prepare("UPDATE reservations SET released_at=?,released_by='fixture' WHERE project_id=? AND released_at IS NULL").run(PAST, ids.registrationA);
      }
    }, ["upgrade upgrade_plan_unproposed", "plan review"]],
    ["an act throws an error of its own", (_database, source) => { if (source.includes("UPDATE principal_credentials SET status='revoked'")) throw new Error("fixture act fault at /secret/path"); }, []],
  ];
  it.each(DETERMINISTIC)("refuses before the pending witness when %s, changing nothing, and the same plan applies once the cause is gone", async (_name, fault, causes) => {
    const { paths, ids } = authorityWorld();
    const { planHash } = inspectSqliteUpgrade(paths, SUPPORTED_SCHEMA_VERSION);
    const before = files(paths), calls: string[] = [], struck = new Set<string>();
    let onInstallation = 0;
    const exec = Database.prototype.exec;
    vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, source: string) {
      const result = exec.call(this, source);
      if (!this.memory && /CREATE TABLE registration_claim_slots|UPDATE principal_credentials SET status='revoked'/.test(source)) {
        if (onSource(paths, this)) onInstallation++; else struck.add(this.name);
        fault(this, source, ids);
      }
      return result;
    } as typeof exec);
    const begin = vi.spyOn(SecurityFence, "beginUpgrade");
    const refusal = await applySqliteUpgrade(paths, { expect: planHash! }, backups(paths, calls), SUPPORTED_SCHEMA_VERSION).then(() => undefined, (error: unknown) => error as Error);
    expect(refusal).toMatchObject({ name: "UpgradeError", code: "upgrade_rehearsal_failed", nextStep: "upgrade inspect", committed: false, state: "upgrade_needed" });
    const { details } = await failure(() => { throw refusal; });
    // The rehearsal's own category first, then the refusal behind it when the upgrade itself refused.
    expect(details!.findings.map(finding => `${finding.table} ${finding.id}`)).toEqual(["rehearsal transaction", ...causes]);
    expect(details).toMatchObject({ count: 1 + causes.length, truncated: false });
    expect(begin).not.toHaveBeenCalled();
    expect(onInstallation).toBe(0);
    vi.restoreAllMocks();
    // Bounded and safe: neither the raw message nor the copy's or the installation's path is reported.
    expect(struck.size).toBe(1);
    const [copied] = struck, report = `${refusal!.message}${JSON.stringify(refusal)}`;
    for (const secret of ["fixture act fault", "/secret/path", copied, paths.dataDirectory]) expect(report).not.toContain(secret);
    // The database, its WAL, the witness and the plan are as they were; the copy is gone, the backup stays.
    expect(files(paths)).toEqual(before);
    expect(existsSync(dirname(copied)) ? readdirSync(dirname(copied)) : []).toEqual([]);
    expect(calls).toHaveLength(1);
    const kept = new Database(join(calls[0], "state.sqlite3"), { readonly: true, fileMustExist: true });
    try { expect(inspectSchema(kept).version).toBe(RELEASED_SCHEMA_VERSION); } finally { kept.close(); }
    // No quarantine and no new inspect: the plan the operator read applies, and every effect happens once.
    await expect(applySqliteUpgrade(paths, { expect: planHash! }, backups(paths, calls), SUPPORTED_SCHEMA_VERSION))
      .resolves.toMatchObject({ state: "current", alreadyApplied: false, planHash, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    expect(calls).toHaveLength(2);
    read(paths, database => {
      expect(grantsOf(database)).toEqual([expect.objectContaining({ account_id: ids.owner, role: "admin", scope_kind: "installation" })]);
      expect(database.prepare("SELECT count(*) FROM controller_audit_events WHERE event_type='authentication.upgrade_applied'").pluck().get()).toBe(1);
      expect(database.prepare("SELECT released_by,count(*) AS n FROM reservations GROUP BY released_by ORDER BY released_by").all())
        .toEqual([{ released_by: "fixture", n: 1 }, { released_by: "system:claim-cutover", n: 3 }]);
    });
  }, 60_000);

  it("deletes every grant on resume after a completed upgrade, and the next upgrade grants admin again", async () => {
    const { paths, ids } = authorityWorld();
    const first = inspect(paths);
    await apply(paths, first.planHash!);
    read(paths, database => expect(grantsOf(database)).toHaveLength(1));
    expect(resume(paths)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 52 });
    read(paths, database => {
      expect(grantsOf(database)).toEqual([]);
      expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").get()).toEqual({ state: "pending", plan_hash: null });
      for (const table of ["projects", "remote_project_identities"]) expect(database.prepare(`SELECT count(*) FROM ${table} WHERE parent_project_id IS NOT NULL`).pluck().get()).toBe(0);
    });
    const again = inspect(paths);
    expect(again).toMatchObject({ state: "upgrade_needed", schemaVersion: 52 });
    expect(again.plan!.steps).toEqual([]);
    // Everything was revoked by the first upgrade and the quarantine: nothing more to revoke, and the owner is still the single active one.
    expect(review(again).grantTables.every(table => table.revokes === 0)).toBe(true);
    expect(review(again).credentials.every(entry => entry.active === 0)).toBe(true);
    expect(review(again).admin).toEqual({ decision: "grant", accountId: ids.owner });
    await apply(paths, again.planHash!);
    read(paths, database => expect(grantsOf(database)).toEqual([expect.objectContaining({ account_id: ids.owner, role: "admin", scope_kind: "installation" })]));
  }, 30_000);

  it("keeps targets 50 and 51 free of the authority domain", () => {
    const { paths } = authorityWorld();
    for (const target of [50, 51]) {
      const inspection = inspectSqliteUpgrade(paths, target);
      expect(Object.keys(inspection.review!), String(target)).toEqual(target === 50 ? [] : ["mapping"]);
      const kinds = new Set(AUTHORITY_ACT_DOMAIN.kinds.map(kind => kind.kind));
      expect(inspection.plan!.acts.filter((act: UpgradeAct) => kinds.has(act.kind))).toEqual([]);
    }
  });
});
