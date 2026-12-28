// test-tier: heavy (TypeScript compiler)
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Decision U: only the exact approved importers below may import the module
 * or its shared contract. The transports, CLI commands and compositions that
 * mount operations are among them; nothing else reaches the module.
 *
 * Inventory: every source file under `src`, `packages`, `scripts` and `tests`,
 * without build or dependency trees, plus the root entry and configuration
 * files below. Within it:
 *
 * - every literal specifier (static, re-export, type, `import()`, `require()`,
 *   `require.resolve()`, `import.meta.resolve()`, `import x = require()`) is
 *   resolved: relative, `@/` alias, absolute and `file:` URL; a resolved file
 *   is compared by its real path, so a symlinked file or directory cannot hide
 *   the target;
 * - every non-literal specifier fails, unless the file is on `ALLOWLIST` with
 *   a reason. The result of `createRequire` may only be bound to `require` or
 *   used as `createRequire(...).resolve("literal")`, so it cannot become an
 *   unchecked loader;
 * - a symbolic link inside the inventory fails.
 */
const ROOT_FILES = Object.freeze([
  "eslint.config.mjs", "next-env.d.ts", "next.config.ts", "playwright.config.ts", "playwright.e2e.config.ts", "postcss.config.mjs",
  "vitest.auth-provider-proof.config.ts", "vitest.config.ts", "vitest.https.config.ts", "vitest.integration.config.ts",
  "vitest.provider-administration.config.ts", "vitest.remote-recovery.config.ts",
]);
const INVENTORY_DIRECTORIES = Object.freeze(["src", "packages", "scripts", "tests"]);
const RUNTIME_OPERATIONS_FIXTURE = "packages/auth-provider-better-auth-proof/test/runtime-operations-fixture.ts";
const CONFIGURATION_PORTS = "src/server/bootstrap/configuration.ts";
/** D3-7 ports of the fourteen test-run operations. The composition receives them from controller start and never imports them. */
const TEST_RUN_PORTS = "src/server/bootstrap/test-runs.ts";
/** The D3-7 transport proof fixture: test support without a test file name, so the guards scan it. */
const TEST_RUN_TRANSPORTS_FIXTURE = "src/server/transports/test-run-transports-fixture.ts";
/** D3-8a ports of the twelve system operations. The composition receives them from controller start and never imports them. */
const SYSTEM_PORTS = "src/server/bootstrap/system.ts";
/** D3-9 ports of the six Vault operations. The composition receives them from controller start and never imports them. */
const VAULT_PORTS = "src/server/bootstrap/vault.ts";
/** D3-10 ports of the seven export schedule operations. The composition receives them from controller start and never imports them. */
const USER_BACKUP_PORTS = "src/server/bootstrap/user-backups.ts";
/** D3-11 ports of the installation backups on a running controller. The composition receives them from controller start and never imports them. */
const BACKUP_PORTS = "src/server/bootstrap/backups.ts";
/** D3-11 copy, restore and remote rebind of a stopped installation: the one other builder of the backup operations. */
const OFFLINE_BACKUPS = "src/server/bootstrap/offline-backups.ts";
const OFFLINE_WORKER_RECOVERY = "src/server/bootstrap/offline-worker-recovery.ts";
/** D3-10b ports of the three project transfers. The composition alone builds them. */
const PROJECT_TRANSFER_PORTS = "src/server/bootstrap/project-transfer.ts";
/** D3-12 ports of the remote verification. The composition alone builds them: they are also its resolver's and `project.status`'s. */
const REMOTE_VERIFICATION_PORTS = "src/server/bootstrap/remote-verification.ts";
/** Untracked build and dependency trees; never scanned, so the inventory does not depend on local builds. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".next", "dist", "out", "build", "coverage", ".turbo", "test-results", "playwright-report"]);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".jsx"]);
const RESOLVE_EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];

/**
 * Files allowed to contain non-literal specifiers, each with its reason. Their
 * literal specifiers are still resolved and checked. Existing files are listed
 * as they are; they are not changed for this guard.
 */
const ALLOWLIST: Readonly<Record<string, string>> = Object.freeze({
  "src/server/modules/authentication/provider-runtime.ts": "loads the optional external authentication provider from its configured file URL",
  "packages/auth-provider-better-auth-proof/test/better-auth-proof.test.ts": "imports frozen fixture modules of the provider proof by computed file URL",
  "scripts/auth-provider-session-restart.mjs": "imports an emitted passkey authenticator from a build output path",
  "scripts/https-caddy.mjs": "reads the pinned Caddy manifest through createRequire from a computed path",
  "scripts/package-install.mjs": "loads better-sqlite3 from the installed package directory under test",
  "scripts/package-installed-fault.mjs": "loads the installed package's CLI and better-sqlite3 from a temporary install",
  "scripts/package-rbac.mjs": "loads the MCP SDK from the installed package directory under test",
  "scripts/package-smoke.mjs": "loads the MCP SDK from the packed package directory under test",
  "scripts/package-smoke.test.mjs": "imports a copy of package-smoke.mjs from a temporary directory",
});

/**
 * The bootstrap ports of the Knowledge content operations (D3-2a). They reach
 * the module through its public index only. Since D3-2b exactly the
 * composition imports them ({@link KNOWLEDGE_CONTENT_IMPORTERS}); their tests
 * stay exempt while no production file reaches them.
 */
const KNOWLEDGE_CONTENT_PORTS = "src/server/bootstrap/knowledge-content.ts";
/** The one production importer of {@link KNOWLEDGE_CONTENT_PORTS} (D3-2b). */
const KNOWLEDGE_CONTENT_IMPORTERS: Readonly<Record<string, string>> = Object.freeze({
  "src/server/bootstrap/operations-runtime.ts": "D3-2b composition builds the 26 Knowledge content operations over these ports once and registers them",
});

/**
 * The bootstrap ports of the six project and registration mutations (D3-3a).
 * They reach the module through its public index only. Since D3-3b exactly
 * the composition imports them ({@link PROJECT_MUTATION_PORTS_IMPORTERS}) and
 * exactly the composition constructs the operations, once
 * ({@link PROJECT_MUTATIONS_FACTORY}). Every client of the mutations (the CLI
 * command and its offline composition, the MCP tool descriptors, the browser
 * client and the shared result decoder) reaches them only as operations of
 * the composed runtime, never through the ports or the factory. Their tests
 * stay exempt while no production file reaches them.
 */
const PROJECT_MUTATION_PORTS = "src/server/bootstrap/project-mutations.ts";
/** The one production importer of {@link PROJECT_MUTATION_PORTS} (D3-3b). */
const PROJECT_MUTATION_PORTS_IMPORTERS: Readonly<Record<string, string>> = Object.freeze({
  "src/server/bootstrap/operations-runtime.ts": "D3-3b composition builds the configured or the unavailable ports of the six project mutations once and re-exports their option type",
});
/** The module's factory of the six project mutations (D3-3a). */
const PROJECT_MUTATIONS_FACTORY = "createProjectMutations";
/**
 * The only production files that may name {@link PROJECT_MUTATIONS_FACTORY}:
 * its one exported declaration, the public index's one re-export and, since
 * D3-3b, the composition's one plain import from the public index and its
 * one call inside `buildOperationsRuntime`.
 */
const PROJECT_MUTATIONS_DEFINITION = "src/server/modules/operations/project-mutations.ts";
const OPERATIONS_INDEX = "src/server/modules/operations/index.ts";
/**
 * The module's factory of the four claim operations (D3-4a). The only
 * production files that may name it are its one exported declaration in
 * {@link CLAIM_DEFINITIONS}, the public index's one plain re-export and, in
 * the bootstrap adapter {@link CLAIM_PORTS_ADAPTER}, one plain import from
 * `../modules/operations` and one call inside its exported
 * {@link CLAIM_ADAPTER_FUNCTION}. Since D3-5 the composition mounts them
 * through that adapter function, never through the factory itself.
 */
const CLAIM_OPERATIONS_FACTORY = "createClaimOperations";
const CLAIM_DEFINITIONS = "src/server/modules/operations/claims.ts";
/**
 * The claim operations' ports (D3-4a), an interface of
 * {@link CLAIM_DEFINITIONS}. No production file but the definitions, the
 * public index's type re-export and the bootstrap adapter
 * {@link CLAIM_PORTS_ADAPTER} names them, so nothing else can implement,
 * build or pass them.
 */
const CLAIM_PORTS = "ClaimPorts";
/**
 * The D3-4a bootstrap adapter of the claim operations: their ports over the
 * store's claim slot port, the registration row, Git and the project
 * directory, and the resolver's claim reader. Since D3-5 exactly the
 * composition imports it ({@link CLAIM_PORTS_ADAPTER_IMPORTERS}), and only
 * the values in {@link CLAIM_COMPOSITION_IMPORTS}; no transport, CLI command
 * or descriptor reaches it. It reaches the module through its public index
 * only.
 */
const CLAIM_PORTS_ADAPTER = "src/server/bootstrap/claims.ts";
/** The one production importer of {@link CLAIM_PORTS_ADAPTER} (D3-5). */
const CLAIM_PORTS_ADAPTER_IMPORTERS: Readonly<Record<string, string>> = Object.freeze({
  "src/server/bootstrap/operations-runtime.ts": "D3-5 composition builds the four claim operations once through the adapter function and gives the resolver the adapter's claim reader",
});
/** The adapter's function, the one place the claim factory may be called. */
const CLAIM_ADAPTER_FUNCTION = "claimOperations";
/**
 * Bootstrap files that may import {@link CLAIM_PORTS_ADAPTER} but need not
 * (D3-5), each with its reason and the only values it may import: the
 * runtime lifecycle adapter may share the claim audit actor, so a forced
 * stop's audit names its actor as a forced claim release does.
 */
const CLAIM_ADAPTER_OPTIONAL_IMPORTERS: Readonly<Record<string, { readonly reason: string; readonly values: readonly string[] }>> = Object.freeze({
  [CONFIGURATION_PORTS]: Object.freeze({
    reason: "D3-6 records the same durable principal in configuration audits", values: Object.freeze(["claimAuditActor"]),
  }),
  "src/server/bootstrap/runtime-lifecycle.ts": Object.freeze({
    reason: "D3-5 runtime lifecycle adapter names the actor of a runtime audit as the claim adapter does", values: Object.freeze(["claimAuditActor"]),
  }),
  [TEST_RUN_PORTS]: Object.freeze({
    reason: "D3-7 test-run ports name the actor of an administrative stop as the claim adapter does", values: Object.freeze(["claimAuditActor"]),
  }),
  [SYSTEM_PORTS]: Object.freeze({
    reason: "D3-8a system ports name the actor of a system write as the claim adapter does", values: Object.freeze(["claimAuditActor"]),
  }),
  [VAULT_PORTS]: Object.freeze({
    reason: "D3-9 Vault ports record the actor of a Vault write as the claim adapter does", values: Object.freeze(["claimAuditActor"]),
  }),
});
/**
 * The values the composition may import from {@link CLAIM_PORTS_ADAPTER}
 * (D3-5): the adapter function, called once inside the composition function,
 * and the resolver's claim reader. Type-only imports are free.
 */
const CLAIM_COMPOSITION_IMPORTS = Object.freeze([CLAIM_ADAPTER_FUNCTION, "claimSlotResolution"]);
/** The production compositions other than the online one that must not name the claim adapter or its exports. */
const CLAIM_UNMOUNTED_COMPOSITIONS = Object.freeze([
  "src/server/bootstrap/offline-operations-runtime.ts", "src/server/transports/operations-mcp.ts",
  "src/server/transports/operations-http.ts", "src/cli/index.ts",
]);
/**
 * The module's factory of the six runtime operations (D3-5): five lifecycle
 * mutations and the metrics read. Like the project mutations, the only
 * production files that may name it are its one exported declaration in
 * {@link RUNTIME_DEFINITIONS}, the public index's one plain re-export and the
 * composition's one plain import from the public index and one call inside
 * `buildOperationsRuntime`.
 */
const RUNTIME_OPERATIONS_FACTORY = "createRuntimeOperations";
const RUNTIME_DEFINITIONS = "src/server/modules/operations/runtime.ts";
/**
 * The runtime operations' ports (D3-5), an interface of
 * {@link RUNTIME_DEFINITIONS}. No production file but the definitions and the
 * public index's type re-export names them: the bootstrap lifecycle adapter
 * {@link RUNTIME_LIFECYCLE_ADAPTER} supplies them structurally, so no other
 * file can declare, build or pass them under that name.
 */
const RUNTIME_PORTS = "RuntimeOperationPorts";
/**
 * The D3-5 bootstrap lifecycle adapter: the runtime ports over the project
 * lifecycle's registration hold, the claim slot and the runtime effects. It
 * reaches the module through its public index only, and exactly the
 * composition imports it ({@link RUNTIME_LIFECYCLE_ADAPTER_IMPORTERS}).
 */
const RUNTIME_LIFECYCLE_ADAPTER = "src/server/bootstrap/runtime-lifecycle.ts";
/** The production importers of {@link RUNTIME_LIFECYCLE_ADAPTER}: the composition (D3-5), and the test-run and system ports, which may take the hold only (D3-7, D3-8a). */
const RUNTIME_LIFECYCLE_ADAPTER_IMPORTERS: Readonly<Record<string, string>> = Object.freeze({
  "src/server/bootstrap/operations-runtime.ts": "D3-5 composition builds the runtime ports once and gives the claim operations the same registration hold",
  [TEST_RUN_PORTS]: "D3-7 test-run admission and dispatch take the same registration hold as the runtime operations",
  [SYSTEM_PORTS]: "D3-8a storage and Godot Web writes prepare under the same registration hold as the runtime operations",
});
/**
 * The browser-safe shared contracts of the runtime operations (D3-5). They
 * reach zod and other shared contracts only: no builtin, server, CLI or
 * feature path.
 */
const RUNTIME_CONTRACTS = Object.freeze(["src/shared/contracts/runtime-operations.ts", "src/shared/contracts/runtime-results.ts"]);
/** The composition's function, the one place the factory may be called. */
const COMPOSITION_FUNCTION = "buildOperationsRuntime";
/**
 * The D3-3b offline project mutation composition of the CLI. It may import the
 * composition for the configured option type only: a type-only import
 * declaration, never a value, a re-export or a loader.
 */
const OFFLINE_PROJECT_MUTATIONS = "src/cli/project-mutation-offline.ts";
/** D3-3b browser model of the project management dialog: the shared contract's ID validators only. */
const PROJECT_MANAGEMENT_MODEL = "src/features/projects/project-management-model.ts";
/**
 * The shared contract of `project.wait` (D3-3c). It is not a target of the
 * module guard, so its own guard holds its importers to
 * {@link PROJECT_WAIT_CONTRACT_IMPORTERS}; as an importer of the shared
 * contract it is held to {@link NARROW_IMPORTERS}.
 */
const PROJECT_WAIT_CONTRACT = "src/shared/contracts/project-wait.ts";
/**
 * The exact production importers of {@link PROJECT_WAIT_CONTRACT} (D3-3c). The
 * wait is served on API, unix and MCP only and the dashboard does not wait, so
 * no browser code or other shared file is among them. Tests stay exempt while
 * no production file reaches them.
 */
const PROJECT_WAIT_CONTRACT_IMPORTERS: Readonly<Record<string, string>> = Object.freeze({
  "src/server/modules/operations/project-wait.ts": "D3-3c operation parses its input and types its result by the contract",
  "src/server/transports/operations-http.ts": "D3-3c API and unix listener extends the deadline of a valid wait by its parsed timeoutMs",
  "src/server/transports/operations-mcp.ts": "D3-3c MCP catalogue generates the project_wait input schema and description from the contract and sizes a valid wait's deadline",
  "src/cli/session-describe.ts": "D3-3c CLI project wait command validates its input with the contract before it sends the wait",
});

/**
 * Exact production and mounted-provider proof consumers. No legacy handler
 * imports the module. Each entry covers both the module and the contract, so
 * the narrower D3-1a to D3-1e entries are also held to {@link NARROW_IMPORTERS}.
 */
const APPROVED_IMPORTERS: Readonly<Record<string, string>> = Object.freeze({
  "src/cli/session-describe.test.ts": "CLI conformance uses real operation runtime and credential fixtures; not a production importer",
  "src/cli/session-describe.ts": "mounts the one offline CLI read and validates private socket DTOs and public failures; since D3-3b it also sends the six project mutations as operations of the offline or online runtime",
  "packages/auth-provider-better-auth-proof/test/cli-provider-lifecycle-operations-cookie.test.ts": "runs cookie listener proofs through production bootstrap and reuses the mounted boundary driver and exact conformance assertions; since D3-1d it also types the account provider port it reads from the composition",
  "src/server/bootstrap/operations-runtime.ts": "composes the runtime from the store owner's read ports and controller policies",
  "src/server/bootstrap/offline-operations-runtime.ts": "binds the real offline owner lock; offline CLI session describe uses the real owner lock",
  "src/server/bootstrap/operation-retention.ts": "composes the controller's SQLite idempotency store and fingerprint key once per database owner (D1b)",
  "src/server/bootstrap/operation-retention.test.ts": "retention initialization tests drive the real runner and composition over the real store; not a production importer",
  "src/server/bootstrap/operation-retention.faults.test.ts": "fault injection drives the real runner over the real fenced store; not a production importer",
  "src/server/bootstrap/operation-retention.fence.test.ts": "S1-4 fence evidence drives the real runner over the real fenced store; not a production importer",
  "src/server/infrastructure/sqlite/operation-fingerprint-key.test.ts": "checks the key file's generation with the adapter's own derivation; not a production importer",
  "src/server/bootstrap/operation-retention.recovery.test.ts": "recovery tests drive the real runner over restored and quarantined stores; not a production importer",
  "src/server/transports/operations-mcp.ts": "mounted request adapter uses public release and error policy and receives the runtime as a value",
  "src/server/transports/operations-http.ts": "uses the public classifier and error serializer to avoid duplicating wire and failure policy; receives the runtime as a value",
  "packages/auth-provider-better-auth-proof/test/account-lifecycle.test.ts": "D3-1a provider proof drives the real controller listener through the mounted boundary driver and reads the contract's fresh-login window; not a production importer",
  "src/features/account-admin/account-admin-client.ts": "D3-1a browser account client validates requests and replies against the shared account contract only; never the module or a server path",
  "src/server/infrastructure/sqlite/account-upgrade-acts.ts": "D3-1a upgrade refuses account IDs outside the shared contract's accountId grammar, so the SQL rule cannot drift from the operations",
  "src/server/infrastructure/sqlite/account-id-grammar.test.ts": "pins the upgrade's account ID rule against the shared contract's accountId validator; not a production importer",
  "src/server/infrastructure/sqlite/role-administration-queries.test.ts": "D3-1b pins the role administration port's role and scope rules against the shared contract's role definitions; not a production importer",
  "src/cli/help.test.ts": "D3-1b checks that CLI help names every role a project grant accepts, read from the shared contract's projectRoles; since D3-7 it also builds refusals with the module's public OperationError and publicError; not a production importer",
  "src/server/installation-token-transports.test.ts": "D3-1c (OPEN-19) shows that the shared better-auth AgentTokenVerifier, from the module's public index, accepts the account token that token mode refuses; not a production importer",
  "src/server/bootstrap/authentication-provider-lifetime.ts": "D3-1d provider lifetime implements the account provider port: checks the target and raises operation errors through the module's public index and takes enroll and recover input typed by the shared contract",
  "src/cli/account-provider-input.ts": "D3-1d parser of the mounted account enroll and recover CLI verbs, a helper of session-describe.ts; names their operation IDs by the module's public AccountProviderOperationId type only",
  "src/server/bootstrap/account-provider-port.test.ts": "D3-1d checks the provider lifetime's account port with the module's OperationError and provider hooks and the contract's accountId; not a production importer",
  "packages/auth-provider-better-auth-proof/test/cli-provider-fixture.ts": "D3-1d CLI provider proof fixture reads socket failures by the shared contract's PublicOperationError type; test support, not a production importer",
  "packages/auth-provider-better-auth-proof/test/cli-provider-administration.test.ts": "D3-1d CLI provider administration proof reads public failures by the shared contract's PublicOperationError type; not a production importer",
  "packages/auth-provider-better-auth-proof/test/cli-provider-lifecycle.test.ts": "D3-1d CLI provider lifecycle proof calls the account port with provider hooks and checks its OperationError, the contract's accountId and public failures; not a production importer",
  "packages/auth-provider-better-auth-proof/test/production-composition.test.ts": "D3-1d production composition proof types the account provider port it reads from the offline composition; not a production importer",
  "packages/auth-provider-better-auth-proof/test/protected-recovery.test.ts": "D3-1d protected recovery proof reads account CLI refusals by the shared contract's PublicOperationError type; not a production importer",
  "packages/auth-provider-better-auth-proof/test/human-account-administration.test.ts": "D3-1d human account administration proof reads account enroll and recover refusals by the shared contract's PublicOperationError type; not a production importer",
  "src/features/operations/operation-client.ts": "browser client that sends every operation types its errors and judges a refusal by the shared contract only; never the module or a server path",
  "src/features/projects/project-reads-client.ts": "D3-1e browser project reads client validates session.describe and project list, status and worktrees requests and replies against the shared contract only, since D3-2b sends the Knowledge content operations and knowledge.create_thread on the operations surface the same way, and since D3-3b the six project mutations, decoded by the shared result decoder; never the module or a server path",
  "packages/auth-provider-better-auth-proof/test/provider-project-reads.test.ts": "D3-1e provider proof drives the project reads on the mounted operations surface through the test-only boundary driver and its cookie assertions; not a production importer",
  "tests/ui/dashboard-fixture.ts": "test-only full installation session description fixture",
  "src/cli/coordination-file.ts": "D1c-2 private CLI session file validates the stored authentication mode against the shared contract's authenticationModes only",
  "src/cli/coordination-command.ts": "D1c-2 online CLI session open, renew and close raise and serialize failures through the module's public OperationError and publicError and type them by the shared contract's ErrorCategory",
  "src/cli/coordination-command.test.ts": "D1c-2 checks the CLI session command's failures with the module's public OperationError and publicError; not a production importer",
  "src/server/admin-socket.ts": "D1c-2 unix listener validates the Coordination-Operator mode against the shared contract's authenticationModes only",
  "src/server/bootstrap/coordination-runtime.ts": "D1c-2 bootstrap revocation and presentation checks of the shared coordination budget use the module's public index and the shared contract's AuthenticationMode",
  "src/server/bootstrap/coordination-runtime.test.ts": "D1c-2 drives the coordination runtime and the real composition with the module's public index, its credential verifier fixture and the shared contract; not a production importer",
  [KNOWLEDGE_CONTENT_PORTS]: "D3-2a ports of the Knowledge content operations over the store, mounted by the composition since D3-2b: the module's public OperationError and KnowledgeContentPorts type only",
  "src/server/transports/operations-http-knowledge-limits.test.ts": "D3-2b HTTP request allowance test builds its runtime's refusals with the module's public OperationError and publicError; not a production importer",
  "src/server/transports/operations-mcp-knowledge-limits.test.ts": "D3-2b MCP request allowance test builds its runtime's refusals with the module's public OperationError and publicError; not a production importer",
  "tests/ui/account-fixture.ts": "D3-2b account UI fixture derives each fixture role's project permissions from the shared contract's roleDefinitions and projectPermissions; test support, not a production importer",
  "tests/ui/account-projects-support.ts": "D3-6 account browser tests type the permission combinations for profile and preset controls only",
  [PROJECT_MUTATION_PORTS]: "D3-3a ports of the six project and registration mutations over the store, imported by the composition alone since D3-3b and never constructing the operations: the module's public index only",
  [CLAIM_PORTS_ADAPTER]: "D3-4a bootstrap ports of the four claim operations over the store and Git, and the resolver's claim reader, mounted by the composition since D3-5: the module's public index only",
  [CONFIGURATION_PORTS]: "D3-6 configuration ports share the lifecycle hold and the public error and release contracts",
  [RUNTIME_LIFECYCLE_ADAPTER]: "D3-5 bootstrap ports of the six runtime operations over the registration hold and the runtime effects, imported by the composition alone and never constructing the operations: the module's public index only",
  "src/server/modules/runtime/runtime-effects.ts": "D3-5 runtime effects raise the effect point's refusals through the module's public OperationError only",
  "src/features/configuration/configuration-model.ts": "D3-6 configuration view reads permission hints from the session description using shared types only",
  "src/features/configuration/configuration-model.test.ts": "D3-6 configuration view tests type session descriptions with the shared contract",
  "src/features/projects/registry-claims.ts": "D3-5 browser registry claim model reads the claim relation of the shared contract's project list items only; never the module or a server path",
  "src/features/projects/registry-claims.test.ts": "D3-5 registry claim model test types its project list fixtures by the shared contract's ProjectListItem only; not a production importer",
  "src/features/projects/force-target.test.ts": "D3-5 forced-action target test types its project list fixtures by the shared contract's ProjectListItem only; not a production importer",
  [RUNTIME_OPERATIONS_FIXTURE]: "D3-6 provider fixture drives configuration, runtime and claim operations on the mounted operations surface through the test-only boundary driver; not a production importer",
  "src/server/modules/runtime/runtime-effects.test.ts": "D3-5 runtime effects test checks the effect point's refusals with the module's public OperationError; not a production importer",
  "src/server/bootstrap/claims.composition.test.ts": "D3-4a drives the unmounted claim adapter and the claim operations through the real runner over a real store with the module's public index and its fixtures; not a production importer",
  "src/shared/contracts/project-mutations.test.ts": "D3-3a checks the shared project mutation inputs against the shared contract's projectId and registrationId brands; not a production importer",
  "src/shared/contracts/project-mutation-results.ts": "D3-3b browser-safe decoder of the six project mutation results, shared by the browser client and the CLI, checks IDs with the shared contract's projectId and registrationId only; never the module or a server path",
  "src/server/transports/operations-mcp-projects.test.ts": "D3-3b MCP project mutation tool test builds its runtime's refusals with the module's public OperationError and publicError; not a production importer",
  "src/server/transports/operations-http.test.ts": "D3-3b HTTP request allowance test of the project mutations builds its runtime's refusals with the module's public OperationError and publicError; not a production importer",
  [PROJECT_MANAGEMENT_MODEL]: "D3-3b browser project management model checks the dialog's project and registration IDs with the shared contract's projectId and registrationId validators only; never the module or a server path",
  [PROJECT_WAIT_CONTRACT]: "D3-3c browser-safe project.wait contract types its project ID and compact status page by the shared contract's types only; never the module or a server path",
  "src/shared/contracts/project-wait.test.ts": "D3-3c checks the project.wait contract against the shared contract's projectId brand and status result types; not a production importer",
  "src/server/transports/operations-http-wait.test.ts": "D3-3c API and unix project wait test builds its runtime's refusals with the module's public OperationError and publicError, typed by the shared contract's PublicOperationError; not a production importer",
  "src/server/transports/operations-mcp-wait.test.ts": "D3-3c MCP project wait tool test builds its runtime's refusals with the module's public OperationError and publicError; not a production importer",
  [TEST_RUN_PORTS]: "D3-7 ports of the test-run operations over the job queue, the lifecycle hold and the run history, passed to the composition by controller start and never constructing the operations: the module's public index and the shared contract's ID brands only",
  "src/server/bootstrap/test-runs.test.ts": "D3-7 test-run ports test checks refusals with the module's public OperationError and builds identities with the shared contract's ID brands; not a production importer",
  "src/cli/test-run-commands.test.ts": "D3-7 CLI test-run command test builds its runtime's refusals with the module's public OperationError and publicError; not a production importer",
  [TEST_RUN_TRANSPORTS_FIXTURE]: "D3-7 transport proof fixture types the ports it is given and the public failures it reads; test support, not a production importer",
  "src/server/transports/test-runs-transports.test.ts": "D3-7 transport tests drive the mounted test-run operations over the module's store and credential fixtures; not a production importer",
  "src/server/node-preset-arguments.test.ts": "D3-7 preset argument test enqueues through the mounted operations over the module's store fixture; not a production importer",
  "src/server/verification-only.test.ts": "D3-7 verification-only test enqueues through the mounted operations over the module's store fixture; not a production importer",
  [SYSTEM_PORTS]: "D3-8a ports of the system operations over the storage manager, the process manager, Godot Web and the lifecycle hold, passed to the composition by controller start and never constructing the operations: the module's public index and the shared contract's projectId brand only",
  [VAULT_PORTS]: "D3-9 ports of the Vault operations over the encrypted Vault and its key files, passed to the composition by controller start and never constructing the operations: the module's public index only",
  [USER_BACKUP_PORTS]: "D3-10 ports of the export schedule operations over the schedules, their files and the decision about a stored owner, passed to the composition by controller start and never constructing the operations: the module's public index and the shared contract's types only",
  [BACKUP_PORTS]: "D3-11 ports of the installation backups over the copies, the restore requests and the decision about a stored principal, passed to the composition by controller start and never constructing the operations: the module's public index and the shared contract's types",
  [OFFLINE_WORKER_RECOVERY]: "D3-12 runs the two recovery operations of a stopped worker through the module's own runner and definitions, for the operator that holds the controller lock: the module's public index and the shared contract's PublicOperationError",
  [OFFLINE_BACKUPS]: "D3-11 runs the three backup operations of a stopped installation through the module's own runner and definitions, for the operator that holds the controller lock: the module's public index and the shared contract's PublicOperationError",
  "packages/auth-provider-better-auth-proof/test/http-admission.test.ts": "D3-11 provider proof types the backup port it holds open through the module's public index; not a production importer",
  [REMOTE_VERIFICATION_PORTS]: "D3-12 ports of the remote verification over the broker, the project directory and the account rows, imported by the composition alone and never constructing the operations: the module's public index and the shared contract's types only",
  [PROJECT_TRANSFER_PORTS]: "D3-10b ports of the project transfers over the store, the attachment storage and the host's files, imported by the composition alone and never constructing the operations: the module's public index only",
  "src/server/directory-browser.ts": "D3-8a directory browser raises its refusals through the module's public OperationError only",
  "src/server/bootstrap/backups.test.ts": "D3-11 installation backup ports test checks refusals with the module's public OperationError and names stored principals; not a production importer",
  "tests/ui/backup-fixture.ts": "D3-11 UI fixture of the installation backups types its permission list by the shared contract only; test support, not a production importer",
  "src/server/bootstrap/user-backups.test.ts": "D3-10 export schedule ports test checks refusals with the module's public OperationError and names stored owners; not a production importer",
  "src/server/bootstrap/system.test.ts": "D3-8a system ports test checks refusals with the module's public OperationError and builds release contexts with the shared contract's ID brands; not a production importer",
  "tests/ui/system-fixture.ts": "D3-8a UI fixture of the system operations types its session description by the shared contract only; test support, not a production importer",
  "tests/ui/shots-world.ts": "D3-8c screenshot fixture types its sample worktrees and failures by the shared contract only; test support, not a production importer",
  "tests/ui/vault-fixture.ts": "D3-9 UI fixture of the Vault operations types its permission lists by the shared contract only; test support, not a production importer",
  "tests/ui/user-backup-fixture.ts": "D3-10c UI fixture of the export operations types its permission lists by the shared contract only; test support, not a production importer",
  "tests/ui/user-backups.spec.ts": "D3-10c exports view browser tests type their installation permissions by the shared contract only",
  "tests/ui/account-access.spec.ts": "D3-8c table of what each role reaches takes the full permission lists of the shared contract; test support, not a production importer",
  "tests/ui/account-system.spec.ts": "D3-8a system section browser tests type their permission combinations by the shared contract only",
  "src/server/bootstrap/event-hub.ts": "D3-8b event hub is the subscription source of events.subscribe: the module's public port types only",
  "src/server/bootstrap/event-hub.test.ts": "D3-8b event hub test builds its principals with the shared contract's accountId; not a production importer",
  "src/server/transports/operations-events-http.ts": "D3-8b SSE adapter of the released event stream, called by the HTTP operations adapter: the module's public types and the shared contract's PublicOperationError only",
  "src/server/transports/operations-events-http.test.ts": "D3-8b event stream test drives the real operation and runner over the module's in-memory world; not a production importer",
  "src/server/transports/events-subscribe-route.test.ts": "D3-8b route test drives the mounted event stream over the module's store and credential fixtures; not a production importer",
  "src/features/dashboard/registration-reads.ts": "D3-8b dashboard types a registration's released status and worktrees by the shared contract only; never the module or a server path",
  "src/features/dashboard/registration-reads.test.ts": "D3-8b dashboard read test types its released answers by the shared contract only; not a production importer",
  "src/features/projects/registration-snapshot.ts": "D3-8b registration snapshot joins the released status and worktree types of the shared contract only; never the module or a server path",
  "src/features/projects/registration-snapshot.test.ts": "D3-8b registration snapshot test types its released answers by the shared contract only; not a production importer",
  "src/features/runtime/failure-alert.tsx": "D3-8b failure alert types the released failure by the shared contract only; never the module or a server path",
  "src/features/runtime/localized-failure.ts": "D3-8b failure texts are chosen by the released failure type of the shared contract only; never the module or a server path",
  "src/features/logs/logs-dashboard.tsx": "D3-8b logs view types the released phase by the shared contract only; never the module or a server path",
  "packages/auth-provider-better-auth-proof/test/event-stream-proof.ts": "D3-8b event stream proof verifies credentials with the module's verifier fixture; test support, not a production importer",
  "tests/integration/backup-operations.test.ts": "D3-8b integration test types the released project list by the shared contract only; not a production importer",
  "tests/integration/knowledge-flow.test.ts": "D3-8b integration test types the released project list by the shared contract only; not a production importer",
  "tests/integration/multi-project-switching.test.ts": "D3-8b integration test types the released project status by the shared contract only; not a production importer",
  "src/features/shell/views.ts": "D3-8c view list types the permission a view needs by the shared contract only; never the module or a server path",
  "src/features/shell/current-worktree.test.ts": "D3-8c current worktree test types its trees by the shared contract only; not a production importer",
  "tests/ui/configuration-fixture.ts": "D3-8b UI fixture types its released registration facts by the shared contract only; test support, not a production importer",
});
/**
 * The D3-1a to D3-1e entries of {@link APPROVED_IMPORTERS}, and the cookie
 * proof since D3-1d, each limited to exactly the files listed here: the shared
 * contract, for the provider proofs the test-only boundary driver, and for the
 * token-mode transport test, the provider lifetime, the CLI provider input and
 * the account provider proofs the module's public index. None may reach the
 * module's implementation (runner, operations, adapters). The browser clients,
 * for accounts and roles (D3-1a) and for project reads (D3-1e), reach only the
 * shared contract and no server or CLI path at all; every browser importer
 * must be listed here.
 *
 * D1c-2 adds every new importer here as well: the CLI session file and the
 * unix listener reach the contract alone; the online CLI session command and
 * the bootstrap coordination runtime the public index and the contract; their
 * tests the public index and, for the runtime test only, the credential
 * verifier test fixture (no implementation file).
 *
 * D3-2a adds the Knowledge content ports (mounted by the composition since
 * D3-2b): the public index only, never the operation definitions or the
 * runner behind it.
 *
 * D3-2b adds test-only importers: the HTTP and MCP request allowance tests
 * reach the public index alone, the account UI fixture the contract alone.
 *
 * D3-3a adds the project mutation ports: the public index only, never the
 * operation definitions, the projection or the runner behind it. Its shared
 * project mutation contract test reaches the shared contract alone.
 *
 * D3-3b adds the shared project mutation result decoder, which reaches the
 * shared contract alone and, like browser code, no builtin and no server or
 * CLI path, and the MCP project tool and HTTP request allowance tests,
 * which reach the public index alone. It also adds the browser project
 * management model, which reaches the shared contract alone and no builtin,
 * server or CLI path.
 *
 * D3-3c adds the project wait contract and its test, which reach the shared
 * contract alone and, like browser code, no builtin and no server or CLI
 * path, and the API, unix and MCP project wait tests, which reach the public
 * index and, for the API and unix test only, the shared contract.
 *
 * D3-5 adds the runtime lifecycle adapter and the runtime effects, which
 * reach the public index alone, and the browser account projects view, its
 * registration controls, the registry claim model and its test and the
 * forced-action target test, which reach the shared contract alone and no
 * builtin, server or CLI path, the runtime effects test, which reaches the
 * public index alone, and the runtime mutation provider proof, which
 * reaches the test-only boundary driver alone.
 *
 * D3-7 adds the test-run ports, which reach the public index and the shared
 * contract's ID brands, never the operation definitions or the runner behind
 * the index; the browser registration tests panel, which reaches the shared
 * contract alone; and the tests and the transport fixture of the test-run
 * operations, which reach the public index, the contract and the module's
 * test fixtures only.
 *
 * D3-8a adds the system ports, which reach the public index and the shared
 * contract's project ID brand, never the operation definitions or the runner
 * behind the index; the directory browser, which reaches the public index
 * alone; the browser system views, which reach the shared contract alone; and
 * the tests and the UI fixture of the system operations.
 * D3-8b adds the event hub and the SSE adapter, which reach the public index
 * and, for the adapter, the contract, and their tests.
 * D3-9 adds the Vault ports, which reach the public index alone.
 * D3-10 adds the export schedule ports, which reach the public index and the shared contract.
 * D3-10b adds the project transfer ports, which reach the public index alone.
 */
const NARROW_IMPORTERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "packages/auth-provider-better-auth-proof/test/account-lifecycle.test.ts": ["src/server/modules/operations/http-boundary-driver.ts", "src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/cli-provider-lifecycle-operations-cookie.test.ts": ["src/server/modules/operations/http-boundary-driver.ts", "src/server/modules/operations/index.ts"],
  "src/features/account-admin/account-admin-client.ts": ["src/shared/contracts/operations.ts"],
  "src/server/infrastructure/sqlite/account-upgrade-acts.ts": ["src/shared/contracts/operations.ts"],
  "src/server/infrastructure/sqlite/account-id-grammar.test.ts": ["src/shared/contracts/operations.ts"],
  "src/server/infrastructure/sqlite/role-administration-queries.test.ts": ["src/shared/contracts/operations.ts"],
  "src/cli/help.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/server/installation-token-transports.test.ts": ["src/server/modules/operations/index.ts"],
  "src/server/bootstrap/authentication-provider-lifetime.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/cli/account-provider-input.ts": ["src/server/modules/operations/index.ts"],
  "src/server/bootstrap/account-provider-port.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/cli-provider-fixture.ts": ["src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/cli-provider-administration.test.ts": ["src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/cli-provider-lifecycle.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/production-composition.test.ts": ["src/server/modules/operations/index.ts"],
  "packages/auth-provider-better-auth-proof/test/protected-recovery.test.ts": ["src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/human-account-administration.test.ts": ["src/shared/contracts/operations.ts"],
  "src/features/operations/operation-client.ts": ["src/shared/contracts/operations.ts"],
  "src/features/projects/project-reads-client.ts": ["src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/provider-project-reads.test.ts": ["src/server/modules/operations/http-boundary-driver.ts"],
  "tests/ui/dashboard-fixture.ts": ["src/shared/contracts/operations.ts"],
  "src/cli/coordination-file.ts": ["src/shared/contracts/operations.ts"],
  "src/cli/coordination-command.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/cli/coordination-command.test.ts": ["src/server/modules/operations/index.ts"],
  "src/server/admin-socket.ts": ["src/shared/contracts/operations.ts"],
  "src/server/bootstrap/coordination-runtime.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/server/bootstrap/coordination-runtime.test.ts": ["src/server/modules/operations/adapters/credential-verifier-fixture.ts", "src/server/modules/operations/index.ts",
    "src/shared/contracts/operations.ts"],
  [KNOWLEDGE_CONTENT_PORTS]: ["src/server/modules/operations/index.ts"],
  "src/server/transports/operations-http-knowledge-limits.test.ts": ["src/server/modules/operations/index.ts"],
  "src/server/transports/operations-mcp-knowledge-limits.test.ts": ["src/server/modules/operations/index.ts"],
  "tests/ui/account-fixture.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/account-projects-support.ts": ["src/shared/contracts/operations.ts"],
  [PROJECT_MUTATION_PORTS]: ["src/server/modules/operations/index.ts"],
  [CLAIM_PORTS_ADAPTER]: ["src/server/modules/operations/index.ts"],
  [CONFIGURATION_PORTS]: ["src/server/modules/operations/index.ts"],
  [RUNTIME_LIFECYCLE_ADAPTER]: ["src/server/modules/operations/index.ts"],
  "src/server/modules/runtime/runtime-effects.ts": ["src/server/modules/operations/index.ts"],
  "src/features/configuration/configuration-model.ts": ["src/shared/contracts/operations.ts"],
  "src/features/configuration/configuration-model.test.ts": ["src/shared/contracts/operations.ts"],
  "src/features/projects/registry-claims.ts": ["src/shared/contracts/operations.ts"],
  "src/features/projects/registry-claims.test.ts": ["src/shared/contracts/operations.ts"],
  "src/features/projects/force-target.test.ts": ["src/shared/contracts/operations.ts"],
  [RUNTIME_OPERATIONS_FIXTURE]: ["src/server/modules/operations/http-boundary-driver.ts"],
  "src/server/modules/runtime/runtime-effects.test.ts": ["src/server/modules/operations/index.ts"],
  "src/shared/contracts/project-mutations.test.ts": ["src/shared/contracts/operations.ts"],
  "src/shared/contracts/project-mutation-results.ts": ["src/shared/contracts/operations.ts"],
  "src/server/transports/operations-mcp-projects.test.ts": ["src/server/modules/operations/index.ts"],
  "src/server/transports/operations-http.test.ts": ["src/server/modules/operations/index.ts"],
  [PROJECT_MANAGEMENT_MODEL]: ["src/shared/contracts/operations.ts"],
  [PROJECT_WAIT_CONTRACT]: ["src/shared/contracts/operations.ts"],
  "src/shared/contracts/project-wait.test.ts": ["src/shared/contracts/operations.ts"],
  "src/server/transports/operations-http-wait.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/server/transports/operations-mcp-wait.test.ts": ["src/server/modules/operations/index.ts"],
  [TEST_RUN_PORTS]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/server/bootstrap/test-runs.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/cli/test-run-commands.test.ts": ["src/server/modules/operations/index.ts"],
  [TEST_RUN_TRANSPORTS_FIXTURE]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/server/transports/test-runs-transports.test.ts": ["src/server/modules/operations/adapters/credential-verifier-fixture.ts", "src/server/modules/operations/knowledge-writes-fixture.ts"],
  "src/server/node-preset-arguments.test.ts": ["src/server/modules/operations/knowledge-writes-fixture.ts"],
  "src/server/verification-only.test.ts": ["src/server/modules/operations/knowledge-writes-fixture.ts"],
  [SYSTEM_PORTS]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  [VAULT_PORTS]: ["src/server/modules/operations/index.ts"],
  [USER_BACKUP_PORTS]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  [BACKUP_PORTS]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  [OFFLINE_WORKER_RECOVERY]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  [OFFLINE_BACKUPS]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/http-admission.test.ts": ["src/server/modules/operations/index.ts"],
  [REMOTE_VERIFICATION_PORTS]: ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  [PROJECT_TRANSFER_PORTS]: ["src/server/modules/operations/index.ts"],
  "src/server/directory-browser.ts": ["src/server/modules/operations/index.ts"],
  "src/server/bootstrap/backups.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "tests/ui/backup-fixture.ts": ["src/shared/contracts/operations.ts"],
  "src/server/bootstrap/user-backups.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/server/bootstrap/system.test.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "tests/ui/system-fixture.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/shots-world.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/vault-fixture.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/user-backup-fixture.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/user-backups.spec.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/account-access.spec.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/account-system.spec.ts": ["src/shared/contracts/operations.ts"],
  "src/server/bootstrap/event-hub.ts": ["src/server/modules/operations/index.ts"],
  "src/server/bootstrap/event-hub.test.ts": ["src/shared/contracts/operations.ts"],
  "src/server/transports/operations-events-http.ts": ["src/server/modules/operations/index.ts", "src/shared/contracts/operations.ts"],
  "src/server/transports/operations-events-http.test.ts": ["src/server/modules/operations/index.ts", "src/server/modules/operations/operations-fixture.ts"],
  "src/server/transports/events-subscribe-route.test.ts": ["src/server/modules/operations/adapters/credential-verifier-fixture.ts", "src/server/modules/operations/knowledge-writes-fixture.ts"],
  "src/features/dashboard/registration-reads.ts": ["src/shared/contracts/operations.ts"],
  "src/features/dashboard/registration-reads.test.ts": ["src/shared/contracts/operations.ts"],
  "src/features/projects/registration-snapshot.ts": ["src/shared/contracts/operations.ts"],
  "src/features/projects/registration-snapshot.test.ts": ["src/shared/contracts/operations.ts"],
  "src/features/runtime/failure-alert.tsx": ["src/shared/contracts/operations.ts"],
  "src/features/runtime/localized-failure.ts": ["src/shared/contracts/operations.ts"],
  "src/features/logs/logs-dashboard.tsx": ["src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/event-stream-proof.ts": ["src/server/modules/operations/adapters/credential-verifier-fixture.ts"],
  "tests/integration/backup-operations.test.ts": ["src/shared/contracts/operations.ts"],
  "tests/integration/knowledge-flow.test.ts": ["src/shared/contracts/operations.ts"],
  "tests/integration/multi-project-switching.test.ts": ["src/shared/contracts/operations.ts"],
  "src/features/shell/views.ts": ["src/shared/contracts/operations.ts"],
  "src/features/shell/current-worktree.test.ts": ["src/shared/contracts/operations.ts"],
  "tests/ui/configuration-fixture.ts": ["src/shared/contracts/operations.ts"],
});
/** D1c-2 browser coordination helper: it imports nothing, so neither the module, the contract nor any server path. */
const TAB_COORDINATION = "src/features/coordination/tab-coordination.ts";
const COMPOSITION = "src/server/bootstrap/operations-runtime.ts";
/** The D3-1d CLI provider proof fixture: test support without a test file name, so the bootstrap guards scan it. */
const CLI_PROVIDER_FIXTURE = "packages/auth-provider-better-auth-proof/test/cli-provider-fixture.ts";
const RUNTIME_READER_FIXTURE = "packages/auth-provider-better-auth-proof/test/runtime-reader-fixture.ts";
/**
 * The D3-3b isolated browser proof composition: test support without a test
 * file name, so the composition guard scans it. It builds the operations
 * runtime for the provider proofs' isolated listener.
 */
const ISOLATED_BROWSER_COMPOSITION = "packages/auth-provider-better-auth-proof/test/isolated-browser-composition.ts";
/** Test support that imports {@link ISOLATED_BROWSER_COMPOSITION}: the browser proof fixture and the session restart worker. */
const BROWSER_PROOF_FIXTURE = "packages/auth-provider-better-auth-proof/test/browser-authentication-fixture.ts";
const SESSION_RESTART_WORKER = "packages/auth-provider-better-auth-proof/test/fixtures/session-restart-worker.ts";
const BROWSER_FACTOR_HELPERS = "packages/auth-provider-better-auth-proof/test/browser-factor-helpers.ts";
/** The D3-8b proof of the event stream over the real provider: test support without a test file name, so the guards scan it. */
const EVENT_STREAM_PROOF = "packages/auth-provider-better-auth-proof/test/event-stream-proof.ts";
const LIFECYCLE_PROOF = "packages/auth-provider-better-auth-proof/test/lifecycle-proof.ts";
const ISOLATED_BROWSER_APPROVAL = "D3-3b isolated browser proof composition builds the operations runtime behind the provider proofs' isolated listener over production code; test support, not a production importer";

interface Analysis { readonly literals: readonly string[]; readonly dynamic: readonly string[] }

function scriptKind(fileName: string): ts.ScriptKind {
  return /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/** One analysis per file and text: the guards below read the whole repository many times, and parsing it is nearly all of their time. */
const analysed = new Map<string, { text: string; analysis: Analysis }>();

/** Every module specifier of a source text, split into literal ones and non-literal loader calls. */
function analyse(fileName: string, text: string): Analysis {
  const known = analysed.get(fileName);
  if (known?.text === text) return known.analysis;
  const analysis = parse(fileName, text);
  analysed.set(fileName, { text, analysis });
  return analysis;
}

function parse(fileName: string, text: string): Analysis {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const literals: string[] = [];
  const dynamic: string[] = [];
  const argument = (call: ts.CallExpression, what: string) => {
    const first = call.arguments[0];
    if (first && ts.isStringLiteralLike(first)) literals.push(first.text);
    else dynamic.push(`${what} at line ${source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1}`);
  };
  const isCreateRequireCall = (node: ts.Node): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createRequire";
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      if (ts.isStringLiteralLike(node.moduleSpecifier)) literals.push(node.moduleSpecifier.text);
      else dynamic.push("module specifier");
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      if (ts.isStringLiteralLike(expression)) literals.push(expression.text); else dynamic.push("import = require()");
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      literals.push(node.argument.literal.text);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) argument(node, "import()");
      else if (ts.isIdentifier(callee) && callee.text === "require") argument(node, "require()");
      else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve" && ts.isIdentifier(callee.expression) && callee.expression.text === "require") argument(node, "require.resolve()");
      else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "require" && ts.isIdentifier(callee.expression) && callee.expression.text === "module") argument(node, "module.require()");
      else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve" && ts.isMetaProperty(callee.expression)) argument(node, "import.meta.resolve()");
      else if (isCreateRequireCall(callee)) argument(node, "createRequire()()");
      else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve" && isCreateRequireCall(callee.expression)) argument(node, "createRequire().resolve()");
      if (isCreateRequireCall(node)) {
        const parent = node.parent;
        const boundToRequire = ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.name.text === "require";
        const resolvedHere = ts.isPropertyAccessExpression(parent) && parent.name.text === "resolve" && ts.isCallExpression(parent.parent);
        const calledHere = ts.isCallExpression(parent) && parent.expression === node;
        if (!boundToRequire && !resolvedHere && !calledHere) {
          dynamic.push(`createRequire() alias at line ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { literals, dynamic };
}

function realOrSelf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** Guard over one repository root. Separate so that the self-test can run it on a temporary tree. */
function createGuard(root: string, composition = false, target?: string) {
  const moduleDirectory = realOrSelf(join(root, target ?? (composition ? COMPOSITION : "src/server/modules/operations")));
  const contractsFile = realOrSelf(join(root, target ?? (composition ? COMPOSITION : "src/shared/contracts/operations.ts")));
  const contractsBase = join(root, target ? target.slice(0, -3) : composition ? COMPOSITION.slice(0, -3) : "src/shared/contracts/operations");
  const moduleBase = join(root, target ? target.slice(0, -3) : composition ? COMPOSITION.slice(0, -3) : "src/server/modules/operations");

  const insideTarget = (path: string) => path === moduleDirectory || path.startsWith(moduleDirectory + sep) || path === contractsFile;

  function specifierBase(fromFile: string, specifier: string): string | null {
    if (specifier.startsWith("file:")) { try { return fileURLToPath(specifier); } catch { return null; } }
    if (specifier === "@" || specifier.startsWith("@/")) return join(root, "src", specifier.slice(2));
    if (specifier.startsWith(".")) return resolve(dirname(fromFile), specifier);
    return isAbsolute(specifier) ? resolve(specifier) : null;
  }

  /** Whether a literal specifier written in `fromFile` reaches the module or its contracts file. */
  function reaches(fromFile: string, specifier: string): boolean {
    const base = specifierBase(fromFile, specifier);
    if (!base) return false;
    // Lexical match first: a missing target with the module's name is still an import of it.
    const lexical = base.replace(/\.(?:[cm]?[jt]sx?|d\.ts)$/, "").replace(/[\\/]index$/, "");
    if (lexical === moduleBase || lexical.startsWith(moduleBase + sep) || lexical === contractsBase) return true;
    // Then by real path, so a symlink anywhere on the way cannot hide the target.
    for (const suffix of RESOLVE_EXTENSIONS) {
      const candidate = base + suffix;
      if (existsSync(candidate) && insideTarget(realOrSelf(candidate))) return true;
    }
    const withoutExtension = base.replace(/\.(?:[cm]?js|jsx)$/, "");
    if (withoutExtension !== base) {
      for (const suffix of [".ts", ".tsx", ".mts", ".cts"]) if (existsSync(withoutExtension + suffix) && insideTarget(realOrSelf(withoutExtension + suffix))) return true;
    }
    return false;
  }

  /** The real path of the file a literal specifier names, else its lexical base; null for a bare package or builtin. */
  function fileOf(fromFile: string, specifier: string): string | null {
    const base = specifierBase(fromFile, specifier);
    if (!base) return null;
    const withoutExtension = base.replace(/\.(?:[cm]?js|jsx)$/, "");
    for (const candidate of [...RESOLVE_EXTENSIONS.map(suffix => base + suffix), ...[".ts", ".tsx", ".mts", ".cts"].map(suffix => withoutExtension + suffix)]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return realOrSelf(candidate);
    }
    return base;
  }

  const exempt = (file: string) => (composition || target) ? /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
    : file === join(root, "src/shared/contracts/operations.ts") || file.startsWith(moduleBase + sep);

  /** The inventory: files to scan and symbolic links found inside it. */
  function inventory(): { files: string[]; symlinks: string[]; missing: string[] } {
    const files: string[] = [], symlinks: string[] = [], missing: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : 1))) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) symlinks.push(path);
        else if (entry.isDirectory()) { if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(path); }
        else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) files.push(path);
      }
    };
    for (const directory of INVENTORY_DIRECTORIES) {
      const path = join(root, directory);
      if (existsSync(path) && statSync(path).isDirectory()) walk(path); else missing.push(directory);
    }
    for (const file of ROOT_FILES) {
      const path = join(root, file);
      if (existsSync(path)) files.push(path); else missing.push(file);
    }
    const scanned = new Set(files.filter(file => !exempt(file)));
    if (target) {
      // Test files are exempt only while unreachable from production. Follow
      // literal edges transitively, including cycles and emitted .js specifiers.
      const byRealPath = new Map(files.map(file => [realOrSelf(file), file]));
      for (const file of scanned) {
        for (const specifier of analyse(file, readFileSync(file, "utf8")).literals) {
          const base = specifierBase(file, specifier);
          if (!base) continue;
          const bases = [base, base.replace(/\.(?:[cm]?js|jsx)$/, "")];
          for (const candidate of bases.flatMap(base => RESOLVE_EXTENSIONS.map(suffix => base + suffix))) {
            const imported = byRealPath.get(realOrSelf(candidate));
            if (imported) { scanned.add(imported); break; }
          }
        }
      }
    }
    return { files: [...scanned], symlinks, missing };
  }

  /** Every violation, as stable text lines. */
  function violations(allowlist: Readonly<Record<string, string>>, importers: Readonly<Record<string, string>> = {}): string[] {
    const { files, symlinks } = inventory();
    const found: string[] = [];
    for (const link of symlinks) found.push(`${relative(root, link)}: symbolic link inside the inventory`);
    for (const file of files) {
      const name = relative(root, file).split(sep).join("/");
      const text = readFileSync(file, "utf8");
      const { literals, dynamic } = analyse(file, text);
      for (const specifier of literals) if (reaches(file, specifier) && !Object.prototype.hasOwnProperty.call(importers, name)) found.push(`${name}: imports ${specifier}`);
      // Text scan of allowlisted production files, including strings/templates
      // feeding computed imports. The module guard keeps its own allowlist semantics.
      if (composition && Object.prototype.hasOwnProperty.call(allowlist, name) && text.includes("operations-runtime")) {
        found.push(`${name}: composition name in allowlisted text scan`);
      }
      if (target && Object.prototype.hasOwnProperty.call(allowlist, name) && text.includes(target.split("/").at(-1)!.replace(/\.ts$/, ""))) {
        found.push(`${name}: target name in allowlisted text scan`);
      }
      if (dynamic.length > 0 && !Object.prototype.hasOwnProperty.call(allowlist, name)) {
        for (const each of dynamic) found.push(`${name}: non-literal ${each}`);
      }
    }
    return found;
  }

  function invalidImporters(importers: Readonly<Record<string, string>>): string[] {
    const files = new Set(inventory().files);
    return Object.entries(importers).flatMap(([name, reason]) => {
      const path = join(root, name);
      return reason.length > 10 && files.has(path) && analyse(path, readFileSync(path, "utf8")).literals.some(specifier => reaches(path, specifier))
        ? [] : [`${name}: approved importer must be a real inventory file importing the module`];
    });
  }
  return { reaches, fileOf, inventory, violations, invalidImporters };
}

/** Browser code, as `src/architecture.test.ts` names it. */
const BROWSER = /^src\/(app|features|components|i18n)\//;
/** Code the browser loads: browser code and the shared contracts (D3-3b), held to the same import rule. */
const BROWSER_SAFE = /^src\/(app|features|components|i18n|shared)\//;

/**
 * Each narrow importer reaches the module or contract, and only through the
 * listed files; browser code and shared contracts among them also import no
 * builtin and no server or CLI path, through the contract or otherwise.
 */
function narrowViolations(root: string, narrow: Readonly<Record<string, readonly string[]>>): string[] {
  const guard = createGuard(root), real = realOrSelf(root), found: string[] = [];
  const local = (file: string | null) => file === null ? null : relative(real, realOrSelf(file)).split(sep).join("/");
  for (const [name, allowed] of Object.entries(narrow)) {
    const path = join(root, name);
    if (!existsSync(path)) { found.push(`${name}: missing`); continue; }
    const literals = analyse(path, readFileSync(path, "utf8")).literals;
    const reaching = literals.filter(specifier => guard.reaches(path, specifier));
    if (reaching.length === 0) found.push(`${name}: reaches none of ${allowed.join(", ")}`);
    for (const specifier of reaching) {
      const file = local(guard.fileOf(path, specifier));
      if (file === null || !allowed.includes(file)) found.push(`${name}: reaches ${specifier} beyond ${allowed.join(", ")}`);
    }
    if (BROWSER_SAFE.test(name)) {
      for (const specifier of literals) {
        const file = local(guard.fileOf(path, specifier));
        if (isBuiltin(specifier) || (file !== null && /^src\/(server|cli)\//.test(file))) found.push(`${name}: browser code imports ${specifier}`);
      }
    }
  }
  return found;
}

/**
 * Every production mention of {@link PROJECT_MUTATIONS_FACTORY}: an
 * identifier (call, reference, property access, import or re-export, aliased
 * or not, type query) or a string or template part containing the name.
 * Comments are not mentions. Production is the inventory of the guard on the
 * ports: every non-test file, the module's own included, and every test file
 * a production file reaches. Allowed are exactly four mentions, each counted
 * on its own: one exported function declaration in
 * {@link PROJECT_MUTATIONS_DEFINITION}, one plain, non-type re-export from
 * `./project-mutations` in {@link OPERATIONS_INDEX} and, in the composition
 * (D3-3b), one plain, non-type, unaliased import from `../modules/operations`
 * and one direct call inside the exported {@link COMPOSITION_FUNCTION}. A
 * missing or second one fails, so a rename, a removed re-export or a dropped
 * registration cannot leave the check empty; every other form in the
 * composition (an alias, a reference, a type query, a call elsewhere, an
 * import from another path) is a mention.
 */
interface FactorySpec {
  readonly factory: string;
  readonly definition: string;
  /** The index's re-export specifier. */
  readonly from: string;
  /** Whether the composition imports and calls the factory (mounted). */
  readonly composed: boolean;
  /** A bootstrap file that may import the factory once and call it once inside its exported function: an unmounted adapter, or beside the composition the offline one (D3-11). `step` names the function's own `const` arrow that holds the call. */
  readonly adapter?: { readonly file: string; readonly function: string; readonly step?: string };
}
const PROJECT_MUTATIONS_FACTORY_SPEC: FactorySpec = Object.freeze({
  factory: PROJECT_MUTATIONS_FACTORY, definition: PROJECT_MUTATIONS_DEFINITION, from: "./project-mutations", composed: true,
});
/** D3-4a: the claim factory is declared, re-exported and built by its adapter, never imported or called by a composition (since D3-5 the composition calls the adapter). */
const CLAIM_OPERATIONS_FACTORY_SPEC: FactorySpec = Object.freeze({
  factory: CLAIM_OPERATIONS_FACTORY, definition: CLAIM_DEFINITIONS, from: "./claims", composed: false,
  adapter: Object.freeze({ file: CLAIM_PORTS_ADAPTER, function: CLAIM_ADAPTER_FUNCTION }),
});
/** D3-5: the runtime factory is declared, re-exported, imported by the composition and called once inside its function. */
const RUNTIME_OPERATIONS_FACTORY_SPEC: FactorySpec = Object.freeze({
  factory: RUNTIME_OPERATIONS_FACTORY, definition: RUNTIME_DEFINITIONS, from: "./runtime", composed: true,
});

function factoryMentions(root: string, spec: FactorySpec = PROJECT_MUTATIONS_FACTORY_SPEC): string[] {
  const found: string[] = [];
  const composition = COMPOSITION;
  const { factory, definition, adapter } = spec;
  /** The files that may import and call the factory, and the exported function each call must sit in. */
  const builders: { file: string; function: string; step?: string }[] = [...(spec.composed ? [{ file: composition, function: COMPOSITION_FUNCTION }] : []), ...(adapter ? [adapter] : [])];
  const slots: ReadonlyArray<readonly [string, string]> = [[definition, "declaration"], [OPERATIONS_INDEX, "re-export"],
    ...builders.flatMap(({ file }): [string, string][] => [[file, "import"], [file, "call"]])];
  const allowed = new Map<string, number>(slots.map(([name, kind]): [string, number] => [`${name} ${kind}`, 0]));
  /** The innermost function-like node around `node`, if any. */
  const enclosingFunction = (node: ts.Node): ts.SignatureDeclaration | undefined => {
    for (let current = node.parent; current; current = current.parent) if (ts.isFunctionLike(current)) return current;
    return undefined;
  };
  for (const file of createGuard(root, false, PROJECT_MUTATION_PORTS).inventory().files) {
    const name = relative(root, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    if (!text.includes(factory)) continue;
    const builder = builders.find(each => each.file === name);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
    const declaration = (node: ts.Identifier) => name === definition && ts.isFunctionDeclaration(node.parent) && node.parent.name === node
      && (node.parent.modifiers ?? []).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    const reexport = (node: ts.Identifier) => {
      if (name !== OPERATIONS_INDEX || !ts.isExportSpecifier(node.parent) || node.parent.propertyName || node.parent.name !== node || node.parent.isTypeOnly) return false;
      const statement = node.parent.parent.parent;
      return !statement.isTypeOnly && !!statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === spec.from;
    };
    const imported = (node: ts.Identifier) => {
      if (!builder || !ts.isImportSpecifier(node.parent) || node.parent.propertyName || node.parent.name !== node || node.parent.isTypeOnly) return false;
      const clause = node.parent.parent.parent, statement = clause.parent;
      return clause.phaseModifier === undefined && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === "../modules/operations";
    };
    const called = (node: ts.Identifier) => {
      if (!builder || !ts.isCallExpression(node.parent) || node.parent.expression !== node) return false;
      let around = enclosingFunction(node);
      if (builder.step !== undefined) {
        if (!around || !ts.isArrowFunction(around) || !ts.isVariableDeclaration(around.parent) || !ts.isIdentifier(around.parent.name) || around.parent.name.text !== builder.step) return false;
        around = enclosingFunction(around);
      }
      return !!around && ts.isFunctionDeclaration(around) && around.name?.text === builder.function && ts.isSourceFile(around.parent)
        && (around.modifiers ?? []).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    };
    const count = (kind: string) => allowed.set(`${name} ${kind}`, (allowed.get(`${name} ${kind}`) ?? 0) + 1);
    const mention = (node: ts.Node) => found.push(`${name}: names ${factory} at line ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node.text === factory) {
        if (declaration(node)) count("declaration");
        else if (reexport(node)) count("re-export");
        else if (imported(node)) count("import");
        else if (called(node)) count("call");
        else mention(node);
      } else if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && node.text.includes(factory)) {
        mention(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const [name, kind] of slots) {
    const seen = allowed.get(`${name} ${kind}`) ?? 0;
    if (seen !== 1) found.push(`${name}: ${seen} allowed ${kind}s of ${factory} instead of exactly one`);
  }
  return found;
}

/** An operations' ports interface, its definitions module, the index's re-export specifier and the bootstrap adapter that names it, if any. */
interface PortsSpec {
  readonly ports: string;
  readonly definitions: string;
  readonly from: string;
  readonly adapter?: string;
}
const CLAIM_PORTS_SPEC: PortsSpec = Object.freeze({ ports: CLAIM_PORTS, definitions: CLAIM_DEFINITIONS, from: "./claims", adapter: CLAIM_PORTS_ADAPTER });
const RUNTIME_PORTS_SPEC: PortsSpec = Object.freeze({ ports: RUNTIME_PORTS, definitions: RUNTIME_DEFINITIONS, from: "./runtime" });

/**
 * Every production mention of a ports interface outside its definitions
 * module, which declares and uses it, its bootstrap adapter, if the spec
 * names one, which implements it, and the public index, which may name it
 * only in a type re-export from the definitions: an identifier or a string or
 * template part containing the name. Comments are not mentions. Production is
 * the inventory of {@link factoryMentions}. A definitions module that no
 * longer declares the interface, and a named adapter that no longer names
 * it, are error lines, so a rename cannot leave the check empty.
 */
function portsMentions(root: string, spec: PortsSpec = CLAIM_PORTS_SPEC): string[] {
  const found: string[] = [];
  const { ports, definitions, adapter } = spec;
  let declared = 0, adapted = 0;
  for (const file of createGuard(root, false, PROJECT_MUTATION_PORTS).inventory().files) {
    const name = relative(root, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    if (!text.includes(ports)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
    const reexport = (node: ts.Identifier) => {
      if (name !== OPERATIONS_INDEX || !ts.isExportSpecifier(node.parent) || node.parent.propertyName || node.parent.name !== node) return false;
      const statement = node.parent.parent.parent;
      return (node.parent.isTypeOnly || statement.isTypeOnly) && !!statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
        && statement.moduleSpecifier.text === spec.from;
    };
    const visit = (node: ts.Node) => {
      const named = ts.isIdentifier(node) ? node.text === ports
        : (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && node.text.includes(ports);
      if (named) {
        if (name === definitions) {
          if (ts.isIdentifier(node) && ts.isInterfaceDeclaration(node.parent) && node.parent.name === node
            && (node.parent.modifiers ?? []).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) declared += 1;
        } else if (name === adapter) {
          if (ts.isIdentifier(node)) adapted += 1;
        } else if (!(ts.isIdentifier(node) && reexport(node))) {
          found.push(`${name}: names ${ports} at line ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (declared !== 1) found.push(`${definitions}: ${declared} exported declarations of ${ports} instead of exactly one`);
  if (adapter !== undefined && adapted === 0) found.push(`${adapter}: names ${ports} nowhere`);
  return found;
}

/**
 * Every way {@link OFFLINE_PROJECT_MUTATIONS} reaches the composition other
 * than a type-only import declaration (`import type { … } from`), as text
 * lines; and an error line when it does not reach it at all, so the approval
 * cannot go stale.
 */
function offlineCompositionUses(root: string): string[] {
  const path = join(root, OFFLINE_PROJECT_MUTATIONS);
  if (!existsSync(path)) return [`${OFFLINE_PROJECT_MUTATIONS}: missing`];
  const guard = createGuard(root, true), text = readFileSync(path, "utf8");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
  const typeOnly = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword && ts.isStringLiteral(statement.moduleSpecifier)
      && guard.reaches(path, statement.moduleSpecifier.text)) typeOnly.add(statement.moduleSpecifier.text);
  }
  const found: string[] = [];
  let reached = 0;
  const literals = analyse(path, text).literals;
  for (const specifier of literals) {
    if (!guard.reaches(path, specifier)) continue;
    reached += 1;
    if (!typeOnly.has(specifier)) found.push(`${OFFLINE_PROJECT_MUTATIONS}: reaches ${specifier} beyond a type-only import`);
  }
  // Each type-only specifier appears once among the literals; a second literal of it is another kind of use.
  for (const specifier of typeOnly) if (literals.filter(each => each === specifier).length !== 1) found.push(`${OFFLINE_PROJECT_MUTATIONS}: reaches ${specifier} beyond a type-only import`);
  if (reached === 0) found.push(`${OFFLINE_PROJECT_MUTATIONS}: does not import the composition`);
  return found;
}

/**
 * How a file, the composition by default, uses a bootstrap adapter it
 * imports (D3-5), as text lines; empty when it imports the adapter only
 * through import declarations whose value names are plain, unaliased members
 * of `values` (type-only imports are free) and reaches it through no other
 * specifier (no re-export, side-effect, default, namespace or dynamic
 * import). With a `call`, the file also calls it exactly once, directly
 * inside the exported {@link COMPOSITION_FUNCTION}, and references the
 * imported binding nowhere else; a property of that name (an option key, a
 * member access) is not a reference. A file that does not import the adapter
 * is an error line, so the check cannot pass empty.
 */
function compositionAdapterUses(root: string, adapter: string, values: readonly string[], call: string | null, file = COMPOSITION): string[] {
  const path = join(root, file);
  if (!existsSync(path)) return [`${file}: missing`];
  const guard = createGuard(root, false, adapter), text = readFileSync(path, "utf8");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
  const found: string[] = [];
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const reaching = analyse(path, text).literals.filter(specifier => guard.reaches(path, specifier));
  if (reaching.length === 0) return [`${file}: does not import ${adapter}`];
  let declared = 0, calls = 0;
  const imported = new Set<ts.Identifier>();
  /** The import declarations reaching the adapter: their names are checked here, never counted as mentions below. */
  const adapterImports = new Set<ts.ImportDeclaration>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) && guard.reaches(path, statement.moduleSpecifier.text)) {
      found.push(`${file}: re-exports ${statement.moduleSpecifier.text} at line ${line(statement)}`);
      declared += 1;
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !guard.reaches(path, statement.moduleSpecifier.text)) continue;
    declared += 1;
    adapterImports.add(statement);
    const clause = statement.importClause, from = statement.moduleSpecifier.text;
    if (!clause) { found.push(`${file}: imports ${from} for its side effects at line ${line(statement)}`); continue; }
    if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
    if (clause.name) found.push(`${file}: imports ${from} by default at line ${line(statement)}`);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) found.push(`${file}: imports ${from} as a namespace at line ${line(statement)}`);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        if (element.propertyName || !values.includes(element.name.text)) found.push(`${file}: imports ${element.propertyName?.text ?? element.name.text} from ${from} at line ${line(element)}`);
        else imported.add(element.name);
      }
    }
  }
  // Every literal reaching the adapter is one of the declarations above; another one is a dynamic import or require.
  if (reaching.length !== declared) found.push(`${file}: reaches ${adapter} beyond its import declarations`);
  if (call === null) return found;
  /** A name that is a property or member, never a reference to the imported binding: `{ name?: T }`, `{ name: value }`, `x.name`, `{ name: local } = x`. */
  const propertyName = (node: ts.Identifier) => {
    const parent = node.parent;
    return ((ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)
      || ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === node)
      || (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isBindingElement(parent) && parent.propertyName === node)
      || (ts.isQualifiedName(parent) && parent.right === node);
  };
  const visit = (node: ts.Node) => {
    const checkedImport = !!node.parent && ts.isImportSpecifier(node.parent) && adapterImports.has(node.parent.parent.parent.parent as ts.ImportDeclaration);
    if (ts.isIdentifier(node) && node.text === call && !imported.has(node) && !checkedImport && !propertyName(node)) {
      let around: ts.Node | undefined = node.parent;
      while (around && !ts.isFunctionLike(around)) around = around.parent;
      const direct = ts.isCallExpression(node.parent) && node.parent.expression === node && !!around && ts.isFunctionDeclaration(around)
        && around.name?.text === COMPOSITION_FUNCTION && ts.isSourceFile(around.parent) && (around.modifiers ?? []).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
      if (direct) calls += 1; else found.push(`${file}: names ${call} at line ${line(node)}`);
    } else if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && node.text.includes(call)) {
      found.push(`${file}: names ${call} at line ${line(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (calls !== 1) found.push(`${file}: ${calls} calls of ${call} inside ${COMPOSITION_FUNCTION} instead of exactly one`);
  return found;
}

/**
 * Every literal specifier of a browser-safe runtime contract (D3-5) that does
 * not resolve to zod or to a shared contract, as text lines; builtins and
 * server, CLI and feature paths among them.
 */
function runtimeContractImports(root: string): string[] {
  const guard = createGuard(root);
  const real = realOrSelf(root);
  const found: string[] = [];
  for (const name of RUNTIME_CONTRACTS) {
    const path = join(root, name);
    if (!existsSync(path)) { found.push(`${name}: missing`); continue; }
    for (const specifier of analyse(path, readFileSync(path, "utf8")).literals) {
      if (specifier === "zod") continue;
      const file = guard.fileOf(path, specifier);
      const local = file === null ? null : relative(real, realOrSelf(file)).split(sep).join("/");
      if (local === null || !/^src\/shared\/contracts\/[^/]+\.ts$/.test(local)) found.push(`${name}: imports ${specifier}`);
    }
  }
  return found;
}

const repository = resolve(".");
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("authorization contract stays unmounted", () => {
  it("has exactly the approved importers and no unlisted non-literal specifier", () => {
    const guard = createGuard(repository);
    const { files, missing } = guard.inventory();
    expect(missing).toEqual([]);
    // The scan covers every inventory root and every root configuration file.
    const roots = new Set(files.map(file => relative(repository, file).split(sep)[0]));
    for (const root of [...INVENTORY_DIRECTORIES, ...ROOT_FILES]) expect(roots.has(root)).toBe(true);
    // Every root-level source file is in the fixed list, so a new one cannot escape the inventory.
    const rootSources = readdirSync(repository, { withFileTypes: true })
      .filter(entry => entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))).map(entry => entry.name).sort();
    expect(rootSources).toEqual([...ROOT_FILES].sort());
    expect(guard.violations(ALLOWLIST, APPROVED_IMPORTERS)).toEqual([]);
    expect(guard.invalidImporters(APPROVED_IMPORTERS)).toEqual([]);
  }, 30_000);

  it("keeps the narrow D3-1a to D3-1e importers to their listed targets and the browser clients off server paths", () => {
    for (const name of Object.keys(NARROW_IMPORTERS)) expect(Object.prototype.hasOwnProperty.call(APPROVED_IMPORTERS, name), name).toBe(true);
    // A browser or shared contract importer cannot escape the narrow check by being approved only.
    for (const name of Object.keys(APPROVED_IMPORTERS)) if (BROWSER_SAFE.test(name)) expect(Object.prototype.hasOwnProperty.call(NARROW_IMPORTERS, name), name).toBe(true);
    expect(narrowViolations(repository, NARROW_IMPORTERS)).toEqual([]);
    // The tab coordination helper is browser code outside both lists because it imports nothing at all.
    expect(analyse(join(repository, TAB_COORDINATION), readFileSync(join(repository, TAB_COORDINATION), "utf8"))).toEqual({ literals: [], dynamic: [] });
  }, 30_000);

  it("would catch a narrow importer reaching the module, browser code importing a server path, and a missing or unused entry", () => {
    const root = mkdtempSync(join(tmpdir(), "narrow-importers-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    write("src/server/modules/operations/runner.ts", "export const r = 1;\n");
    write("src/shared/contracts/operations.ts", "export const y = 1;\n");
    write("src/server/paths.ts", "export const p = 1;\n");
    const client = "src/features/account-admin/account-admin-client.ts", acts = "src/server/infrastructure/sqlite/account-upgrade-acts.ts";
    const contract = "src/shared/contracts/operations.ts", narrow = { [client]: [contract], [acts]: [contract] };
    write(client, 'import { y } from "@/shared/contracts/operations";\n');
    // Server code may import a builtin; only browser code may not.
    write(acts, 'import { y } from "../../../shared/contracts/operations";\nimport "node:fs";\n');
    expect(narrowViolations(root, narrow)).toEqual([]);
    write(acts, 'import { r } from "../../modules/operations/runner";\n');
    expect(narrowViolations(root, narrow)).toEqual([`${acts}: reaches ../../modules/operations/runner beyond ${contract}`]);
    write(acts, "export {};\n");
    expect(narrowViolations(root, narrow)).toEqual([`${acts}: reaches none of ${contract}`]);
    write(acts, 'import { y } from "../../../shared/contracts/operations";\n');
    write(client, 'import { y } from "@/shared/contracts/operations";\nimport "@/server/paths";\nimport "node:fs";\n');
    expect(narrowViolations(root, narrow)).toEqual([`${client}: browser code imports @/server/paths`, `${client}: browser code imports node:fs`]);
    write(client, 'import "@/server/modules/operations";\n');
    expect(narrowViolations(root, narrow)).toEqual([
      `${client}: reaches @/server/modules/operations beyond ${contract}`, `${client}: browser code imports @/server/modules/operations`,
    ]);
    expect(narrowViolations(root, { "src/features/missing.ts": [contract] })).toEqual(["src/features/missing.ts: missing"]);
    // D3-3b: a shared contract importer is held to the browser rule too.
    const decoder = "src/shared/contracts/project-mutation-results.ts";
    write("src/shared/contracts/project-mutations.ts", "export const m = 1;\n");
    write(decoder, 'import { y } from "./operations";\nimport { m } from "./project-mutations";\n');
    expect(narrowViolations(root, { [decoder]: [contract] })).toEqual([]);
    write(decoder, 'import { y } from "./operations";\nimport "node:path";\nimport "../../server/paths";\nimport "../../cli/index";\n');
    expect(narrowViolations(root, { [decoder]: [contract] })).toEqual([
      `${decoder}: browser code imports node:path`, `${decoder}: browser code imports ../../server/paths`, `${decoder}: browser code imports ../../cli/index`,
    ]);
    write(decoder, 'import { y } from "./operations";\nimport { r } from "../../server/modules/operations/runner";\n');
    expect(narrowViolations(root, { [decoder]: [contract] })).toEqual([
      `${decoder}: reaches ../../server/modules/operations/runner beyond ${contract}`, `${decoder}: browser code imports ../../server/modules/operations/runner`,
    ]);
    // D3-3b: the browser project management model reaches the contract's ID validators and nothing on the server.
    write("src/server/bootstrap/operations-runtime.ts", "export const b = 1;\n");
    write(PROJECT_MANAGEMENT_MODEL, 'import { y } from "@/shared/contracts/operations";\nimport { m } from "@/shared/contracts/project-mutations";\n');
    expect(narrowViolations(root, { [PROJECT_MANAGEMENT_MODEL]: [contract] })).toEqual([]);
    write(PROJECT_MANAGEMENT_MODEL, 'import { y } from "@/shared/contracts/operations";\nimport { b } from "@/server/bootstrap/operations-runtime";\nimport "node:fs";\n');
    expect(narrowViolations(root, { [PROJECT_MANAGEMENT_MODEL]: [contract] })).toEqual([
      `${PROJECT_MANAGEMENT_MODEL}: browser code imports @/server/bootstrap/operations-runtime`, `${PROJECT_MANAGEMENT_MODEL}: browser code imports node:fs`,
    ]);
    write(PROJECT_MANAGEMENT_MODEL, 'import { r } from "@/server/modules/operations/runner";\n');
    expect(narrowViolations(root, { [PROJECT_MANAGEMENT_MODEL]: [contract] })).toEqual([
      `${PROJECT_MANAGEMENT_MODEL}: reaches @/server/modules/operations/runner beyond ${contract}`, `${PROJECT_MANAGEMENT_MODEL}: browser code imports @/server/modules/operations/runner`,
    ]);
  });

  it("lets exactly the project wait operation, the API and unix listener, the MCP catalogue and the CLI command import the project wait contract", () => {
    const guard = createGuard(repository, false, PROJECT_WAIT_CONTRACT);
    expect(guard.violations(ALLOWLIST, PROJECT_WAIT_CONTRACT_IMPORTERS)).toEqual([]);
    expect(guard.invalidImporters(PROJECT_WAIT_CONTRACT_IMPORTERS)).toEqual([]);
    // No browser code or shared file is an approved importer, and the contract itself stays narrow and browser-safe.
    expect(Object.keys(PROJECT_WAIT_CONTRACT_IMPORTERS).filter(name => BROWSER_SAFE.test(name))).toEqual([]);
    expect(NARROW_IMPORTERS[PROJECT_WAIT_CONTRACT]).toEqual(["src/shared/contracts/operations.ts"]);
    expect(narrowViolations(repository, { [PROJECT_WAIT_CONTRACT]: NARROW_IMPORTERS[PROJECT_WAIT_CONTRACT] })).toEqual([]);
  }, 30_000);

  it("would catch an unlisted or browser importer of the project wait contract, a production hop through a test, a computed import and a stale approval", () => {
    const root = mkdtempSync(join(tmpdir(), "project-wait-contract-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const contract = "src/shared/contracts/operations.ts", transport = "src/server/transports/operations-http.ts";
    write(contract, "export type ProjectId = string;\n");
    write(PROJECT_WAIT_CONTRACT, 'import type { ProjectId } from "./operations";\n');
    write(transport, 'import { parseProjectWait } from "@/shared/contracts/project-wait";\n');
    const approved = { [transport]: "extends the deadline of a valid wait" }, guard = createGuard(root, false, PROJECT_WAIT_CONTRACT);
    expect(guard.violations({}, approved)).toEqual([]);
    expect(guard.invalidImporters(approved)).toEqual([]);
    expect(narrowViolations(root, { [PROJECT_WAIT_CONTRACT]: [contract] })).toEqual([]);
    // A browser client and an emitted re-export are importers too; the module's own project-wait file is not the contract.
    write("src/features/projects/project-wait-client.ts", 'import { parseProjectWait } from "@/shared/contracts/project-wait";\n');
    write("src/cli/wait-helper.ts", 'export * from "../shared/contracts/project-wait.js";\nimport "../server/modules/operations/project-wait";\n');
    expect(guard.violations({}, approved)).toEqual([
      "src/cli/wait-helper.ts: imports ../shared/contracts/project-wait.js",
      "src/features/projects/project-wait-client.ts: imports @/shared/contracts/project-wait",
    ]);
    rmSync(join(root, "src/features"), { recursive: true }); rmSync(join(root, "src/cli"), { recursive: true });
    // A test file is exempt only while no production file reaches it.
    write("src/server/transports/wait-fixture.test.ts", 'import "@/shared/contracts/project-wait";\n');
    expect(guard.violations({}, approved)).toEqual([]);
    write("src/server/wait-hop.ts", 'import "./transports/wait-fixture.test";\n');
    expect(guard.violations({}, approved)).toEqual(["src/server/transports/wait-fixture.test.ts: imports @/shared/contracts/project-wait"]);
    rmSync(join(root, "src/server/wait-hop.ts"));
    // An allowlisted loader naming the contract in its text is caught; an approval whose file no longer imports it is stale.
    write("src/server/modules/authentication/provider-runtime.ts", 'const name = "project-wait"; await import(`../../../shared/contracts/${name}`);\n');
    expect(guard.violations(ALLOWLIST, approved)).toEqual(["src/server/modules/authentication/provider-runtime.ts: target name in allowlisted text scan"]);
    write(transport, "export {};\n");
    expect(guard.invalidImporters(approved)).toEqual([`${transport}: approved importer must be a real inventory file importing the module`]);
    // The contract reaching the module, a builtin or a server path breaks its narrow rule.
    write("src/server/modules/operations/project-wait.ts", "export const w = 1;\n");
    write(PROJECT_WAIT_CONTRACT, 'import type { ProjectId } from "./operations";\nimport "node:crypto";\nimport "../../server/modules/operations/project-wait";\n');
    expect(narrowViolations(root, { [PROJECT_WAIT_CONTRACT]: [contract] })).toEqual([
      `${PROJECT_WAIT_CONTRACT}: reaches ../../server/modules/operations/project-wait beyond ${contract}`,
      `${PROJECT_WAIT_CONTRACT}: browser code imports node:crypto`, `${PROJECT_WAIT_CONTRACT}: browser code imports ../../server/modules/operations/project-wait`,
    ]);
  });

  it("allows only the separate MCP listener to mount the request adapter, including indirect production importers", () => {
    const target = "src/server/transports/operations-mcp.ts";
    const approved = { "src/server/mcp-http-server.ts": "mounts request-scoped MCP beside the legacy endpoint with shared Origin and shutdown ownership",
      [TEST_RUN_TRANSPORTS_FIXTURE]: "D3-7 transport fixture serves the adapter on a loopback listener; test support, not a production importer" };
    const guard = createGuard(repository, false, target);
    expect(guard.violations(ALLOWLIST, approved)).toEqual([]);
    expect(guard.invalidImporters(approved)).toEqual([]);
    const root = mkdtempSync(join(tmpdir(), "unmounted-mcp-")); temporary.push(root);
    for (const name of ["src/server/mcp-http-server.ts", "src/server/http-server.ts", "src/cli/index.ts", "src/server/helper.ts"]) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), 'import "@/server/transports/operations-mcp";');
      expect(createGuard(root, false, target).violations(ALLOWLIST)).toContain(`${name}: imports @/server/transports/operations-mcp`);
    }
    writeFileSync(join(root, "src/server/mcp-http-server.ts"), 'import "./helper";');
    expect(createGuard(root, false, target).violations(ALLOWLIST)).toContain("src/server/helper.ts: imports @/server/transports/operations-mcp");
    expect(createGuard(root, false, target).violations(ALLOWLIST)).not.toContain("src/server/mcp-http-server.ts: imports ./helper");
  }, 30_000);

  it("follows production imports through test files, including emitted specifiers and cycles", () => {
    const target = "src/server/transports/operations-mcp.ts";
    const root = mkdtempSync(join(tmpdir(), "unmounted-mcp-test-hop-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    write("src/support.test.ts", 'import "./nested.spec.js";');
    write("src/nested.spec.ts", 'import "./support.test"; import "@/server/transports/operations-mcp";');
    const guard = createGuard(root, false, target);
    expect(guard.violations(ALLOWLIST)).toEqual([]); // isolated tests remain exempt
    write("src/production.ts", 'import "./support.test";');
    expect(guard.violations(ALLOWLIST)).toEqual(["src/nested.spec.ts: imports @/server/transports/operations-mcp"]);
  });

  it("text-scans allowlisted production files for computed adapter imports without changing existing guards", () => {
    const target = "src/server/transports/operations-mcp.ts";
    const root = mkdtempSync(join(tmpdir(), "unmounted-mcp-computed-")); temporary.push(root);
    const name = "src/server/modules/authentication/provider-runtime.ts", file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'const path = "./external-provider"; await import(path);');
    expect(createGuard(root, false, target).violations(ALLOWLIST)).toEqual([]);
    for (const text of [
      'const path = "../../transports/operations-mcp"; await import(path);',
      'const path = `../../transports/operations-mcp.${extension}`; await import(path);',
      'const name = "operations-mcp"; await import(`../../transports/${name}`);',
    ]) {
      writeFileSync(file, text);
      expect(createGuard(root, false, target).violations(ALLOWLIST)).toEqual([`${name}: target name in allowlisted text scan`]);
      expect(createGuard(root).violations(ALLOWLIST)).toEqual([]);
      expect(createGuard(root, true).violations(ALLOWLIST)).toEqual([]);
    }
  });

  it("allows only controller start, the unmounted offline composition, the offline project mutation types, the CLI provider proof fixture and the isolated browser proof composition to import the composition", () => {
    const approved = { "src/cli/index.ts": "controller start constructs the one shared runtime",
      "src/server/bootstrap/offline-operations-runtime.ts": "unmounted offline composition binds the real owner lock",
      [OFFLINE_PROJECT_MUTATIONS]: "D3-3b offline project mutation composition types its options by the composition's ConfiguredProjectMutationOptions; a type-only import",
      [RUNTIME_OPERATIONS_FIXTURE]: "D3-6 provider fixture builds the runtime for mounted claim, runtime and configuration proofs only",
      [CLI_PROVIDER_FIXTURE]: "D3-1d provider proof fixture builds the controller runtime behind the online CLI's operations socket; test support, not a production importer",
      [ISOLATED_BROWSER_COMPOSITION]: ISOLATED_BROWSER_APPROVAL,
      [EVENT_STREAM_PROOF]: "D3-8b event stream proof builds the operations runtime over a real provider session; test support, not a production importer" };
    const guard = createGuard(repository, true);
    expect(guard.violations(ALLOWLIST, approved)).toEqual([]);
    expect(guard.invalidImporters(approved)).toEqual([]);
    // The offline project mutation composition reaches the composition by one type-only import declaration and nothing else.
    expect(offlineCompositionUses(repository)).toEqual([]);
  }, 30_000);

  it("would catch the offline project mutation composition importing the composition other than for a type", () => {
    const root = mkdtempSync(join(tmpdir(), "offline-project-mutations-")); temporary.push(root);
    const write = (text: string) => { mkdirSync(dirname(join(root, OFFLINE_PROJECT_MUTATIONS)), { recursive: true }); writeFileSync(join(root, OFFLINE_PROJECT_MUTATIONS), text); };
    const composition = "../server/bootstrap/operations-runtime";
    const typeImport = `import type { ConfiguredProjectMutationOptions } from "${composition}";\n`;
    expect(offlineCompositionUses(root)).toEqual([`${OFFLINE_PROJECT_MUTATIONS}: missing`]);
    write(typeImport);
    expect(offlineCompositionUses(root)).toEqual([]);
    write('import type { Other } from "../server/bootstrap/offline-operations-runtime";\n');
    expect(offlineCompositionUses(root)).toEqual([`${OFFLINE_PROJECT_MUTATIONS}: does not import the composition`]);
    const beyond = (specifier: string) => `${OFFLINE_PROJECT_MUTATIONS}: reaches ${specifier} beyond a type-only import`;
    for (const [text, expected] of [
      [`import { buildOperationsRuntime } from "${composition}";\n`, [beyond(composition)]],
      [`import { type ConfiguredProjectMutationOptions } from "${composition}";\n`, [beyond(composition)]],
      [`import "${composition}";\n`, [beyond(composition)]],
      [`export type { ConfiguredProjectMutationOptions } from "${composition}";\n`, [beyond(composition)]],
      [`${typeImport}const runtime = await import("${composition}.js");\n`, [beyond(`${composition}.js`)]],
      [`${typeImport}import { buildOperationsRuntime } from "${composition}";\n`, [beyond(composition)]],
      [`${typeImport}type Built = typeof import("@/server/bootstrap/operations-runtime");\n`, [beyond("@/server/bootstrap/operations-runtime")]],
    ] as const) {
      write(text);
      expect(offlineCompositionUses(root), text).toEqual(expected);
    }
  });

  it("mounts the configuration factory and its ports only once in the operations composition", () => {
    expect(factoryMentions(repository, {
      factory: "createConfigurationOperations", definition: "src/server/modules/operations/configuration.ts", from: "./configuration", composed: true,
    })).toEqual([]);
    expect(compositionAdapterUses(repository, CONFIGURATION_PORTS, ["configurationPorts"], "configurationPorts")).toEqual([]);
  }, 30_000);

  it("mounts the test-run factory only once in the operations composition, over ports that only controller start builds", () => {
    expect(factoryMentions(repository, {
      factory: "createTestRunOperations", definition: "src/server/modules/operations/test-runs.ts", from: "./test-runs", composed: true,
    })).toEqual([]);
    // The composition is given the ports. No transport, CLI command or other composition reaches the queue through them.
    const importers = {
      "src/cli/index.ts": "controller start builds the ports over the one job queue and passes them to the composition",
      [RUNTIME_OPERATIONS_FIXTURE]: "D3-7 provider fixture builds the ports over its isolated job queue; test support, not a production importer",
    };
    const guard = createGuard(repository, false, TEST_RUN_PORTS);
    // The allowlist scan is textual. The package scripts name the `/test-runs` paths, not this module.
    expect(guard.violations(ALLOWLIST, importers)).toEqual(["scripts/package-rbac.mjs: target name in allowlisted text scan", "scripts/package-smoke.mjs: target name in allowlisted text scan"]);
    expect(guard.invalidImporters(importers)).toEqual([]);
  }, 30_000);

  it("mounts the system factory only once in the operations composition, over ports that only controller start builds", () => {
    expect(factoryMentions(repository, {
      factory: "createSystemOperations", definition: "src/server/modules/operations/system.ts", from: "./system", composed: true,
    })).toEqual([]);
    const importers = { "src/cli/index.ts": "controller start builds the ports over the one lifecycle and its services and passes them to the composition" };
    const guard = createGuard(repository, false, SYSTEM_PORTS);
    // The allowlist scan is textual and matches the word "system" in files that never name the ports' path.
    const found = guard.violations(ALLOWLIST, importers);
    const textScan = found.filter(line => line.endsWith(": target name in allowlisted text scan"));
    expect(found.filter(line => !textScan.includes(line))).toEqual([]);
    for (const line of textScan) {
      const name = line.slice(0, line.indexOf(":"));
      expect(readFileSync(join(repository, name), "utf8").includes("bootstrap/system"), name).toBe(false);
    }
    expect(guard.invalidImporters(importers)).toEqual([]);
  }, 30_000);

  it("mounts the Vault factory only once in the operations composition, over ports that only controller start builds", () => {
    expect(factoryMentions(repository, {
      factory: "createVaultOperations", definition: "src/server/modules/operations/vault.ts", from: "./vault", composed: true,
    })).toEqual([]);
    const importers = {
      "src/cli/index.ts": "controller start opens the Vault over the one store and its key files and passes its ports to the composition",
      [RUNTIME_OPERATIONS_FIXTURE]: "D3-9 provider fixture opens the Vault over its isolated store and a synthetic key file; test support, not a production importer",
    };
    const guard = createGuard(repository, false, VAULT_PORTS);
    // The allowlist scan is textual and matches the word "vault" in files that never name the ports' path.
    const found = guard.violations(ALLOWLIST, importers);
    const textScan = found.filter(line => line.endsWith(": target name in allowlisted text scan"));
    expect(found.filter(line => !textScan.includes(line))).toEqual([]);
    for (const line of textScan) {
      const name = line.slice(0, line.indexOf(":"));
      expect(readFileSync(join(repository, name), "utf8").includes("bootstrap/vault"), name).toBe(false);
    }
    expect(guard.invalidImporters(importers)).toEqual([]);
  }, 30_000);

  it("mounts the export schedule factory only once in the operations composition, over ports that only controller start builds", () => {
    expect(factoryMentions(repository, {
      factory: "createUserBackupOperations", definition: "src/server/modules/operations/user-backups.ts", from: "./user-backups", composed: true,
    })).toEqual([]);
    const importers = {
      "src/cli/index.ts": "controller start builds the ports over the one store and its export schedules and passes them to the composition",
      [RUNTIME_OPERATIONS_FIXTURE]: "D3-10 provider fixture builds the ports over its isolated store and export schedules; test support, not a production importer",
    };
    const guard = createGuard(repository, false, USER_BACKUP_PORTS);
    // The allowlist scan is textual and matches "user-backups" in files that never name the ports' path.
    const found = guard.violations(ALLOWLIST, importers);
    const textScan = found.filter(line => line.endsWith(": target name in allowlisted text scan"));
    expect(found.filter(line => !textScan.includes(line))).toEqual([]);
    for (const line of textScan) {
      const name = line.slice(0, line.indexOf(":"));
      expect(readFileSync(join(repository, name), "utf8").includes("bootstrap/user-backups"), name).toBe(false);
    }
    expect(guard.invalidImporters(importers)).toEqual([]);
  }, 30_000);

  it("mounts the installation backup factory once in the composition and once over the offline ports, and its ports only from controller start (D3-11)", () => {
    expect(factoryMentions(repository, {
      factory: "createBackupOperations", definition: "src/server/modules/operations/backups.ts", from: "./backups", composed: true,
      adapter: { file: OFFLINE_BACKUPS, function: "runOfflineBackup", step: "work" },
    })).toEqual([]);
    for (const [target, importers] of [
      [BACKUP_PORTS, {
        "src/cli/index.ts": "controller start builds the ports over the one store, its copies and its restore requests and passes them to the composition",
        "src/server/modules/backups/fixtures/handoff-crash-worker.ts": "D3-11 crash fixture decides about a stored principal as the controller does; test support, not a production importer",
        [OFFLINE_BACKUPS]: "the offline operations translate a failure to the same fixed codes",
      }],
      [OFFLINE_BACKUPS, { "src/cli/backup-commands.ts": "the CLI command runs a stopped installation's copy, restore and rebind under the lock it holds" }],
    ] as const) {
      const guard = createGuard(repository, false, target), name = target.slice("src/server/".length, -".ts".length);
      // The allowlist scan is textual and matches "backups" in files that never name the target's path.
      const found = guard.violations(ALLOWLIST, importers), textScan = found.filter(line => line.endsWith(": target name in allowlisted text scan"));
      expect(found.filter(line => !textScan.includes(line)), target).toEqual([]);
      for (const line of textScan) expect(readFileSync(join(repository, line.slice(0, line.indexOf(":"))), "utf8").includes(name), line).toBe(false);
      expect(guard.invalidImporters(importers), target).toEqual([]);
    }
  }, 30_000);

  it("mounts the worker recovery factory once in the composition and once over the offline ports of one command (D3-12)", () => {
    expect(factoryMentions(repository, {
      factory: "createWorkerRecoveryOperations", definition: "src/server/modules/operations/worker-recovery.ts", from: "./worker-recovery", composed: true,
      adapter: { file: OFFLINE_WORKER_RECOVERY, function: "runOfflineWorkerRecovery", step: "operate" },
    })).toEqual([]);
    const importers = { "src/cli/worker-recovery-commands.ts": "the CLI command inspects and reconciles a stopped worker under the lock it holds" };
    const guard = createGuard(repository, false, OFFLINE_WORKER_RECOVERY);
    expect(guard.violations(ALLOWLIST, importers)).toEqual([]);
    expect(guard.invalidImporters(importers)).toEqual([]);
  }, 30_000);

  it("mounts the project transfer factory and its ports only once in the operations composition", () => {
    expect(factoryMentions(repository, {
      factory: "createProjectTransferOperations", definition: "src/server/modules/operations/project-transfer.ts", from: "./project-transfer", composed: true,
    })).toEqual([]);
    expect(compositionAdapterUses(repository, PROJECT_TRANSFER_PORTS, ["projectTransferPorts"], "projectTransferPorts")).toEqual([]);
  }, 30_000);

  it("mounts the remote verification factory and its ports only once in the operations composition", () => {
    expect(factoryMentions(repository, {
      factory: "createRemoteOperations", definition: "src/server/modules/operations/remote-verification.ts", from: "./remote-verification", composed: true,
    })).toEqual([]);
    expect(compositionAdapterUses(repository, REMOTE_VERIFICATION_PORTS, ["remoteVerificationPorts"], "remoteVerificationPorts")).toEqual([]);
  }, 30_000);

  it("mounts events.subscribe once, over the hub of controller start and the SSE adapter of the HTTP listener", () => {
    expect(factoryMentions(repository, {
      factory: "createEventsSubscribe", definition: "src/server/modules/operations/events.ts", from: "./events", composed: true,
    })).toEqual([]);
    for (const [target, importers] of [
      ["src/server/bootstrap/event-hub.ts", {
        "src/cli/index.ts": "controller start owns the one hub, publishes to it and passes it to the composition",
        [EVENT_STREAM_PROOF]: "the provider proof publishes to a hub of its own; test support, not a production importer",
        [LIFECYCLE_PROOF]: "the provider proof types the changes it publishes; a type-only import in test support",
      }],
      ["src/server/transports/operations-events-http.ts", { "src/server/transports/operations-http.ts": "the operations adapter opens the stream after the mint" }],
    ] as const) {
      const guard = createGuard(repository, false, target);
      expect(guard.violations(ALLOWLIST, importers), target).toEqual([]);
      expect(guard.invalidImporters(importers), target).toEqual([]);
    }
  }, 60_000);

  it("keeps the test-run transport fixture out of production reach", () => {
    expect(createGuard(repository, false, TEST_RUN_TRANSPORTS_FIXTURE).violations(ALLOWLIST)).toEqual([]);
  }, 30_000);

  it("keeps the mounted runtime and configuration provider fixture out of production reach", () => {
    expect(createGuard(repository, false, RUNTIME_OPERATIONS_FIXTURE).violations(ALLOWLIST)).toEqual([]);
  }, 30_000);

  it("keeps the CLI provider proof fixture, an approved composition importer, out of production reach", () => {
    // Apart from tests, only the runtime reader fixture imports it, and nothing
    // but tests imports that one, so no production file reaches the
    // composition or the contract through either.
    const fixtureImporters = { [RUNTIME_READER_FIXTURE]: "runtime reader proof fixture starts its controllers from the CLI provider fixture; test support" };
    const fixtureGuard = createGuard(repository, false, CLI_PROVIDER_FIXTURE);
    expect(fixtureGuard.violations(ALLOWLIST, fixtureImporters)).toEqual([]);
    expect(fixtureGuard.invalidImporters(fixtureImporters)).toEqual([]);
    expect(createGuard(repository, false, RUNTIME_READER_FIXTURE).violations(ALLOWLIST)).toEqual([]);
  }, 30_000);

  it("keeps the isolated browser proof composition, an approved composition importer, out of production reach", () => {
    // Only the browser proof fixture and the session restart worker import it; the fixture is imported by tests, the
    // runtime reader fixture (held to tests above) and the factor helpers, which only tests import.
    const compositionImporters = {
      [BROWSER_PROOF_FIXTURE]: "browser proof fixture composes the isolated listener and its operations; test support",
      [SESSION_RESTART_WORKER]: "session restart proof worker composes the isolated listener in its child process; test support",
    };
    const compositionGuard = createGuard(repository, false, ISOLATED_BROWSER_COMPOSITION);
    expect(compositionGuard.violations(ALLOWLIST, compositionImporters)).toEqual([]);
    expect(compositionGuard.invalidImporters(compositionImporters)).toEqual([]);
    const fixtureImporters = {
      [RUNTIME_READER_FIXTURE]: "runtime reader proof fixture uses the browser proof fixture's BrowserClient; test support",
      [BROWSER_FACTOR_HELPERS]: "factor proof helpers run their cases around the browser proof fixture; test support",
    };
    const fixtureGuard = createGuard(repository, false, BROWSER_PROOF_FIXTURE);
    expect(fixtureGuard.violations(ALLOWLIST, fixtureImporters)).toEqual([]);
    expect(fixtureGuard.invalidImporters(fixtureImporters)).toEqual([]);
    expect(createGuard(repository, false, BROWSER_FACTOR_HELPERS).violations(ALLOWLIST)).toEqual([]);
  }, 30_000);

  it("would catch another proof fixture or a production file importing the composition beside the isolated browser proof composition, and a stale approval", () => {
    const root = mkdtempSync(join(tmpdir(), "isolated-browser-composition-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const approved = { [ISOLATED_BROWSER_COMPOSITION]: ISOLATED_BROWSER_APPROVAL };
    write(ISOLATED_BROWSER_COMPOSITION, 'import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";\n');
    expect(createGuard(root, true).violations(ALLOWLIST, approved)).toEqual([]);
    expect(createGuard(root, true).invalidImporters(approved)).toEqual([]);
    // The approval names one exact file: its importer, a sibling proof fixture and a production file are each caught.
    for (const name of [BROWSER_PROOF_FIXTURE, "packages/auth-provider-better-auth-proof/test/other-fixture.ts", "src/server/helper.ts"]) {
      write(name, 'import "@/server/bootstrap/operations-runtime";\n');
      expect(createGuard(root, true).violations(ALLOWLIST, approved), name).toEqual([`${name}: imports @/server/bootstrap/operations-runtime`]);
      rmSync(join(root, name));
    }
    // A composition fixture that stops importing the composition is a stale entry.
    write(ISOLATED_BROWSER_COMPOSITION, "export {};\n");
    expect(createGuard(root, true).invalidImporters(approved)).toEqual([`${ISOLATED_BROWSER_COMPOSITION}: approved importer must be a real inventory file importing the module`]);
  });

  it("allows exactly the session describe command to mount the offline composition", () => {
    const target = "src/server/bootstrap/offline-operations-runtime.ts";
    const approved = { "src/cli/session-describe.ts": "lock-first CLI read owns one store through drain and close" };
    const guard = createGuard(repository, false, target);
    expect(guard.violations(ALLOWLIST, approved)).toEqual([]);
    expect(guard.invalidImporters(approved)).toEqual([]);
    expect(guard.violations(ALLOWLIST)).toContain("src/cli/session-describe.ts: imports ../server/bootstrap/offline-operations-runtime");
  }, 30_000);

  it("lets exactly the composition import the Knowledge content ports, which stay on the module's public index", () => {
    // Positive: the composition is a real importer and no other production file imports the ports.
    const guard = createGuard(repository, false, KNOWLEDGE_CONTENT_PORTS);
    expect(guard.violations(ALLOWLIST, KNOWLEDGE_CONTENT_IMPORTERS)).toEqual([]);
    expect(guard.invalidImporters(KNOWLEDGE_CONTENT_IMPORTERS)).toEqual([]);
    expect(guard.violations(ALLOWLIST)).toEqual([`${COMPOSITION}: imports ./knowledge-content`]);
    // Negative controls on temporary trees: every other production importer is caught, directly or through a helper.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "knowledge-content-ports-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const composed = { [COMPOSITION]: 'import { knowledgeContentPorts } from "./knowledge-content";\n' };
    expect(createGuard(tree(composed), false, KNOWLEDGE_CONTENT_PORTS).violations(ALLOWLIST, KNOWLEDGE_CONTENT_IMPORTERS)).toEqual([]);
    for (const name of ["src/server/bootstrap/offline-operations-runtime.ts", "src/cli/index.ts", "src/server/http-server.ts", "src/server/transports/operations-http.ts",
      "src/server/transports/operations-mcp.ts", "src/cli/session-describe.ts"]) {
      const root = tree({ ...composed, [name]: 'import { knowledgeContentPorts } from "@/server/bootstrap/knowledge-content";\n' });
      expect(createGuard(root, false, KNOWLEDGE_CONTENT_PORTS).violations(ALLOWLIST, KNOWLEDGE_CONTENT_IMPORTERS), name)
        .toEqual([`${name}: imports @/server/bootstrap/knowledge-content`]);
    }
    const relativeImport = tree({ ...composed, "src/server/bootstrap/helper.ts": 'import "./knowledge-content.js";\n' });
    expect(createGuard(relativeImport, false, KNOWLEDGE_CONTENT_PORTS).violations(ALLOWLIST, KNOWLEDGE_CONTENT_IMPORTERS))
      .toEqual(["src/server/bootstrap/helper.ts: imports ./knowledge-content.js"]);
    // The approval is the composition's alone: a composition that stops importing the ports is a stale entry.
    expect(createGuard(tree({ [COMPOSITION]: "export {};\n" }), false, KNOWLEDGE_CONTENT_PORTS).invalidImporters(KNOWLEDGE_CONTENT_IMPORTERS))
      .toEqual([`${COMPOSITION}: approved importer must be a real inventory file importing the module`]);
    // Its tests stay exempt only while no production file reaches them.
    const approvalTest = "src/server/modules/operations/knowledge-approval.test.ts";
    const isolated = tree({ ...composed, [approvalTest]: 'import "@/server/bootstrap/knowledge-content";\n' });
    expect(createGuard(isolated, false, KNOWLEDGE_CONTENT_PORTS).violations(ALLOWLIST, KNOWLEDGE_CONTENT_IMPORTERS)).toEqual([]);
    writeFileSync(join(isolated, "src/server/http-server.ts"), 'import "./modules/operations/knowledge-approval.test";\n');
    expect(createGuard(isolated, false, KNOWLEDGE_CONTENT_PORTS).violations(ALLOWLIST, KNOWLEDGE_CONTENT_IMPORTERS))
      .toEqual([`${approvalTest}: imports @/server/bootstrap/knowledge-content`]);
    // An allowlisted loader that names it in text is caught as a computed import.
    const computed = tree({ ...composed, "src/server/modules/authentication/provider-runtime.ts": 'const name = "knowledge-content"; await import(`../../bootstrap/${name}`);\n' });
    expect(createGuard(computed, false, KNOWLEDGE_CONTENT_PORTS).violations(ALLOWLIST, KNOWLEDGE_CONTENT_IMPORTERS))
      .toEqual(["src/server/modules/authentication/provider-runtime.ts: target name in allowlisted text scan"]);
    // The narrow check: the public index passes; the definitions, the runner or the contract do not.
    const narrow = { [KNOWLEDGE_CONTENT_PORTS]: ["src/server/modules/operations/index.ts"] };
    const modules = {
      "src/server/modules/operations/index.ts": "export const x = 1;\n", "src/server/modules/operations/knowledge-content.ts": "export const k = 1;\n",
      "src/server/modules/operations/runner.ts": "export const r = 1;\n", "src/shared/contracts/operations.ts": "export const y = 1;\n",
    };
    expect(narrowViolations(tree({ ...modules, [KNOWLEDGE_CONTENT_PORTS]: 'import { OperationError } from "../modules/operations";\n' }), narrow)).toEqual([]);
    for (const specifier of ["../modules/operations/knowledge-content", "../modules/operations/runner", "@/shared/contracts/operations"]) {
      const root = tree({ ...modules, [KNOWLEDGE_CONTENT_PORTS]: `import "../modules/operations";\nimport "${specifier}";\n` });
      expect(narrowViolations(root, narrow), specifier).toEqual([`${KNOWLEDGE_CONTENT_PORTS}: reaches ${specifier} beyond src/server/modules/operations/index.ts`]);
    }
    expect(narrowViolations(tree({ ...modules, [KNOWLEDGE_CONTENT_PORTS]: "export {};\n" }), narrow))
      .toEqual([`${KNOWLEDGE_CONTENT_PORTS}: reaches none of src/server/modules/operations/index.ts`]);
  }, 30_000);

  it("lets exactly the composition import the project mutation ports, which stay on the module's public index", () => {
    // Positive: the composition is a real importer and no other production file imports the ports.
    expect(existsSync(join(repository, PROJECT_MUTATION_PORTS))).toBe(true);
    const guard = createGuard(repository, false, PROJECT_MUTATION_PORTS);
    expect(guard.violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS)).toEqual([]);
    expect(guard.invalidImporters(PROJECT_MUTATION_PORTS_IMPORTERS)).toEqual([]);
    // Without the approval only the composition is reported (once per specifier: its import and its type re-export).
    const unapproved = guard.violations(ALLOWLIST);
    expect(unapproved.length).toBeGreaterThan(0);
    expect(new Set(unapproved)).toEqual(new Set([`${COMPOSITION}: imports ./project-mutations`]));
    // Negative controls on temporary trees: every other production importer is caught, directly or through a helper.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "project-mutation-ports-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const ports = { [PROJECT_MUTATION_PORTS]: 'import type { ProjectMutationPorts } from "../modules/operations";\n' };
    const composed = { ...ports, [COMPOSITION]: 'import { projectMutationPorts } from "./project-mutations";\nexport type { ProjectMutationOptions } from "./project-mutations";\n' };
    expect(createGuard(tree(ports), false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS)).toEqual([]);
    expect(createGuard(tree(composed), false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS)).toEqual([]);
    expect(createGuard(tree(composed), false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([
      `${COMPOSITION}: imports ./project-mutations`, `${COMPOSITION}: imports ./project-mutations`,
    ]);
    // Every client of the mutations (D3-3b) and every other entry point reaches them as runtime operations only.
    for (const name of ["src/server/bootstrap/offline-operations-runtime.ts", "src/cli/index.ts", "src/cli/session-describe.ts", "src/cli/project-mutations.ts",
      OFFLINE_PROJECT_MUTATIONS, "src/server/http-server.ts", "src/server/transports/operations-http.ts", "src/server/transports/operations-mcp.ts",
      "src/server/transports/project-mcp-tools.ts", "src/server/control-service.ts", "src/features/projects/project-reads-client.ts",
      "src/shared/contracts/project-mutation-results.ts"]) {
      const root = tree({ ...composed, [name]: 'import { projectMutationPorts } from "@/server/bootstrap/project-mutations";\n' });
      expect(createGuard(root, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS), name)
        .toEqual([`${name}: imports @/server/bootstrap/project-mutations`]);
    }
    const relativeImport = tree({ ...composed, "src/server/bootstrap/helper.ts": 'import "./project-mutations.js";\n' });
    expect(createGuard(relativeImport, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS))
      .toEqual(["src/server/bootstrap/helper.ts: imports ./project-mutations.js"]);
    const typeOnly = tree({ ...composed, "src/server/bootstrap/helper.ts": 'type P = import("./project-mutations").Ports;\n' });
    expect(createGuard(typeOnly, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS))
      .toEqual(["src/server/bootstrap/helper.ts: imports ./project-mutations"]);
    // Neighbours with similar names are not the ports.
    const neighbours = tree({ ...ports, "src/cli/index.ts": 'import "@/server/bootstrap/project-mutations-other";\nimport "@/shared/contracts/project-mutations";\nimport "./project-mutations";\n' });
    expect(createGuard(neighbours, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([]);
    // The approval is the composition's alone: a composition that stops importing the ports is a stale entry.
    expect(createGuard(tree({ ...ports, [COMPOSITION]: "export {};\n" }), false, PROJECT_MUTATION_PORTS).invalidImporters(PROJECT_MUTATION_PORTS_IMPORTERS))
      .toEqual([`${COMPOSITION}: approved importer must be a real inventory file importing the module`]);
    // Its tests stay exempt only while no production file reaches them, the approved composition included.
    const portsTest = "src/server/bootstrap/project-mutations.test.ts";
    for (const reacher of ["src/server/http-server.ts", COMPOSITION]) {
      const isolated = tree({ ...composed, [portsTest]: 'import "./project-mutations";\n' });
      expect(createGuard(isolated, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS)).toEqual([]);
      const text = reacher === COMPOSITION ? `${composed[COMPOSITION]}import "./project-mutations.test";\n` : 'import "./bootstrap/project-mutations.test";\n';
      writeFileSync(join(isolated, reacher), text);
      expect(createGuard(isolated, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS), reacher)
        .toEqual([`${portsTest}: imports ./project-mutations`]);
    }
    // An allowlisted loader that names it in text is caught as a computed import.
    const computed = tree({ ...composed, "src/server/modules/authentication/provider-runtime.ts": 'const name = "project-mutations"; await import(`../../bootstrap/${name}`);\n' });
    expect(createGuard(computed, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST, PROJECT_MUTATION_PORTS_IMPORTERS))
      .toEqual(["src/server/modules/authentication/provider-runtime.ts: target name in allowlisted text scan"]);
    // The narrow check: the public index passes; the definitions, the projection, the runner or the contract do not.
    const narrow = { [PROJECT_MUTATION_PORTS]: ["src/server/modules/operations/index.ts"] };
    const modules = {
      "src/server/modules/operations/index.ts": "export const x = 1;\n", [PROJECT_MUTATIONS_DEFINITION]: "export const m = 1;\n",
      "src/server/modules/operations/project-mutation-projection.ts": "export const p = 1;\n", "src/server/modules/operations/runner.ts": "export const r = 1;\n",
      "src/shared/contracts/operations.ts": "export const y = 1;\n", "src/shared/contracts/project-mutations.ts": "export const c = 1;\n",
    };
    // The shared project mutation contract is not the operations contract, so the narrow check leaves it to the ports.
    const allowedImports = 'import type { ProjectMutationPorts } from "../modules/operations";\nimport "@/shared/contracts/project-mutations";\n';
    expect(narrowViolations(tree({ ...modules, [PROJECT_MUTATION_PORTS]: allowedImports }), narrow)).toEqual([]);
    for (const specifier of ["../modules/operations/project-mutations", "../modules/operations/project-mutation-projection", "../modules/operations/runner",
      "@/shared/contracts/operations"]) {
      const root = tree({ ...modules, [PROJECT_MUTATION_PORTS]: `import "../modules/operations";\nimport "${specifier}";\n` });
      expect(narrowViolations(root, narrow), specifier).toEqual([`${PROJECT_MUTATION_PORTS}: reaches ${specifier} beyond src/server/modules/operations/index.ts`]);
    }
    expect(narrowViolations(tree({ ...modules, [PROJECT_MUTATION_PORTS]: "export {};\n" }), narrow))
      .toEqual([`${PROJECT_MUTATION_PORTS}: reaches none of src/server/modules/operations/index.ts`]);
  }, 30_000);

  it("lets exactly the composition construct the project mutations, once", () => {
    // Positive: in production only the definition, the public index and the composition's one import and one call name the factory.
    expect(factoryMentions(repository)).toEqual([]);
    // Negative controls on temporary trees.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "project-mutations-factory-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const compositionImport = 'import {\n  createListenerBoundary, createProjectMutations, createProjectReads,\n} from "../modules/operations";\n';
    const composed = `${compositionImport}export function ${COMPOSITION_FUNCTION}(ports: unknown) {\n  const operations = createProjectMutations(ports);\n  return operations;\n}\n`;
    const base = {
      [PROJECT_MUTATIONS_DEFINITION]: "export function createProjectMutations(ports: unknown) { return ports; }\n",
      [OPERATIONS_INDEX]: 'export {\n  createProjectMutations,\n  type ProjectMutationPorts,\n} from "./project-mutations";\n',
      // A comment is not a mention.
      [PROJECT_MUTATION_PORTS]: '// The composition passes these ports to createProjectMutations.\nimport type { ProjectMutationPorts } from "../modules/operations";\n',
      [COMPOSITION]: composed,
    };
    expect(factoryMentions(tree(base))).toEqual([]);
    const names = (name: string, ...lines: number[]) => lines.map(line => `${name}: names ${PROJECT_MUTATIONS_FACTORY} at line ${line}`);
    const missing = (name: string, kind: string, seen = 0) => `${name}: ${seen} allowed ${kind}s of ${PROJECT_MUTATIONS_FACTORY} instead of exactly one`;
    const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
      // The composition: only the plain import from the public index and one direct call inside the exported composition function.
      [COMPOSITION, compositionImport, [missing(COMPOSITION, "call")]],
      [COMPOSITION, `export function ${COMPOSITION_FUNCTION}() {}\n`, [missing(COMPOSITION, "import"), missing(COMPOSITION, "call")]],
      [COMPOSITION, `${composed}export function other(ports: unknown) { return createProjectMutations(ports); }\n`, names(COMPOSITION, 8)],
      [COMPOSITION, `${composed}const early = createProjectMutations({});\n`, names(COMPOSITION, 8)],
      [COMPOSITION, `${compositionImport}export function ${COMPOSITION_FUNCTION}(ports: unknown) {\n  return [createProjectMutations(ports), createProjectMutations(ports)];\n}\n`,
        [missing(COMPOSITION, "call", 2)]],
      [COMPOSITION, `${compositionImport}export function ${COMPOSITION_FUNCTION}(ports: unknown) {\n  const build = () => createProjectMutations(ports);\n  return build();\n}\n`,
        [...names(COMPOSITION, 5), missing(COMPOSITION, "call")]],
      [COMPOSITION, `${compositionImport}function ${COMPOSITION_FUNCTION}(ports: unknown) {\n  return createProjectMutations(ports);\n}\n`,
        [...names(COMPOSITION, 5), missing(COMPOSITION, "call")]],
      [COMPOSITION, `${compositionImport}export function ${COMPOSITION_FUNCTION}(ports: unknown) {\n  const build = createProjectMutations;\n  return build(ports);\n}\n`,
        [...names(COMPOSITION, 5), missing(COMPOSITION, "call")]],
      [COMPOSITION, `${composed}type Built = ReturnType<typeof createProjectMutations>;\n`, names(COMPOSITION, 8)],
      [COMPOSITION, `${composed}export { createProjectMutations } from "../modules/operations";\n`, names(COMPOSITION, 8)],
      [COMPOSITION, composed.replace("createProjectMutations, createProjectReads", "createProjectMutations as build, createProjectReads").replace("createProjectMutations(ports)", "build(ports)"),
        [...names(COMPOSITION, 2), missing(COMPOSITION, "import"), missing(COMPOSITION, "call")]],
      [COMPOSITION, composed.replace("createListenerBoundary, createProjectMutations,", "createListenerBoundary, type createProjectMutations,"),
        [...names(COMPOSITION, 2), missing(COMPOSITION, "import")]],
      [COMPOSITION, composed.replace('from "../modules/operations"', 'from "../modules/operations/project-mutations"'), [...names(COMPOSITION, 2), missing(COMPOSITION, "import")]],
      [COMPOSITION, `${composed}import { createProjectMutations as again } from "../modules/operations";\n`, names(COMPOSITION, 8)],
      [COMPOSITION, `${composed}const key = "createProjectMutations";\n`, names(COMPOSITION, 8)],
      // Every other production file, the CLI and transport clients of D3-3b among them.
      [PROJECT_MUTATION_PORTS, 'import { createProjectMutations as build } from "../modules/operations";\nexport const operations = build;\n', names(PROJECT_MUTATION_PORTS, 1)],
      [PROJECT_MUTATION_PORTS, 'import * as module from "../modules/operations";\nexport const operations = module.createProjectMutations(ports);\n', names(PROJECT_MUTATION_PORTS, 2)],
      [PROJECT_MUTATION_PORTS, 'import * as module from "../modules/operations";\nexport const operations = module["createProjectMutations"](ports);\n', names(PROJECT_MUTATION_PORTS, 2)],
      [PROJECT_MUTATION_PORTS, 'import * as module from "../modules/operations";\nconst key = `createProjectMutations${""}`;\n', names(PROJECT_MUTATION_PORTS, 2)],
      [PROJECT_MUTATION_PORTS, 'import type * as module from "../modules/operations";\ntype Built = ReturnType<typeof module.createProjectMutations>;\n', names(PROJECT_MUTATION_PORTS, 2)],
      ["src/server/bootstrap/helper.ts", 'export { createProjectMutations } from "../modules/operations";\n', names("src/server/bootstrap/helper.ts", 1)],
      ["src/server/bootstrap/offline-operations-runtime.ts", `import { createProjectMutations } from "../modules/operations";\nexport function ${COMPOSITION_FUNCTION}(p: unknown) { return createProjectMutations(p); }\n`,
        names("src/server/bootstrap/offline-operations-runtime.ts", 1, 2)],
      ["src/cli/index.ts", 'const { createProjectMutations } = await import("../server/modules/operations");\n', names("src/cli/index.ts", 1)],
      ["src/cli/session-describe.ts", 'import { createProjectMutations } from "../server/modules/operations";\n', names("src/cli/session-describe.ts", 1)],
      ["src/cli/project-mutations.ts", 'import { createProjectMutations } from "../server/modules/operations";\n', names("src/cli/project-mutations.ts", 1)],
      [OFFLINE_PROJECT_MUTATIONS, 'import { createProjectMutations } from "../server/modules/operations";\n', names(OFFLINE_PROJECT_MUTATIONS, 1)],
      ["src/server/transports/project-mcp-tools.ts", 'export const name = "createProjectMutations";\n', names("src/server/transports/project-mcp-tools.ts", 1)],
      // The module's own production files are scanned too.
      ["src/server/modules/operations/runner.ts", 'import { createProjectMutations } from "./project-mutations";\n', names("src/server/modules/operations/runner.ts", 1)],
    ];
    for (const [name, text, expected] of cases) {
      expect(factoryMentions(tree({ ...base, [name]: text })), `${name}: ${text}`).toEqual(expected);
    }
    // The definition and the index may name it only as the one declaration and the one plain re-export.
    expect(factoryMentions(tree({ ...base, [PROJECT_MUTATIONS_DEFINITION]: `${base[PROJECT_MUTATIONS_DEFINITION]}export const built = createProjectMutations({});\n` })))
      .toEqual(names(PROJECT_MUTATIONS_DEFINITION, 2));
    expect(factoryMentions(tree({ ...base, [OPERATIONS_INDEX]: 'export { createProjectMutations as build } from "./project-mutations";\nexport { createProjectMutations } from "./other";\n' })))
      .toEqual([...names(OPERATIONS_INDEX, 1, 2), missing(OPERATIONS_INDEX, "re-export")]);
    // A rename or a removed re-export cannot leave the check empty.
    expect(factoryMentions(tree({ ...base, [PROJECT_MUTATIONS_DEFINITION]: "export function buildProjectMutations() {}\n" })))
      .toEqual([missing(PROJECT_MUTATIONS_DEFINITION, "declaration")]);
    expect(factoryMentions(tree({ ...base, [OPERATIONS_INDEX]: `${base[OPERATIONS_INDEX]}export { createProjectMutations } from "./project-mutations";\n` })))
      .toEqual([missing(OPERATIONS_INDEX, "re-export", 2)]);
    // A composition that no longer exists or no longer names the factory is a missing import and call, not an empty pass.
    const withoutComposition = Object.fromEntries(Object.entries(base).filter(([name]) => name !== COMPOSITION));
    expect(factoryMentions(tree(withoutComposition))).toEqual([missing(COMPOSITION, "import"), missing(COMPOSITION, "call")]);
    // Tests may construct the operations while no production file reaches them, the composition included.
    const definitionsTest = "src/server/modules/operations/project-mutations.test.ts";
    const isolated = tree({ ...base, [definitionsTest]: 'import { createProjectMutations } from "./project-mutations";\ncreateProjectMutations({});\n' });
    expect(factoryMentions(isolated)).toEqual([]);
    writeFileSync(join(isolated, COMPOSITION), `${composed}import "../modules/operations/project-mutations.test";\n`);
    expect(factoryMentions(isolated)).toEqual(names(definitionsTest, 1, 2));
  }, 30_000);

  it("builds the claim operations only through their adapter: only the definition, the public index and the bootstrap adapter name the factory or the ports", () => {
    // Positive: in production the factory is declared and re-exported once and built only by its adapter, which the composition calls (D3-5).
    expect(factoryMentions(repository, CLAIM_OPERATIONS_FACTORY_SPEC)).toEqual([]);
    expect(portsMentions(repository)).toEqual([]);
    // Negative controls on temporary trees.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "claim-operations-factory-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const base = {
      [CLAIM_DEFINITIONS]: "export interface ClaimPorts { prepare(): void }\nexport function createClaimOperations(ports: ClaimPorts) { return ports; }\n",
      [OPERATIONS_INDEX]: 'export {\n  createClaimOperations,\n  type ClaimPorts,\n} from "./claims";\n',
      [CLAIM_PORTS_ADAPTER]: `import { createClaimOperations, type ClaimPorts } from "../modules/operations";\nexport function ${CLAIM_ADAPTER_FUNCTION}(ports: ClaimPorts) {\n  return createClaimOperations(ports);\n}\n`,
      // A comment is not a mention.
      [COMPOSITION]: '// Later: createClaimOperations over ClaimPorts.\nexport function buildOperationsRuntime() {}\n',
    };
    expect(factoryMentions(tree(base), CLAIM_OPERATIONS_FACTORY_SPEC)).toEqual([]);
    expect(portsMentions(tree(base))).toEqual([]);
    const names = (name: string, ...lines: number[]) => lines.map(line => `${name}: names ${CLAIM_OPERATIONS_FACTORY} at line ${line}`);
    const ports = (name: string, ...lines: number[]) => lines.map(line => `${name}: names ${CLAIM_PORTS} at line ${line}`);
    const composed = `import { createClaimOperations } from "../modules/operations";\nexport function ${COMPOSITION_FUNCTION}(ports: unknown) {\n  return createClaimOperations(ports as never);\n}\n`;
    // The composition mounts the claims through the adapter function: even its plain import and call of the factory are mentions.
    expect(factoryMentions(tree({ ...base, [COMPOSITION]: composed }), CLAIM_OPERATIONS_FACTORY_SPEC)).toEqual(names(COMPOSITION, 1, 3));
    for (const name of ["src/server/bootstrap/offline-operations-runtime.ts", "src/server/bootstrap/claims-helper.ts", "src/server/transports/operations-mcp.ts",
      "src/server/transports/operations-http.ts", "src/cli/index.ts", "src/server/modules/operations/runner.ts"]) {
      expect(factoryMentions(tree({ ...base, [name]: 'import { createClaimOperations } from "@/server/modules/operations";\n' }), CLAIM_OPERATIONS_FACTORY_SPEC), name)
        .toEqual(names(name, 1));
      expect(portsMentions(tree({ ...base, [name]: 'import type { ClaimPorts } from "@/server/modules/operations";\n' })), name).toEqual(ports(name, 1));
    }
    expect(factoryMentions(tree({ ...base, "src/server/bootstrap/helper.ts": 'const key = "createClaimOperations";\n' }), CLAIM_OPERATIONS_FACTORY_SPEC))
      .toEqual(names("src/server/bootstrap/helper.ts", 1));
    // The adapter builds the operations once, inside its exported function only; an alias, a second call or a call elsewhere is a mention.
    const adapter = (text: string) => tree({ ...base, [CLAIM_PORTS_ADAPTER]: text });
    const header = 'import { createClaimOperations, type ClaimPorts } from "../modules/operations";\n';
    expect(factoryMentions(adapter(`${header}export function ${CLAIM_ADAPTER_FUNCTION}(ports: ClaimPorts) {\n  return createClaimOperations(ports);\n}\nconst again = createClaimOperations;\n`),
      CLAIM_OPERATIONS_FACTORY_SPEC)).toEqual(names(CLAIM_PORTS_ADAPTER, 5));
    expect(factoryMentions(adapter(`${header}export function other(ports: ClaimPorts) {\n  return createClaimOperations(ports);\n}\n`), CLAIM_OPERATIONS_FACTORY_SPEC))
      .toEqual([...names(CLAIM_PORTS_ADAPTER, 3), `${CLAIM_PORTS_ADAPTER}: 0 allowed calls of ${CLAIM_OPERATIONS_FACTORY} instead of exactly one`]);
    expect(factoryMentions(adapter('import type { ClaimPorts } from "../modules/operations";\nexport function claimOperations(ports: ClaimPorts) { return ports; }\n'), CLAIM_OPERATIONS_FACTORY_SPEC))
      .toEqual([`${CLAIM_PORTS_ADAPTER}: 0 allowed imports of ${CLAIM_OPERATIONS_FACTORY} instead of exactly one`,
        `${CLAIM_PORTS_ADAPTER}: 0 allowed calls of ${CLAIM_OPERATIONS_FACTORY} instead of exactly one`]);
    expect(portsMentions(adapter(`import { createClaimOperations } from "../modules/operations";\nexport function ${CLAIM_ADAPTER_FUNCTION}(ports: never) {\n  return createClaimOperations(ports);\n}\n`)))
      .toEqual([`${CLAIM_PORTS_ADAPTER}: names ${CLAIM_PORTS} nowhere`]);
    // The index names the ports in a type re-export from the definitions only; a value re-export or another source is a mention.
    expect(portsMentions(tree({ ...base, [OPERATIONS_INDEX]: 'export { createClaimOperations, ClaimPorts } from "./claims";\n' }))).toEqual(ports(OPERATIONS_INDEX, 1));
    expect(portsMentions(tree({ ...base, [OPERATIONS_INDEX]: 'export { createClaimOperations } from "./claims";\nexport type { ClaimPorts } from "./other";\n' })))
      .toEqual(ports(OPERATIONS_INDEX, 2));
    // A rename or a removed re-export cannot leave either check empty.
    expect(factoryMentions(tree({ ...base, [CLAIM_DEFINITIONS]: "export interface ClaimPorts {}\nexport function buildClaims() {}\n" }), CLAIM_OPERATIONS_FACTORY_SPEC))
      .toEqual([`${CLAIM_DEFINITIONS}: 0 allowed declarations of ${CLAIM_OPERATIONS_FACTORY} instead of exactly one`]);
    expect(factoryMentions(tree({ ...base, [OPERATIONS_INDEX]: "export {};\n" }), CLAIM_OPERATIONS_FACTORY_SPEC))
      .toEqual([`${OPERATIONS_INDEX}: 0 allowed re-exports of ${CLAIM_OPERATIONS_FACTORY} instead of exactly one`]);
    expect(portsMentions(tree({ ...base, [CLAIM_DEFINITIONS]: "export interface Ports {}\nexport function createClaimOperations() {}\n" })))
      .toEqual([`${CLAIM_DEFINITIONS}: 0 exported declarations of ${CLAIM_PORTS} instead of exactly one`]);
    // Tests may construct the operations while no production file reaches them.
    const definitionsTest = "src/server/modules/operations/claims.test.ts";
    const isolated = tree({ ...base, [definitionsTest]: 'import { createClaimOperations, type ClaimPorts } from "./claims";\ncreateClaimOperations({} as ClaimPorts);\n' });
    expect(factoryMentions(isolated, CLAIM_OPERATIONS_FACTORY_SPEC)).toEqual([]);
    expect(portsMentions(isolated)).toEqual([]);
    writeFileSync(join(isolated, "src/server/http-server.ts"), 'import "./modules/operations/claims.test";\n');
    expect(factoryMentions(isolated, CLAIM_OPERATIONS_FACTORY_SPEC)).toEqual(names(definitionsTest, 1, 2));
    expect(portsMentions(isolated)).toEqual(ports(definitionsTest, 1, 2));
  }, 30_000);

  it("mounts the claim adapter through the composition alone: one import of its function and reader, one call inside the composition function", () => {
    // Positive: the adapter exists, imports the module's public index only, and only the composition reaches it in production.
    expect(existsSync(join(repository, CLAIM_PORTS_ADAPTER))).toBe(true);
    const guard = createGuard(repository, false, CLAIM_PORTS_ADAPTER);
    // The text scan of the allowlisted non-literal importers matches the word "claims" in files that never name the adapter's path
    // (their computed imports load other modules); every other finding is an import of the adapter.
    const optional = Object.fromEntries(Object.entries(CLAIM_ADAPTER_OPTIONAL_IMPORTERS).map(([name, { reason }]) => [name, reason]));
    const found = guard.violations(ALLOWLIST, { ...CLAIM_PORTS_ADAPTER_IMPORTERS, ...optional });
    const textScan = found.filter(line => line.endsWith(": target name in allowlisted text scan"));
    expect(found.filter(line => !textScan.includes(line))).toEqual([]);
    for (const line of textScan) {
      const name = line.slice(0, line.indexOf(":"));
      expect(Object.prototype.hasOwnProperty.call(ALLOWLIST, name), name).toBe(true);
      expect(readFileSync(join(repository, name), "utf8").includes("bootstrap/claims"), name).toBe(false);
    }
    expect(guard.invalidImporters(CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual([]);
    expect(compositionAdapterUses(repository, CLAIM_PORTS_ADAPTER, CLAIM_COMPOSITION_IMPORTS, CLAIM_ADAPTER_FUNCTION)).toEqual([]);
    // An optional importer imports only its listed values, if it imports the adapter at all.
    for (const [name, { values }] of Object.entries(CLAIM_ADAPTER_OPTIONAL_IMPORTERS)) {
      expect(compositionAdapterUses(repository, CLAIM_PORTS_ADAPTER, values, null, name).filter(line => line !== `${name}: does not import ${CLAIM_PORTS_ADAPTER}`), name)
        .toEqual([]);
    }
    for (const name of CLAIM_UNMOUNTED_COMPOSITIONS) {
      const text = readFileSync(join(repository, name), "utf8");
      for (const needle of ["bootstrap/claims", "./claims", "claimPorts", "claimOperations", "claimSlotResolution", "createClaimOperations", "ClaimPorts"]) {
        expect(text.includes(needle), `${name} names ${needle}`).toBe(false);
      }
    }
    // Negative controls on temporary trees: a transport or a helper importing the adapter is caught, and so is any other use by the composition.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "claim-ports-adapter-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const adapter = { [CLAIM_PORTS_ADAPTER]: 'import type { ClaimPorts } from "../modules/operations";\nexport const claimPorts = (): ClaimPorts => null as never;\n'
      + "export const claimOperations = () => claimPorts();\nexport const claimSlotResolution = () => null;\nexport interface ClaimPortOptions { git: unknown }\n" };
    const mounted = 'import { claimOperations, claimSlotResolution, type ClaimPortOptions } from "./claims";\n'
      + `export function ${COMPOSITION_FUNCTION}(options: ClaimPortOptions) {\n  claimSlotResolution();\n  return claimOperations();\n}\n`;
    const uses = (composition: string) => compositionAdapterUses(tree({ ...adapter, [COMPOSITION]: composition }), CLAIM_PORTS_ADAPTER, CLAIM_COMPOSITION_IMPORTS, CLAIM_ADAPTER_FUNCTION);
    const ok = tree({ ...adapter, [COMPOSITION]: mounted });
    expect(createGuard(ok, false, CLAIM_PORTS_ADAPTER).violations(ALLOWLIST, CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual([]);
    expect(createGuard(ok, false, CLAIM_PORTS_ADAPTER).invalidImporters(CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual([]);
    expect(uses(mounted)).toEqual([]);
    // An option key or a member access of the adapter function's name is a property, not a reference.
    expect(uses(mounted.replace("(options: ClaimPortOptions) {", "(options: { claimOperations?: ClaimPortOptions }) {\n  void options.claimOperations;")
      .replace("export function", "interface Options { claimOperations?: unknown }\nexport function"))).toEqual([]);
    // The runtime lifecycle adapter may import the audit actor, and nothing else.
    const lifecycle = (text: string) => compositionAdapterUses(tree({ ...adapter, [COMPOSITION]: mounted, [RUNTIME_LIFECYCLE_ADAPTER]: text }), CLAIM_PORTS_ADAPTER,
      CLAIM_ADAPTER_OPTIONAL_IMPORTERS[RUNTIME_LIFECYCLE_ADAPTER].values, null, RUNTIME_LIFECYCLE_ADAPTER);
    expect(lifecycle('import { claimAuditActor } from "./claims";\nexport const actor = claimAuditActor;\n')).toEqual([]);
    expect(lifecycle('import { claimAuditActor, claimPorts } from "./claims";\n')).toEqual([`${RUNTIME_LIFECYCLE_ADAPTER}: imports claimPorts from ./claims at line 1`]);
    expect(lifecycle("export {};\n")).toEqual([`${RUNTIME_LIFECYCLE_ADAPTER}: does not import ${CLAIM_PORTS_ADAPTER}`]);
    // A composition that no longer imports the adapter is a stale approval and a missing mount, not an empty pass.
    expect(createGuard(tree({ ...adapter, [COMPOSITION]: `export function ${COMPOSITION_FUNCTION}() {}\n` }), false, CLAIM_PORTS_ADAPTER)
      .invalidImporters(CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual([`${COMPOSITION}: approved importer must be a real inventory file importing the module`]);
    expect(uses(`export function ${COMPOSITION_FUNCTION}() {}\n`)).toEqual([`${COMPOSITION}: does not import ${CLAIM_PORTS_ADAPTER}`]);
    // The ports, an alias, a namespace, a default, a side-effect import, a re-export or a dynamic import are caught.
    expect(uses(`import { claimPorts, claimOperations } from "./claims";\nexport function ${COMPOSITION_FUNCTION}() {\n  return claimOperations(claimPorts());\n}\n`))
      .toEqual([`${COMPOSITION}: imports claimPorts from ./claims at line 1`]);
    expect(uses(`import { claimOperations as build } from "./claims";\nexport function ${COMPOSITION_FUNCTION}() {\n  return build();\n}\n`))
      .toEqual([`${COMPOSITION}: imports claimOperations from ./claims at line 1`, `${COMPOSITION}: 0 calls of claimOperations inside ${COMPOSITION_FUNCTION} instead of exactly one`]);
    expect(uses(`import * as claims from "./claims";\nimport { claimOperations } from "./claims";\nexport function ${COMPOSITION_FUNCTION}() {\n  return claimOperations();\n}\n`))
      .toEqual([`${COMPOSITION}: imports ./claims as a namespace at line 1`]);
    expect(uses(`import claims, { claimOperations } from "./claims";\nexport function ${COMPOSITION_FUNCTION}() {\n  return claimOperations();\n}\n`))
      .toEqual([`${COMPOSITION}: imports ./claims by default at line 1`]);
    expect(uses(`import "./claims";\n${mounted}`)).toEqual([`${COMPOSITION}: imports ./claims for its side effects at line 1`]);
    expect(uses(`${mounted}export { claimPorts } from "./claims";\n`)).toEqual([`${COMPOSITION}: re-exports ./claims at line 6`]);
    expect(uses(`${mounted}const later = import("./claims");\n`)).toEqual([`${COMPOSITION}: reaches ${CLAIM_PORTS_ADAPTER} beyond its import declarations`]);
    // The adapter function is called once, directly inside the exported composition function; a reference, a second call or a call elsewhere is caught.
    expect(uses(`${mounted}const again = claimOperations;\n`)).toEqual([`${COMPOSITION}: names claimOperations at line 6`]);
    expect(uses(mounted.replace("  return claimOperations();", "  claimOperations();\n  return claimOperations();")))
      .toEqual([`${COMPOSITION}: 2 calls of claimOperations inside ${COMPOSITION_FUNCTION} instead of exactly one`]);
    expect(uses(mounted.replace("  return claimOperations();", "  return [0].map(() => claimOperations());")))
      .toEqual([`${COMPOSITION}: names claimOperations at line 4`, `${COMPOSITION}: 0 calls of claimOperations inside ${COMPOSITION_FUNCTION} instead of exactly one`]);
    expect(uses(`import { claimOperations } from "./claims";\nfunction ${COMPOSITION_FUNCTION}() {\n  return claimOperations();\n}\n`))
      .toEqual([`${COMPOSITION}: names claimOperations at line 3`, `${COMPOSITION}: 0 calls of claimOperations inside ${COMPOSITION_FUNCTION} instead of exactly one`]);
    expect(createGuard(tree({ ...adapter, [COMPOSITION]: mounted, "src/server/transports/operations-mcp.ts": 'import "@/server/bootstrap/claims";\n' }), false, CLAIM_PORTS_ADAPTER)
      .violations(ALLOWLIST, CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual(["src/server/transports/operations-mcp.ts: imports @/server/bootstrap/claims"]);
    expect(createGuard(tree({ ...adapter, [COMPOSITION]: mounted, "src/server/bootstrap/helper.ts": 'export { claimOperations } from "./claims";\n' }), false, CLAIM_PORTS_ADAPTER)
      .violations(ALLOWLIST, CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual(["src/server/bootstrap/helper.ts: imports ./claims"]);
    // Its tests may import it while no production file reaches them.
    const test = "src/server/bootstrap/claims.composition.test.ts";
    const isolated = tree({ ...adapter, [COMPOSITION]: mounted, [test]: 'import { claimPorts } from "./claims";\n' });
    expect(createGuard(isolated, false, CLAIM_PORTS_ADAPTER).violations(ALLOWLIST, CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual([]);
    writeFileSync(join(isolated, "src/server/http-server.ts"), 'import "./bootstrap/claims.composition.test";\n');
    expect(createGuard(isolated, false, CLAIM_PORTS_ADAPTER).violations(ALLOWLIST, CLAIM_PORTS_ADAPTER_IMPORTERS)).toEqual([`${test}: imports ./claims`]);
  }, 30_000);

  it("composes the runtime operations once: only the definition, the public index and the composition name the factory, and no file but the definition and the index the ports", () => {
    // Positive: in production the factory is declared, re-exported, imported by the composition and called once inside its function.
    expect(factoryMentions(repository, RUNTIME_OPERATIONS_FACTORY_SPEC)).toEqual([]);
    expect(portsMentions(repository, RUNTIME_PORTS_SPEC)).toEqual([]);
    // Negative controls on temporary trees.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "runtime-operations-factory-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const composed = `import { createRuntimeOperations } from "../modules/operations";\nimport { runtimeLifecycle } from "./runtime-lifecycle";\n`
      + `export function ${COMPOSITION_FUNCTION}(options: never) {\n  return createRuntimeOperations(runtimeLifecycle(options));\n}\n`;
    const base = {
      [RUNTIME_DEFINITIONS]: `export interface ${RUNTIME_PORTS} { start(): void }\nexport function ${RUNTIME_OPERATIONS_FACTORY}(ports: ${RUNTIME_PORTS}) { return ports; }\n`,
      [OPERATIONS_INDEX]: `export {\n  ${RUNTIME_OPERATIONS_FACTORY},\n  type ${RUNTIME_PORTS},\n} from "./runtime";\n`,
      [RUNTIME_LIFECYCLE_ADAPTER]: "// Supplies the RuntimeOperationPorts of createRuntimeOperations structurally.\nexport function runtimeLifecycle(options: never) { return options; }\n",
      [COMPOSITION]: composed,
    };
    expect(factoryMentions(tree(base), RUNTIME_OPERATIONS_FACTORY_SPEC)).toEqual([]);
    expect(portsMentions(tree(base), RUNTIME_PORTS_SPEC)).toEqual([]);
    const names = (name: string, ...lines: number[]) => lines.map(line => `${name}: names ${RUNTIME_OPERATIONS_FACTORY} at line ${line}`);
    const ports = (name: string, ...lines: number[]) => lines.map(line => `${name}: names ${RUNTIME_PORTS} at line ${line}`);
    const missing = (name: string, kind: string) => `${name}: 0 allowed ${kind}s of ${RUNTIME_OPERATIONS_FACTORY} instead of exactly one`;
    // The lifecycle adapter neither builds the operations nor names their ports; nor does any transport, CLI command or other bootstrap file.
    for (const name of [RUNTIME_LIFECYCLE_ADAPTER, "src/server/bootstrap/offline-operations-runtime.ts", "src/server/transports/operations-mcp.ts",
      "src/server/transports/operations-http.ts", "src/cli/index.ts", "src/server/modules/runtime/runtime-effects.ts"]) {
      expect(factoryMentions(tree({ ...base, [name]: `import { ${RUNTIME_OPERATIONS_FACTORY} } from "@/server/modules/operations";\n` }), RUNTIME_OPERATIONS_FACTORY_SPEC), name)
        .toEqual(names(name, 1));
      expect(portsMentions(tree({ ...base, [name]: `import type { ${RUNTIME_PORTS} } from "@/server/modules/operations";\n` }), RUNTIME_PORTS_SPEC), name).toEqual(ports(name, 1));
    }
    // An alias, a second call, a call outside the composition function or a type re-export of the factory is a mention.
    expect(factoryMentions(tree({ ...base, [COMPOSITION]: `${composed}const again = ${RUNTIME_OPERATIONS_FACTORY};\n` }), RUNTIME_OPERATIONS_FACTORY_SPEC)).toEqual(names(COMPOSITION, 6));
    expect(factoryMentions(tree({ ...base, [COMPOSITION]: composed.replace("  return ", `  ${RUNTIME_OPERATIONS_FACTORY}(runtimeLifecycle(options));\n  return `) }),
      RUNTIME_OPERATIONS_FACTORY_SPEC)).toEqual([`${COMPOSITION}: 2 allowed calls of ${RUNTIME_OPERATIONS_FACTORY} instead of exactly one`]);
    expect(factoryMentions(tree({ ...base, [COMPOSITION]: composed.replace(`export function ${COMPOSITION_FUNCTION}`, "export function other") }), RUNTIME_OPERATIONS_FACTORY_SPEC))
      .toEqual([...names(COMPOSITION, 4), missing(COMPOSITION, "call")]);
    expect(factoryMentions(tree({ ...base, [OPERATIONS_INDEX]: `export { type ${RUNTIME_OPERATIONS_FACTORY} } from "./runtime";\n` }), RUNTIME_OPERATIONS_FACTORY_SPEC))
      .toEqual([...names(OPERATIONS_INDEX, 1), missing(OPERATIONS_INDEX, "re-export")]);
    // The index names the ports in a type re-export from the definitions only.
    expect(portsMentions(tree({ ...base, [OPERATIONS_INDEX]: `export { ${RUNTIME_OPERATIONS_FACTORY}, ${RUNTIME_PORTS} } from "./runtime";\n` }), RUNTIME_PORTS_SPEC))
      .toEqual(ports(OPERATIONS_INDEX, 1));
    expect(portsMentions(tree({ ...base, [COMPOSITION]: `${composed}const key = "${RUNTIME_PORTS}";\n` }), RUNTIME_PORTS_SPEC)).toEqual(ports(COMPOSITION, 6));
    // A rename, a removed re-export or a dropped mount cannot leave either check empty.
    const withoutComposition = Object.fromEntries(Object.entries(base).filter(([name]) => name !== COMPOSITION));
    expect(factoryMentions(tree(withoutComposition), RUNTIME_OPERATIONS_FACTORY_SPEC)).toEqual([missing(COMPOSITION, "import"), missing(COMPOSITION, "call")]);
    expect(factoryMentions(tree({ ...base, [RUNTIME_DEFINITIONS]: `export interface ${RUNTIME_PORTS} {}\nexport function buildRuntime() {}\n` }), RUNTIME_OPERATIONS_FACTORY_SPEC))
      .toEqual([missing(RUNTIME_DEFINITIONS, "declaration")]);
    expect(portsMentions(tree({ ...base, [RUNTIME_DEFINITIONS]: `export interface Ports {}\nexport function ${RUNTIME_OPERATIONS_FACTORY}() {}\n` }), RUNTIME_PORTS_SPEC))
      .toEqual([`${RUNTIME_DEFINITIONS}: 0 exported declarations of ${RUNTIME_PORTS} instead of exactly one`]);
    // Tests may construct the operations while no production file reaches them.
    const definitionsTest = "src/server/modules/operations/runtime.test.ts";
    const isolated = tree({ ...base, [definitionsTest]: `import { ${RUNTIME_OPERATIONS_FACTORY}, type ${RUNTIME_PORTS} } from "./runtime";\n${RUNTIME_OPERATIONS_FACTORY}({} as ${RUNTIME_PORTS});\n` });
    expect(factoryMentions(isolated, RUNTIME_OPERATIONS_FACTORY_SPEC)).toEqual([]);
    expect(portsMentions(isolated, RUNTIME_PORTS_SPEC)).toEqual([]);
    writeFileSync(join(isolated, "src/server/http-server.ts"), 'import "./modules/operations/runtime.test";\n');
    expect(factoryMentions(isolated, RUNTIME_OPERATIONS_FACTORY_SPEC)).toEqual(names(definitionsTest, 1, 2));
    expect(portsMentions(isolated, RUNTIME_PORTS_SPEC)).toEqual(ports(definitionsTest, 1, 2));
  }, 30_000);

  it("mounts the runtime lifecycle adapter through the composition alone: one import and one call of runtimeLifecycle inside the composition function", () => {
    expect(existsSync(join(repository, RUNTIME_LIFECYCLE_ADAPTER))).toBe(true);
    const guard = createGuard(repository, false, RUNTIME_LIFECYCLE_ADAPTER);
    const found = guard.violations(ALLOWLIST, RUNTIME_LIFECYCLE_ADAPTER_IMPORTERS);
    const textScan = found.filter(line => line.endsWith(": target name in allowlisted text scan"));
    expect(found.filter(line => !textScan.includes(line))).toEqual([]);
    for (const line of textScan) {
      const name = line.slice(0, line.indexOf(":"));
      expect(Object.prototype.hasOwnProperty.call(ALLOWLIST, name), name).toBe(true);
      expect(readFileSync(join(repository, name), "utf8").includes("bootstrap/runtime-lifecycle"), name).toBe(false);
    }
    expect(guard.invalidImporters(RUNTIME_LIFECYCLE_ADAPTER_IMPORTERS)).toEqual([]);
    // The one hold chain: the composition builds the ports once and gives the claims their hold, so it never builds a second hold adapter.
    expect(compositionAdapterUses(repository, RUNTIME_LIFECYCLE_ADAPTER, ["runtimeLifecycle"], "runtimeLifecycle")).toEqual([]);
    expect(compositionAdapterUses(repository, RUNTIME_LIFECYCLE_ADAPTER, ["registrationHold"], null, TEST_RUN_PORTS)).toEqual([]);
    expect(compositionAdapterUses(repository, RUNTIME_LIFECYCLE_ADAPTER, ["registrationHold"], null, SYSTEM_PORTS)).toEqual([]);
    for (const name of CLAIM_UNMOUNTED_COMPOSITIONS) {
      const text = readFileSync(join(repository, name), "utf8");
      // The CLI passes the composition's `runtimeLifecycle` option, a property of that name; it never imports the adapter (the guard above).
      for (const needle of ["runtime-lifecycle", "registrationHold", RUNTIME_OPERATIONS_FACTORY]) {
        expect(text.includes(needle), `${name} names ${needle}`).toBe(false);
      }
    }
    // Negative controls on temporary trees.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "runtime-lifecycle-adapter-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const adapter = { [RUNTIME_LIFECYCLE_ADAPTER]: "export const runtimeLifecycle = (options: unknown) => options;\nexport const registrationHold = () => null;\n" };
    const mounted = `import { runtimeLifecycle } from "./runtime-lifecycle";\nexport function ${COMPOSITION_FUNCTION}(options: unknown) {\n  return runtimeLifecycle(options);\n}\n`;
    const uses = (composition: string) => compositionAdapterUses(tree({ ...adapter, [COMPOSITION]: composition }), RUNTIME_LIFECYCLE_ADAPTER, ["runtimeLifecycle"], "runtimeLifecycle");
    expect(uses(mounted)).toEqual([]);
    expect(createGuard(tree({ ...adapter, [COMPOSITION]: mounted }), false, RUNTIME_LIFECYCLE_ADAPTER).violations(ALLOWLIST, RUNTIME_LIFECYCLE_ADAPTER_IMPORTERS)).toEqual([]);
    expect(uses(mounted.replace("{ runtimeLifecycle }", "{ registrationHold, runtimeLifecycle }")))
      .toEqual([`${COMPOSITION}: imports registrationHold from ./runtime-lifecycle at line 1`]);
    expect(uses(mounted.replace("  return runtimeLifecycle(options);", "  runtimeLifecycle(options);\n  return runtimeLifecycle(options);")))
      .toEqual([`${COMPOSITION}: 2 calls of runtimeLifecycle inside ${COMPOSITION_FUNCTION} instead of exactly one`]);
    expect(uses(`export function ${COMPOSITION_FUNCTION}() {}\n`)).toEqual([`${COMPOSITION}: does not import ${RUNTIME_LIFECYCLE_ADAPTER}`]);
    expect(createGuard(tree({ ...adapter, [COMPOSITION]: mounted, "src/server/transports/operations-http.ts": 'import { runtimeLifecycle } from "../bootstrap/runtime-lifecycle";\n' }),
      false, RUNTIME_LIFECYCLE_ADAPTER).violations(ALLOWLIST, RUNTIME_LIFECYCLE_ADAPTER_IMPORTERS))
      .toEqual(["src/server/transports/operations-http.ts: imports ../bootstrap/runtime-lifecycle"]);
  }, 30_000);

  it("keeps the runtime contracts browser-safe: they reach zod and other shared contracts only", () => {
    expect(runtimeContractImports(repository)).toEqual([]);
    const root = mkdtempSync(join(tmpdir(), "runtime-contracts-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    write("src/shared/contracts/claims.ts", "export const c = 1;\n");
    write("src/server/paths.ts", "export const p = 1;\n");
    write("src/features/projects/model.ts", "export const m = 1;\n");
    const [operations, results] = RUNTIME_CONTRACTS;
    write(operations, 'import { z } from "zod";\nimport { c } from "./claims";\n');
    write(results, 'import type { c } from "@/shared/contracts/claims";\n');
    expect(runtimeContractImports(root)).toEqual([]);
    write(results, 'import "node:fs";\nimport { p } from "../../server/paths";\nimport { m } from "@/features/projects/model";\nimport "zod/v4";\n');
    expect(runtimeContractImports(root)).toEqual([`${results}: imports node:fs`, `${results}: imports ../../server/paths`,
      `${results}: imports @/features/projects/model`, `${results}: imports zod/v4`]);
    rmSync(join(root, operations));
    expect(runtimeContractImports(root)[0]).toEqual(`${operations}: missing`);
  }, 30_000);

  it("text-scans allowlisted production files for computed composition imports", () => {
    const root = mkdtempSync(join(tmpdir(), "composition-allowlist-")); temporary.push(root);
    const name = "src/server/modules/authentication/provider-runtime.ts";
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    const guard = createGuard(root, true);
    writeFileSync(file, 'const path = "./external-provider"; await import(path);\n');
    expect(guard.violations(ALLOWLIST)).toEqual([]);
    for (const text of [
      'const path = "../../bootstrap/operations-runtime"; await import(path);',
      'const path = `../../bootstrap/operations-runtime.${extension}`; await import(path);',
      'const name = "operations-runtime"; await import(`../../bootstrap/${name}`);',
    ]) {
      writeFileSync(file, text);
      expect(guard.violations(ALLOWLIST)).toEqual([`${name}: composition name in allowlisted text scan`]);
      expect(createGuard(root).violations(ALLOWLIST)).toEqual([]);
    }
  });

  it("rejects unlisted importers and stale approved entries", () => {
    const root = mkdtempSync(join(tmpdir(), "approved-operations-importers-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const approved = { [COMPOSITION]: "concrete runtime composition" };
    const guard = createGuard(root);
    expect(guard.invalidImporters(approved)).toHaveLength(1);
    write(COMPOSITION, "export {};\n");
    expect(guard.invalidImporters(approved)).toHaveLength(1);
    write(COMPOSITION, 'import "../modules/operations";\n');
    expect(guard.invalidImporters(approved)).toEqual([]);
    expect(guard.violations({}, approved)).toEqual([]);
    write("src/unlisted.ts", 'import "@/server/modules/operations";\n');
    expect(guard.violations({}, approved)).toEqual(["src/unlisted.ts: imports @/server/modules/operations"]);
    // The second guard also sees production imports from inside the module.
    write("src/server/modules/operations/accidental.ts", 'import "../../bootstrap/operations-runtime";\n');
    expect(createGuard(root, true).violations({})).toEqual([
      "src/server/modules/operations/accidental.ts: imports ../../bootstrap/operations-runtime",
    ]);
  });

  it("lists only existing files that really use non-literal specifiers", () => {
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      expect(reason.length).toBeGreaterThan(10);
      const path = join(repository, file);
      expect(existsSync(path)).toBe(true);
      expect(analyse(path, readFileSync(path, "utf8")).dynamic.length, file).toBeGreaterThan(0);
    }
  });

  it("would catch every literal import route into the module or its contract", () => {
    const guard = createGuard(repository);
    const sibling = resolve("src/server/modules/runtime/example.ts");
    const modulesRoot = resolve("src/server/modules/example.ts");
    const fixture = [
      'import { decide } from "../operations/decide";',
      'import { OperationRunner } from "../operations/runner";',
      'import type { Actor } from "../operations";',
      'export * from "../operations/index";',
      'const lazy = () => import("@/server/modules/operations");',
      'const loaded = require("@/shared/contracts/operations");',
      'type T = import("../../../shared/contracts/operations.js").ProjectId;',
      'import x = require("../operations/errors.ts");',
      `const url = import(${JSON.stringify(pathToFileURL(resolve("src/server/modules/operations/runner.ts")).href)});`,
      "const template = import(`../operations/decide`);",
      'const resolved = require.resolve("../operations/release");',
      'const meta = import.meta.resolve("../operations/grants");',
    ].join("\n");
    const { literals, dynamic } = analyse(sibling, fixture);
    expect(dynamic).toEqual([]);
    expect(literals.filter(specifier => guard.reaches(sibling, specifier))).toHaveLength(12);
    expect(guard.reaches(modulesRoot, "./operations")).toBe(true);
    expect(guard.reaches(modulesRoot, "./operations/runner")).toBe(true);
    expect(guard.reaches(resolve("scripts/tool.mjs"), "../src/server/modules/operations/index.ts")).toBe(true);
    expect(guard.reaches(resolve("next.config.ts"), "./src/shared/contracts/operations")).toBe(true);
    expect(guard.reaches(resolve("next.config.ts"), pathToFileURL(resolve("src/shared/contracts/operations.ts")).href)).toBe(true);
    // Neighbours with similar names are not the module.
    for (const other of ["./operations-other", "@/server/modules/operationsx", "@/shared/contracts/operations-extra", "operations", "file:///nowhere/operations"]) {
      expect(guard.reaches(modulesRoot, other)).toBe(false);
    }
  });

  it("reports every non-literal specifier and createRequire alias", () => {
    const file = resolve("scripts/tool.mjs");
    const text = [
      'const name = "../src/server/modules/operations/runner";',
      "await import(name);",
      "await import(`../src/${name}`);",
      'require("../x" + name);',
      "require.resolve(name);",
      "import.meta.resolve(name);",
      "module.require(name);",
      'import { createRequire } from "node:module";',
      "const load = createRequire(import.meta.url);",
      'const require = createRequire(import.meta.url); require("node:fs");',
      'createRequire(import.meta.url).resolve("tsx");',
      "createRequire(import.meta.url)(name);",
    ].join("\n");
    const { dynamic, literals } = analyse(file, text);
    expect(dynamic.map(entry => entry.replace(/ at line \d+$/, ""))).toEqual([
      "import()", "import()", "require()", "require.resolve()", "import.meta.resolve()", "module.require()",
      "createRequire() alias", "createRequire()()",
    ]);
    expect(literals).toEqual(["node:module", "node:fs", "tsx"]);
  });

  it("reports a tests import of the module or contract, including a hop from src", () => {
    const root = mkdtempSync(join(tmpdir(), "unmounted-guard-hop-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    write("src/server/modules/operations/index.ts", "export const x = 1;\n");
    write("src/shared/contracts/operations.ts", "export const y = 1;\n");
    write("tests/support/adapter.ts", 'import { x } from "../../src/server/modules/operations";\n');
    write("tests/types/contract.ts", 'import type { Actor } from "@/shared/contracts/operations";\n');
    const guard = createGuard(root);
    const violations = [
      "tests/support/adapter.ts: imports ../../src/server/modules/operations",
      "tests/types/contract.ts: imports @/shared/contracts/operations",
    ];
    expect(guard.violations({})).toEqual(violations);
    write("src/uses-adapter.ts", 'import "../tests/support/adapter";\n');
    expect(guard.inventory().files).toContain(join(root, "src/uses-adapter.ts"));
    // The hop cannot hide the import: its tests/ target is itself scanned.
    expect(guard.violations({})).toEqual(violations);
  });

  it("finds an import through a symlink and a symlink inside the inventory, and ignores build trees", () => {
    const root = mkdtempSync(join(tmpdir(), "unmounted-guard-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    write("src/server/modules/operations/index.ts", "export const x = 1;\n");
    write("src/shared/contracts/operations.ts", "export const y = 1;\n");
    for (const file of ROOT_FILES) write(file, "export {};\n");
    write("packages/p/src/a.ts", "export {};\n");
    write("scripts/s.mjs", "export {};\n");
    write("src/clean.ts", 'import "./elsewhere";\n');
    // A dependency tree inside the inventory is not scanned.
    write("packages/p/node_modules/dep/index.js", 'require("../../../../src/server/modules/operations");\n');
    // A symlinked directory hides the module behind another name.
    mkdirSync(join(root, "vendor"));
    symlinkSync(join(root, "src/server/modules/operations"), join(root, "vendor/alias"), "dir");
    write("src/uses-alias.ts", 'import { x } from "../vendor/alias/index";\n');
    const guard = createGuard(root);
    expect(guard.violations({})).toEqual(["src/uses-alias.ts: imports ../vendor/alias/index"]);
    symlinkSync(join(root, "src/server/modules/operations/index.ts"), join(root, "src/link.ts"));
    expect(guard.violations({})).toEqual(["src/link.ts: symbolic link inside the inventory", "src/uses-alias.ts: imports ../vendor/alias/index"]);
    write("scripts/dynamic.mjs", "await import(process.argv[2]);\n");
    expect(guard.violations({})).toContain("scripts/dynamic.mjs: non-literal import() at line 1");
    expect(guard.violations({ "scripts/dynamic.mjs": "fixture" })).not.toContain("scripts/dynamic.mjs: non-literal import() at line 1");
  });
});
