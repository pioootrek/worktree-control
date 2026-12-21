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
 * They reach the module through its public index only. No production file
 * imports them yet and no production file constructs the operations
 * ({@link PROJECT_MUTATIONS_FACTORY}); D3-3b mounts both. Their tests stay
 * exempt while no production file reaches them.
 */
const PROJECT_MUTATION_PORTS = "src/server/bootstrap/project-mutations.ts";
/** The module's factory of the six project mutations (D3-3a). */
const PROJECT_MUTATIONS_FACTORY = "createProjectMutations";
/** The only production files that may name {@link PROJECT_MUTATIONS_FACTORY}: its one exported declaration and the public index's one re-export. */
const PROJECT_MUTATIONS_DEFINITION = "src/server/modules/operations/project-mutations.ts";
const OPERATIONS_INDEX = "src/server/modules/operations/index.ts";

/**
 * Exact production and mounted-provider proof consumers. No legacy handler
 * imports the module. Each entry covers both the module and the contract, so
 * the narrower D3-1a to D3-1e entries are also held to {@link NARROW_IMPORTERS}.
 */
const APPROVED_IMPORTERS: Readonly<Record<string, string>> = Object.freeze({
  "src/cli/session-describe.test.ts": "CLI conformance uses real operation runtime and credential fixtures; not a production importer",
  "src/cli/session-describe.ts": "mounts the one offline CLI read and validates private socket DTOs and public failures",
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
  "src/cli/help.test.ts": "D3-1b checks that CLI help names every role a project grant accepts, read from the shared contract's projectRoles; not a production importer",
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
  "src/features/projects/project-reads-client.ts": "D3-1e browser project reads client validates session.describe and project list, status and worktrees requests and replies against the shared contract only, and since D3-2b sends the Knowledge content operations and knowledge.create_thread on the operations surface the same way; never the module or a server path",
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
  [PROJECT_MUTATION_PORTS]: "D3-3a ports of the six project and registration mutations over the store, imported by no production file and never constructing the operations until D3-3b: the module's public index only",
  "src/shared/contracts/project-mutations.test.ts": "D3-3a checks the shared project mutation inputs against the shared contract's projectId and registrationId brands; not a production importer",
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
 */
const NARROW_IMPORTERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "packages/auth-provider-better-auth-proof/test/account-lifecycle.test.ts": ["src/server/modules/operations/http-boundary-driver.ts", "src/shared/contracts/operations.ts"],
  "packages/auth-provider-better-auth-proof/test/cli-provider-lifecycle-operations-cookie.test.ts": ["src/server/modules/operations/http-boundary-driver.ts", "src/server/modules/operations/index.ts"],
  "src/features/account-admin/account-admin-client.ts": ["src/shared/contracts/operations.ts"],
  "src/server/infrastructure/sqlite/account-upgrade-acts.ts": ["src/shared/contracts/operations.ts"],
  "src/server/infrastructure/sqlite/account-id-grammar.test.ts": ["src/shared/contracts/operations.ts"],
  "src/server/infrastructure/sqlite/role-administration-queries.test.ts": ["src/shared/contracts/operations.ts"],
  "src/cli/help.test.ts": ["src/shared/contracts/operations.ts"],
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
  [PROJECT_MUTATION_PORTS]: ["src/server/modules/operations/index.ts"],
  "src/shared/contracts/project-mutations.test.ts": ["src/shared/contracts/operations.ts"],
});
/** D1c-2 browser coordination helper: it imports nothing, so neither the module, the contract nor any server path. */
const TAB_COORDINATION = "src/features/coordination/tab-coordination.ts";
const COMPOSITION = "src/server/bootstrap/operations-runtime.ts";
/** The D3-1d CLI provider proof fixture: test support without a test file name, so the bootstrap guards scan it. */
const CLI_PROVIDER_FIXTURE = "packages/auth-provider-better-auth-proof/test/cli-provider-fixture.ts";
const RUNTIME_READER_FIXTURE = "packages/auth-provider-better-auth-proof/test/runtime-reader-fixture.ts";

interface Analysis { literals: string[]; dynamic: string[] }

function scriptKind(fileName: string): ts.ScriptKind {
  return /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/** Every module specifier of a source text, split into literal ones and non-literal loader calls. */
function analyse(fileName: string, text: string): Analysis {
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

/**
 * Each narrow importer reaches the module or contract, and only through the
 * listed files; browser code among them also imports no builtin and no
 * server or CLI path, through the contract or otherwise.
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
    if (BROWSER.test(name)) {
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
 * a production file reaches. Allowed are exactly one exported function
 * declaration in {@link PROJECT_MUTATIONS_DEFINITION} and exactly one plain,
 * non-type re-export from `./project-mutations` in {@link OPERATIONS_INDEX};
 * a missing or second one fails, so a rename cannot leave the check empty.
 */
function factoryMentions(root: string): string[] {
  const found: string[] = [];
  const allowed = new Map([[PROJECT_MUTATIONS_DEFINITION, 0], [OPERATIONS_INDEX, 0]]);
  for (const file of createGuard(root, false, PROJECT_MUTATION_PORTS).inventory().files) {
    const name = relative(root, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    if (!text.includes(PROJECT_MUTATIONS_FACTORY)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
    const declaration = (node: ts.Identifier) => name === PROJECT_MUTATIONS_DEFINITION && ts.isFunctionDeclaration(node.parent) && node.parent.name === node
      && (node.parent.modifiers ?? []).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    const reexport = (node: ts.Identifier) => {
      if (name !== OPERATIONS_INDEX || !ts.isExportSpecifier(node.parent) || node.parent.propertyName || node.parent.name !== node || node.parent.isTypeOnly) return false;
      const statement = node.parent.parent.parent;
      return !statement.isTypeOnly && !!statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === "./project-mutations";
    };
    const mention = (node: ts.Node) => found.push(`${name}: names ${PROJECT_MUTATIONS_FACTORY} at line ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node.text === PROJECT_MUTATIONS_FACTORY) {
        if (declaration(node) || reexport(node)) allowed.set(name, (allowed.get(name) ?? 0) + 1); else mention(node);
      } else if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && node.text.includes(PROJECT_MUTATIONS_FACTORY)) {
        mention(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const [name, count] of allowed) if (count !== 1) found.push(`${name}: ${count} allowed mentions of ${PROJECT_MUTATIONS_FACTORY} instead of exactly one`);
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
    // A browser importer cannot escape the narrow check by being approved only.
    for (const name of Object.keys(APPROVED_IMPORTERS)) if (BROWSER.test(name)) expect(Object.prototype.hasOwnProperty.call(NARROW_IMPORTERS, name), name).toBe(true);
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
  });

  it("allows only the separate MCP listener to mount the request adapter, including indirect production importers", () => {
    const target = "src/server/transports/operations-mcp.ts";
    const approved = { "src/server/mcp-http-server.ts": "mounts request-scoped MCP beside the legacy endpoint with shared Origin and shutdown ownership" };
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

  it("allows only controller start, the unmounted offline composition and the CLI provider proof fixture to import the composition", () => {
    const approved = { "src/cli/index.ts": "controller start constructs the one shared runtime",
      "src/server/bootstrap/offline-operations-runtime.ts": "unmounted offline composition binds the real owner lock",
      [CLI_PROVIDER_FIXTURE]: "D3-1d provider proof fixture builds the controller runtime behind the online CLI's operations socket; test support, not a production importer" };
    const guard = createGuard(repository, true);
    expect(guard.violations(ALLOWLIST, approved)).toEqual([]);
    expect(guard.invalidImporters(approved)).toEqual([]);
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

  it("lets no production file import the project mutation ports, which stay on the module's public index", () => {
    // Positive: the ports exist (the approved and narrow entries check what they import) and no production file imports them.
    expect(existsSync(join(repository, PROJECT_MUTATION_PORTS))).toBe(true);
    expect(createGuard(repository, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([]);
    // Negative controls on temporary trees: every production importer is caught, directly or through a helper.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "project-mutation-ports-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const ports = { [PROJECT_MUTATION_PORTS]: 'import type { ProjectMutationPorts } from "../modules/operations";\n' };
    expect(createGuard(tree(ports), false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([]);
    for (const name of [COMPOSITION, "src/server/bootstrap/offline-operations-runtime.ts", "src/cli/index.ts", "src/server/http-server.ts", "src/server/transports/operations-http.ts",
      "src/server/transports/operations-mcp.ts", "src/cli/session-describe.ts", "src/server/control-service.ts"]) {
      const root = tree({ ...ports, [name]: 'import { projectMutationPorts } from "@/server/bootstrap/project-mutations";\n' });
      expect(createGuard(root, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST), name).toEqual([`${name}: imports @/server/bootstrap/project-mutations`]);
    }
    const composed = tree({ ...ports, [COMPOSITION]: 'import "./project-mutations.js";\n' });
    expect(createGuard(composed, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([`${COMPOSITION}: imports ./project-mutations.js`]);
    const typeOnly = tree({ ...ports, "src/server/bootstrap/helper.ts": 'type P = import("./project-mutations").Ports;\n' });
    expect(createGuard(typeOnly, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual(["src/server/bootstrap/helper.ts: imports ./project-mutations"]);
    // Neighbours with similar names are not the ports.
    const neighbours = tree({ ...ports, [COMPOSITION]: 'import "@/server/bootstrap/project-mutations-other";\nimport "@/shared/contracts/project-mutations";\n' });
    expect(createGuard(neighbours, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([]);
    // Its tests stay exempt only while no production file reaches them.
    const portsTest = "src/server/bootstrap/project-mutations.test.ts";
    const isolated = tree({ ...ports, [portsTest]: 'import "./project-mutations";\n' });
    expect(createGuard(isolated, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([]);
    writeFileSync(join(isolated, COMPOSITION), 'import "./project-mutations.test";\n');
    expect(createGuard(isolated, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST)).toEqual([`${portsTest}: imports ./project-mutations`]);
    // An allowlisted loader that names it in text is caught as a computed import.
    const computed = tree({ ...ports, "src/server/modules/authentication/provider-runtime.ts": 'const name = "project-mutations"; await import(`../../bootstrap/${name}`);\n' });
    expect(createGuard(computed, false, PROJECT_MUTATION_PORTS).violations(ALLOWLIST))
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

  it("lets no production file construct the project mutations", () => {
    // Positive: only the definition and the public index name the factory in production.
    expect(factoryMentions(repository)).toEqual([]);
    // Negative controls on temporary trees.
    const tree = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(join(tmpdir(), "project-mutations-factory-")); temporary.push(root);
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
      return root;
    };
    const base = {
      [PROJECT_MUTATIONS_DEFINITION]: "export function createProjectMutations(ports: unknown) { return ports; }\n",
      [OPERATIONS_INDEX]: 'export {\n  createProjectMutations,\n  type ProjectMutationPorts,\n} from "./project-mutations";\n',
      // A comment is not a mention.
      [PROJECT_MUTATION_PORTS]: '// D3-3b passes these ports to createProjectMutations.\nimport type { ProjectMutationPorts } from "../modules/operations";\n',
    };
    expect(factoryMentions(tree(base))).toEqual([]);
    const cases: ReadonlyArray<readonly [string, string, readonly number[]]> = [
      [COMPOSITION, 'import { createProjectMutations } from "../modules/operations";\nconst operations = createProjectMutations(ports);\n', [1, 2]],
      [PROJECT_MUTATION_PORTS, 'import { createProjectMutations as build } from "../modules/operations";\nexport const operations = build;\n', [1]],
      [PROJECT_MUTATION_PORTS, 'import * as module from "../modules/operations";\nexport const operations = module.createProjectMutations(ports);\n', [2]],
      [PROJECT_MUTATION_PORTS, 'import * as module from "../modules/operations";\nexport const operations = module["createProjectMutations"](ports);\n', [2]],
      [PROJECT_MUTATION_PORTS, 'import * as module from "../modules/operations";\nconst key = `createProjectMutations${""}`;\n', [2]],
      [PROJECT_MUTATION_PORTS, 'import type * as module from "../modules/operations";\ntype Built = ReturnType<typeof module.createProjectMutations>;\n', [2]],
      ["src/server/bootstrap/helper.ts", 'export { createProjectMutations } from "../modules/operations";\n', [1]],
      ["src/cli/index.ts", 'const { createProjectMutations } = await import("../server/modules/operations");\n', [1]],
      // The module's own production files are scanned too.
      ["src/server/modules/operations/runner.ts", 'import { createProjectMutations } from "./project-mutations";\n', [1]],
    ];
    for (const [name, text, lines] of cases) {
      expect(factoryMentions(tree({ ...base, [name]: text })), `${name}: ${text}`).toEqual(lines.map(line => `${name}: names ${PROJECT_MUTATIONS_FACTORY} at line ${line}`));
    }
    // The definition and the index may name it only as the one declaration and the one plain re-export.
    expect(factoryMentions(tree({ ...base, [PROJECT_MUTATIONS_DEFINITION]: `${base[PROJECT_MUTATIONS_DEFINITION]}export const built = createProjectMutations({});\n` })))
      .toEqual([`${PROJECT_MUTATIONS_DEFINITION}: names ${PROJECT_MUTATIONS_FACTORY} at line 2`]);
    expect(factoryMentions(tree({ ...base, [OPERATIONS_INDEX]: 'export { createProjectMutations as build } from "./project-mutations";\nexport { createProjectMutations } from "./other";\n' })))
      .toEqual([`${OPERATIONS_INDEX}: names ${PROJECT_MUTATIONS_FACTORY} at line 1`, `${OPERATIONS_INDEX}: names ${PROJECT_MUTATIONS_FACTORY} at line 2`,
        `${OPERATIONS_INDEX}: 0 allowed mentions of ${PROJECT_MUTATIONS_FACTORY} instead of exactly one`]);
    // A rename or a removed re-export cannot leave the check empty.
    expect(factoryMentions(tree({ ...base, [PROJECT_MUTATIONS_DEFINITION]: "export function buildProjectMutations() {}\n" })))
      .toEqual([`${PROJECT_MUTATIONS_DEFINITION}: 0 allowed mentions of ${PROJECT_MUTATIONS_FACTORY} instead of exactly one`]);
    expect(factoryMentions(tree({ ...base, [OPERATIONS_INDEX]: `${base[OPERATIONS_INDEX]}export { createProjectMutations } from "./project-mutations";\n` })))
      .toEqual([`${OPERATIONS_INDEX}: 2 allowed mentions of ${PROJECT_MUTATIONS_FACTORY} instead of exactly one`]);
    // Tests may construct the operations while no production file reaches them.
    const definitionsTest = "src/server/modules/operations/project-mutations.test.ts";
    const isolated = tree({ ...base, [definitionsTest]: 'import { createProjectMutations } from "./project-mutations";\ncreateProjectMutations({});\n' });
    expect(factoryMentions(isolated)).toEqual([]);
    writeFileSync(join(isolated, COMPOSITION), 'import "../modules/operations/project-mutations.test";\n');
    expect(factoryMentions(isolated)).toEqual([`${definitionsTest}: names ${PROJECT_MUTATIONS_FACTORY} at line 1`, `${definitionsTest}: names ${PROJECT_MUTATIONS_FACTORY} at line 2`]);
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
