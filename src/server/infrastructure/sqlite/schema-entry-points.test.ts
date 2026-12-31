import { readdirSync, readFileSync, realpathSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths } from "../../paths";
import { schemaTarget, SECURITY_FENCE_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { OwnedSqliteDatabase } from "./owned-database";
import { establishSqliteSecurityFence, maintainSqliteSecurityFence, quarantineAuthority } from "./security-maintenance";
import { parseManifest } from "./backup-validation";
import { cancelRemoteWork, interruptTestRuns, releaseReservations, revokeCredentials, revokeOldGrants } from "./authority-reset";
import { applySqliteUpgrade, inspectSqliteProjectIds, inspectSqliteUpgrade } from "./upgrade-maintenance";
import { applySqliteProjectIdRepair, inspectSqliteProjectIdImports, inspectSqliteProjectIdRepair } from "./project-id-repair-maintenance";
import { upgradeTarget } from "./upgrade-plan";
import { rehearsalRoot, withScratchDatabase } from "./maintenance-scratch";
import { SecurityFence } from "./security-fence";
import { schemaAt49 } from "./fixtures/released-schema";

/**
 * Where the schema entry points may be used, now that the supported schema is
 * 60 and the upgrade, fence establishment with a backup and the ordinary
 * admission are mounted. Successor of `provisional-schema.test.ts`, whose gate
 * no longer exists.
 *
 * Rules (non-test files under `src/`, extensions in SOURCE_EXTENSIONS, names not
 * matching TEST_FILE; fixtures under `src/` are scanned too):
 *
 * 1. Step modules: imports of the step modules (STEP_MODULES) are confined to
 *    the importer and module pairs of STEP_IMPORTS. Only the store imports
 *    the project directory, the grants reader, the account administration
 *    port, the role administration port, the coordination session port and
 *    the claim slot port (STORE_PORTS), exposing structural
 *    ports for the operations adapters; no port imports another. The
 *    authority reset is imported only by the quarantine and the authority
 *    acts; the recovery's predictor only by the authority acts; the
 *    exact-text check only by the predictor and both act domains. The modules
 *    of the offline project ID repair (REPAIR_MODULES) are confined the same
 *    way: only its protocol imports the rewrite, the listing and the plan
 *    file; the evidence is imported also by the listing, for its bounds, and by
 *    the upgrade's origin acts, which only the upgrade imports.
 * 2. Grants: the text `account_grants` appears only in GRANTS_TEXT_FILES, so
 *    the store's port reads it only through the listed reader (rule 1). The
 *    text `role_revisions` appears only in ROLE_REVISIONS_TEXT_FILES: the
 *    step's triggers write it, the role administration port alone reads it.
 *    The text `coordination_sessions` appears only in
 *    COORDINATION_SESSIONS_TEXT_FILES: the step defines it and the quarantine
 *    deletes through it, the coordination session port reads and writes it,
 *    and saving the authentication policy invalidates through it. The texts
 *    `registration_claim_slots` and `registration_claim_floor` appear only in
 *    CLAIM_SLOTS_TEXT_FILES: the step defines them and releases through them
 *    for the quarantine and the upgrade, the claim slot port reads and writes
 *    them, the authority acts check the release. The repair's inventory
 *    names all of these tables, because it classifies every column. Through
 *    it the repair's rewrite, its only importer, compares the project IDs of
 *    `account_grants` and `role_revisions` without naming either table itself.
 * 3. Mounted entry points: the upgrade composition is imported only by its
 *    command runner (and the test-side fixture), the runner only by the CLI
 *    entry; each entry point of ENTRY_OCCURRENCES is written only in the file
 *    and context listed: the upgrade and the establishment with a backup only
 *    from their CLI commands, the admission check only from the constructor of
 *    `OwnedSqliteDatabase`. The read-only project ID inspection has its own
 *    functions from the CLI entry down, and so has each command of the project
 *    ID repair. The verified writable reopening and the upgrade's pending
 *    witness are written only in the upgrade's apply and the repair's, so no
 *    inspection can reach them. The repair's rewrite and its evidence are
 *    written only in the acts of its one transaction, which only its apply
 *    runs. The maintenance rehearsal is confined the same way:
 *    it runs only from the upgrade's apply, the repair's and the fence's maintenance, on a
 *    copy only it can open, and the fence constructs its one-transaction epoch
 *    owner only in its three registrations. A string literal equal to an entry
 *    point's name is refused everywhere, and so is an `export *` of a module
 *    that carries one.
 * 4. Openings: every construction of `SqliteStateStore` and
 *    `OwnedSqliteDatabase`, every direct `better-sqlite3` open and every call
 *    of `acquireDatabaseOwnership` is listed in OPENINGS with its file,
 *    context, arguments and class (ordinary, maintenance, ownership, test
 *    support); a new or changed one fails until it is classified. Ordinary
 *    owners pass `{ ordinary: true }` at the default ceiling; production stores
 *    construct their own owner; maintenance owners never pass `ordinary`.
 *
 * Limits: literal specifiers only (non-literal ones fail `unmounted.test.ts` in
 * `src/server/modules/operations` under `src`); files outside `src/`, test
 * files and files that are not scripts are not scanned; a computed access
 * (`sqlite[name]`), a value passed out of an allowed body, or a construction
 * through an alias of the class (`const C = SqliteStateStore; new C()`) cannot
 * be caught by a syntactic guard.
 */
const SQLITE = "src/server/infrastructure/sqlite";
const MARKER_STEP = `${SQLITE}/upgrade-marker-migration.ts`, COVERAGE = `${SQLITE}/security-coverage.ts`;
const MAPPING_STEP = `${SQLITE}/mapping-structure-migration.ts`, DIRECTORY = `${SQLITE}/project-directory-queries.ts`;
const MAPPING_ACTS = `${SQLITE}/mapping-upgrade-acts.ts`;
const GRANTS_STEP = `${SQLITE}/account-grants-migration.ts`, AUTHORITY_ACTS = `${SQLITE}/authority-upgrade-acts.ts`;
const GRANTS_READER = `${SQLITE}/account-grants-queries.ts`, ACCOUNT_ADMIN = `${SQLITE}/account-administration-queries.ts`;
const STORE = `${SQLITE}/sqlite-state-store.ts`;
const FENCE_EPOCH_STEP = `${SQLITE}/fence-epoch-migration.ts`, IDEMPOTENCY_FENCE_STEP = `${SQLITE}/idempotency-fence-migration.ts`;
const OPERATOR_STEP = `${SQLITE}/operator-principal-migration.ts`, OPERATOR_ACTS = `${SQLITE}/operator-upgrade-acts.ts`;
const OWNER_STEP = `${SQLITE}/owner-continuity-migration.ts`, ACCOUNT_ACTS = `${SQLITE}/account-upgrade-acts.ts`;
const AUTHENTICATION_ACTS = `${SQLITE}/authentication-upgrade-acts.ts`;
const ROLE_STEP = `${SQLITE}/role-revision-migration.ts`, ROLE_ADMIN = `${SQLITE}/role-administration-queries.ts`;
const SESSION_STEP = `${SQLITE}/coordination-session-migration.ts`, SESSION_PORT = `${SQLITE}/coordination-session-queries.ts`;
const ORIGIN_STEP = `${SQLITE}/test-run-origin-migration.ts`;
const REGISTRATION_STEP = `${SQLITE}/remote-registration-migration.ts`;
const IMPORT_ORIGIN_STEP = `${SQLITE}/knowledge-import-origin-migration.ts`;
const CUTOVER_STEP = `${SQLITE}/claim-cutover-migration.ts`;
const CLAIM_STEP = `${SQLITE}/registration-claim-slot-migration.ts`, CLAIM_PORT = `${SQLITE}/claim-slot-queries.ts`;
const AUTHORITY_RESET = `${SQLITE}/authority-reset.ts`, RECOVERY_PREDICTION = `${SQLITE}/test-run-recovery-prediction.ts`, STORED_TEXT = `${SQLITE}/stored-text.ts`;
const HUB_OWNERSHIP = `${SQLITE}/hub-import-ownership.ts`, TRANSFER_QUERIES = `${SQLITE}/project-transfer-queries.ts`;
/** The offline project ID repair (F-ID3): its protocol, what only it and the upgrade use, and the upgrade's acts that record its import origins. */
const REPAIR = `${SQLITE}/project-id-repair-maintenance.ts`, OWNERSHIP = `${SQLITE}/maintenance-ownership.ts`;
const REPAIR_LINKS = `${SQLITE}/project-id-repair-links.ts`, REPAIR_INVENTORY = `${SQLITE}/project-id-repair-links-inventory.ts`;
const REPAIR_EVIDENCE = `${SQLITE}/project-id-repair-evidence.ts`, REPAIR_IMPORTS = `${SQLITE}/project-id-repair-imports.ts`;
const REPAIR_PLAN = `${SQLITE}/project-id-repair-plan.ts`, REPAIR_ACTS = `${SQLITE}/project-id-repair-upgrade-acts.ts`;
const REPAIR_MODULES = Object.freeze([OWNERSHIP, REPAIR_LINKS, REPAIR_INVENTORY, REPAIR_EVIDENCE, REPAIR_IMPORTS, REPAIR_PLAN, REPAIR_ACTS]);
const STEP_MODULES = Object.freeze([...REPAIR_MODULES, MARKER_STEP, COVERAGE, MAPPING_STEP, DIRECTORY, MAPPING_ACTS, GRANTS_STEP, GRANTS_READER, AUTHORITY_ACTS, AUTHORITY_RESET, RECOVERY_PREDICTION,
  STORED_TEXT, FENCE_EPOCH_STEP, IDEMPOTENCY_FENCE_STEP, OPERATOR_STEP, OPERATOR_ACTS, OWNER_STEP, ACCOUNT_ACTS, AUTHENTICATION_ACTS, ACCOUNT_ADMIN, ROLE_STEP, ROLE_ADMIN,
  SESSION_STEP, SESSION_PORT, CLAIM_STEP, CUTOVER_STEP, ORIGIN_STEP, REGISTRATION_STEP, IMPORT_ORIGIN_STEP, CLAIM_PORT]);
/** Store ports on the owned connection. The catalog and transition queries also use the slot reader. */
const STORE_PORTS = Object.freeze([DIRECTORY, GRANTS_READER, ACCOUNT_ADMIN, ROLE_ADMIN, SESSION_PORT, CLAIM_PORT]);
/**
 * The only non-test importers of the step modules, each with the modules it may
 * import and why. The store exposes the directory and grants readers on its
 * owned core connection; no operations adapter is mounted.
 */
const STEP_IMPORTS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  [STORE]: { [DIRECTORY]: "exposes synchronous project directory reads on the owned core connection",
    [GRANTS_READER]: "exposes synchronous account grants reads on the owned core connection",
    [ACCOUNT_ADMIN]: "exposes the account administration port (reads and the create and disable writes) on the owned core connection",
    [ROLE_ADMIN]: "exposes the role administration port (the one writer of grants, their reads and the role-set revisions) on the owned core connection",
    [SESSION_PORT]: "exposes the coordination session port (the one reader and writer of the sessions) on the owned core connection",
    [CLAIM_PORT]: "exposes the claim slot port (the one reader and writer of the claim slots) on the owned core connection" },
  [COVERAGE]: { [MARKER_STEP]: "lists step 50's fence coverage", [MAPPING_STEP]: "lists step 51's fence coverage and its other triggers",
    [GRANTS_STEP]: "lists step 52's fence coverage and its other triggers", [FENCE_EPOCH_STEP]: "replaces the fence triggers by name at step 54",
    [IDEMPOTENCY_FENCE_STEP]: "lists step 55's fence coverage of the idempotency records", [OPERATOR_STEP]: "lists step 56's reserved-operator guard triggers",
    [OWNER_STEP]: "lists step 57's fence coverage of the owner continuity record and its guard triggers",
    [ROLE_STEP]: "lists step 58's fence coverage of the role-set revisions and their guard and grant triggers",
    [SESSION_STEP]: "lists step 59's fence coverage of the coordination sessions and their guard triggers",
    [ORIGIN_STEP]: "lists the origin fence and immutable retention guards",
    [REGISTRATION_STEP]: "lists step 63's fence coverage of the workers' projects",
    [CUTOVER_STEP]: "includes step 61 alongside the claim slot schema",
    [CLAIM_STEP]: "lists step 60's fence coverage of the claim slots and their floor, and their guard triggers" },
  [`${SQLITE}/migrations.ts`]: { [MARKER_STEP]: "applies step 50 when initializeSchema is given the target", [MAPPING_STEP]: "applies step 51 when initializeSchema is given the target",
    [GRANTS_STEP]: "applies step 52 when initializeSchema is given the target", [FENCE_EPOCH_STEP]: "applies step 54 when initializeSchema is given the target",
    [IDEMPOTENCY_FENCE_STEP]: "applies step 55 when initializeSchema is given the target", [OPERATOR_STEP]: "applies step 56 when initializeSchema is given the target",
    [OWNER_STEP]: "applies step 57 when initializeSchema is given the target", [ROLE_STEP]: "applies step 58 when initializeSchema is given the target",
    [SESSION_STEP]: "applies step 59 when initializeSchema is given the target",
    [ORIGIN_STEP]: "applies step 62 after claim cutover",
    [REGISTRATION_STEP]: "applies step 63 when initializeSchema is given the target",
    [IMPORT_ORIGIN_STEP]: "applies step 64 when initializeSchema is given the target",
    [CUTOVER_STEP]: "includes step 61 alongside the claim slot schema",
    [CLAIM_STEP]: "applies step 60 when initializeSchema is given the target" },
  [`${SQLITE}/schema-inspection.ts`]: { [MARKER_STEP]: "recognises step 50 by its text and checksum", [COVERAGE]: "builds the expected triggers of each version",
    [MAPPING_STEP]: "recognises step 51's tables, columns and checksum at ceiling 51", [GRANTS_STEP]: "recognises step 52's name and checksum at ceiling 52",
    [FENCE_EPOCH_STEP]: "recognises step 54's name and checksum at ceiling 54",
    [IDEMPOTENCY_FENCE_STEP]: "recognises step 55's name and checksum at ceiling 55",
    [OPERATOR_STEP]: "recognises step 56's name, checksum and exact rebuilt tables at ceiling 56",
    [OWNER_STEP]: "recognises step 57's name and checksum at ceiling 57",
    [ROLE_STEP]: "recognises step 58's name and checksum at ceiling 58",
    [SESSION_STEP]: "recognises step 59's name and checksum at ceiling 59",
    [ORIGIN_STEP]: "recognises origin schema, name and checksum",
    [REGISTRATION_STEP]: "recognises step 63's name, checksum and exact rebuilt tables, and their columns before it",
    [IMPORT_ORIGIN_STEP]: "recognises step 64's name and checksum at ceiling 64",
    [CUTOVER_STEP]: "includes step 61 alongside the claim slot schema",
    [CLAIM_STEP]: "recognises step 60's name and checksum at ceiling 60" },
  [`${SQLITE}/fixtures/schema-rewind.ts`]: { [MARKER_STEP]: "rewinds synthetic step-50 fixtures", [MAPPING_STEP]: "rewinds synthetic step-51 fixtures", [GRANTS_STEP]: "rewinds synthetic step-52 fixtures",
    [FENCE_EPOCH_STEP]: "rewinds synthetic step-54 fixtures", [COVERAGE]: "restores the step-53 fence trigger definitions when it rewinds step 54",
    [IDEMPOTENCY_FENCE_STEP]: "rewinds synthetic step-55 fixtures", [OPERATOR_STEP]: "rewinds synthetic step-56 fixtures with the step's own rebuild",
    [OWNER_STEP]: "rewinds synthetic step-57 fixtures that converted no owner", [ROLE_STEP]: "rewinds synthetic step-58 fixtures",
    [SESSION_STEP]: "rewinds synthetic step-59 fixtures",
    [ORIGIN_STEP]: "rewinds synthetic origins before removing claims",
    [REGISTRATION_STEP]: "rewinds synthetic step-63 fixtures that hold no registration",
    [CUTOVER_STEP]: "includes step 61 alongside the claim slot schema",
    [CLAIM_STEP]: "rewinds synthetic step-60 fixtures" },
  [`${SQLITE}/upgrade-plan.ts`]: { [MARKER_STEP]: "names step 50 and its checksum among the structural steps", [MAPPING_STEP]: "names step 51 and its checksum among the structural steps",
    [MAPPING_ACTS]: "registers the step-51 project-mapping act domain in the upgrade's registry", [GRANTS_STEP]: "names step 52 and its checksum among the structural steps",
    [AUTHORITY_ACTS]: "registers the step-52 authority act domain in the upgrade's registry, after the mapping domain",
    [FENCE_EPOCH_STEP]: "names step 54 and its checksum among the structural steps",
    [IDEMPOTENCY_FENCE_STEP]: "names step 55 and its checksum among the structural steps",
    [OPERATOR_STEP]: "names step 56 and its checksum among the structural steps",
    [OPERATOR_ACTS]: "registers the step-56 operator act domain in the upgrade's registry, after the authority domain",
    [OWNER_STEP]: "names step 57 and its checksum among the structural steps",
    [ACCOUNT_ACTS]: "registers the step-57 account act domain in the upgrade's registry, after the operator domain",
    [AUTHENTICATION_ACTS]: "registers the authentication act domain (from target 63) in the upgrade's registry, after the account domain",
    [REPAIR_ACTS]: "registers the import-origin act domain of a project ID repair (from target 64) in the upgrade's registry, last",
    [ROLE_STEP]: "names step 58 and its checksum among the structural steps",
    [SESSION_STEP]: "names step 59 and its checksum among the structural steps",
    [ORIGIN_STEP]: "names step 62 and its checksum among the structural steps",
    [REGISTRATION_STEP]: "names step 63 and its checksum among the structural steps",
    [IMPORT_ORIGIN_STEP]: "names step 64 and its checksum among the structural steps",
    [CUTOVER_STEP]: "includes step 61 alongside the claim slot schema",
    [CLAIM_STEP]: "names step 60 and its checksum among the structural steps" },
  [`${SQLITE}/security-fence.ts`]: { [FENCE_EPOCH_STEP]: "registers the step-54 epoch function and the legacy observer only below step 54",
    [OWNER_STEP]: "reads the owner identity it binds through the versioned continuity reader of step 57" },
  [FENCE_EPOCH_STEP]: { [MARKER_STEP]: "replaces step 50's fence triggers by name", [MAPPING_STEP]: "replaces step 51's fence triggers by name",
    [GRANTS_STEP]: "replaces step 52's fence triggers by name" },
  [IDEMPOTENCY_FENCE_STEP]: { [FENCE_EPOCH_STEP]: "adds its triggers with step 54's transaction-epoch template" },
  [OWNER_STEP]: { [FENCE_EPOCH_STEP]: "adds its fence triggers with step 54's transaction-epoch template" },
  [ROLE_STEP]: { [FENCE_EPOCH_STEP]: "adds its fence triggers with step 54's transaction-epoch template" },
  [SESSION_STEP]: { [FENCE_EPOCH_STEP]: "adds its fence triggers with step 54's transaction-epoch template" },
  [ORIGIN_STEP]: { [FENCE_EPOCH_STEP]: "fences run origins with the transaction epoch" },
  [REGISTRATION_STEP]: { [FENCE_EPOCH_STEP]: "fences the workers' projects with the transaction epoch",
    [OPERATOR_STEP]: "retires step 56's two guards on who submitted a request" },
  [CUTOVER_STEP]: { [FENCE_EPOCH_STEP]: "fences claim observations with the transaction epoch",
    [CLAIM_STEP]: "keeps the active holder immutable across worktree switches" },
  [CLAIM_STEP]: { [FENCE_EPOCH_STEP]: "adds its fence triggers with step 54's transaction-epoch template",
    [SESSION_STEP]: "stores the holder with step 59's binding paths, modes and credential ID checks" },
  [ACCOUNT_ACTS]: { [OWNER_STEP]: "passes the step-57 gate, converts the owners and writes the continuity record the fence's reader checks" },
  [MAPPING_ACTS]: { [REGISTRATION_STEP]: "reads the remote identity of a request from the column step 63 moved it to",
    [CUTOVER_STEP]: "counts the claims step 61 released as active, as the plan does",
    [MAPPING_STEP]: "passes the step-51 gate with the step's version before reading the mapping columns",
    [STORED_TEXT]: "refuses every identifier it compares or an act writes back whose stored bytes do not read back exactly" },
  [AUTHORITY_ACTS]: { [GRANTS_STEP]: "passes the step-52 gate with the step's version before reading or writing the grants table",
    [AUTHORITY_RESET]: "runs the quarantine's reset statements as the upgrade's revoke and release acts",
    [RECOVERY_PREDICTION]: "refuses what the test-run recovery could fail on and checks the recovery's outcome against its prediction",
    [STORED_TEXT]: "refuses every principal ID whose stored bytes do not read back exactly, the owner's being written into the grant",
    [OPERATOR_STEP]: "accepts the reserved operator kind in its unknown-kind check from step 56",
    [OWNER_STEP]: "states from target 57 that owner sessions are never issued again",
    [CUTOVER_STEP]: "counts the claims step 61 released as active, as the plan does",
    [CLAIM_STEP]: "releases every active claim slot from target 60, as the quarantine does, and counts the slots in its review" },
  [OPERATOR_ACTS]: { [OPERATOR_STEP]: "passes the step-56 gate, refuses a collision and writes the reserved row with the step's own statement" },
  [`${SQLITE}/upgrade-maintenance.ts`]: { [OPERATOR_STEP]: "reads the step-56 version before refusing a reserved-operator collision, which outranks the owner continuity next step",
    [OPERATOR_ACTS]: "refuses a reserved-operator collision in inspect (also before establishment or resume) and apply before any plan, backup or write",
    [OWNER_STEP]: "reads the step-57 version before refusing account IDs the account operations cannot use",
    [ACCOUNT_ACTS]: "refuses account IDs the account operations cannot use in inspect and apply before any plan, backup or write",
    [REPAIR_ACTS]: "verifies the evidence of a project ID repair before it reports a completed upgrade",
    [OWNERSHIP]: "takes both locks and recognises the state as the project ID repair does" },
  [OWNERSHIP]: { [OPERATOR_STEP]: "keeps the priority of a reserved-operator collision when it names the next step of an untrusted database",
    [OWNER_STEP]: "reads the step-57 version before it names a refused opening as an owner continuity failure" },
  [REPAIR]: { [OWNERSHIP]: "takes both locks and recognises the state as the upgrade does",
    [REPAIR_LINKS]: "inspects the references for the plan and rewrites them in the one transaction",
    [REPAIR_EVIDENCE]: "writes the evidence last in the one transaction and reads it for replay, listing and outcome",
    [REPAIR_IMPORTS]: "lists the recorded results of completed imports, read-only",
    [REPAIR_PLAN]: "reads the operator's mapping and stores, reads and removes the private plan" },
  [REPAIR_LINKS]: { [REPAIR_INVENTORY]: "takes the tables and columns it may read and rewrite from the inventory, and refuses any other schema" },
  [REPAIR_IMPORTS]: { [REPAIR_EVIDENCE]: "takes the evidence's bounds and mapping type; it is handed the verified pairs" },
  [REPAIR_ACTS]: { [REPAIR_EVIDENCE]: "verifies the evidence and reads the source pairs it records as import origins",
    [IMPORT_ORIGIN_STEP]: "starts its domain at the step that creates the import origins" },
  [RECOVERY_PREDICTION]: { [STORED_TEXT]: "refuses every identifier and ordered text it reads whose stored bytes do not read back exactly" },
  [HUB_OWNERSHIP]: { [STORED_TEXT]: "refuses a stored batch's project or source ID, or a source path, whose stored bytes do not read back exactly, before IDs or ownership are derived from it" },
  [TRANSFER_QUERIES]: { [STORED_TEXT]: "refuses a stored import origin whose historical source or derivation project ID does not read back exactly" },
  [`${SQLITE}/database-validation.ts`]: { [MAPPING_STEP]: "validates the step-51 clock, stamps, parents and journal at version 51",
    [GRANTS_STEP]: "validates the shape of the step-52 grants at version 52", [OPERATOR_STEP]: "validates the reserved operator row and its absence from authority at version 56",
    [OWNER_STEP]: "validates the owner continuity record, its members and the absence of usable owner sessions at version 57",
    [ROLE_STEP]: "validates the shape of the role-set revisions and a revision for every subject holding a grant at version 58",
    [SESSION_STEP]: "validates the shape and the physical capacity of the coordination sessions at version 59",
    [CUTOVER_STEP]: "includes step 61 alongside the claim slot schema",
    [CLAIM_STEP]: "validates the claim slot floor and the shape of every claim slot at version 60",
    [IMPORT_ORIGIN_STEP]: "validates the IDs of every import origin and the one old ID of each project at version 64" },
  [`${SQLITE}/security-maintenance.ts`]: { [MAPPING_STEP]: "plans and applies the step-51 mapping quarantine at target 51",
    [GRANTS_STEP]: "deletes every step-52 grant in the quarantine at target 52", [AUTHORITY_RESET]: "runs the reset statements it shares with the upgrade, in the quarantine's order, at every target",
    [OPERATOR_STEP]: "refuses a reserved-operator collision before establishment or resume changes anything",
    [OPERATOR_ACTS]: "names a reserved-operator collision in auth fence inspect with the upgrade's bounded finding",
    [SESSION_STEP]: "deletes every step-59 coordination session in the quarantine at target 59",
    [REGISTRATION_STEP]: "revokes every step-63 worker registration in the quarantine at target 63",
    [CLAIM_STEP]: "releases every active step-60 claim slot in the quarantine at target 60" },
  [`${SQLITE}/registration-transition-queries.ts`]: { [CLAIM_PORT]: "checks the same live slot at preflight and inside the move or detach" },
  [DIRECTORY]: { [CLAIM_PORT]: "reads the catalog claims at one phase time and batches first expirations", [MAPPING_STEP]: "passes the step-51 gate with the step's version" },
  [GRANTS_READER]: { [GRANTS_STEP]: "passes the step-52 gate with the step's version before reading the grants table" },
  [ACCOUNT_ADMIN]: { [OWNER_STEP]: "passes the step-57 gate with the owner continuity step's version before reading accounts or writing one" },
  [ROLE_ADMIN]: { [ROLE_STEP]: "passes the step-58 gate with the step's version and reads an absent role-set revision as the step defines it" },
  [SESSION_PORT]: { [SESSION_STEP]: "passes the step-59 gate with the step's version and reads a stored row with the step's bindings and limits" },
  [CLAIM_PORT]: { [CUTOVER_STEP]: "reads the observation clock and applies claim audit retention", [CLAIM_STEP]: "passes the step-60 gate with the step's version and reads a stored slot with the step's columns, checks and limits" },
});

const MARKER_TEXT = "account_grants";
/** The only non-test files that may contain the text `account_grants`, each with its reason. */
const GRANTS_TEXT_FILES: Readonly<Record<string, string>> = Object.freeze({
  [`${SQLITE}/account-grants-migration.ts`]: "defines step 52's table, its validation and the quarantine's deletion",
  [`${SQLITE}/authority-upgrade-acts.ts`]: "writes the first admin grant in the upgrade's authority acts",
  [`${SQLITE}/schema-inspection.ts`]: "recognises the table's structure from the catalogue, never its rows",
  [`${SQLITE}/fixtures/schema-rewind.ts`]: "rewinds synthetic step-52 test fixtures",
  // Names the table and its account column only in step 56's guard against binding the reserved operator; it reads no grant.
  [OPERATOR_STEP]: "lists account_grants.account_id among the authority columns that never name the reserved operator",
  // Checks, inside the upgrade transaction, that the authority acts left exactly the admin grant the plan bound before converting the owners.
  [ACCOUNT_ACTS]: "compares the stored grants with the plan's admin decision before converting the owners",
  // The read side of the operations module's unmounted grants adapter. Rule 1 confines its importer to the store.
  [GRANTS_READER]: "reads one account and its stored grants through the store's structural read port",
  // The storage side of the account administration operations; rule 1 confines its importer to the store.
  [ACCOUNT_ADMIN]: "reads an account's stored grants for account.get and whether it or another active human holds installation admin for account.disable",
  // Step 58's triggers on the grants table advance the role-set revisions; its backfill and validation read the grants' subjects.
  [ROLE_STEP]: "defines the triggers on the grants table that advance step 58's role-set revisions, their backfill and validation",
  // The one writer of grants (grant and revoke, with the revision compare-and-set) and their reads; rule 1 confines its importer to the store.
  [ROLE_ADMIN]: "grants and revokes roles as the one writer of the grants table, and reads the stored grants and role sets",
  // The rewrite only compares the scope's project ID, to refuse a mapping that a grant already names; the disposition `refused` is never written.
  [REPAIR_INVENTORY]: "classifies the columns for the project ID repair, which refuses a mapping whose old or new ID a grant names",
});
const REVISIONS_TEXT = "role_revisions";
/** The only non-test files that may contain the text `role_revisions`, each with its reason. */
const ROLE_REVISIONS_TEXT_FILES: Readonly<Record<string, string>> = Object.freeze({
  [ROLE_STEP]: "defines step 58's table, its backfill, guards, grant triggers and validation",
  [`${SQLITE}/schema-inspection.ts`]: "recognises the table's structure from the catalogue, never its rows",
  [`${SQLITE}/fixtures/schema-rewind.ts`]: "rewinds synthetic step-58 test fixtures",
  [ROLE_ADMIN]: "reads a role set's revision for the compare-and-set of grant and revoke",
  [REPAIR_INVENTORY]: "classifies the columns for the project ID repair, which refuses a mapping whose old or new ID a project's role set names",
});
const SESSIONS_TEXT = "coordination_sessions";
/** The only non-test files that may contain the text `coordination_sessions`, each with its reason. */
const COORDINATION_SESSIONS_TEXT_FILES: Readonly<Record<string, string>> = Object.freeze({
  [SESSION_STEP]: "defines step 59's table, its guards, the quarantine's deletion and validation",
  [`${SQLITE}/schema-inspection.ts`]: "recognises the table's structure from the catalogue, never its rows",
  [`${SQLITE}/fixtures/schema-rewind.ts`]: "rewinds synthetic step-59 test fixtures",
  [SESSION_PORT]: "creates, reads, renews, uses, closes, activates and sweeps the sessions through the store's structural port",
  // Saving the authentication policy invalidates, in the same transaction, every session bound to another generation.
  [`${SQLITE}/authentication-queries.ts`]: "deletes every coordination session bound to another authentication generation when it saves the policy, the upgrade's conversion included",
  [REPAIR_INVENTORY]: "classifies the columns for the project ID repair as holding no project ID, so no row is read",
});
const CLAIM_SLOTS_TEXTS = ["registration_claim_observations", "registration_claim_slots", "registration_claim_floor"] as const;
/** The only non-test files that may contain the text `registration_claim_slots` or `registration_claim_floor`, each with its reason. */
const CLAIM_SLOTS_TEXT_FILES: Readonly<Record<string, string>> = Object.freeze({
  [CUTOVER_STEP]: "introduces observations and replaces the slot transition guard",
  [CLAIM_STEP]: "defines step 60's tables, their guards, the release the quarantine and the upgrade run, and validation",
  [`${SQLITE}/schema-inspection.ts`]: "recognises the tables' structure from the catalogue, never their rows",
  [`${SQLITE}/fixtures/schema-rewind.ts`]: "rewinds synthetic step-60 test fixtures",
  [CLAIM_PORT]: "reads, acquires, renews and releases the claim slots and reads the floor through the store's structural port",
  // The upgrade's release of running work counts the slots for its review and checks that none stays active.
  [AUTHORITY_ACTS]: "counts the claim slots in the review and checks after the release that no slot is active",
  [REPAIR_INVENTORY]: "classifies the columns for the project ID repair as holding no project ID, so no row is read",
});
/** The listed non-test importers of a step module. */
const portImporters = (module: string) => module === CLAIM_PORT ? [STORE, DIRECTORY, `${SQLITE}/registration-transition-queries.ts`].sort() : [STORE];
const importersOf = (stepModule: string) => Object.keys(STEP_IMPORTS).filter(file => Object.hasOwn(STEP_IMPORTS[file], stepModule)).sort();
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const RESOLVE_EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];
/** An emitted-style specifier (`./x.js`) that TypeScript resolves to its source. */
const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const repository = resolve(".");

/** `star`: an `export *` or `export * as` re-export, which carries every export of its module without naming one. */
interface ModuleImport { specifier: string; form: string; line: number; star: boolean }
/** Where an entry point's name is written; see {@link nameContext}. */
interface NameOccurrence { name: string; context: string; line: number }

/**
 * Every literal module specifier of a source text, with its form; `names`, when
 * given, also collects each identifier or string literal that is exactly one of
 * the guarded entry points (ENTRY_NAMES), with its context.
 */
function moduleImports(fileName: string, text: string, names?: NameOccurrence[]): ModuleImport[] {
  const kind = /\.[jt]sx$/.test(fileName) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const found: ModuleImport[] = [];
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      found.push({ specifier: node.moduleSpecifier.text, form: "import", line: line(node), star: false });
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const star = !node.exportClause || ts.isNamespaceExport(node.exportClause);
      found.push({ specifier: node.moduleSpecifier.text, form: "re-export", line: line(node), star });
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      found.push({ specifier: node.moduleReference.expression.text, form: "import = require()", line: line(node), star: false });
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      found.push({ specifier: node.argument.literal.text, form: "import() type", line: line(node), star: false });
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression, first = node.arguments[0];
      const form = callee.kind === ts.SyntaxKind.ImportKeyword ? "import()" : ts.isIdentifier(callee) && callee.text === "require" ? "require()" : undefined;
      if (form && first && ts.isStringLiteralLike(first)) found.push({ specifier: first.text, form, line: line(node), star: false });
    }
    if (names && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && ENTRY_NAMES.has(node.text)) {
      names.push({ name: node.text, context: nameContext(source, node), line: line(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function realOrSelf(path: string): string { try { return realpathSync(path); } catch { return path; } }

/*
 * Disk lookups, each made once per path. The scan resolves every one of a few
 * thousand imports against every step module; uncached, that repeated
 * the same existence and real-path checks for each module (over half a million
 * calls, most of the scan's time). Neither the repository nor any path a fixture
 * names under it changes while this file runs, so a cached answer is the answer.
 */
const existingReals = new Map<string, ReadonlySet<string>>(), targetReals = new Map<string, string>();
/** The real path of every file that `base` names on disk, as written or with its script extension swapped, under each resolved extension. */
function realsOnDisk(base: string): ReadonlySet<string> {
  let reals = existingReals.get(base);
  if (!reals) {
    reals = new Set([base, base.replace(SCRIPT_EXTENSION, "")].flatMap(candidate => RESOLVE_EXTENSIONS.map(extension => candidate + extension))
      .filter(path => existsSync(path)).map(realOrSelf));
    existingReals.set(base, reals);
  }
  return reals;
}
function targetReal(target: string): string {
  let real = targetReals.get(target);
  if (real === undefined) { real = realOrSelf(join(repository, target)); targetReals.set(target, real); }
  return real;
}

/** Whether a literal specifier written in `fromFile` (repository-relative) resolves to `target` (repository-relative). */
function reaches(fromFile: string, specifier: string, target: string): boolean {
  let base: string;
  if (specifier.startsWith("file:")) { try { base = fileURLToPath(specifier); } catch { return false; } }
  else if (specifier === "@" || specifier.startsWith("@/")) base = join(repository, "src", specifier.slice(2));
  else if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) base = resolve(repository, dirname(fromFile), specifier);
  else if (isAbsolute(specifier)) base = resolve(specifier);
  else return false;
  // Lexically, as written (this also covers in-memory fixtures), then by real path on disk.
  const name = relative(repository, base).split(sep).join(posix.sep);
  const targetBase = target.replace(SCRIPT_EXTENSION, "");
  if (name === target || name.replace(SCRIPT_EXTENSION, "") === targetBase) return true;
  return realsOnDisk(base).has(targetReal(target));
}

/** Imports of a step module, each with the module it resolves to. */
function stepImportEntries(fileName: string, text: string, imports = moduleImports(fileName, text)): Array<ModuleImport & { module: string }> {
  return imports.flatMap(entry => STEP_MODULES.filter(step => reaches(fileName, entry.specifier, step)).map(module => ({ ...entry, module })));
}
/** Imports of a step module. */
function stepImports(fileName: string, text: string): string[] {
  return stepImportEntries(fileName, text).map(entry => `${entry.form} of ${entry.specifier} at line ${entry.line}`);
}
/** Imports of a step module that STEP_IMPORTS does not permit for this importer. */
function stepFindings(fileName: string, text: string, entries = stepImportEntries(fileName, text)): string[] {
  return entries.filter(entry => !Object.hasOwn(STEP_IMPORTS[fileName] ?? {}, entry.module))
    .map(entry => `${entry.form} of ${entry.specifier} (${entry.module}) at line ${entry.line}`);
}

function sources(): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name)) && !TEST_FILE.test(entry.name)) files.push(path);
    }
  };
  walk(join(repository, "src"));
  return files.map(file => relative(repository, file).split(sep).join("/")).sort();
}

interface ScannedSource { file: string; text: string; imports: ModuleImport[]; steps: Array<ModuleImport & { module: string }>; names: readonly NameOccurrence[] }
let scanned: ScannedSource[] | undefined;
/** Every non-test source file under `src/`, read and parsed once for every rule of this file. */
function scan(): ScannedSource[] {
  scanned ??= sources().map(file => {
    const text = readFileSync(join(repository, file), "utf8"), names: NameOccurrence[] = [], imports = moduleImports(file, text, names);
    return { file, text, imports, steps: stepImportEntries(file, text, imports), names };
  });
  return scanned;
}


/*
 * Rule 3: the mounted entry points of the upgrade, the establishment with a
 * backup and the ordinary admission.
 */
const UPGRADE_COMPOSITION = "src/server/bootstrap/upgrade-maintenance.ts", UPGRADE_RUNNER = "src/cli/upgrade.ts", CLI_ENTRY = "src/cli/index.ts";
const BOOTSTRAP_FENCE = "src/server/bootstrap/security-maintenance.ts", FENCE_COMMAND = "src/cli/security-fence.ts";
const PROTECTED_FIXTURE = `${SQLITE}/fixtures/protected-security.ts`;
const SQLITE_FENCE = `${SQLITE}/security-maintenance.ts`, SQLITE_UPGRADE = `${SQLITE}/upgrade-maintenance.ts`, SQLITE_API = `${SQLITE}/index.ts`;
const SQLITE_ADMISSION = `${SQLITE}/ordinary-admission.ts`, OWNED = `${SQLITE}/owned-database.ts`;
const BINDING = `${SQLITE}/backup-binding.ts`, SCRATCH = `${SQLITE}/maintenance-scratch.ts`, REHEARSAL = `${SQLITE}/maintenance-rehearsal.ts`, FENCE = `${SQLITE}/security-fence.ts`;
const MAINTENANCE_BACKUP = "src/server/bootstrap/maintenance-backup.ts", UPGRADE_PLAN = `${SQLITE}/upgrade-plan.ts`;
const BACKUPS_API = "src/server/modules/backups/index.ts", REPAIR_SCHEDULES = "src/server/modules/backups/project-id-repair-schedules.ts";
/** The only importers of the upgrade's composition and its runner. */
const MOUNTED_IMPORTERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [UPGRADE_COMPOSITION]: [UPGRADE_RUNNER, PROTECTED_FIXTURE],
  [UPGRADE_RUNNER]: [CLI_ENTRY],
});
/**
 * The only places a non-test file may write each entry point: file, then the
 * contexts allowed there (see {@link nameContext}). Every pair is one the tree
 * uses today.
 */
const ENTRY_OCCURRENCES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = Object.freeze({
  establishSecurityFenceWithBackup: { [BOOTSTRAP_FENCE]: ["declaration"], [FENCE_COMMAND]: ["import", "body of runSecurityFenceCommand"],
    [PROTECTED_FIXTURE]: ["import", "body of openProtectedUpgradeFixture"] },
  establishSqliteSecurityFence: { [SQLITE_FENCE]: ["declaration"], [SQLITE_API]: ["re-export"], [BOOTSTRAP_FENCE]: ["import", "body of establishSecurityFenceWithBackup"] },
  inspectSqliteUpgrade: { [SQLITE_UPGRADE]: ["declaration"], [SQLITE_API]: ["re-export"], [UPGRADE_COMPOSITION]: ["import", "body of inspectUpgrade"] },
  applySqliteUpgrade: { [SQLITE_UPGRADE]: ["declaration"], [SQLITE_API]: ["re-export"], [UPGRADE_COMPOSITION]: ["import", "body of applyUpgrade"] },
  runUpgradeCommand: { [UPGRADE_RUNNER]: ["declaration"], [CLI_ENTRY]: ["import", "body of main"] },
  // The offline project ID inspection: one function per layer, none of them the upgrade's.
  inspectSqliteProjectIds: { [SQLITE_UPGRADE]: ["declaration"], [SQLITE_API]: ["re-export"], [UPGRADE_COMPOSITION]: ["import", "body of inspectUpgradeProjectIds"] },
  inspectUpgradeProjectIds: { [UPGRADE_COMPOSITION]: ["declaration"], [UPGRADE_RUNNER]: ["import", "body of runProjectIdsCommand"] },
  runProjectIdsCommand: { [UPGRADE_RUNNER]: ["declaration"], [CLI_ENTRY]: ["import", "body of main"] },
  // The offline project ID repair: again one function per layer for each command, from the same runner.
  inspectSqliteProjectIdRepair: { [REPAIR]: ["declaration"], [SQLITE_API]: ["re-export"], [UPGRADE_COMPOSITION]: ["import", "body of inspectProjectIdRepair"] },
  applySqliteProjectIdRepair: { [REPAIR]: ["declaration"], [SQLITE_API]: ["re-export"], [UPGRADE_COMPOSITION]: ["import", "body of applyProjectIdRepair"] },
  inspectSqliteProjectIdImports: { [REPAIR]: ["declaration"], [SQLITE_API]: ["re-export"], [UPGRADE_COMPOSITION]: ["import", "body of inspectProjectIdImports"] },
  inspectProjectIdRepair: { [UPGRADE_COMPOSITION]: ["declaration"], [UPGRADE_RUNNER]: ["import", "body of runProjectIdsCommand"] },
  applyProjectIdRepair: { [UPGRADE_COMPOSITION]: ["declaration"], [UPGRADE_RUNNER]: ["import", "body of runProjectIdsCommand"] },
  inspectProjectIdImports: { [UPGRADE_COMPOSITION]: ["declaration"], [UPGRADE_RUNNER]: ["import", "body of runProjectIdsCommand"] },
  // Its schedule reader: handed to the repair by the composition's one module-level callback.
  inspectProjectIdRepairSchedules: { [REPAIR_SCHEDULES]: ["declaration"], [BACKUPS_API]: ["re-export"], [UPGRADE_COMPOSITION]: ["import", "module level"] },
  // Its writes: the rewrite, then the evidence, only as the acts of the transaction that only its apply runs, rehearsed and live.
  repairTransaction: { [REPAIR]: ["declaration", "body of executeRepair"] },
  repairActs: { [REPAIR]: ["declaration", "body of repairTransaction"] },
  rewriteProjectIdLinks: { [REPAIR_LINKS]: ["declaration"], [REPAIR]: ["import", "body of repairActs"] },
  writeRepairEvidence: { [REPAIR_EVIDENCE]: ["declaration"], [REPAIR]: ["import", "body of repairActs"] },
  // The import origins it leaves to the upgrade: written by one act of the last domain. The upgrade itself only asks for the evidence.
  REPAIR_ORIGIN_ACT_DOMAIN: { [REPAIR_ACTS]: ["module level"], [UPGRADE_PLAN]: ["import", "module level"] },
  executeRecord: { [REPAIR_ACTS]: ["declaration", "module level"] },
  requireRepairEvidence: { [REPAIR_ACTS]: ["declaration", "body of proposeOrigins", "body of executeRecord"], [SQLITE_UPGRADE]: ["import", "body of inspectSqliteUpgrade", "body of applyUpgrade"] },
  // The inspection-only ownership of the upgrade and the repair.
  acquireMaintenanceOwnership: { [OWNERSHIP]: ["declaration"], [SQLITE_UPGRADE]: ["import", "body of inspectSqliteUpgrade", "body of inspectSqliteProjectIds", "body of applyUpgrade"],
    [REPAIR]: ["import", "body of inspectSqliteProjectIdRepair", "body of inspectSqliteProjectIdImports", "body of applyRepair"] },
  // The writable reopening of an inspection-only owner: the upgrade's apply and the repair's alone.
  enableVerifiedWrites: { [OWNED]: ["signature of OwnedSqliteDatabase.enableVerifiedWrites"], [SQLITE_UPGRADE]: ["body of applyUpgrade"], [REPAIR]: ["body of executeRepair"] },
  // So are the pending witness before it, the observer it registers and the witness that confirms the result.
  beginUpgrade: { [FENCE]: ["signature of SecurityFence.beginUpgrade"], [SQLITE_UPGRADE]: ["body of applyUpgrade"], [REPAIR]: ["body of executeRepair"] },
  registerUpgradeObserver: { [FENCE]: ["signature of SecurityFence.registerUpgradeObserver"], [SQLITE_UPGRADE]: ["body of applyUpgrade"], [REPAIR]: ["body of executeRepair"] },
  upgradeReceipt: { [FENCE]: ["signature of SecurityFence.upgradeReceipt"], [SQLITE_UPGRADE]: ["body of applyUpgrade"], [REPAIR]: ["body of executeRepair"] },
  maintenanceTransaction: { [FENCE]: ["signature of SecurityFence.maintenanceTransaction"], [SQLITE_FENCE]: ["body of maintenance"], [REHEARSAL]: ["body of rehearseMaintenance"],
    [SQLITE_UPGRADE]: ["body of applyUpgrade"], [REPAIR]: ["body of executeRepair"] },
  // The composition of the bound backup: one call for each of the three runs that take one.
  controllerMaintenanceBackup: { [MAINTENANCE_BACKUP]: ["declaration"], [UPGRADE_COMPOSITION]: ["import", "body of applyUpgrade", "body of applyProjectIdRepair"],
    [BOOTSTRAP_FENCE]: ["import", "body of establishSecurityFenceWithBackup"] },
  assertOrdinaryAdmission: { [SQLITE_ADMISSION]: ["declaration"], [OWNED]: ["import", "body of OwnedSqliteDatabase.constructor"] },
  // The rehearsal: from a bound backup to one armed transaction on a copy of it, each link used in one place.
  bindMaintenanceBackup: { [BINDING]: ["declaration", "body of takeBoundBackup"], [SQLITE_FENCE]: ["import", "body of establishSqliteSecurityFence"], [SQLITE_UPGRADE]: ["import", "body of applyUpgrade"],
    [REPAIR]: ["import", "body of executeRepair"] },
  rehearseMaintenance: { [REHEARSAL]: ["declaration"], [SQLITE_FENCE]: ["import", "body of maintenance"], [SQLITE_UPGRADE]: ["import", "body of applyUpgrade"], [REPAIR]: ["import", "body of executeRepair"] },
  withScratchDatabase: { [SCRATCH]: ["declaration"], [REHEARSAL]: ["import", "body of rehearseMaintenance"] },
  claimBoundSnapshot: { [BINDING]: ["declaration"], [SCRATCH]: ["import", "body of withScratchDatabase"] },
  claimScratchDatabase: { [SCRATCH]: ["declaration"], [FENCE]: ["import", "body of SecurityFence.registerRehearsalObserver"] },
  registerRehearsalObserver: { [FENCE]: ["signature of SecurityFence.registerRehearsalObserver"], [REHEARSAL]: ["body of rehearseMaintenance"] },
  // Module level: its class and the registry of armed connections.
  MaintenanceEpoch: { [FENCE]: ["module level", "body of SecurityFence.registerMaintenanceObserver", "body of SecurityFence.registerUpgradeObserver", "body of SecurityFence.registerRehearsalObserver"] },
});
const ENTRY_NAMES: ReadonlySet<string> = new Set(Object.keys(ENTRY_OCCURRENCES));
/** Modules that define or re-export an entry point: an `export *` of one would carry it without naming it. */
const ENTRY_CARRIERS = Object.freeze([BOOTSTRAP_FENCE, SQLITE_FENCE, SQLITE_UPGRADE, SQLITE_API, SQLITE_ADMISSION, UPGRADE_COMPOSITION, UPGRADE_RUNNER, BINDING, SCRATCH, REHEARSAL, FENCE,
  REPAIR, OWNERSHIP, REPAIR_LINKS, REPAIR_EVIDENCE, REPAIR_ACTS, MAINTENANCE_BACKUP, BACKUPS_API, REPAIR_SCHEDULES]);
/**
 * The context of a name: `string literal`; `import` or `aliased import` (an
 * import specifier with `as`); `re-export`, `aliased export` or `local export`
 * (an export specifier with a module, with `as`, or without a module);
 * `declaration` (the name of a top-level function declaration); `body of F`
 * (anywhere inside the body of the top-level function declaration F, nested
 * functions included); `signature of F`; `body of C.m` (inside member `m` of
 * the top-level class C, `constructor` for its constructor); otherwise
 * `module level`.
 */
function nameContext(source: ts.SourceFile, node: ts.Identifier | ts.StringLiteralLike): string {
  if (ts.isStringLiteralLike(node)) return "string literal";
  const parent = node.parent;
  if (ts.isImportSpecifier(parent)) return parent.propertyName ? "aliased import" : "import";
  if (ts.isExportSpecifier(parent)) return parent.propertyName ? "aliased export" : parent.parent.parent.moduleSpecifier ? "re-export" : "local export";
  if (ts.isFunctionDeclaration(parent) && parent.name === node && parent.parent === source) return "declaration";
  let top: ts.Node = node;
  while (top.parent && top.parent !== source) top = top.parent;
  if (ts.isFunctionDeclaration(top) && top.name) {
    return top.body && node.pos >= top.body.pos && node.end <= top.body.end ? `body of ${top.name.text}` : `signature of ${top.name.text}`;
  }
  if (ts.isClassDeclaration(top) && top.name) {
    let member: ts.Node = node;
    while (member.parent && member.parent !== top) member = member.parent;
    if (ts.isConstructorDeclaration(member) || ts.isMethodDeclaration(member)) {
      const name = ts.isConstructorDeclaration(member) ? "constructor" : member.name.getText(source);
      return member.body && node.pos >= member.body.pos && node.end <= member.body.end ? `body of ${top.name.text}.${name}` : `signature of ${top.name.text}.${name}`;
    }
  }
  return "module level";
}
/** Imports of the upgrade's composition or runner that MOUNTED_IMPORTERS does not permit. */
function mountedImportFindings(fileName: string, imports: readonly ModuleImport[]): string[] {
  return imports.flatMap(entry => Object.entries(MOUNTED_IMPORTERS).filter(([module, importers]) => !importers.includes(fileName) && reaches(fileName, entry.specifier, module))
    .map(([module]) => `${entry.form} of ${entry.specifier} (${module}) at line ${entry.line}`));
}
/** Entry points written where ENTRY_OCCURRENCES does not allow, and `export *` of a module that carries one. */
function entryNameFindings(fileName: string, names: readonly NameOccurrence[], imports: readonly ModuleImport[]): string[] {
  return [
    ...names.filter(entry => !(ENTRY_OCCURRENCES[entry.name]?.[fileName] ?? []).includes(entry.context)).map(entry => `${entry.name} (${entry.context}) at line ${entry.line}`),
    ...imports.filter(entry => entry.star).flatMap(entry => ENTRY_CARRIERS.filter(module => reaches(fileName, entry.specifier, module))
      .map(module => `export * of ${entry.specifier} (${module}) at line ${entry.line}`)),
  ];
}

/*
 * Rule 4: every opening of the database, classified. `ordinary` openings pass
 * the admission check (the store, which constructs its own ordinary owner, and
 * the read-only remote recovery inspection); `maintenance` openings must keep
 * working on a database that needs the upgrade (fence maintenance, the
 * upgrade, whole-installation backup creation, snapshot verification and
 * restore); `ownership` is the owner's own machinery; `test support` is a
 * fixture under `src/`. The key is file, kind, context and the argument text
 * without whitespace. `SqliteStateStore.open` is the ordinary opening of an
 * entry point that holds the controller lock (it may recover a prepared E1);
 * it constructs the store with its own ordinary owner.
 */
type OpeningKind = "SqliteStateStore" | "SqliteStateStore.open" | "OwnedSqliteDatabase" | "better-sqlite3" | "acquireDatabaseOwnership";
type OpeningClass = "ordinary" | "maintenance" | "ownership" | "test support";
interface Opening { file: string; kind: OpeningKind; context: string; args: string }
const OPENINGS: ReadonlyArray<Opening & { class: OpeningClass; why: string }> = Object.freeze([
  { file: "src/cli/auth-management.ts", kind: "SqliteStateStore.open", context: "body of runAuthCommand", args: "paths.databasePath,lock", class: "ordinary", why: "auth status, token and mode" },
  { file: "src/cli/auth-management.ts", kind: "SqliteStateStore.open", context: "body of runProviderCommand", args: "paths.databasePath,lock", class: "ordinary", why: "auth provider administration" },
  { file: "src/server/bootstrap/offline-worker-recovery.ts", kind: "SqliteStateStore.open", context: "body of runOfflineWorkerRecovery", args: "databasePath,lock", class: "ordinary", why: "remote reconcile" },
  { file: "src/server/bootstrap/offline-backups.ts", kind: "OwnedSqliteDatabase", context: "body of runOfflineBackup", args: "paths.databasePath", class: "maintenance", why: "offline whole-installation backup create" },
  { file: "src/cli/knowledge-management.ts", kind: "SqliteStateStore.open", context: "body of runHubImportExecuteCommand", args: "paths.databasePath,lock", class: "ordinary", why: "knowledge execute-import" },
  { file: "src/cli/mcp-config.ts", kind: "SqliteStateStore.open", context: "body of currentMode", args: "paths.databasePath,lock", class: "ordinary", why: "config mcp of a stopped controller" },
  { file: "src/cli/sandbox.ts", kind: "SqliteStateStore.open", context: "body of prepareSandboxInstallation", args: "paths.databasePath,lock", class: "ordinary", why: "the sandbox's fresh store" },
  { file: "src/cli/session-describe.ts", kind: "SqliteStateStore.open", context: "body of withOfflineRuntime", args: "paths.databasePath,lock", class: "ordinary", why: "lock-first offline session description, project reads and doctor after restore-handoff admission" },
  { file: "src/cli/session-describe.ts", kind: "SqliteStateStore.open", context: "body of runLockFirstMutation", args: "paths.databasePath,lock", class: "ordinary", why: "lock-first offline write (thread D2b-2, accounts D3-1a) after restore-handoff admission" },
  { file: "src/cli/session-describe.ts", kind: "SqliteStateStore.open", context: "body of runOfflineProviderMutation", args: "paths.databasePath,lock", class: "ordinary", why: "lock-first offline account enroll and recover (D3-1d) under the controller lock runLockFirstMutation acquired, after restore-handoff admission" },
  { file: "src/server/controller-backup.ts", kind: "better-sqlite3", context: "body of createControllerBackup", args: "databaseFile,{fileMustExist:true}", class: "maintenance", why: "the backup's own snapshot copy" },
  { file: "src/server/controller-backup.ts", kind: "acquireDatabaseOwnership", context: "body of restoreControllerBackup", args: "databasePath", class: "maintenance", why: "offline restore" },
  { file: "src/server/controller-storage.ts", kind: "SqliteStateStore.open", context: "body of openControllerStore", args: "databasePath,controllerLock", class: "ordinary", why: "controller start" },
  { file: "src/server/controller-storage.ts", kind: "SqliteStateStore.open", context: "body of openCurrentControllerStore", args: "databasePath,controllerLock", class: "ordinary", why: "service install's pre-bootstrap" },
  { file: `${SQLITE}/backup-binding.ts`, kind: "better-sqlite3", context: "body of bindMaintenanceBackup", args: "file,{readonly:true,fileMustExist:true}", class: "maintenance", why: "reads the maintenance backup's copy" },
  { file: `${SQLITE}/backup-validation.ts`, kind: "better-sqlite3", context: "body of validateSnapshot", args: "path,{readonly:true,fileMustExist:true}", class: "maintenance", why: "snapshot verification" },
  { file: `${SQLITE}/backup-validation.ts`, kind: "better-sqlite3", context: "body of stageVerifiedBackup", args: "path,{fileMustExist:true}", class: "maintenance", why: "restore staging" },
  { file: SCRATCH, kind: "better-sqlite3", context: "body of withScratchDatabase", args: "file,{fileMustExist:true}", class: "maintenance", why: "the disposable copy a maintenance rehearsal made itself" },
  { file: OWNED, kind: "better-sqlite3", context: "body of closeUnverified", args: "path,{readonly:true,fileMustExist:true}", class: "ownership", why: "shields of the verified writable transition" },
  { file: OWNED, kind: "acquireDatabaseOwnership", context: "body of OwnedSqliteDatabase.constructor", args: "path,{inspectOnly:true}", class: "ownership", why: "inspection-only ownership" },
  { file: OWNED, kind: "acquireDatabaseOwnership", context: "body of OwnedSqliteDatabase.constructor", args: "path", class: "ownership", why: "ordinary ownership" },
  { file: OWNED, kind: "better-sqlite3", context: "body of OwnedSqliteDatabase.constructor", args: "this.ownership.path,{readonly:true,fileMustExist:true}", class: "ownership", why: "the read-only inspection connection, where the admission runs" },
  { file: OWNED, kind: "better-sqlite3", context: "body of OwnedSqliteDatabase.enableWrites", args: "this.ownership.path,{fileMustExist:true}", class: "ownership", why: "writable reopen after the inspection" },
  { file: OWNED, kind: "better-sqlite3", context: "body of OwnedSqliteDatabase.enableVerifiedWrites", args: "path,{readonly:true,fileMustExist:true}", class: "ownership", why: "the guard of the verified writable transition" },
  { file: OWNED, kind: "better-sqlite3", context: "body of OwnedSqliteDatabase.enableVerifiedWrites", args: "path,{fileMustExist:true}", class: "ownership", why: "the verified writable reopen" },
  { file: `${SQLITE}/remote-connection-inspection.ts`, kind: "OwnedSqliteDatabase", context: "body of openRemoteRecoveryInspection", args: "path,false,undefined,{inspectOnly:true,ordinary:true}", class: "ordinary", why: "the read-only remote recovery inspection" },
  { file: `${SQLITE}/schema-inspection.ts`, kind: "better-sqlite3", context: "body of knownStructure", args: "\":memory:\"", class: "ownership", why: "the in-memory reference schema, no file" },
  { file: SQLITE_FENCE, kind: "OwnedSqliteDatabase", context: "body of maintenance", args: "paths.databasePath,false,version", class: "maintenance", why: "auth fence inspect, establish and resume" },
  { file: `${SQLITE}/sqlite-state-store.ts`, kind: "OwnedSqliteDatabase", context: "body of SqliteStateStore.constructor", args: "databasePath,true,undefined,{ordinary:true}", class: "ordinary", why: "the store's own owner" },
  { file: `${SQLITE}/sqlite-state-store.ts`, kind: "OwnedSqliteDatabase", context: "body of SqliteStateStore.open", args: "databasePath,true,undefined,{ordinary:true,recovery:{controllerLock}}", class: "ordinary", why: "the store's own owner, with prepared recovery under the caller's controller lock" },
  { file: `${SQLITE}/sqlite-state-store.ts`, kind: "SqliteStateStore", context: "body of SqliteStateStore.open", args: "databasePath,newOwnedSqliteDatabase(databasePath,true,undefined,{ordinary:true,recovery:{controllerLock}}),connectionOptions", class: "ordinary", why: "the lock-holding ordinary opening" },
  { file: OWNERSHIP, kind: "OwnedSqliteDatabase", context: "body of acquireMaintenanceOwnership", args: "paths.databasePath,false,target,{inspectOnly:true}", class: "maintenance", why: "upgrade inspect and apply, project-ids inspect, apply and imports" },
  { file: "src/server/modules/backups/remote-rebind.ts", kind: "acquireDatabaseOwnership", context: "body of rebindRemoteBackup", args: "input.databasePath,{inspectOnly:true,inspect}", class: "maintenance", why: "remote rebind, which opens no SQLite connection" },
  { file: "src/server/restore-requests.ts", kind: "acquireDatabaseOwnership", context: "body of executeControllerRestoreRequest", args: "databasePath", class: "maintenance", why: "restore execution" },
  { file: `${SQLITE}/fixtures/attachment-crash-worker.ts`, kind: "OwnedSqliteDatabase", context: "module level", args: "database,true,undefined,{ordinary:true}", class: "test support", why: "crash worker" },
  { file: `${SQLITE}/fixtures/attachment-crash-worker.ts`, kind: "SqliteStateStore", context: "module level", args: "database,owned", class: "test support", why: "crash worker" },
  { file: `${SQLITE}/fixtures/initialization-crash-worker.ts`, kind: "OwnedSqliteDatabase", context: "module level", args: "process.argv[2],true", class: "test support", why: "interrupted creation" },
  { file: `${SQLITE}/fixtures/ownership-worker.ts`, kind: "OwnedSqliteDatabase", context: "module level", args: "process.argv[2]!", class: "test support", why: "ownership worker" },
  { file: `${SQLITE}/fixtures/released-schema.ts`, kind: "OwnedSqliteDatabase", context: "body of createFencedDatabase", args: "databasePath,true,target,{ordinary:true}", class: "test support", why: "versioned fixture creation" },
  { file: `${SQLITE}/fixtures/released-schema.ts`, kind: "SqliteStateStore", context: "body of openStoreAt", args: "databasePath,newOwnedSqliteDatabase(databasePath,false,target,{ordinary:true})", class: "test support", why: "the test-side store at an explicit target" },
  { file: `${SQLITE}/fixtures/released-schema.ts`, kind: "OwnedSqliteDatabase", context: "body of openStoreAt", args: "databasePath,false,target,{ordinary:true}", class: "test support", why: "the test-side store at an explicit target" },
  { file: `${SQLITE}/fixtures/prepared-recovery-child.ts`, kind: "SqliteStateStore.open", context: "module level", args: "databasePath,lock", class: "test support", why: "prepared recovery crash child" },
  { file: `${SQLITE}/fixtures/restore-crash-worker.ts`, kind: "OwnedSqliteDatabase", context: "module level", args: "database", class: "test support", why: "restore crash worker" },
  { file: `${SQLITE}/fixtures/schema-rewind.ts`, kind: "better-sqlite3", context: "body of definitionsAt", args: "\":memory:\"", class: "test support", why: "the in-memory reference tables of the synthetic rewinds, no file" },
  { file: `${SQLITE}/fixtures/security-fence-child.ts`, kind: "SqliteStateStore", context: "module level", args: "path!", class: "test support", why: "fence crash child" },
  { file: "src/server/modules/backups/fixtures/handoff-crash-worker.ts", kind: "SqliteStateStore", context: "module level", args: "database", class: "test support", why: "handoff crash worker" },
  { file: "src/server/modules/remote-verification/fixtures/remote-worker-process.ts", kind: "SqliteStateStore", context: "module level", args: "databasePath", class: "test support", why: "remote worker process" },
  { file: "src/server/modules/operations/knowledge-writes-fixture.ts", kind: "SqliteStateStore", context: "body of knowledgeFixture", args: "paths.databasePath", class: "test support", why: "thread write fixture, opened again on each reopen" },
  { file: "src/server/unmanaged-sqlite-fixture.ts", kind: "better-sqlite3", context: "body of unmanagedFixtureDatabase", args: "filename,options", class: "test support", why: "unmanaged fixture connections" },
]);
const openingKey = (opening: Opening) => `${opening.file} | ${opening.kind} | ${opening.context} | ${opening.args}`;
/**
 * Every opening of a source text: `new SqliteStateStore(...)`,
 * `new OwnedSqliteDatabase(...)`, `new X(...)` or `X(...)` where X is the
 * file's value import of `better-sqlite3`, and `acquireDatabaseOwnership(...)`.
 */
function openings(fileName: string, text: string): Opening[] {
  const kind = /\.[jt]sx$/.test(fileName) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const drivers = new Set<string>(), found: Opening[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier) && statement.moduleSpecifier.text === "better-sqlite3"
      && statement.importClause?.name && !statement.importClause.isTypeOnly) drivers.add(statement.importClause.name.text);
  }
  const context = (node: ts.Node) => nodeContext(source, node);
  const args = (list: ts.NodeArray<ts.Expression> | undefined) => (list ?? []).map(argument => argument.getText(source)).join(",").replace(/\s+/g, "");
  const visit = (node: ts.Node) => {
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const kindOf: OpeningKind | undefined = ts.isNewExpression(node) && (name === "SqliteStateStore" || name === "OwnedSqliteDatabase") ? name
        : drivers.has(name) ? "better-sqlite3" : ts.isCallExpression(node) && name === "acquireDatabaseOwnership" ? "acquireDatabaseOwnership" : undefined;
      if (kindOf) found.push({ file: fileName, kind: kindOf, context: context(node), args: args(node.arguments) });
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === "SqliteStateStore" && node.expression.name.text === "open") {
      found.push({ file: fileName, kind: "SqliteStateStore.open", context: context(node), args: args(node.arguments) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
/** The context of any node, as {@link nameContext} gives it for a name that is not an import, export or declaration. */
function nodeContext(source: ts.SourceFile, node: ts.Node): string {
  let top: ts.Node = node;
  while (top.parent && top.parent !== source) top = top.parent;
  if (ts.isFunctionDeclaration(top) && top.name) return top.body && node.pos >= top.body.pos && node.end <= top.body.end ? `body of ${top.name.text}` : `signature of ${top.name.text}`;
  if (ts.isClassDeclaration(top) && top.name) {
    let member: ts.Node = node;
    while (member.parent && member.parent !== top) member = member.parent;
    if (ts.isConstructorDeclaration(member)) return `body of ${top.name.text}.constructor`;
    if (ts.isMethodDeclaration(member)) return `body of ${top.name.text}.${member.name.getText(source)}`;
  }
  return "module level";
}

const temporary: string[] = [];
afterEach(() => { for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true }); });
const UNSUPPORTED = "Unsupported schema target.";
const message = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } throw new Error("expected a refusal"); };
const HANDOFF = { preflight: () => undefined, acknowledge: () => undefined };
const UNUSED_BACKUP = async (): Promise<never> => { throw new Error("fixture backup must not run"); };
const UNUSED_SCHEDULES = (): never => { throw new Error("fixture schedules must not be read"); };

describe("schema entry points", () => {
  it("supports 64, keeps the fence base at 49 and refuses 65 at every public entry point, before any lock or file", async () => {
    expect(SUPPORTED_SCHEMA_VERSION).toBe(64);
    expect(SECURITY_FENCE_SCHEMA_VERSION).toBe(49);
    expect(schemaTarget()).toBe(64);
    const root = mkdtempSync(join(tmpdir(), "schema-entry-")); temporary.push(root);
    const paths = resolveAppPaths(join(root, "data"));
    const memory = new Database(":memory:");
    try {
      const refusals = {
        schemaTarget: () => schemaTarget(65),
        initializeSchema: () => initializeSchema(memory, undefined, undefined, { target: 65 }),
        inspectSchema: () => inspectSchema(memory, 65),
        OwnedSqliteDatabase: () => new OwnedSqliteDatabase(paths.databasePath, true, 65),
        maintainSqliteSecurityFence: () => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 65),
        quarantineAuthority: () => quarantineAuthority(memory, "receipt", "token", 65),
        parseManifest: () => parseManifest({}, 65),
        upgradeTarget: () => upgradeTarget(65),
        inspectSqliteUpgrade: () => inspectSqliteUpgrade(paths, 65),
        inspectSqliteProjectIds: () => inspectSqliteProjectIds(paths, {}, 65),
        applySqliteUpgrade: () => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, UNUSED_BACKUP, 65),
        inspectSqliteProjectIdRepair: () => inspectSqliteProjectIdRepair(paths, { mappingFile: join(root, "absent.json") }, UNUSED_SCHEDULES, 65),
        applySqliteProjectIdRepair: () => applySqliteProjectIdRepair(paths, { expect: "0".repeat(64) }, UNUSED_BACKUP, UNUSED_SCHEDULES, 65),
        inspectSqliteProjectIdImports: () => inspectSqliteProjectIdImports(paths, {}, 65),
        establishSqliteSecurityFence: () => establishSqliteSecurityFence(paths, { action: "establish", expect: "0".repeat(64) }, HANDOFF, UNUSED_BACKUP, 65),
      };
      for (const [entry, refusal] of Object.entries(refusals)) expect(message(refusal), entry).toBe(UNSUPPORTED);
      expect(memory.prepare("SELECT count(*) FROM sqlite_master").pluck().get()).toBe(0);
      // Nothing was created: no data or state directory, no lock.
      expect(existsSync(paths.dataDirectory)).toBe(false);
      expect(existsSync(paths.stateDirectory)).toBe(false);
    } finally { memory.close(); }
  });

  it("arms a rehearsal only on a copy it opened itself from an accepted backup", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "schema-entry-"))); temporary.push(root);
    const live = join(root, "state.sqlite3"), database = new Database(live);
    try {
      // Any other connection is refused, whatever file it holds.
      expect(() => SecurityFence.registerRehearsalObserver(database, SUPPORTED_SCHEMA_VERSION)).toThrow("outside its transaction protocol (unowned)");
      expect(() => SecurityFence.maintenanceTransaction(database, () => undefined)).toThrow("outside its transaction protocol (unowned)");
      // A value merely shaped like a bound backup copies nothing.
      expect(message(() => withScratchDatabase(live, { root }, () => undefined))).toBe("The maintenance rehearsal stopped (io).");
      expect(existsSync(rehearsalRoot(live))).toBe(false);
    } finally { database.close(); }
  });

  it("finds no step-module import outside its listed pairs; only the store imports the directory, the grants reader, the account administration port, the role administration port, and the coordination session port. The catalog and registration writer share the claim slot reader", () => {
    const scanned = scan();
    expect(scanned.length).toBeGreaterThan(100);
    expect(scanned.flatMap(({ file, text, steps }) => stepFindings(file, text, steps).map(finding => `${file}: ${finding}`))).toEqual([]);
    for (const stepModule of STORE_PORTS) {
      // Only the catalog and registration writer share the slot reader with the store.
      const importers = importersOf(stepModule);
      expect(importers, stepModule).toEqual(portImporters(stepModule));
      expect(scanned.filter(({ steps }) => steps.some(entry => entry.module === stepModule)).map(({ file }) => file).sort(), stepModule).toEqual(importers);
    }
  }, 30_000); // One parse of every source file under src/: about a second here, growing with the tree.

  it("keeps the new grants table out of every file but its step, the authority acts, the schema recognition, the rewind fixture, the operator guard and the unmounted reader, and the account administration port", () => {
    const found = scan().filter(({ text }) => text.includes(MARKER_TEXT)).map(({ file }) => file).sort();
    expect(found).toEqual(Object.keys(GRANTS_TEXT_FILES).sort());
    for (const reason of Object.values(GRANTS_TEXT_FILES)) expect(reason.length).toBeGreaterThan(10);
  }, 30_000);

  it("keeps the role-set revisions out of every file but their step, the schema recognition, the rewind fixture and the role administration port", () => {
    const found = scan().filter(({ text }) => text.includes(REVISIONS_TEXT)).map(({ file }) => file).sort();
    expect(found).toEqual(Object.keys(ROLE_REVISIONS_TEXT_FILES).sort());
    for (const reason of Object.values(ROLE_REVISIONS_TEXT_FILES)) expect(reason.length).toBeGreaterThan(10);
  }, 30_000);

  it("keeps the coordination sessions out of every file but their step, the schema recognition, the rewind fixture, the coordination session port and the policy writer", () => {
    const found = scan().filter(({ text }) => text.includes(SESSIONS_TEXT)).map(({ file }) => file).sort();
    expect(found).toEqual(Object.keys(COORDINATION_SESSIONS_TEXT_FILES).sort());
    for (const reason of Object.values(COORDINATION_SESSIONS_TEXT_FILES)) expect(reason.length).toBeGreaterThan(10);
  }, 30_000);

  it("keeps the claim slots and their floor out of every file but their step, the schema recognition, the rewind fixture, the claim slot port and the authority acts", () => {
    const found = scan().filter(({ text }) => CLAIM_SLOTS_TEXTS.some(name => text.includes(name))).map(({ file }) => file).sort();
    expect(found).toEqual(Object.keys(CLAIM_SLOTS_TEXT_FILES).sort());
    for (const reason of Object.values(CLAIM_SLOTS_TEXT_FILES)) expect(reason.length).toBeGreaterThan(10);
  }, 30_000);

  it("mounts the upgrade, the establishment with a backup and the admission only where they belong", () => {
    const scanned = scan();
    for (const file of [UPGRADE_COMPOSITION, UPGRADE_RUNNER, BOOTSTRAP_FENCE, CLI_ENTRY, FENCE_COMMAND, OWNED]) expect(scanned.map(({ file: name }) => name), file).toContain(file);
    expect(scanned.flatMap(({ file, imports }) => mountedImportFindings(file, imports).map(finding => `${file}: ${finding}`))).toEqual([]);
    expect(scanned.flatMap(({ file, names, imports }) => entryNameFindings(file, names, imports).map(finding => `${file}: ${finding}`))).toEqual([]);
    // Each allowed place is used today.
    for (const [name, files] of Object.entries(ENTRY_OCCURRENCES)) {
      for (const [file, contexts] of Object.entries(files)) {
        for (const context of contexts) expect(scanned.find(entry => entry.file === file)?.names.some(entry => entry.name === name && entry.context === context), `${file} → ${name} (${context})`).toBe(true);
      }
    }
    for (const [module, importers] of Object.entries(MOUNTED_IMPORTERS)) {
      for (const importer of importers) expect(scanned.find(({ file }) => file === importer)!.imports.some(entry => reaches(importer, entry.specifier, module)), `${importer} → ${module}`).toBe(true);
    }
  }, 30_000);

  it("classifies every opening of the database, and admits only through ordinary owners at the default ceiling", () => {
    const found = scan().flatMap(({ file, text }) => openings(file, text)).map(openingKey).sort();
    expect(found).toEqual(OPENINGS.map(openingKey).sort());
    const production = OPENINGS.filter(opening => opening.class !== "test support");
    for (const opening of production) {
      expect(opening.why.length, openingKey(opening)).toBeGreaterThan(3);
      // A production store constructs its own ordinary owner; it is never handed one.
      // The one exception is `SqliteStateStore.open`, which hands it the owner it constructed with recovery.
      if (opening.kind === "SqliteStateStore" && opening.context !== "body of SqliteStateStore.open") expect(opening.args.split(","), openingKey(opening)).toHaveLength(1);
      // A lock-holding ordinary opening passes the path and the controller lock it holds, nothing else.
      if (opening.kind === "SqliteStateStore.open") expect(opening.args.split(","), openingKey(opening)).toHaveLength(2);
      // Ordinary owners pass `ordinary` at the default ceiling; no other production owner passes it.
      if (opening.kind === "OwnedSqliteDatabase") {
        expect(opening.args.includes("ordinary:true"), openingKey(opening)).toBe(opening.class === "ordinary");
        if (opening.class === "ordinary") expect(opening.args.split(",")[2], openingKey(opening)).toBe("undefined");
      }
    }
  }, 30_000);

  it("reports every literal import of the mounted modules outside their importers, and every name of the entry points outside their places", () => {
    const strip = (findings: string[]) => findings.map(entry => entry.replace(/ at line \d+$/, ""));
    const imports = (file: string, text: string) => strip(mountedImportFindings(file, moduleImports(file, text)));
    // The runner and the composition, imported anywhere else.
    for (const file of [BOOTSTRAP_FENCE, FENCE_COMMAND, "src/server/controller.ts", "src/cli/auth-management.ts"]) {
      expect(imports(file, 'import { runUpgradeCommand } from "@/cli/upgrade";'), file).toEqual([`import of @/cli/upgrade (${UPGRADE_RUNNER})`]);
      expect(imports(file, 'import { inspectUpgrade } from "@/server/bootstrap/upgrade-maintenance";'), file).toEqual([`import of @/server/bootstrap/upgrade-maintenance (${UPGRADE_COMPOSITION})`]);
    }
    expect(imports(CLI_ENTRY, 'import { runUpgradeCommand } from "./upgrade"; const lazy = import("./upgrade.js");')).toEqual([]);
    expect(imports(CLI_ENTRY, 'import { applyUpgrade } from "../server/bootstrap/upgrade-maintenance";')).toEqual([`import of ../server/bootstrap/upgrade-maintenance (${UPGRADE_COMPOSITION})`]);
    expect(imports(UPGRADE_RUNNER, 'import { applyUpgrade } from "../server/bootstrap/upgrade-maintenance";')).toEqual([]);
    const names = (file: string, text: string | string[]) => {
      const found: NameOccurrence[] = [], source = Array.isArray(text) ? text.join("\n") : text;
      return strip(entryNameFindings(file, found, moduleImports(file, source, found)));
    };
    // The admission check: in the owner's constructor only; never in the store, controller storage, inspection or ownership helpers.
    const store = `${SQLITE}/sqlite-state-store.ts`;
    expect(names(store, ['import { assertOrdinaryAdmission } from "./ordinary-admission";',
      "export class SqliteStateStore { constructor() { assertOrdinaryAdmission(owner); } }"]))
      .toEqual(["assertOrdinaryAdmission (import)", "assertOrdinaryAdmission (body of SqliteStateStore.constructor)"]);
    expect(names("src/server/controller-storage.ts", "export function openControllerStore(owner: Owner) { return assertOrdinaryAdmission(owner); }"))
      .toEqual(["assertOrdinaryAdmission (body of openControllerStore)"]);
    expect(names(OWNED, ['import { assertOrdinaryAdmission } from "./ordinary-admission";',
      "export class OwnedSqliteDatabase { constructor() { assertOrdinaryAdmission(this); } enableWrites() { assertOrdinaryAdmission(this); } }",
      "export function acquireDatabaseOwnership() { assertOrdinaryAdmission(owner); }"]))
      .toEqual(["assertOrdinaryAdmission (body of OwnedSqliteDatabase.enableWrites)", "assertOrdinaryAdmission (body of acquireDatabaseOwnership)"]);
    expect(names(SQLITE_API, ['export { assertOrdinaryAdmission } from "./ordinary-admission";', 'export * from "./ordinary-admission";']))
      .toEqual(["assertOrdinaryAdmission (re-export)", `export * of ./ordinary-admission (${SQLITE_ADMISSION})`]);
    // The establishment with a backup: from the fence command's runner only; the released facade must not reach it.
    expect(names(FENCE_COMMAND, ['import { establishSecurityFenceWithBackup, maintainSecurityFence } from "../server/bootstrap/security-maintenance";',
      "export async function runSecurityFenceCommand() { return establishSecurityFenceWithBackup(paths, command, backup); }"])).toEqual([]);
    expect(names(FENCE_COMMAND, "export function other() { return establishSecurityFenceWithBackup(paths, command, backup); }"))
      .toEqual(["establishSecurityFenceWithBackup (body of other)"]);
    expect(names(BOOTSTRAP_FENCE, "export function maintainSecurityFence(paths: AppPaths, command: Command) { return establishSqliteSecurityFence(paths, command, HANDOFF, backup); }"))
      .toEqual(["establishSqliteSecurityFence (body of maintainSecurityFence)"]);
    // The rehearsal: never from an ordinary opening, and no second place arms an epoch.
    expect(names(store, ['import { rehearseMaintenance } from "./maintenance-rehearsal";', "export function open(path: string) { rehearseMaintenance(path, backup, 63, run); }"]))
      .toEqual(["rehearseMaintenance (import)", "rehearseMaintenance (body of open)"]);
    expect(names(REHEARSAL, "export function other(database: Database) { SecurityFence.registerRehearsalObserver(database, 63); }"))
      .toEqual(["registerRehearsalObserver (body of other)"]);
    expect(names(FENCE, "export class SecurityFence { static arm(database: Database) { return new MaintenanceEpoch(database, false); } }"))
      .toEqual(["MaintenanceEpoch (body of SecurityFence.arm)"]);
    // The upgrade runner: from the CLI entry's main only.
    expect(names(CLI_ENTRY, ['import { runUpgradeCommand } from "./upgrade";', "async function main() { await runUpgradeCommand(args, paths, write, options); }"])).toEqual([]);
    expect(names(CLI_ENTRY, "async function handleServiceCommand() { await runUpgradeCommand(args, paths, write, options); }"))
      .toEqual(["runUpgradeCommand (body of handleServiceCommand)"]);
    // The project ID inspection: its own runner, composition and entry point, one place each.
    expect(names(CLI_ENTRY, ['import { runProjectIdsCommand } from "./upgrade";', "async function main() { await runProjectIdsCommand(args, paths, write); }"])).toEqual([]);
    expect(names(CLI_ENTRY, "async function handleServiceCommand() { await runProjectIdsCommand(args, paths, write); }"))
      .toEqual(["runProjectIdsCommand (body of handleServiceCommand)"]);
    expect(names(UPGRADE_RUNNER, "export async function runUpgradeCommand() { return inspectUpgradeProjectIds(paths, request); }"))
      .toEqual(["inspectUpgradeProjectIds (body of runUpgradeCommand)"]);
    expect(names(UPGRADE_COMPOSITION, "export function inspectUpgrade() { return inspectSqliteProjectIds(paths, {}); }"))
      .toEqual(["inspectSqliteProjectIds (body of inspectUpgrade)"]);
    for (const file of ["src/server/http-server.ts", "src/cli/session-describe.ts", PROTECTED_FIXTURE]) {
      expect(names(file, "export function other() { return inspectSqliteProjectIds(paths, {}); }"), file).toEqual(["inspectSqliteProjectIds (body of other)"]);
      expect(names(file, "export function other() { return inspectUpgradeProjectIds(paths, {}); }"), file).toEqual(["inspectUpgradeProjectIds (body of other)"]);
    }
    // No inspection reopens the database for writing.
    for (const inspection of ["inspectSqliteProjectIds", "inspectSqliteUpgrade"]) {
      expect(names(SQLITE_UPGRADE, `export function ${inspection}() { owner.enableVerifiedWrites(verify); }`)).toEqual([`enableVerifiedWrites (body of ${inspection})`]);
    }
    // The project ID repair: each command from its own runner and its own function of the composition, never from the upgrade's.
    const commands = ["inspectProjectIdRepair", "applyProjectIdRepair", "inspectProjectIdImports"], entries = ["inspectSqliteProjectIdRepair", "applySqliteProjectIdRepair", "inspectSqliteProjectIdImports"];
    for (const [index, command] of commands.entries()) {
      const entry = entries[index]!;
      expect(names(UPGRADE_RUNNER, `export async function runProjectIdsCommand() { return ${command}(paths, request); }`), command).toEqual([]);
      expect(names(UPGRADE_RUNNER, `export async function runUpgradeCommand() { return ${command}(paths, request); }`)).toEqual([`${command} (body of runUpgradeCommand)`]);
      expect(names(UPGRADE_COMPOSITION, `export function ${command}() { return ${entry}(paths, request); }`), entry).toEqual([]);
      for (const other of ["inspectUpgrade", "applyUpgrade", "inspectUpgradeProjectIds"]) {
        expect(names(UPGRADE_COMPOSITION, `export function ${other}() { return ${entry}(paths, request); }`)).toEqual([`${entry} (body of ${other})`]);
      }
      // No other transport, no start and no ordinary opening reaches it, whichever layer it takes.
      for (const file of ["src/server/http-server.ts", "src/server/transports/operations-http.ts", "src/server/transports/operations-mcp.ts", "src/server/bootstrap/operations-runtime.ts", "src/server/controller-storage.ts",
        CLI_ENTRY, "src/cli/session-describe.ts", FENCE_COMMAND, BOOTSTRAP_FENCE, PROTECTED_FIXTURE, store]) {
        for (const name of [command, entry]) expect(names(file, `export function other() { return ${name}(paths, request); }`), file).toEqual([`${name} (body of other)`]);
      }
    }
    // Its writes: only the acts of its transaction, which only its apply runs. Its two inspections reach none of them, nor the witness or a writable database.
    expect(names(REPAIR, ["function repairActs() { rewriteProjectIdLinks(database, schema, mappings); writeRepairEvidence(database, context, mappings); }",
      "function repairTransaction() { initializeSchema(database, false, inspect, { acts: () => repairActs(database) }); }",
      "async function executeRepair() { SecurityFence.maintenanceTransaction(database, () => repairTransaction(database)); }"])).toEqual([]);
    for (const [name, call] of [["rewriteProjectIdLinks", "rewriteProjectIdLinks(database, schema, mappings)"], ["writeRepairEvidence", "writeRepairEvidence(database, context, mappings)"],
      ["repairActs", "repairActs(database)"], ["repairTransaction", "repairTransaction(database)"], ["maintenanceTransaction", "SecurityFence.maintenanceTransaction(database, run)"],
      ["beginUpgrade", "SecurityFence.beginUpgrade(path, receipt)"], ["registerUpgradeObserver", "SecurityFence.registerUpgradeObserver(path, database, receipt)"],
      ["upgradeReceipt", 'SecurityFence.upgradeReceipt(path, database, receipt, "confirmed")'], ["enableVerifiedWrites", "owner.enableVerifiedWrites(verify)"]] as const) {
      for (const inspection of ["inspectSqliteProjectIdRepair", "inspectSqliteProjectIdImports"]) {
        expect(names(REPAIR, `export function ${inspection}() { ${call}; }`)).toEqual([`${name} (body of ${inspection})`]);
      }
      // Nor does an ordinary store.
      expect(names(store, `export class SqliteStateStore { open() { ${call}; } }`)).toEqual([`${name} (body of SqliteStateStore.open)`]);
    }
    for (const [name, call] of [["rewriteProjectIdLinks", "rewriteProjectIdLinks(database, schema, mappings)"], ["writeRepairEvidence", "writeRepairEvidence(database, context, mappings)"]] as const) {
      // Not beside the transaction either, nor in the upgrade's acts or the quarantine.
      for (const [file, body] of [[REPAIR, "executeRepair"], [REPAIR, "repairTransaction"], [SQLITE_UPGRADE, "upgradeActs"], [REPAIR_ACTS, "executeRecord"], [SQLITE_FENCE, "quarantineAuthority"]] as const) {
        expect(names(file, `function ${body}() { ${call}; }`).filter(finding => finding.startsWith(name)), `${file} ${body}`).toEqual([`${name} (body of ${body})`]);
      }
    }
    // The import origins are the upgrade's act: the repair and the quarantine cannot run it.
    expect(names(REPAIR, "function repairActs() { executeRecord(database, payload); }")).toEqual(["executeRecord (body of repairActs)"]);
    expect(names(SQLITE_FENCE, "export function quarantineAuthority() { REPAIR_ORIGIN_ACT_DOMAIN.kinds[0].execute(database, payload, context); }")).toEqual(["REPAIR_ORIGIN_ACT_DOMAIN (body of quarantineAuthority)"]);
    // The backup of a repair, the schedule files and the ownership are taken only for the listed runs.
    expect(names(UPGRADE_COMPOSITION, 'export function inspectProjectIdRepair() { return controllerMaintenanceBackup(paths, "pre-project-id-repair", backup); }'))
      .toEqual(["controllerMaintenanceBackup (body of inspectProjectIdRepair)"]);
    expect(names("src/server/controller-storage.ts", "export function openControllerStore() { return inspectProjectIdRepairSchedules(request); }")).toEqual(["inspectProjectIdRepairSchedules (body of openControllerStore)"]);
    expect(names(SQLITE_FENCE, "function* maintenance() { acquireMaintenanceOwnership(paths, 64); }")).toEqual(["acquireMaintenanceOwnership (body of maintenance)"]);
    // A string of the same text is refused, and so is an `export *` of a carrier.
    expect(names("src/server/example.ts", 'const text = "assertOrdinaryAdmission";')).toEqual(["assertOrdinaryAdmission (string literal)"]);
    expect(names("src/server/example.ts", ['export * from "@/server/infrastructure/sqlite";', 'export * from "./modules/status";']))
      .toEqual([`export * of @/server/infrastructure/sqlite (${SQLITE_API})`]);
    expect(names("src/server/example.ts", 'export * from "@/server/bootstrap/upgrade-maintenance";'))
      .toEqual([`export * of @/server/bootstrap/upgrade-maintenance (${UPGRADE_COMPOSITION})`]);
  });

  it("reports every opening form, so that a new one cannot pass unclassified", () => {
    const keys = (file: string, text: string) => openings(file, text).map(opening => `${opening.kind} | ${opening.context} | ${opening.args}`);
    expect(keys("src/cli/example.ts", [
      'import Driver from "better-sqlite3";',
      'import type Typed from "better-sqlite3";',
      "export function open(path: string) { const store = new SqliteStateStore(path); const owner = new OwnedSqliteDatabase(path, false, 49, { ordinary: true });",
      "  const raw = new Driver(path, { readonly: true }); const called = Driver(path); const ownership = acquireDatabaseOwnership(path); return [store, owner, raw, called, ownership]; }",
      "class Opener { constructor() { new SqliteStateStore(path); } reopen() { return new Driver(path); } }",
      "const typed = (x: Typed) => x;",
    ].join("\n"))).toEqual([
      "SqliteStateStore | body of open | path", "OwnedSqliteDatabase | body of open | path,false,49,{ordinary:true}",
      "better-sqlite3 | body of open | path,{readonly:true}", "better-sqlite3 | body of open | path", "acquireDatabaseOwnership | body of open | path",
      "SqliteStateStore | body of Opener.constructor | path", "better-sqlite3 | body of Opener.reopen | path",
    ]);
  });

  it("lists only existing files that need the exception", () => {
    for (const file of [...STEP_MODULES, ...Object.keys(GRANTS_TEXT_FILES), ...Object.keys(ROLE_REVISIONS_TEXT_FILES), ...Object.keys(COORDINATION_SESSIONS_TEXT_FILES), ...Object.keys(CLAIM_SLOTS_TEXT_FILES), ...Object.keys(MOUNTED_IMPORTERS), ...ENTRY_CARRIERS]) expect(existsSync(join(repository, file)), file).toBe(true);
    for (const [file, modules] of Object.entries(STEP_IMPORTS)) {
      // Each listed pair is one the file actually needs: it imports exactly its listed modules.
      const imported = new Set(stepImportEntries(file, readFileSync(join(repository, file), "utf8")).map(entry => entry.module));
      expect([...imported].sort(), file).toEqual(Object.keys(modules).sort());
      for (const [module, reason] of Object.entries(modules)) {
        expect(STEP_MODULES, `${file} → ${module}`).toContain(module);
        expect(reason.length, `${file} → ${module}`).toBeGreaterThan(10);
      }
    }
  });

  it("reports imports of the step modules by resolved file", () => {
    expect(stepImports("src/server/example.ts", [
      'import { applyUpgradeMarkerMigration as apply } from "./infrastructure/sqlite/upgrade-marker-migration";',
      'export * from "@/server/infrastructure/sqlite/security-coverage";',
      'const lazy = import("./infrastructure/sqlite/upgrade-marker-migration.js");',
      'import { other } from "./upgrade-marker-migration";',
    ].join("\n")).map(entry => entry.replace(/ at line \d+$/, ""))).toEqual([
      "import of ./infrastructure/sqlite/upgrade-marker-migration", "re-export of @/server/infrastructure/sqlite/security-coverage",
      "import() of ./infrastructure/sqlite/upgrade-marker-migration.js",
    ]);
  });

  it("reports a step module an allow-listed importer is not paired with, such as the project directory", () => {
    const strip = (findings: string[]) => findings.map(entry => entry.replace(/ at line \d+$/, ""));
    // database-validation.ts may import the mapping step, not the directory, the marker step or the coverage.
    expect(strip(stepFindings(`${SQLITE}/database-validation.ts`, [
      'import { projectMappingViolation } from "./mapping-structure-migration";',
      'import { ProjectDirectoryQueries } from "./project-directory-queries";',
      'export { ProjectDirectoryQueries as Directory } from "@/server/infrastructure/sqlite/project-directory-queries";',
      'type Directory = typeof import("./project-directory-queries.js");',
      'import { upgradeMarkerMigration } from "./upgrade-marker-migration";',
      'import { SECURITY_COVERAGE } from "./security-coverage";',
    ].join("\n")))).toEqual([
      `import of ./project-directory-queries (${DIRECTORY})`, `re-export of @/server/infrastructure/sqlite/project-directory-queries (${DIRECTORY})`,
      `import() type of ./project-directory-queries.js (${DIRECTORY})`, `import of ./upgrade-marker-migration (${MARKER_STEP})`,
      `import of ./security-coverage (${COVERAGE})`,
    ]);
    // Every other listed importer is reported for the directory, and so is a file that is not listed.
    const specifier = "@/server/infrastructure/sqlite/project-directory-queries";
    for (const file of [...Object.keys(STEP_IMPORTS).filter(file => file !== STORE), `${SQLITE}/example.ts`]) {
      expect(strip(stepFindings(file, `import { ProjectDirectoryQueries } from "${specifier}";`)), file).toEqual([`import of ${specifier} (${DIRECTORY})`]);
    }
    // A listed pair is not a finding.
    expect(stepFindings(`${SQLITE}/security-maintenance.ts`, 'import { applyMappingQuarantine } from "./mapping-structure-migration";')).toEqual([]);
    // The mapping acts (C2b) are importable only by the plan's registry: the maintenance, the mapping step and any other file are reported.
    const actsModule = "@/server/infrastructure/sqlite/mapping-upgrade-acts";
    const acts = `import { MAPPING_ACT_DOMAIN } from "${actsModule}";`;
    expect(stepFindings(`${SQLITE}/upgrade-plan.ts`, acts)).toEqual([]);
    for (const file of [`${SQLITE}/upgrade-maintenance.ts`, MAPPING_STEP, `${SQLITE}/security-maintenance.ts`, "src/server/bootstrap/example.ts"]) {
      expect(strip(stepFindings(file, acts)), file).toEqual([`import of ${actsModule} (${MAPPING_ACTS})`]);
    }
    // So are the authority acts (C3a); the grants step is importable by its listed importers only, never by the maintenance or a module outside this directory.
    const authorityModule = "@/server/infrastructure/sqlite/authority-upgrade-acts", grantsModule = "./account-grants-migration";
    const authority = `import { AUTHORITY_ACT_DOMAIN } from "${authorityModule}";`, grants = `import { clearAccountGrants } from "${grantsModule}";`;
    expect(stepFindings(`${SQLITE}/upgrade-plan.ts`, authority)).toEqual([]);
    expect(stepFindings(`${SQLITE}/security-maintenance.ts`, grants)).toEqual([]);
    for (const file of [`${SQLITE}/upgrade-maintenance.ts`, MAPPING_ACTS, GRANTS_STEP, `${SQLITE}/security-maintenance.ts`, "src/server/bootstrap/example.ts"]) {
      expect(strip(stepFindings(file, authority)), file).toEqual([`import of ${authorityModule} (${AUTHORITY_ACTS})`]);
    }
    for (const file of [`${SQLITE}/upgrade-maintenance.ts`, MAPPING_ACTS, `${SQLITE}/sqlite-state-store.ts`]) {
      expect(strip(stepFindings(file, grants)), file).toEqual([`import of ${grantsModule} (${GRANTS_STEP})`]);
    }
    // The shared authority reset: the quarantine and the authority acts only; every other file is reported, in every literal form.
    const resetModule = "./authority-reset";
    const reset = `import { revokeCredentials } from "${resetModule}";`;
    for (const file of [`${SQLITE}/security-maintenance.ts`, AUTHORITY_ACTS]) expect(stepFindings(file, reset), file).toEqual([]);
    for (const file of [`${SQLITE}/upgrade-maintenance.ts`, `${SQLITE}/upgrade-plan.ts`, `${SQLITE}/test-run-queries.ts`, `${SQLITE}/sqlite-state-store.ts`, MAPPING_ACTS, GRANTS_STEP, `${SQLITE}/example.ts`]) {
      expect(strip(stepFindings(file, reset)), file).toEqual([`import of ${resetModule} (${AUTHORITY_RESET})`]);
    }
    expect(strip(stepFindings(`${SQLITE}/upgrade-maintenance.ts`, [
      'export { revokeCredentials as revoke } from "./authority-reset.js";',
      'const lazy = import("@/server/infrastructure/sqlite/authority-reset");',
      'type Reset = typeof import("./authority-reset");',
    ].join("\n")))).toEqual([
      `re-export of ./authority-reset.js (${AUTHORITY_RESET})`, `import() of @/server/infrastructure/sqlite/authority-reset (${AUTHORITY_RESET})`,
      `import() type of ./authority-reset (${AUTHORITY_RESET})`,
    ]);
    expect(strip(stepFindings("src/server/bootstrap/example.ts", 'import { revokeCredentials } from "@/server/infrastructure/sqlite/authority-reset";')))
      .toEqual([`import of @/server/infrastructure/sqlite/authority-reset (${AUTHORITY_RESET})`]);
    // The recovery's predictor: the authority acts only; the recovery itself, the quarantine and every other file are reported.
    const predictionModule = "./test-run-recovery-prediction";
    const prediction = `import { predictRecovery } from "${predictionModule}";`;
    expect(stepFindings(AUTHORITY_ACTS, prediction)).toEqual([]);
    for (const file of [`${SQLITE}/test-run-queries.ts`, `${SQLITE}/test-summary-queries.ts`, AUTHORITY_RESET, `${SQLITE}/security-maintenance.ts`, `${SQLITE}/upgrade-plan.ts`, `${SQLITE}/sqlite-state-store.ts`, `${SQLITE}/example.ts`]) {
      expect(strip(stepFindings(file, prediction)), file).toEqual([`import of ${predictionModule} (${RECOVERY_PREDICTION})`]);
    }
    // The exact-text check: the predictor, both act domains, the Hub import guard and the project transfer only; the recovery itself, the plan, the maintenance and every other file are reported.
    const textModule = "./stored-text";
    const text = `import { readsBack } from "${textModule}";`;
    for (const file of [RECOVERY_PREDICTION, MAPPING_ACTS, AUTHORITY_ACTS, HUB_OWNERSHIP, TRANSFER_QUERIES]) expect(stepFindings(file, text), file).toEqual([]);
    for (const file of [`${SQLITE}/test-run-queries.ts`, `${SQLITE}/upgrade-plan.ts`, `${SQLITE}/upgrade-maintenance.ts`, `${SQLITE}/security-maintenance.ts`, `${SQLITE}/database-validation.ts`, `${SQLITE}/sqlite-state-store.ts`, `${SQLITE}/project-creation-queries.ts`, `${SQLITE}/example.ts`]) {
      expect(strip(stepFindings(file, text)), file).toEqual([`import of ${textModule} (${STORED_TEXT})`]);
    }
    // The modules of the project ID repair: exactly these importers; the store, the package's API, the quarantine, the ordinary readers and every other file are reported.
    const repairImporters: ReadonlyArray<readonly [module: string, importers: readonly string[]]> = [
      [OWNERSHIP, [REPAIR, SQLITE_UPGRADE]], [REPAIR_LINKS, [REPAIR]], [REPAIR_INVENTORY, [REPAIR_LINKS]], [REPAIR_EVIDENCE, [REPAIR, REPAIR_IMPORTS, REPAIR_ACTS]],
      [REPAIR_IMPORTS, [REPAIR]], [REPAIR_PLAN, [REPAIR]], [REPAIR_ACTS, [SQLITE_UPGRADE, UPGRADE_PLAN]]];
    expect(repairImporters.map(([module]) => module)).toEqual([...REPAIR_MODULES]);
    for (const [module, importers] of repairImporters) {
      expect(importersOf(module), module).toEqual([...importers].sort());
      const specifier = `@/${module.slice(4, -3)}`, source = `import * as repair from "${specifier}";`;
      for (const file of importers) expect(stepFindings(file, source), file).toEqual([]);
      for (const file of [STORE, SQLITE_API, SQLITE_FENCE, OWNED, `${SQLITE}/migrations.ts`, `${SQLITE}/knowledge-origin-reads.ts`, HUB_OWNERSHIP, TRANSFER_QUERIES, UPGRADE_COMPOSITION,
        "src/server/controller-storage.ts", "src/server/http-server.ts", CLI_ENTRY, `${SQLITE}/example.ts`]) {
        expect(strip(stepFindings(file, source)), file).toEqual([`import of ${specifier} (${module})`]);
      }
    }
    // Step 64 reaches the repair only through the upgrade's origin acts: the repair itself writes no origin.
    const originModule = "./knowledge-import-origin-migration", origin = `import { KNOWLEDGE_IMPORT_ORIGIN_VERSION } from "${originModule}";`;
    expect(stepFindings(REPAIR_ACTS, origin)).toEqual([]);
    for (const file of [REPAIR, REPAIR_EVIDENCE, REPAIR_LINKS, REPAIR_IMPORTS, SQLITE_UPGRADE]) expect(strip(stepFindings(file, origin)), file).toEqual([`import of ${originModule} (${IMPORT_ORIGIN_STEP})`]);
    // The two listed for it may import no other step module.
    for (const file of [HUB_OWNERSHIP, TRANSFER_QUERIES]) {
      expect(strip(stepFindings(file, reset)), file).toEqual([`import of ${resetModule} (${AUTHORITY_RESET})`]);
    }
  });

  it("allows only the store-reader pairs, refusing either reader elsewhere and every other step module from the store", () => {
    const strip = (findings: string[]) => findings.map(entry => entry.replace(/ at line \d+$/, ""));
    for (const stepModule of STORE_PORTS) {
      const specifier = `@/${stepModule.slice(4, -3)}`;
      const source = `import * as reader from "${specifier}";`;
      expect(stepFindings(STORE, source)).toEqual([]);
      // Every current production file but the store, the other ports included, plus an unlisted file.
      expect(importersOf(stepModule), stepModule).toEqual(portImporters(stepModule));
      for (const file of [...scan().map(entry => entry.file).filter(file => !portImporters(stepModule).includes(file)), "src/server/example.ts"]) {
        expect(strip(stepFindings(file, source)), file).toEqual([`import of ${specifier} (${stepModule})`]);
      }
    }
    for (const stepModule of STEP_MODULES.filter(module => !STORE_PORTS.includes(module))) {
      const specifier = `@/${stepModule.slice(4, -3)}`;
      expect(strip(stepFindings(STORE, `import * as step from "${specifier}";`))).toEqual([`import of ${specifier} (${stepModule})`]);
    }
  }, 30_000);

  it("keeps the shared authority reset callable on a schema-49 database, as the quarantine at 49 runs it", () => {
    const memory = schemaAt49(new Database(":memory:"));
    try {
      // The fence triggers of the covered rows call the observer; outside an owner it is a no-op here.
      memory.function("worktree_security_pending", () => 0);
      const at = "2025-01-01T00:00:00.000Z";
      revokeCredentials(memory, at); revokeOldGrants(memory, at); releaseReservations(memory, at); cancelRemoteWork(memory, at);
      expect(() => interruptTestRuns(memory)).not.toThrow();
    } finally { memory.close(); }
  });
});
