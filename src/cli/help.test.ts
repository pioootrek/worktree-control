// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import packageJson from "../../package.json";
import { translate } from "../i18n/messages";
import type { AppPaths } from "../server/paths";
import { projectRoles } from "../shared/contracts/operations";
import { parseProviderArguments } from "./auth-provider-input";
import { CLI_HELP, cliInformation } from "./help";
import { runIdentityCommand } from "./identity-management";
import { assertProjectAction } from "./project-management";
import { parseAccountCommand, parseRoleCommand } from "./session-describe";
import { COORDINATION_USAGE, isCoordinationCommand, parseCoordinationCommand } from "./coordination-command";
import { OPERATOR_SESSION_FILE_NAME, OPERATOR_SESSION_GUARD_NAME } from "./coordination-file";
import { runRemoteVerificationCommand } from "./remote-verification";

const exec = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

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
      "start", "service", "auth", "session describe", "session open|renew|close", "projects", "account", "role", "admin-role", "backup", "project", "doctor", "test-run", "knowledge", "identity", "vault", "remote-verification",
      "sandbox", "upgrade", "config mcp", "config path", "mcp diagnostics", "help, --help, -h", "--version, -v",
    ]);
  });

  it("describes the retired owner workflows and unavailable runtime sponsorship (D3-1a)", () => {
    // No line may still offer an owner session, owner approval or owner provisioning as a working path.
    for (const stale of ["signed owner approval", "Local owner provisioning", "via the owner socket", "requires a private owner session", "Owners, agents"]) {
      expect(CLI_HELP).not.toContain(stale);
    }
    expect(CLI_HELP).toMatch(/^ {2}identity {11}Legacy installation administration in token and open modes only \(refused in better-auth\)/m);
    expect(CLI_HELP).toContain("every owner operation (imports, updates, approvals, listing, audit, signed reads) is refused: no owner session exists");
    expect(CLI_HELP).toContain("worker recovery inspect/reconcile is unavailable without an owner session");
    // Open mode resolves every offline caller to anonymous installation authority; only token mode needs the installation token.
    expect(CLI_HELP).not.toContain("with the installation token (token or open mode)");
    expect(CLI_HELP).toContain("Offline provisioning as installation authority: anonymous in open mode, the installation token in token mode,");
    expect(CLI_HELP).toContain("refused in better-auth: provision --file FILE");
    // A vault grant authorizes reads and writes only; an agent submits and lists its own requests without one.
    expect(CLI_HELP).not.toContain("agent requests with an exact agent token and an existing vault grant");
    expect(CLI_HELP).toContain("submitting a request and listing your own");
    expect(CLI_HELP).toContain("requests need no grant; reading or writing a profile needs an existing vault grant for that request");
    expect(CLI_HELP).toContain("Runtime sponsorship is unavailable");
    expect(CLI_HELP).toContain("Owner sessions are retired: nothing issues, renews or accepts one.");
    expect(CLI_HELP).toContain("See docs/authentication.md, \"Retire owner sessions\".");
    // Help describes current behaviour only; it names no planned follow-up stage.
    expect(CLI_HELP).not.toMatch(/D3-|later release|planned/i);
  });

  it("lists as removed only identity commands the CLI really refuses, before any path or lock", async () => {
    // Unused paths: an unknown action is refused before the service file, lock or database is read.
    const paths = {} as AppPaths;
    for (const retired of ["bootstrap-owner", "recover-owner", "renew-owner", "create-agent", "list-agents", "revoke-agent", "list-agent-tokens"]) {
      expect(CLI_HELP).toContain(retired);
      const refusal = await runIdentityCommand([retired], paths).then(() => null, (error: unknown) => error as Error);
      expect(refusal?.message).toMatch(/^Available identity commands: /);
      expect(refusal?.message.split(": ")[1]!.split(", ")).not.toContain(retired);
    }
  });

  it("names the retired grant, role and access commands only as removed, each one refused before any path or lock", async () => {
    const paths = {} as AppPaths;
    const removedIdentity = ["grant-knowledge", "list-knowledge-grants", "revoke-knowledge-grant", "set-knowledge-role", "list-knowledge-roles",
      "revoke-knowledge-role", "set-runtime-delegation", "revoke-runtime-delegation", "list-runtime-access"];
    const removed = CLI_HELP.slice(CLI_HELP.indexOf("Legacy grants and roles are retired:"));
    let available: string[] = [];
    for (const retired of removedIdentity) {
      expect(removed).toContain(retired);
      const refusal = await runIdentityCommand([retired], paths).then(() => null, (error: unknown) => error as Error);
      expect(refusal?.message).toMatch(/^Available identity commands: /);
      available = refusal!.message.split(": ")[1]!.split(", ");
      expect(available).not.toContain(retired);
    }
    // The identity line names exactly the commands the CLI still parses.
    const identity = CLI_HELP.split("\n").findIndex((text) => text.startsWith("  identity "));
    const described = CLI_HELP.split("\n").slice(identity, identity + 2).join(" ");
    for (const action of available) expect(described).toContain(action.replace(/^(issue|rotate)-runtime-credential$/, "runtime-credential"));
    for (const retired of removedIdentity) expect(described).not.toContain(retired);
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

  it("describes the account token verbs the CLI parses and names the legacy token commands only as removed, each refused before any path or lock (D3-1c)", async () => {
    const lines = CLI_HELP.split("\n");
    const start = lines.findIndex((text) => text.startsWith("  account "));
    const account = lines.slice(start, lines.findIndex((text) => text.startsWith("  role "))).join(" ");
    for (const text of ["token-issue ACCOUNT_ID [--label TEXT] [--expires-at ISO] [--idempotency-key KEY]", "token-revoke ACCOUNT_ID TOKEN_ID [--idempotency-key KEY]",
      "prints the new agent token once", "on standard output", "a keyed replay prints only its receipt"]) {
      expect(account).toContain(text);
    }
    expect(parseAccountCommand(["token-issue", "a", "--label", "l", "--expires-at", "2030-01-01T00:00:00.000Z", "--idempotency-key", "k"]).operation).toBe("account.token_issue");
    expect(parseAccountCommand(["token-revoke", "a", "t", "--idempotency-key", "k"]).operation).toBe("account.token_revoke");
    // The identity line offers only the Knowledge project command; the token commands appear only in the removed list.
    const identity = lines.findIndex((text) => text.startsWith("  identity "));
    const described = lines.slice(identity, identity + 2).join(" ");
    const removed = CLI_HELP.slice(CLI_HELP.indexOf("Legacy token commands are removed:"));
    expect(described).toContain("create-knowledge-project");
    const paths = {} as AppPaths;
    for (const retired of ["issue-agent-token", "revoke-token", "issue-runtime-credential", "rotate-runtime-credential"]) {
      expect(described).not.toContain(retired);
      expect(removed).toContain(retired);
      const refusal = await runIdentityCommand([retired], paths).then(() => null, (error: unknown) => error as Error);
      expect(refusal?.message, retired).toMatch(/^Available identity commands: /);
      expect(refusal?.message.split(": ")[1]!.split(", "), retired).not.toContain(retired);
    }
    expect(removed).toContain("use account token-issue and token-revoke (better-auth mode)");
    expect(described).not.toMatch(/runtime-credential|no sponsor/);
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

  it("offers the project actions the CLI parses and names the legacy project list only as removed (D3-1e)", () => {
    const lines = CLI_HELP.split("\n");
    const project = lines.find((text) => text.startsWith("  project "))!;
    for (const action of ["add <path>", "remove <id>", "godot-web <id>", "rebuild-web <id>"]) {
      expect(project).toContain(action);
      expect(() => assertProjectAction([action.split(" ")[0]!], "en"), action).not.toThrow();
    }
    expect(project).not.toMatch(/\blist\b/);
    expect(lines.find((text) => text.startsWith("  projects "))).toContain("list [--limit N --cursor C]");
    expect(CLI_HELP).toContain("The legacy project list command is removed; use projects list.");
    // No alias: list, its old flags and any other unknown action get the project usage, in both locales.
    for (const args of [["list"], ["list", "--json"], ["projects"], [], ["--json"]]) {
      for (const locale of ["en", "pl"] as const) {
        expect(() => assertProjectAction(args, locale), args.join(" ")).toThrow(translate(locale, "cli.project.commands"));
      }
    }
    // The usage the refusal prints no longer offers the removed action.
    expect(translate("en", "cli.project.commands").split(": ")[1]!.split(", ")).not.toContain("list");
    expect(translate("pl", "cli.project.commands").split(": ")[1]!.split(", ")).not.toContain("list");
  });

  it("names exactly the remote-verification actions the CLI parses", async () => {
    const refusal = await runRemoteVerificationCommand(["unknown"], {} as AppPaths, () => undefined).then(() => null, (error: unknown) => error as Error);
    const actions = [...(refusal?.message ?? "").matchAll(/(?:^Usage: remote-verification |\| )([a-z-]+)/g)].map((match) => match[1]);
    expect(actions).toEqual(["provision", "revoke-token", "inspect", "reconcile"]);
    const line = CLI_HELP.split("\n").findIndex((text) => text.startsWith("  remote-verification"));
    const described = CLI_HELP.split("\n").slice(line, line + 3).join(" ");
    for (const action of ["provision --file FILE", "revoke-token --credential-id ID", "inspect/reconcile"]) expect(described).toContain(action);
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

  it("refuses the removed project list before any path, lock, store or controller request (D3-1e)", async () => {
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
    const results = await Promise.all([
      ["project", "list"], ["project", "list", "--json"],
      ["project", "list", "--json", "--data-dir", join(root, "explicit-data"), "--state-dir", join(root, "explicit-state")],
    ].map(run));
    for (const result of results) {
      expect(result).toMatchObject({ code: 1, stdout: "" });
      expect(result?.stderr).toBe(`${translate("en", "cli.project.commands")}\n`);
    }
    // No data, state, lock, store or socket directory was created or read into existence.
    expect(readdirSync(root)).toEqual(["home"]);
    expect(readdirSync(home)).toEqual([]);
  }, 60_000);
});
