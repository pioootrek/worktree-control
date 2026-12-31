// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import packageJson from "../../package.json";
import { OperationError, publicError } from "../server/modules/operations";
import { projectRoles } from "../shared/contracts/operations";
import { systemOperationIds } from "../shared/contracts/system-operations";
import { testRunOperationIds } from "../shared/contracts/test-run-operations";
import { userBackupOperationIds } from "../shared/contracts/user-backup-operations";
import { vaultOperationIds } from "../shared/contracts/vault-operations";
import { parseProviderArguments } from "./auth-provider-input";
import { CLI_HELP, cliInformation, IDENTITY_REMOVED, MCP_DIAGNOSTICS_REMOVED, PROJECT_REMOVED, REMOVED_PROJECT_ACTIONS, REMOVED_REMOTE_VERIFICATION_ACTIONS, removedCommandRefusal, USER_CLEANUP_REMOVED } from "./help";
import { isProjectsMutation, parseProjectsMutationCommand } from "./project-mutations";
import { KNOWLEDGE_USAGE } from "./knowledge-management";
import { isKnowledgeOperationsCommand, legacyKnowledgeRefusal, parseKnowledgeOperationCommand } from "./knowledge-operations";
import { parseAccountCommand, parseRoleCommand } from "./session-describe";
import { COORDINATION_USAGE, isCoordinationCommand, parseCoordinationCommand } from "./coordination-command";
import { OPERATOR_SESSION_FILE_NAME, OPERATOR_SESSION_GUARD_NAME } from "./coordination-file";
import { REMOTE_VERIFICATION_USAGE, WORKER_USAGE } from "./remote-operation-commands";
import { TEST_RUN_WAIT_USAGE } from "./test-run-commands";
import { parseProjectIdsArguments } from "./upgrade";

const exec = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * Runs `task` over `items` with at most `limit` in flight and keeps the input
 * order. Each CLI case is a Node process started through tsx; a dozen at once
 * compete for the CPU of a shared host and can push one case past its limit.
 */
async function mapWithLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

describe("CLI help and version", () => {
  it("answers help and version requests and nothing else", () => {
    for (const flag of ["--help", "-h", "help"]) expect(cliInformation([flag], "1.2.3")).toBe(CLI_HELP);
    for (const flag of ["--version", "-v"]) expect(cliInformation([flag], "1.2.3")).toBe("1.2.3");
    // Subcommand help keeps its own handling, e.g. the service option validation.
    for (const args of [[], ["start"], ["service", "--help"], ["auth", "-h"], ["--host", "127.0.0.1"], ["--no-open"]]) {
      expect(cliInformation(args, "1.2.3")).toBeNull();
    }
  });

  it("lists every real top-level command once", () => {
    const commands = CLI_HELP.split("\n").filter((line) => /^ {2}\S/.test(line)).map((line) => line.trim().split(/\s{2,}/)[0]);
    expect(commands).toEqual([
      "start", "service", "auth", "session describe", "session open|renew|close", "claim", "runtime", "configuration", "projects", "account", "role", "admin-role", "backup", "doctor", "test-run", "system", "knowledge", "vault", "user-backup", "transfer", "remote-verification", "worker",
      "sandbox", "upgrade", "project-ids", "config mcp", "config path", "help, --help, -h", "--version, -v",
    ]);
  });

  it("describes the retired owner workflows and unavailable runtime sponsorship (D3-1a)", () => {
    // No line may still offer an owner session, owner approval or owner provisioning as a working path.
    for (const stale of ["signed owner approval", "Local owner provisioning", "via the owner socket", "requires a private owner session", "Owners, agents"]) {
      expect(CLI_HELP).not.toContain(stale);
    }
    // The identity command is gone with its last action; help names it only as removed.
    expect(CLI_HELP).not.toMatch(/^ {2}identity /m);
    expect(CLI_HELP).toContain("The identity command is removed with its last action, create-knowledge-project; use projects create.");
    expect(CLI_HELP).toContain("recovery of a stopped worker as JSON, with the controller lock as authority and no credential");
    expect(CLI_HELP).not.toContain("with the installation token (token or open mode)");
    for (const retired of ["Offline provisioning", "provision --file", "revoke-token --credential-id"]) expect(CLI_HELP).not.toContain(retired);
    expect(CLI_HELP).toContain("Runtime sponsorship is unavailable");
    expect(CLI_HELP).toContain("Owner sessions are retired: nothing issues, renews or accepts one.");
    expect(CLI_HELP).toContain("See docs/authentication.md, \"Retire owner sessions\".");
    // Help describes current behaviour only; it names no planned follow-up stage.
    expect(CLI_HELP).not.toMatch(/D3-|later release|planned/i);
  });

  it("lists the fourteen test-run operations with their input and key rules, and no removed test-run form (D3-7)", () => {
    const lines = CLI_HELP.split("\n"), start = lines.findIndex(line => line.startsWith("  test-run "));
    const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
    const section = lines.slice(start, end).join("\n");
    expect(lines[start]).toContain("OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH]");
    expect([...section.matchAll(/\btest_(?:run|queue)\.[a-z_]+/g)].map(([id]) => id).sort()).toEqual([...testRunOperationIds].sort());
    expect(section).toContain("--idempotency-key KEY for enqueue, cancel or administrative stop");
    expect(section).toContain("originalKey");
    expect(CLI_HELP).not.toMatch(/inspect <run-id>|stop <run-id>|--wait-seconds|--request-id/);
    expect(section).toContain("wait             RUN_ID... [--timeout-seconds N] [--data-dir PATH] [--state-dir PATH]");
    for (const code of ["0 every run passed", "2 still pending at the timeout", "3 a run could not be resolved", "4 all finished and at least one did not pass"]) {
      expect(section).toContain(code);
    }
  });

  it("lists the twelve system operations with their input and key rules (D3-8a)", () => {
    const lines = CLI_HELP.split("\n"), start = lines.findIndex(line => line.startsWith("  system "));
    const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
    const section = lines.slice(start, end).join("\n");
    expect(lines[start]).toContain("OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH]");
    const listed = section.slice(0, section.indexOf("--idempotency-key"));
    expect([...listed.matchAll(/\b(?:storage|capacity|runtime_logs|diagnostics|directory|godot_web)\.[a-z_]+/g)].map(([id]) => id).sort()).toEqual([...systemOperationIds].sort());
    expect(section).toContain("--idempotency-key KEY for storage.refresh, storage.cache_delete, godot_web.configure or godot_web.rebuild");
  });

  it("lists the six Vault operations with their input and key rules, and nothing of the retired requests, grants and endpoint (D3-9)", () => {
    const lines = CLI_HELP.split("\n"), start = lines.findIndex(line => line.startsWith("  vault "));
    const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
    const section = lines.slice(start, end).join("\n");
    expect(lines[start]).toContain("OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH]");
    expect([...new Set(section.match(/\bvault\.[a-z_]+/g))].sort()).toEqual([...vaultOperationIds].sort());
    expect(section).toContain("--idempotency-key KEY for the writes");
    expect(section).toContain("vault.read prints secret values on standard output");
    expect(section).not.toMatch(/--endpoint|grant|approv|owner|proof/i);
  });

  it("lists the seven export schedule operations with their input and key rules, and refuses the cleanup they replace (D3-10)", () => {
    const lines = CLI_HELP.split("\n"), start = lines.findIndex(line => line.startsWith("  user-backup "));
    const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
    const section = lines.slice(start, end).join("\n");
    expect(lines[start]).toContain("OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH]");
    const listed = section.slice(0, section.indexOf("--idempotency-key"));
    expect([...listed.matchAll(/\buser_(?:backup|export)\.[a-z_]+/g)].map(([id]) => id).sort()).toEqual([...userBackupOperationIds].sort());
    expect(section).toContain("--idempotency-key KEY for the writes");
    expect(section).toContain("user_backup.artifact prints discussion content on standard output");
    // The removed command answers with its replacement before any path, lock or socket is touched.
    expect(lines.find(line => line.startsWith("  backup "))).not.toContain("user-cleanup");
    for (const rest of [[], ["list"], ["cleanup", "execution-id", "confirmation-id"]]) expect(removedCommandRefusal(["backup", "user-cleanup", ...rest])).toBe(USER_CLEANUP_REMOVED);
    for (const id of ["user_export.recovery_list", "user_export.recovery_preview", "user_export.recovery_cleanup"]) expect(USER_CLEANUP_REMOVED).toContain(id);
  });

  it("lists the three transfer verbs, and answers the two backup commands they replace with the new name (D3-10b)", () => {
    const lines = CLI_HELP.split("\n"), start = lines.findIndex(line => line.startsWith("  transfer "));
    const section = lines.slice(start, lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line))).join("\n");
    for (const text of ["export PROJECT_ID DIRECTORY", "create DIRECTORY", "import PROJECT_ID DIRECTORY", "[--idempotency-key KEY], refused offline"]) expect(section).toContain(text);
    expect(CLI_HELP).not.toMatch(/export-project|import-project/);
    expect(removedCommandRefusal(["backup", "export-project", "portable", "/bundle"])).toBe("backup export-project was removed. Use: transfer export PROJECT_ID DIRECTORY");
    expect(removedCommandRefusal(["backup", "import-project", "/bundle"])).toBe("backup import-project was removed. Use: transfer create DIRECTORY, or transfer import PROJECT_ID DIRECTORY");
    for (const args of [["backup"], ["backup", "create", "/backup"], ["backup", "constructor"], ["transfer", "export"]]) expect(removedCommandRefusal(args), args.join(" ")).toBeNull();
  });

  it("lists every backup command with its arguments, and answers the two it renames with the new name (D3-11)", () => {
    const lines = CLI_HELP.split("\n"), start = lines.findIndex(line => line.startsWith("  backup "));
    const section = lines.slice(start, lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line))).join("\n");
    for (const text of ["overview", "preview BACKUP_ID", "status OPERATION_ID", "status --idempotency-key KEY --request create|restore", "monitor", "remote status", "remote reupload BACKUP_ID",
      "remote retry BACKUP_ID --generation N", "create [DIRECTORY] [--idempotency-key KEY]", "restore BACKUP_ID --confirm replace-entire-installation", "restore DIRECTORY --confirm replace-entire-installation",
      "remote rebind --from DESTINATION_ID --target-config FILE --generation N: stopped controller"]) expect(section).toContain(text);
    expect(section).not.toMatch(/\bbackup (?:now|list)\b/);
    expect(removedCommandRefusal(["backup", "now", "--idempotency-key", "nightly"])).toBe("backup now was removed. Use: backup create");
    expect(removedCommandRefusal(["backup", "list"])).toBe("backup list was removed. Use: backup overview");
    for (const args of [["backup", "overview"], ["backup", "monitor"], ["backup", "remote", "status"], ["backup", "status", "now"], ["backup", "restore", "list"]]) expect(removedCommandRefusal(args), args.join(" ")).toBeNull();
  });

  it("describes the project-ids actions with exactly the flags the CLI parses, and says which one changes IDs", () => {
    const lines = CLI_HELP.split("\n"), start = lines.findIndex(line => line.startsWith("  project-ids "));
    const section = lines.slice(start, lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line))).join("\n").replace(/\s+/g, " ");
    expect(section).toContain("inspect [--offset N --expect PREFLIGHT] [--data-dir PATH] [--state-dir PATH]: offline and read-only");
    expect([...new Set(section.match(/--[a-z-]+/g))].sort()).toEqual(["--backup-dir", "--data-dir", "--expect", "--mapping", "--offset", "--state-dir"]);
    const preflight = "a".repeat(64);
    expect(parseProjectIdsArguments(["project-ids", "inspect", "--offset", "100", "--expect", preflight, "--data-dir", "/data", "--state-dir", "/state"])).toEqual({ action: "inspect", page: { offset: 100, expect: preflight } });
    for (const text of ["stop the controller first", "idCut or a null id", "do not copy it"]) expect(section).toContain(text);
    // The repair and the import listing: each documented form is one the parser accepts.
    for (const text of ["inspect --mapping FILE", "apply --expect PLAN_HASH --backup-dir DIR", "imports [--offset N --expect PREFLIGHT]"]) expect(section).toContain(text);
    expect(parseProjectIdsArguments(["project-ids", "inspect", "--mapping", "/mapping.json"])).toEqual({ action: "inspect", mapping: "/mapping.json" });
    expect(parseProjectIdsArguments(["project-ids", "apply", "--expect", preflight, "--backup-dir", "/backups"])).toEqual({ action: "apply", expect: preflight, backupDirectory: "/backups" });
    expect(parseProjectIdsArguments(["project-ids", "imports", "--offset", "100", "--expect", preflight])).toEqual({ action: "imports", page: { offset: 100, expect: preflight } });
    for (const text of ["Only apply changes an ID", "archived ones included", "writes a backup, then changes", "no undo", "then run upgrade inspect", "confirmed, not repeated", "follow its nextStep", "It runs no import"]) expect(section).toContain(text);
    expect(section).not.toContain("No command changes an ID");
    // A new family, not the removed `project` command.
    for (const action of ["inspect", "apply", "imports"]) expect(removedCommandRefusal(["project-ids", action]), action).toBeNull();
  });

  it("lists as removed only identity commands the CLI really refuses, before any path or lock", () => {
    // A pure refusal: the entry calls it before the service file, lock or database is read.
    for (const retired of ["bootstrap-owner", "recover-owner", "renew-owner", "create-agent", "list-agents", "revoke-agent", "list-agent-tokens",
      "create-knowledge-project"]) {
      expect(CLI_HELP).toContain(retired);
      expect(removedCommandRefusal(["identity", retired, "--name", "x"]), retired).toBe(IDENTITY_REMOVED);
      expect(IDENTITY_REMOVED).not.toContain(retired);
    }
    expect(removedCommandRefusal(["identity"])).toBe(IDENTITY_REMOVED);
    // Only the removed command: every other command keeps its own handling.
    for (const args of [[], ["projects", "create"], ["system", "godot_web.status"], ["config", "mcp"], ["mcp"], ["account", "list"], ["--data-dir", "identity"]]) {
      expect(removedCommandRefusal(args), args.join(" ")).toBeNull();
    }
  });

  it("names the retired grant, role and access commands only as removed, each one refused before any path or lock", () => {
    const removedIdentity = ["grant-knowledge", "list-knowledge-grants", "revoke-knowledge-grant", "set-knowledge-role", "list-knowledge-roles",
      "revoke-knowledge-role", "set-runtime-delegation", "revoke-runtime-delegation", "list-runtime-access"];
    const removed = CLI_HELP.slice(CLI_HELP.indexOf("Legacy grants and roles are retired:"));
    for (const retired of removedIdentity) {
      expect(removed).toContain(retired);
      expect(removedCommandRefusal(["identity", retired]), retired).toBe(IDENTITY_REMOVED);
    }
    // The provider access commands are refused by the parser and no longer offered with their arguments.
    for (const area of ["knowledge-access", "runtime-access"]) {
      for (const args of [[area, "list", "--principal-id", "p"], [area, "set", "--input-stdin"], [area, "revoke", "--input-stdin"]]) {
        expect(() => parseProviderArguments(["provider", ...args]), args.join(" ")).toThrow();
      }
      expect(CLI_HELP).not.toContain(`${area} list`);
      expect(CLI_HELP).not.toContain(`${area} set`);
      expect(removed).toContain(area);
    }
    expect(CLI_HELP).not.toContain("set|revoke --input-stdin|--input-file PATH");
    expect(CLI_HELP).not.toMatch(/Knowledge projects,\s+grants and roles/);
  });

  it("describes the account token verbs the CLI parses and names the legacy token commands only as removed, each refused before any path or lock (D3-1c)", () => {
    const lines = CLI_HELP.split("\n");
    const start = lines.findIndex((text) => text.startsWith("  account "));
    const account = lines.slice(start, lines.findIndex((text) => text.startsWith("  role "))).join(" ");
    for (const text of ["token-issue ACCOUNT_ID [--label TEXT] [--expires-at ISO] [--idempotency-key KEY]", "token-revoke ACCOUNT_ID TOKEN_ID [--idempotency-key KEY]",
      "prints the new agent token once", "on standard output", "a keyed replay prints only its receipt"]) {
      expect(account).toContain(text);
    }
    expect(parseAccountCommand(["token-issue", "a", "--label", "l", "--expires-at", "2030-01-01T00:00:00.000Z", "--idempotency-key", "k"]).operation).toBe("account.token_issue");
    expect(parseAccountCommand(["token-revoke", "a", "t", "--idempotency-key", "k"]).operation).toBe("account.token_revoke");
    // No identity line remains; the token commands appear only in the removed list.
    expect(lines.findIndex((text) => text.startsWith("  identity "))).toBe(-1);
    const removed = CLI_HELP.slice(CLI_HELP.indexOf("Legacy token commands are removed:"));
    for (const retired of ["issue-agent-token", "revoke-token", "issue-runtime-credential", "rotate-runtime-credential"]) {
      expect(removed).toContain(retired);
      expect(removedCommandRefusal(["identity", retired]), retired).toBe(IDENTITY_REMOVED);
    }
    expect(removed).toContain("use account token-issue and token-revoke (better-auth mode)");
  });

  it("describes account enroll and recover with protected input only and names the provider forms only as removed, each refused by the parser", () => {
    const lines = CLI_HELP.split("\n");
    const start = lines.findIndex((text) => text.startsWith("  account "));
    const account = lines.slice(start, lines.findIndex((text) => text.startsWith("  role "))).join(" ");
    for (const text of ["enroll|recover ACCOUNT_ID (--input-stdin | --input-file ABSOLUTE_PATH) [--idempotency-key KEY]", "never arguments or a terminal",
      "enroll {email, name, password}", "recover {newPassword, factors?:", "preserve|reset", "no accountId", "prints {accountId, revision}",
      "password 12 to 256 UTF-16 code units (never trimmed)"]) {
      expect(account).toContain(text);
    }
    // The length is counted the way the operation's input parse counts it, never as characters or bytes.
    expect(account).not.toMatch(/256 (characters|bytes)/);
    // Parsed forms only: a help-listed verb that the parser refuses would be a broken promise.
    expect(parseAccountCommand(["enroll", "a", "--input-stdin"])).toEqual({ operation: "account.enroll", input: { accountId: "a" }, source: { kind: "stdin" } });
    expect(parseAccountCommand(["recover", "a", "--input-file", "/p", "--idempotency-key", "k"]))
      .toEqual({ operation: "account.recover", input: { accountId: "a" }, source: { kind: "file", path: "/p" }, idempotencyKey: "k" });
    for (const secret of ["--password", "--new-password", "--email", "--name", "--factors"]) {
      expect(() => parseAccountCommand(["enroll", "a", "--input-stdin", secret, "x"]), secret).toThrow(/^Usage: account list/);
    }
    const usage = (() => { try { parseAccountCommand([]); } catch (error) { return (error as Error).message; } return ""; })();
    expect(usage).toContain("account enroll|recover ACCOUNT_ID (--input-stdin | --input-file PATH) [--idempotency-key KEY]");
    // The provider line offers only status and configure; enroll and recover appear only in the removed list.
    const provider = lines.slice(lines.findIndex((text) => text.startsWith("    provider ")), lines.findIndex((text) => text.startsWith("  session describe "))).join(" ");
    expect(provider).toContain("status [--principal-id ID], configure");
    expect(provider).not.toMatch(/\benroll\b|\brecover\b/);
    const removed = CLI_HELP.slice(CLI_HELP.indexOf("Provider enrollment and recovery commands are removed:"));
    expect(removed).toContain("auth provider enroll and recover --principal-id");
    expect(removed).toContain("use account enroll and account recover (better-auth mode)");
    for (const action of ["enroll", "recover"]) {
      expect(() => parseProviderArguments(["provider", action, "--principal-id", "p", "--input-stdin"]), action).toThrow();
    }
  });

  it("names the project and mcp diagnostics commands only as removed, each refusal with its replacement (D3-1e, D3-3b, D3-8a)", () => {
    expect(CLI_HELP).not.toMatch(/^ {2}(project|mcp) /m);
    for (const text of ["The legacy project list command is removed; use projects list.",
      "The legacy project add and remove commands are removed; use projects create, attach and detach.",
      "The project command is removed with its last actions, godot-web and rebuild-web; use system godot_web.configure and",
      "The mcp diagnostics command is removed; use system diagnostics.mcp."]) expect(CLI_HELP).toContain(text);
    // Whatever follows the action. An action that never existed, a flag and an inherited name get the general refusal.
    for (const [action, replacement] of [["list", "projects list"], ["add", "projects create --name NAME --repository PATH"],
      ["remove", "projects detach REGISTRATION_ID --expected-mapping-version N"], ["godot-web", "system godot_web.configure --input-stdin"],
      ["rebuild-web", "system godot_web.rebuild --input-stdin"]] as const) {
      expect(REMOVED_PROJECT_ACTIONS[action], action).toContain(replacement);
      for (const rest of [[], ["project-1"], ["/srv/app", "--port", "3000"]]) expect(removedCommandRefusal(["project", action, ...rest]), action).toBe(REMOVED_PROJECT_ACTIONS[action]);
    }
    for (const args of [[], ["--json"], ["create"], ["constructor"]]) expect(removedCommandRefusal(["project", ...args]), args.join(" ")).toBe(PROJECT_REMOVED);
    expect(removedCommandRefusal(["mcp", "diagnostics"])).toBe(MCP_DIAGNOSTICS_REMOVED);
    expect(MCP_DIAGNOSTICS_REMOVED).toContain("system diagnostics.mcp --input-stdin");
  });

  it("describes exactly the projects write verbs and flags the CLI parses (D3-3b)", () => {
    const lines = CLI_HELP.split("\n");
    const start = lines.findIndex((text) => text.startsWith("  projects "));
    const block = lines.slice(start, lines.findIndex((text) => text.startsWith("  account "))).join(" ").replace(/\s+/g, " ");
    for (const text of ["create --name NAME [--repository PATH]", "attach PROJECT_ID --name NAME --repository PATH",
      "archive|restore PROJECT_ID --expected-revision N", "move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N",
      "detach REGISTRATION_ID --expected-mapping-version N", "[--port N] [--preset PRESET] [--godot-web-config FILE]",
      "[--idempotency-key KEY]", "status ID [--compact] [--after-registration-id ID]", "a lost answer never runs offline",
      "offline a key is refused before any write"]) {
      expect(block, text).toContain(text);
    }
    // Parsed forms only: a help-listed verb that the parser refuses would be a broken promise.
    const parsed = [
      ["create", "--name", "n"], ["create", "--name", "n", "--repository", "/r", "--port", "3000", "--preset", "godot-web", "--godot-web-config", "/c"],
      ["attach", "p", "--name", "n", "--repository", "/r", "--port", "3000", "--preset", "node"], ["archive", "p", "--expected-revision", "1"],
      ["restore", "p", "--expected-revision", "1"], ["move", "r", "--destination-project", "p", "--expected-mapping-version", "1"],
      ["detach", "r", "--expected-mapping-version", "1", "--idempotency-key", "k"],
    ];
    expect(parsed.map((args) => parseProjectsMutationCommand(args, "/cwd").operation)).toEqual([
      "project.create", "project.create", "registration.attach", "project.archive", "project.restore", "registration.move", "registration.detach",
    ]);
    for (const verb of ["create", "attach", "archive", "restore", "move", "detach"]) expect(isProjectsMutation([verb])).toBe(true);
    for (const verb of ["list", "status", "worktrees", "add", "remove", undefined]) expect(isProjectsMutation(verb === undefined ? [] : [verb])).toBe(false);
  });

  it("names the legacy Knowledge project lifecycle commands only as removed, each refused with replacements the CLI parses (D3-3b)", () => {
    const removed = CLI_HELP.slice(CLI_HELP.indexOf("The legacy knowledge archive_project")).split("\n").slice(0, 2).join(" ");
    expect(removed).toBe("The legacy knowledge archive_project, restore_project and link_runtime commands are removed; use projects archive and"
      + " projects restore, and projects attach for a new registration or projects move for an existing one.");
    const knowledge = CLI_HELP.split("\n").find((text) => text.startsWith("  knowledge "))!;
    expect(knowledge).not.toMatch(/archive|restore|link/);
    const replacements: Record<string, string[][]> = {
      archive_project: [["archive", "p", "--expected-revision", "1"]],
      restore_project: [["restore", "p", "--expected-revision", "1"]],
      link_runtime: [["attach", "p", "--name", "n", "--repository", "/r"], ["move", "r", "--destination-project", "p", "--expected-mapping-version", "1"]],
    };
    for (const [name, forms] of Object.entries(replacements)) {
      const message = legacyKnowledgeRefusal(name)!;
      expect(message, name).toMatch(new RegExp(`^knowledge ${name} was removed\\. Use: projects `));
      // Routed to the operations command, which refuses the name before reading any flag.
      expect(isKnowledgeOperationsCommand(["--data-dir", "/d", name, "--input-file", "/nonexistent"]), name).toBe(true);
      expect(() => parseKnowledgeOperationCommand([name, "--bogus"]), name).toThrow(message);
      // Each replacement named in the refusal is a form the projects parser accepts.
      for (const form of forms) {
        expect(message, name).toContain(`projects ${form[0]} `);
        expect(isProjectsMutation(form), form.join(" ")).toBe(true);
        expect(() => parseProjectsMutationCommand(form, "/cwd"), form.join(" ")).not.toThrow();
      }
    }
    expect(KNOWLEDGE_USAGE).not.toMatch(/archive_project|restore_project|link_runtime/);
  });

  it("names exactly the remote-verification and worker actions the CLI parses, and points the removed ones elsewhere (D3-12)", async () => {
    const actions = [...REMOTE_VERIFICATION_USAGE.matchAll(/(?:^Usage: remote-verification |\| )([a-z-]+)/g)].map((match) => match[1]);
    expect(actions).toEqual(["submit", "list", "status", "logs", "cancel", "inspect", "reconcile"]);
    const section = (command: string) => {
      const lines = CLI_HELP.split("\n"), start = lines.findIndex((text) => text.startsWith(`  ${command} `));
      return lines.slice(start, lines.findIndex((text, index) => index > start && /^ {2}\S/.test(text))).join(" ").replace(/\s+/g, " ");
    };
    for (const action of ["submit PROJECT_ID --worker ID --commit SHA --preset ID", "list PROJECT_ID [--mine] [--worker ID] [--succeeded] [--cursor ID]", "After an uncertain submit, run list PROJECT_ID --mine", "--succeeded searches only the next 200 matching requests", "status REQUEST_ID", "logs REQUEST_ID", "cancel REQUEST_ID",
      "inspect [--attempt-id ID]", "reconcile --attempt-id ID --operation-id ID", "--idempotency-key KEY", "--remote-verification-config FILE"]) {
      expect(section("remote-verification"), action).toContain(action);
    }
    for (const text of ["register PROJECT_ID --worker ID --name NAME --preset ID", "--no-presets", "--account ACCOUNT_ID", "--replace-executor", "--text"]) {
      expect(section("worker"), text).toContain(text);
      if (text !== "register PROJECT_ID --worker ID --name NAME --preset ID") expect(WORKER_USAGE, text).toContain(text);
    }
    expect(Object.keys(REMOVED_REMOTE_VERIFICATION_ACTIONS)).toEqual(["provision", "revoke-token"]);
    expect(removedCommandRefusal(["remote-verification", "provision", "--file", "x"])).toContain("Use: worker register");
    expect(removedCommandRefusal(["remote-verification", "revoke-token", "--credential-id", "x"])).toMatch(/account token-revoke .*auth token rotate/);
    for (const action of actions) expect(removedCommandRefusal(["remote-verification", action!]), action).toBeNull();
    // Path options may stand before the verb; the value of one is never taken for it.
    for (const action of ["provision", "revoke-token"]) {
      expect(removedCommandRefusal(["remote-verification", "--state-dir", "/s", "--data-dir", "/d", action, "--file", "x"])).toBe(REMOVED_REMOTE_VERIFICATION_ACTIONS[action]);
      expect(removedCommandRefusal(["remote-verification", "--state-dir", action, "status", "request-1"])).toBeNull();
    }
  });

  it("describes the online-only session lifecycle verbs the CLI parses, with local recovery and no secret argument (D1c-2)", () => {
    const lines = CLI_HELP.split("\n");
    const start = lines.findIndex((text) => text.startsWith("  session open|renew|close "));
    const end = lines.findIndex((text) => text.startsWith("  projects "));
    expect(start).toBeGreaterThan(lines.findIndex((text) => text.startsWith("  session describe ")));
    const block = lines.slice(start, end).join(" ").replace(/\s+/g, " ");
    for (const text of ["online only", "never offline", OPERATOR_SESSION_FILE_NAME, "refused while that file exists",
      "removes the file only after a confirmed close", "{sessionId, expiresAt}", "{sessionId, closedAt}", "never the secret",
      "online projects commands present it", "session describe ignore it", "Recovery:", "operator_session_retained",
      "check that no session command runs", `delete ${OPERATOR_SESSION_FILE_NAME} and run session open`, OPERATOR_SESSION_GUARD_NAME,
      "a lost open answer needs only a new open"]) {
      expect(block, text).toContain(text);
    }
    // No flag carries a session value: the parser accepts only the verb and the two path options.
    expect(block).not.toMatch(/--(secret|session|token)/);
    for (const verb of ["open", "renew", "close"] as const) {
      expect(isCoordinationCommand([verb])).toBe(true);
      expect(parseCoordinationCommand([verb])).toEqual({ verb });
      expect(parseCoordinationCommand([verb, "--data-dir", "d", "--state-dir", "s"])).toEqual({ verb, dataDir: "d", stateDir: "s" });
    }
    expect(isCoordinationCommand(["describe"])).toBe(false);
    expect(isCoordinationCommand([])).toBe(false);
    for (const args of [[], ["describe"], ["open", "--secret", "x"], ["renew", "--data-dir"], ["close", "--state-dir", "a", "--state-dir", "b"], ["open", "extra"]]) {
      expect(() => parseCoordinationCommand(args), args.join(" ")).toThrow(COORDINATION_USAGE);
    }
    expect(COORDINATION_USAGE).toBe("Usage: session open|renew|close [--data-dir PATH] [--state-dir PATH]");
  });

  it("describes exactly the role and admin-role verbs and flags the CLI parses", () => {
    const usage = (command: "role" | "admin-role") => { try { parseRoleCommand(command, []); } catch (error) { return (error as Error).message; } return ""; };
    const lines = CLI_HELP.split("\n");
    const block = (name: string) => { const start = lines.findIndex((text) => text.startsWith(`  ${name} `)); return lines.slice(start, start + 2).join(" "); };
    for (const text of ["list PROJECT_ID [--limit N --cursor ACCOUNT_ID]", "grant|revoke PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV [--idempotency-key KEY]"]) {
      expect(block("role")).toContain(text);
    }
    expect(block("admin-role")).toContain("grant|revoke ACCOUNT_ID --expected-revision REV [--idempotency-key KEY]");
    // The roles a project grant accepts, and where each revision comes from.
    const role = lines.slice(lines.findIndex((text) => text.startsWith("  role ")), lines.findIndex((text) => text.startsWith("  admin-role "))).join(" ");
    for (const name of projectRoles) expect(role).toContain(name);
    expect(role).not.toContain("admin");
    expect(role).toContain("REV is the revision of role list");
    expect(lines.slice(lines.findIndex((text) => text.startsWith("  admin-role ")), lines.findIndex((text) => text.startsWith("  backup "))).join(" "))
      .toContain("REV is account get's adminRevision");
    expect(usage("role")).toContain("role grant|revoke PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV [--idempotency-key KEY]");
    expect(usage("admin-role")).toContain("admin-role grant|revoke ACCOUNT_ID --expected-revision REV [--idempotency-key KEY]");
    // Parsed verbs only: a help-listed verb that the parser refuses would be a broken promise.
    expect(parseRoleCommand("role", ["list", "p"]).operation).toBe("role.list");
    expect(parseRoleCommand("role", ["grant", "p", "a", "reader", "--expected-revision", "0"]).operation).toBe("role.grant");
    expect(parseRoleCommand("role", ["revoke", "p", "a", "reader", "--expected-revision", "0"]).operation).toBe("role.revoke");
    expect(parseRoleCommand("admin-role", ["grant", "a", "--expected-revision", "0"]).operation).toBe("admin_role.grant");
    expect(parseRoleCommand("admin-role", ["revoke", "a", "--expected-revision", "0"]).operation).toBe("admin_role.revoke");
    expect(() => parseRoleCommand("admin-role", ["list"])).toThrow(/^Usage: role list/);
  });

  it("exits successfully without creating data or state directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "worktree-control-help-"));
    directories.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const environment: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_CONFIG_HOME: join(root, "config"),
      WORKTREE_CONTROL_DATA_DIR: join(root, "control-data"),
      WORKTREE_CONTROL_STATE_DIR: join(root, "control-state"),
    };
    const run = (flag: string) => exec(process.execPath, ["--import", "tsx", join(repositoryRoot, "src/cli/index.ts"), flag], {
      // tsx resolves from the checkout; every application directory points into the temporary root.
      cwd: repositoryRoot, env: environment, encoding: "utf8", timeout: 30_000,
    });
    const results = await Promise.all(["--help", "-h", "help", "--version", "-v"].map(run));
    for (const { stdout, stderr } of results.slice(0, 3)) {
      expect(stdout).toBe(`${CLI_HELP}\n`);
      expect(stderr).toBe("");
    }
    for (const { stdout, stderr } of results.slice(3)) {
      expect(stdout).toBe(`${packageJson.version}\n`);
      expect(stderr).toBe("");
    }
    expect(readdirSync(root)).toEqual(["home"]);
    expect(readdirSync(home)).toEqual([]);
  }, 60_000);

  it("refuses the removed project, mcp diagnostics, identity, test-run inspect and stop and legacy Knowledge commands before any path, lock, store or controller request (D3-1e, D3-3b, D3-7, D3-8a)", async () => {
    const root = mkdtempSync(join(tmpdir(), "worktree-control-project-list-"));
    directories.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const environment: NodeJS.ProcessEnv = {
      NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: home,
      XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config"),
      WORKTREE_CONTROL_DATA_DIR: join(root, "control-data"), WORKTREE_CONTROL_STATE_DIR: join(root, "control-state"),
      // A token that would select the controller's HTTP gateway changes nothing.
      WORKTREE_CONTROL_TOKEN: "wsi_unused_token",
    };
    const run = (args: string[]) => exec(process.execPath, ["--import", "tsx", join(repositoryRoot, "src/cli/index.ts"), ...args], {
      cwd: repositoryRoot, env: environment, encoding: "utf8", timeout: 30_000,
    }).then(() => null, (error: { code?: number; stdout?: string; stderr?: string }) => error);
    const explicit = ["--data-dir", join(root, "explicit-data"), "--state-dir", join(root, "explicit-state")];
    const runId = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21";
    const testRunRefusal = JSON.stringify({ error: publicError(new OperationError("invalid_request", "invalid_test_run_input")) });
    const systemRefusal = JSON.stringify({ error: publicError(new OperationError("invalid_request", "invalid_system_input")) });
    const cases: Array<[string[], string]> = [
      [["project"], PROJECT_REMOVED], [["project", "list", "--json", ...explicit], REMOVED_PROJECT_ACTIONS.list!],
      [["project", "add", join(root, "repository"), "--port", "3000", ...explicit], REMOVED_PROJECT_ACTIONS.add!],
      [["project", "remove", "project-1", ...explicit], REMOVED_PROJECT_ACTIONS.remove!],
      // D3-8a: the Godot Web and diagnostics commands, and a system operation without its piped input.
      [["project", "godot-web", "project-1", "--disable", ...explicit], REMOVED_PROJECT_ACTIONS["godot-web"]!],
      [["project", "rebuild-web", "project-1", ...explicit], REMOVED_PROJECT_ACTIONS["rebuild-web"]!],
      [["mcp", "diagnostics", ...explicit], MCP_DIAGNOSTICS_REMOVED],
      [["system", "diagnostics.mcp", ...explicit], systemRefusal],
      [["identity", "create-knowledge-project", "--name", "Fixture", ...explicit], IDENTITY_REMOVED],
      [["remote-verification", "provision", "--file", join(root, "missing.json"), ...explicit], REMOVED_REMOTE_VERIFICATION_ACTIONS.provision!],
      [["remote-verification", "revoke-token", "--credential-id", "credential", ...explicit], REMOVED_REMOTE_VERIFICATION_ACTIONS["revoke-token"]!],
      [["remote-verification", ...explicit, "provision", "--file", join(root, "missing.json")], REMOVED_REMOTE_VERIFICATION_ACTIONS.provision!],
      [["identity", "bootstrap-owner"], IDENTITY_REMOVED],
      // The legacy Knowledge lifecycle names and any other unknown name never reach a path, lock or /api/knowledge.
      [["knowledge", "archive_project", "--json", '{"projectId":"p"}', ...explicit], legacyKnowledgeRefusal("archive_project")!],
      [["knowledge", "restore_project", "--input-file", join(root, "missing.json"), ...explicit], legacyKnowledgeRefusal("restore_project")!],
      [["knowledge", "link_runtime", ...explicit], legacyKnowledgeRefusal("link_runtime")!],
      [["knowledge", "unknown_operation", "--json", "{}", ...explicit], KNOWLEDGE_USAGE],
      [["knowledge", ...explicit], KNOWLEDGE_USAGE],
      // The removed test-run verbs (D3-7) have no alias and are refused without reading standard input.
      ...[["inspect", runId], ["stop", runId, "--reason", "stuck run"]].map((args): [string[], string] => [["test-run", ...args, ...explicit], testRunRefusal]),
    ];
    // At most three processes at a time: eight rounds stay well inside the test's 60 s.
    const results = await mapWithLimit(cases, 3, ([args]) => run(args));
    for (const [index, result] of results.entries()) {
      expect(result, cases[index]![0].join(" ")).toMatchObject({ code: 1, stdout: "" });
      expect(result?.stderr, cases[index]![0].join(" ")).toBe(`${cases[index]![1]}\n`);
    }
    // No data, state, lock, store or socket directory was created or read into existence.
    expect(readdirSync(root)).toEqual(["home"]);
    expect(readdirSync(home)).toEqual([]);
  }, 60_000);

  it("runs test-run wait without a controller lock and exits with its code, and prints the usage for a bad form", async () => {
    const root = mkdtempSync(join(tmpdir(), "wtc-cli-wait-"));
    directories.push(root);
    const state = join(root, "state"), runId = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21", at = "2026-12-20T10:00:00.000Z";
    mkdirSync(state, { mode: 0o700 });
    const inspection = { runId, registrationId: "reg", found: true,
      run: { runId, worktreePath: "/tree", worktreeHead: null, presetId: "node:test", presetName: "test", phase: "failed", queuedAt: at, startedAt: at,
        finishedAt: at, exitCode: 1, signal: null, telemetry: null, source: { attribution: "observed_match", processOutcome: "failed", reasonCodes: [] } },
      ownership: { processGroup: "not_owned", stopping: false, preparing: false, preparationActive: false, preparationCleanupUnconfirmed: false,
        finalizing: false, queueClosed: false, admissionBlockReason: null },
      durableRecord: { write: "committed", phase: "failed", cleanup: "confirmed", finalizedAt: at },
      resolution: { state: "confirmed", reason: "finalized", nextStep: "None.", stopEffect: "none" } };
    const server = createServer((request, response) => {
      request.resume().on("end", () => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(inspection)); });
    });
    await new Promise<void>(done => { server.listen(join(state, "admin.sock"), done); });
    const run = (...args: string[]) => exec(process.execPath, ["--import", "tsx", join(repositoryRoot, "src/cli/index.ts"), "test-run", "wait", ...args,
      "--data-dir", join(root, "data"), "--state-dir", state], {
      cwd: repositoryRoot, env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: root }, encoding: "utf8", timeout: 30_000,
    }).then(() => null, (error: { code?: number; stdout?: string; stderr?: string }) => error);
    try {
      const failed = await run(runId);
      expect(failed).toMatchObject({ code: 4, stderr: "" });
      expect(failed?.stdout?.trimEnd().split("\n").map(line => JSON.parse(line))).toEqual([expect.objectContaining({ runId, phase: "failed", resolution: "confirmed" })]);
      expect(await run("run-1")).toMatchObject({ code: 1, stdout: "", stderr: `${TEST_RUN_WAIT_USAGE}\n` });
      expect(readdirSync(root)).toEqual(["state"]); expect(readdirSync(state)).toEqual(["admin.sock"]);
    } finally { await new Promise(done => { server.close(done); }); }
  }, 60_000);
});
