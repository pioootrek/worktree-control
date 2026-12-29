import { verbFirst } from "./verb-first";

/** One line per real top-level command; detailed options live in each command's usage and the docs. */
export const CLI_HELP = [
  "Usage: worktree-control <command> [options]   (alias: wtc)",
  "",
  "Commands:",
  "  start              Run the controller in this terminal (default command; --host, --port, --mcp-port, --data-dir, --state-dir)",
  "  service            Manage the user service: install, status, start, stop, restart, url, open, uninstall",
  "  auth               Authentication: status, token generate, token rotate, mode set <open|token|better-auth> (applies after service restart)",
  "    fence            Protected offline security fence: inspect; establish --expect HASH --backup-dir DIR; resume --expect HASH --mode open|token|better-auth",
  "    provider         Protected maintenance: status [--principal-id ID], configure (accounts, enrollment and recovery: see account; roles: see role)",
  "                     configure requires --input-stdin or --input-file ABSOLUTE_PATH (strict private JSON; no secret arguments)",
  "  session describe   Describe local operator authority as JSON (lock selects private socket or offline; --data-dir, --state-dir)",
  "  session open|renew|close  Operator coordination session as JSON, online only through the running controller's private socket,",
  "                     never offline (--data-dir, --state-dir): open saves operator-session.json in the state directory and is refused",
  "                     while that file exists; renew extends the session; close ends it and removes the file only after a confirmed",
  "                     close. Each prints {sessionId, expiresAt} or {sessionId, closedAt}, never the secret. While the file exists the",
  "                     online projects commands present it. Offline commands and session describe ignore it.",
  "                     Recovery: when renew, close or projects refuse the saved session as expired, closed or foreign, or close reports",
  "                     operator_session_retained, check that no session command runs, delete operator-session.json and run session open;",
  "                     an empty .operator-session.lock directory left by a stopped command is removed the same way; a lost open answer",
  "                     needs only a new open (the unused session expires)",
  "  claim              Online only. Run session open before acquire, renew or release. A claim never starts a server.",
  "                     acquire REGISTRATION_ID --worktree PATH [--reason TEXT] [--ttl-seconds N] [--expected-mapping-version N]",
  "                     renew REGISTRATION_ID --claim-id ID [--ttl-seconds N] or release|force-release REGISTRATION_ID --claim-id ID",
  "  runtime            Online only. start|switch REGISTRATION_ID --worktree PATH or stop|restart|force-stop REGISTRATION_ID",
  "                     Writes accept --expected-mapping-version N. Read samples with metrics [--limit N] [--cursor C].",
  "                     Ordinary runtime commands present a saved session if available and never acquire a claim.",
  "                     Both families accept --state-dir PATH and --data-dir PATH. Writes accept --idempotency-key KEY.",
  "                     Force actions are human-only and ignore the session file. Stopping a server preserves its claim.",
  "  configuration      OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH] [--idempotency-key KEY for writes]",
  "                     Online only. Supply one JSON object with registrationId through a pipe. Presents the saved session.",
  "                     config.read, config.tls_set, config.environment_structure_set, config.environment_values_read,",
  "                     config.environment_values_set, profile.list, profile.structure_save, profile.values_read,",
  "                     profile.values_set, profile.delete, profile.select, preset.timeout_set, test_preset.list,",
  "                     test_preset.assign_profile, test_profile.list, test_profile.structure_save, test_profile.values_read,",
  "                     test_profile.values_set, test_profile.delete. Literal reads print secret values on standard output.",
  "  projects           Operator projects as JSON, lock-first like session describe: reads list [--limit N --cursor C],",
  "                     status ID [--compact] [--after-registration-id ID], worktrees ID; wait PROJECT_ID --cursor CURSOR",
  "                     [--timeout-ms N] (online only, through the running controller's private socket: one change or a timeout,",
  "                     N 1 to 20000, default 10000; start with any cursor, such as unobserved, then pass the returned one);",
  "                     writes create --name NAME [--repository PATH],",
  "                     attach PROJECT_ID --name NAME --repository PATH, archive|restore PROJECT_ID --expected-revision N,",
  "                     move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N,",
  "                     detach REGISTRATION_ID --expected-mapping-version N; with a repository also [--port N] [--preset PRESET]",
  "                     [--godot-web-config FILE] (for godot-web); every write takes [--idempotency-key KEY]; a lost answer never",
  "                     runs offline, and offline a key is refused before any write",
  "  account            Operator account administration as JSON, lock-first (better-auth mode only): list [--limit N --cursor ID], get ID,",
  "                     create human|agent [--idempotency-key KEY], disable ID [--idempotency-key KEY],",
  "                     token-issue ACCOUNT_ID [--label TEXT] [--expires-at ISO] [--idempotency-key KEY] (prints the new agent token once,",
  "                     on standard output; a keyed replay prints only its receipt), token-revoke ACCOUNT_ID TOKEN_ID [--idempotency-key KEY],",
  "                     enroll|recover ACCOUNT_ID (--input-stdin | --input-file ABSOLUTE_PATH) [--idempotency-key KEY]: one strict private",
  "                     JSON object, never arguments or a terminal: enroll {email, name, password}, recover {newPassword, factors?:",
  "                     preserve|reset} (default preserve), password 12 to 256 UTF-16 code units (never trimmed), no accountId;",
  "                     prints {accountId, revision}; offline, a key is refused before any write",
  "  role               Operator project roles as JSON, lock-first (better-auth mode only): list PROJECT_ID [--limit N --cursor ACCOUNT_ID],",
  "                     grant|revoke PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV [--idempotency-key KEY]; ROLE is reader, operator,",
  "                     maintainer, secrets or executor; REV is the revision of role list, which any change on the project moves",
  "  admin-role         Operator installation admin role as JSON, lock-first (better-auth mode only):",
  "                     grant|revoke ACCOUNT_ID --expected-revision REV [--idempotency-key KEY]; REV is account get's adminRevision;",
  "                     offline, a key is refused before any write",
  "  backup             Copies of the whole installation as JSON; every command takes [--data-dir PATH] [--state-dir PATH]:",
  "                     overview, preview BACKUP_ID, status OPERATION_ID or status --idempotency-key KEY --request create|restore,",
  "                     monitor, remote status, remote reupload BACKUP_ID, remote retry BACKUP_ID --generation N: running controller",
  "                     create [DIRECTORY] [--idempotency-key KEY]: without DIRECTORY, the running controller's --backup-dir",
  "                     restore BACKUP_ID --confirm replace-entire-installation [--idempotency-key KEY]: running controller, which then stops",
  "                     restore DIRECTORY --confirm replace-entire-installation [--idempotency-key KEY]: stopped controller;",
  "                     repeat it with the same key after an interruption",
  "                     remote rebind --from DESTINATION_ID --target-config FILE --generation N: stopped controller, restore completed",
  "  doctor             Check Node.js, Git and the application state",
  "  test-run           OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH] through the running controller",
  "                     test_run.enqueue, test_run.cancel (session required), test_run.read, test_run.wait, test_run.logs,",
  "                     test_run.history_list, test_run.summary, test_run.metrics, test_run.compare, test_run.lookup_intent,",
  "                     test_run.admin_inspect, test_run.admin_stop, test_queue.read, test_queue.set",
  "                     Use --idempotency-key KEY for enqueue, cancel or administrative stop to retry the same request.",
  "                     Without a key, repeating an uncertain enqueue can start another job. Lookup takes originalKey in JSON.",
  "    wait             RUN_ID... [--timeout-seconds N] [--data-dir PATH] [--state-dir PATH]: block until 1 to 16 runs are finalized",
  "                     (N 1 to 14400, default 3600), read-only, one JSON line per run. Exit codes: 0 every run passed,",
  "                     2 still pending at the timeout, 3 a run could not be resolved, 4 all finished and at least one did not pass.",
  "  system             OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH] through the running controller",
  "                     Supply one JSON object through a pipe ({} when an operation takes no input). Presents the saved session.",
  "                     storage.read, storage.refresh, storage.cache_delete, capacity.read, capacity.detail_read, capacity.set,",
  "                     runtime_logs.read, diagnostics.mcp, directory.browse, godot_web.configure, godot_web.status, godot_web.rebuild",
  "                     Use --idempotency-key KEY for storage.refresh, storage.cache_delete, godot_web.configure or godot_web.rebuild.",
  "  knowledge          Project knowledge operations and Hub imports",
  "    threads create   Operator thread write as JSON, lock-first: --project ID --title TEXT (--body TEXT | --body-file PATH|-) [--idempotency-key KEY]",
  "                     Without a key, repeating it after an uncertain answer can create a second thread; offline, a key is refused before any write",
  "  vault              OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH] through the running controller",
  "                     The encrypted Vault of development credentials. Supply one JSON object through a pipe ({} for vault.recover_key).",
  "                     vault.list, vault.read, vault.import, vault.update, vault.audit, vault.recover_key",
  "                     Use --idempotency-key KEY for the writes. vault.read prints secret values on standard output.",
  "  user-backup        OPERATION --input-stdin [--data-dir PATH] [--state-dir PATH] through the running controller",
  "                     Scheduled discussion exports and the recovery of their files. Supply one JSON object through a pipe ({} when empty).",
  "                     user_backup.overview, user_backup.save, user_backup.status, user_backup.artifact,",
  "                     user_export.recovery_list, user_export.recovery_preview, user_export.recovery_cleanup",
  "                     Use --idempotency-key KEY for the writes. user_backup.artifact prints discussion content on standard output.",
  "  transfer           One Knowledge project as a directory on this host, lock-first: export PROJECT_ID DIRECTORY,",
  "                     create DIRECTORY (a project this installation does not have), import PROJECT_ID DIRECTORY (adds what the project",
  "                     lacks and never overwrites); [--idempotency-key KEY], refused offline; every author must already exist",
  "  remote-verification  Verification of a pushed commit on another machine, through the running controller:",
  "                     submit PROJECT_ID --worker ID --commit SHA --preset ID, status REQUEST_ID, logs REQUEST_ID, cancel REQUEST_ID,",
  "                     list PROJECT_ID [--mine] [--worker ID] [--succeeded] [--cursor ID]: the project's requests, newest first;",
  "                     --succeeded searches only the next 200 matching requests, so an empty answer says nothing about older ones;",
  "                     SHA is a full commit ID; a worker and its presets are listed by projects status PROJECT_ID.",
  "                     submit and cancel take [--idempotency-key KEY]; without one, repeating an uncertain submit can start a second run",
  "                     After an uncertain submit, run list PROJECT_ID --mine and compare the time, SHA, preset and worker, then status;",
  "                     it may still be running, so an empty list proves nothing: list again. A new key starts a new request.",
  "                     In open and token mode --mine covers every caller of the installation. A requested cancellation is not yet an end: see status",
  "                     recovery of a stopped worker as JSON, with the controller lock as authority and no credential, on Linux:",
  "                     inspect [--attempt-id ID], reconcile --attempt-id ID --operation-id ID (after a reboot of the same host);",
  "                     start opts in with --remote-verification-config FILE; the Workers view of the dashboard prints both files and every step",
  "  worker             register PROJECT_ID --worker ID --name NAME --preset ID [--preset ID ...] through the running controller: which",
  "                     worker may verify the project and with which presets; one project per call, --no-presets withdraws it.",
  "                     --account ACCOUNT_ID names the agent account the worker signs in with: required in better-auth mode, refused in",
  "                     open and token mode; --replace-executor confirms another account or mode for a known worker, whose unfinished",
  "                     work then ends as uncertain; [--idempotency-key KEY]",
  "                     The five remote-verification commands above and worker register print JSON, or a short summary with --text",
  "  sandbox            Throwaway loopback controller for test suites; prints one JSON line, removes everything on stop",
  "  upgrade            Offline database upgrade (stop the controller first): inspect [--decisions FILE]; apply --expect PLAN_HASH --backup-dir DIR",
  "                     decisions FILE (JSON, only the keys the upgrade needs): links [{registrationId, projectId}],",
  "                     bindings [{remoteIdentityId, registrationId}], isolate {registrations [ID], remoteIdentities [ID]},",
  "                     convertLegacyTo \"token\": confirms the conversion, required when the stored mode is legacy and refused otherwise",
  "                     apply takes no --decisions: use the PLAN_HASH from the inspect that read the file",
  "                     After converting legacy, run auth token generate offline and save the new token before the first start",
  "  project-ids        inspect [--offset N --expect PREFLIGHT] [--data-dir PATH] [--state-dir PATH]: offline and read-only (stop the",
  "                     controller first). Lists as JSON the Knowledge project IDs that stop the upgrade, active and archived, 100 a page.",
  "                     The first page takes neither flag; for the next, pass its nextOffset and preflight. A changed database refuses the",
  "                     continuation: start again without the flags. An entry with idCut or a null id does not show the whole stored ID,",
  "                     so do not copy it",
  "                     The other forms run offline too and take the same two directory options. Only apply changes an ID:",
  "                     inspect --mapping FILE: checks the new IDs, stores a private plan and prints its PLAN_HASH and review. FILE is JSON:",
  "                     {\"format\":1,\"projects\":[{\"from\":STORED_ID,\"to\":NEW_ID}]}, with every invalid ID exactly as stored, archived ones included",
  "                     apply --expect PLAN_HASH --backup-dir DIR: writes a backup, then changes all of these IDs in one transaction, with no undo;",
  "                     then run upgrade inspect. After a lost answer run the same apply again: a stored repair is confirmed, not repeated.",
  "                     After a refusal follow its nextStep",
  "                     imports [--offset N --expect PREFLIGHT]: lists the recorded results of completed Hub imports into these projects with",
  "                     their original authors, before and after the repair, paged as above. It runs no import and changes nothing",
  "  config mcp         Print the MCP client configuration",
  "  config path        Print the database path",
  "  help, --help, -h   Show this help",
  "  --version, -v      Print the version",
  "",
  "Scoped runtime actions: projects:read, claims:manage, runtime:control, profiles:select, config:write (preset timeouts only).",
  "Runtime sponsorship is unavailable: no command delegates runtime actions or issues or rotates a scoped runtime credential,",
  "and the account upgrade revokes the old delegations and the credentials that depended on them.",
  "",
  "Owner sessions are retired: nothing issues, renews or accepts one. Removed: identity bootstrap-owner, recover-owner, renew-owner,",
  "create-agent, list-agents, revoke-agent, list-agent-tokens and auth provider owner create / human create|list|disable;",
  "use the account commands (better-auth mode).",
  "Provider enrollment and recovery commands are removed: auth provider enroll and recover --principal-id;",
  "use account enroll and account recover (better-auth mode).",
  "Legacy grants and roles are retired: identity grant-knowledge, list-knowledge-grants, revoke-knowledge-grant, set-knowledge-role,",
  "list-knowledge-roles, revoke-knowledge-role, set-runtime-delegation, revoke-runtime-delegation, list-runtime-access and",
  "auth provider knowledge-access / runtime-access are removed; use role and admin-role (better-auth mode).",
  "Legacy token commands are removed: identity issue-agent-token, revoke-token, issue-runtime-credential and",
  "rotate-runtime-credential; use account token-issue and token-revoke (better-auth mode).",
  "See docs/authentication.md, \"Retire owner sessions\".",
  "The legacy project list command is removed; use projects list.",
  "The legacy project add and remove commands are removed; use projects create, attach and detach.",
  "The identity command is removed with its last action, create-knowledge-project; use projects create.",
  "The legacy knowledge archive_project, restore_project and link_runtime commands are removed; use projects archive and",
  "projects restore, and projects attach for a new registration or projects move for an existing one.",
  "The project command is removed with its last actions, godot-web and rebuild-web; use system godot_web.configure and",
  "system godot_web.rebuild. The mcp diagnostics command is removed; use system diagnostics.mcp.",
  "",
  "Guides: README.md and docs/ in the installed package; the others, such as remote workers, are at",
  "https://github.com/pioootrek/worktree-control/tree/main/docs",
].join("\n");

/**
 * The refusal of the removed `identity` command, whatever its action: owner, agent, token,
 * grant and role actions went earlier, `create-knowledge-project` with D3-3b.
 */
export const IDENTITY_REMOVED = "The identity command was removed. Use projects create --name NAME for a project, and the account, role and admin-role commands for accounts and roles.";

/** The refusal of the removed `project` command for an action without its own replacement text. */
export const PROJECT_REMOVED = "The project command was removed. Use the projects commands for projects and registrations, and the system command for Godot Web.";

/** The removed `project` actions and their replacements. */
export const REMOVED_PROJECT_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  list: "project list was removed. Use: projects list",
  add: "project add was removed. Use: projects create --name NAME --repository PATH, or projects attach PROJECT_ID --name NAME --repository PATH",
  remove: "project remove was removed. Use: projects detach REGISTRATION_ID --expected-mapping-version N",
  "godot-web": "project godot-web was removed. Use: system godot_web.configure --input-stdin",
  "rebuild-web": "project rebuild-web was removed. Use: system godot_web.rebuild --input-stdin",
});

export const USER_CLEANUP_REMOVED = "backup user-cleanup was removed. Use: user-backup user_export.recovery_list|user_export.recovery_preview|user_export.recovery_cleanup --input-stdin";

export const MCP_DIAGNOSTICS_REMOVED = "mcp diagnostics was removed. Use: system diagnostics.mcp --input-stdin";

/** Worker tokens and the grants of `provision` ended with D3-12: a worker presents what the authentication mode accepts. */
export const REMOVED_REMOTE_VERIFICATION_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  provision: "remote-verification provision was removed. Use: worker register PROJECT_ID --worker ID --name NAME --preset ID",
  "revoke-token": "remote-verification revoke-token was removed: workers have no tokens of their own. Use: account token-revoke ACCOUNT_ID TOKEN_ID (better-auth mode), or auth token rotate (token mode)",
});

/** The logical project transfer left `backup` with D3-10b; `now` and `list` became `create` and `overview` with D3-11. */
export const REMOVED_BACKUP_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  now: "backup now was removed. Use: backup create",
  list: "backup list was removed. Use: backup overview",
  "export-project": "backup export-project was removed. Use: transfer export PROJECT_ID DIRECTORY",
  "import-project": "backup import-project was removed. Use: transfer create DIRECTORY, or transfer import PROJECT_ID DIRECTORY",
});

/**
 * The refusal of a removed command, or null. The entry calls it before any path,
 * handoff check, lock, store, socket or network request: nothing is dispatched or aliased.
 */
export function removedCommandRefusal(args: readonly string[]): string | null {
  const [command, action = ""] = args;
  if (command === "identity") return IDENTITY_REMOVED;
  if (command === "project") return Object.prototype.hasOwnProperty.call(REMOVED_PROJECT_ACTIONS, action) ? REMOVED_PROJECT_ACTIONS[action]! : PROJECT_REMOVED;
  if (command === "backup" && action === "user-cleanup") return USER_CLEANUP_REMOVED;
  if (command === "backup" && Object.hasOwn(REMOVED_BACKUP_ACTIONS, action)) return REMOVED_BACKUP_ACTIONS[action]!;
  if (command === "remote-verification") {
    const [verb = ""] = verbFirst(args.slice(1));
    return Object.hasOwn(REMOVED_REMOTE_VERIFICATION_ACTIONS, verb) ? REMOVED_REMOTE_VERIFICATION_ACTIONS[verb]! : null;
  }
  if (command === "mcp" && action === "diagnostics") return MCP_DIAGNOSTICS_REMOVED;
  return null;
}

const HELP = new Set(["help", "--help", "-h"]);
const VERSION = new Set(["--version", "-v"]);

/**
 * Help and version requests answered before any option parsing, path resolution or lock, so they
 * never start a controller or touch the data and state directories.
 */
export function cliInformation(args: readonly string[], version: string): string | null {
  const [first] = args;
  if (first === undefined) return null;
  if (HELP.has(first)) return CLI_HELP;
  if (VERSION.has(first)) return version;
  return null;
}
