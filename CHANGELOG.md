# Changelog

All notable changes to `worktree-control` are recorded here. The project is
pre-1.0: the CLI, configuration and data model may change between minor versions.

## Unreleased

### Upgrade notes for the integration build

These notes apply to the unreleased `integration/auth-unification` build, which
runs schema 64. Use it only with disposable synthetic data. The
[authorization upgrade guide](docs/authorization-upgrade.md) has the procedure.

- **One-way.** There is no in-place downgrade.
- **Downtime.** Stop the controller and the service, and keep them stopped until
  the upgrade completes.
- **Explicit command.** An ordinary start refuses an older database. Run
  `upgrade inspect`, review the plan, then `upgrade apply`. A `0.1.0` or `0.1.1`
  database is pre-fence and needs `auth fence establish` first.
- **Reset.** Old grants, agent tokens, worker tokens, owner sessions and claims
  end, and pending work stops.
- **Clients.** Move MCP clients to `/mcp/operations`. The package includes
  migration tables for [MCP tools](docs/authorization-mcp-migration.md),
  [HTTP routes](docs/authorization-http-migration.md) and
  [CLI commands](docs/authorization-cli-migration.md). They identify changes
  in authority and arguments and flag operations with no replacement. Use
  the bundled agent skill with the matching controller.
- **Kept.** Projects, Knowledge and history, accounts, and in `open`, `token`
  and `better-auth` mode the mode and installation token.
- **Legacy exception.** `legacy` mode converts to `token` only when the
  decisions file confirms it. No token is kept, so generate one before the
  first start.
- **Return costs.** Going back takes a separate installation restored from an
  earlier backup. Later writes are missing there. A `0.1.1` restore can revive
  old credentials, including ones revoked after the backup. Keep it isolated,
  rotate the installation token and revoke restored agent and owner credentials
  before reconnecting. For `0.2.0`, the protected resume on the separate restored
  installation revokes its credentials and grants. See
  [Return to a previous release](docs/authorization-upgrade.md#return-to-a-previous-release).

### Added

- **Offline project ID repair on the authorization integration branch.**
  Knowledge project IDs outside the contract grammar stop the explicit upgrade.
  `project-ids inspect --mapping`, `project-ids apply` and `project-ids imports`
  give each such project an ID you choose, after a
  `pre-project-id-repair-v<n>-<UUID>` backup, and list the recorded results of
  its completed Hub imports. The repair is one-way, leaves export schedules on
  the old ID, and the following upgrade stops new imports from the same sources.
  See [repair the project IDs](docs/authentication.md#repair-the-project-ids).
- **`worktree-control test-run wait <run-id>...`** blocks until up to 16 runs
  are finalized and exits 0 only when all of them passed. One background
  command replaces repeated 20-second status waits. On the authorization
  integration branch it repeats the shared `test_run.admin_inspect` read. See
  [test run administration](docs/test-run-administration.md).
- **Test presets of one worktree.** Preset discovery accepts an exact
  `worktreePath`. Without it, a project with many worktrees returns every preset
  of each, which can exceed the size a client accepts. On the authorization
  integration branch this is an input of `test_preset.list` on HTTP, MCP and the
  CLI. See [reservations and MCP](docs/reservations-and-mcp.md).
- **Node.js presets from the repository manifest, with allowlisted arguments.**
  `scripts/worktree-control-presets.json` accepts an optional `node` section
  that adds `package.json` scripts outside the default names (for example
  `qa:*`) to the test queue, and lets a preset declare the flags and values a
  caller may pass. `run_test` (MCP), `POST /api/projects/:id/tests` and the
  scoped and account verification requests take an optional `args` list. The
  arguments are separate argv elements, never a shell string. Presets without
  an allowlist refuse them. See [supported projects](README.md#supported-projects).
- **A short-run slot for the test queue.** When turned on in the test-queue
  dialog, one run with a timeout of 2 minutes or less can start while the
  parallel limit is full, so a quick lint no longer waits for long suites. Off
  by default; one run per worktree still applies. On the authorization
  integration branch, `test_queue.set` and `test_queue.read` carry the setting. See
  [short-run slot](docs/reservations-and-mcp.md#short-run-slot).

- **A remote worker checks its machine when it starts.** It names a wrong path,
  clone, workspace, Node or pnpm on its terminal and in its `controller.log`,
  with the command that corrects it, and does not start when no project could be
  tested. The result of a failed preparation carries a precise code, such as
  `dependency_lockfile_outdated`; `remote-verification status --text` and the
  workers view explain each one. See
  [connect a worker](docs/remote-verification-plan.md#connect-a-worker-integration-branch).

### Changed

- **The authorization integration branch freezes schema steps 50 to 64** as one
  transition from the released schema 49. A database that an earlier integration
  build migrated is not supported: a differing migration history is refused as
  `upgrade_history_unrecognized`, and a recognized schema 50 to 63 as
  `upgrade_intermediate_schema`. Backup verification and restore refuse both.
  Project import refuses a bundle that declares schema 50 to 63 as
  `bundle_unsupported`. The build is still unreleased. See
  [databases from earlier integration builds](docs/authentication.md#databases-from-earlier-integration-builds).

- **Knowledge import origins on the authorization integration branch.**
  Schema step 64 stores, for a project and a Hub source, the former
  project ID from which record IDs were derived. That source takes no new Hub
  import into the project, so a changed project ID does not import it twice.
  Replay of a published batch keeps its author and identity checks, and other
  sources import as before. A project transfer carries origins in format 2,
  which needs a destination at schema 64 or later, and the same protection
  applies there. The step creates the store empty; rows come from such a
  transfer or from the upgrade after a project ID repair. See
  [import origins](docs/architecture.md#knowledge-import-origins-schema-step-64-integration-branch-only).

- **Breaking: the authorization integration branch has no `legacy`
  authentication mode.** The explicit upgrade converts such an installation
  only to `token`, and only with `{"convertLegacyTo":"token"}` in the decisions
  file. It issues no token and clears an unused one. Run
  `worktree-control auth token generate` before the first start. Until then
  `start` and `service install` refuse. Browser pairing and links with a token
  no longer sign in, the `mcp-token` file is neither read nor deleted, and
  `doctor` and `config mcp` need no token and print none. Other modes and their
  installation tokens are kept. `0.2.0` is unchanged. See
  [Convert a legacy installation](docs/authentication.md#convert-a-legacy-installation-integration-branch).
- **`upgrade apply` and `auth fence establish` rehearse first on the
  authorization integration branch.** They run their database transaction on a
  private copy of their new backup before fencing the live database, so a
  failure the data causes no longer requires a resume that revokes credentials.
  The new refusals are `upgrade_rehearsal_failed` and
  `security_fence_rehearsal_failed`. The command needs extra free space beside
  the database and stays offline longer. A passed rehearsal does not guarantee
  the live run. See
  [the rehearsal](docs/authentication.md#rehearsal-before-the-database-is-fenced).
- **pnpm's file for a remote worker no longer has to be executable**, because the
  worker runs it through Node. It has to be a readable regular file that not
  everybody can write to.
- **Breaking: MCP is served only at `/mcp/operations` on the authorization
  integration branch.** `/mcp` answers `410 Gone` to every method and
  credential, before authentication, with a JSON-RPC error that names the new
  address. Change the address in every client. It takes the installation token
  in `token` mode, the agent's own account token in `better-auth` and nothing
  in `open`. The seven `--mcp-*` session
  options have no effect: `start` warns about them, and `service install`
  refuses them typed and drops inherited ones. The `mcp-token` file is no
  longer created, read or printed. `diagnostics.mcp` has no session list and
  counts requests to the old address. The test sandbox creates no agent,
  refuses `--permissions` and prints `worktree-control-sandbox/2`. See
  [Move MCP clients from `/mcp`](docs/authentication.md#move-mcp-clients-from-mcp-integration-branch).
- **Breaking: an unknown path under `/api/` answers `404` on the authorization
  integration branch.** The body has the code `not_found` and a fixed sentence
  that names `/api/operations/{id}`. It is the same for every method, with or
  without a credential. A script that used such a path to test a token should
  call `POST /api/operations/session.describe`, which names the reason of a
  refusal. Fixed refusals still come first: `401` for a browser sign-in cookie,
  for a credential of another mode in account mode and for a path that begins
  with `/api/auth`. While browser sign-in is on, it also answers every path that
  contains `auth`, with `401` or its own `400`, `403`, `421` or `503`.
- **Breaking: remote verification uses the shared operations on the
  authorization integration branch.** Workers have no token or grants of their
  own. An administrator registers each one for a project and its presets, with
  `worktree-control worker register`, the `worker_register` MCP tool or the
  project's workers view. A worker signs in as an agent account holding
  `executor` in `better-auth`, and with the installation token in `token` mode.
  Submitting needs `tests:run`, and only the submitter can cancel. Worker
  protocol 2 (`worker.poll`, `worker.report`) replaces
  `/remote-verification/v1/`, so upgrade broker and worker together and register
  each worker again; schema step 63 of the explicit upgrade cancels pending
  remote work.
  `remote-verification submit|status|logs|cancel` and the
  `remote_verification_*` tools on `/mcp/operations` replace the remote tools on
  `/mcp`. `remote-verification provision` and `revoke-token` are removed. See
  [connect a worker](docs/remote-verification-plan.md#connect-a-worker-integration-branch).
- **Breaking: worker recovery needs no owner session on the authorization
  integration branch.** `remote-verification inspect` and `reconcile` work again
  on a stopped controller: whoever holds its lock is the authority, and no
  credential is read. `inspect` now answers `attempts` and `truncated`, without
  signatures or credential IDs, and a refusal is JSON with a fixed reason.
  Recoveries an owner signed earlier stay valid. See
  [offline recovery on Linux](docs/remote-verification-plan.md#offline-recovery-on-linux).
- **Breaking: installation backups are shared operations on the authorization
  integration branch.** Copies and restores need installation `backups:manage`,
  which the installation token, the local operator and `admin` accounts have.
  **`open` mode now has this access over the API and MCP.**
  `/api/operations/backup.*`, the MCP `backup_*` tools and `worktree-control backup` replace `GET` and `POST /api/backups` and the
  `backup`, `backup-remote` and `backup-monitor` socket commands, and remote
  transfer can be read and retried over the network. Update scripts:
  `backup now` is `backup create`, `backup list` is `backup overview`,
  `backup restore` needs `--confirm replace-entire-installation` (online and
  offline), and `backup status` takes an operation ID or
  `--idempotency-key KEY --request create|restore`. Keys have at most 128
  characters. A stopped `backup create` and `backup restore` print the status of
  the request. `--backup-ui-actions` now also limits MCP and the API, `create`
  covering the remote re-upload and retry. A copy and a restore are decided
  again, for whoever asked, before they start. `backup preview` is new on the
  command line. While a restore drains the controller, `backup monitor` reports
  unknown. See
  [installation backups](README.md#optional-installation-backups).
- **One project moves with `worktree-control transfer` on the authorization
  integration branch.** `transfer export`, `transfer create` and
  `transfer import` replace `backup export-project` and `backup import-project`.
  They also work while the controller runs. `transfer import` adds what an
  existing project lacks and never overwrites. An approval that came with an
  import no longer counts as the owner's decision. See
  [Move a project](docs/authentication.md#move-a-project-between-installations-integration-branch).
- **The DEV Vault follows roles on the authorization integration branch.** The
  `secrets` role on a project lets people and agents list, read, import and
  update entries, which now have names. Access requests, approvals, one-time
  grants and the signed owner proof are gone, and grants stored earlier have no
  effect. Existing Vaults open with the same key. The new `vault.recover_key`
  moves every Vault to a new key. `/api/dev-vault`, the `dev_vault` MCP tool and
  `vault --endpoint` are retired. See the
  [Vault guide](docs/dev-environment-vault.md).
- **The DEV vault view of the dashboard works again, for accounts too.** It
  finds, shows, copies, edits and compares entries, takes a `.env` and names its
  errors by line, and shows the history and the recovery of a changed key. See
  [Use the dashboard](docs/dev-environment-vault.md#use-the-dashboard).

- **Export schedules have an owner on the authorization integration branch.**
  A schedule belongs to an account, the installation or the operator, not to a
  credential, and that owner's current rights are checked before every run. The
  CLI (`user-backup`), MCP (`user_backup_*`, `user_export_recovery_*`) and
  `/api/operations` replace `/api/user-backups` and `backup user-cleanup`. The
  new **Exports** view manages schedules, and reads, downloads and cleans up
  their files. **Upgrading keeps every
  schedule, result and file, and suspends enabled schedules until they are saved
  again.** A schedule that an agent owned cannot be resumed. The old ledger is
  copied to `user-schedules.format-<n>.json`. A restore suspends every
  enabled schedule.
  See [export schedules](README.md#optional-user-export-schedules).

- **One dashboard for every session on the authorization integration branch.**
  Accounts and installation sessions use the same views, each limited to what
  the session may do. The separate account dashboard is gone. **Configuration**
  and **System** replace the project settings dialogs and the scattered
  administration panels. A command palette, keyboard shortcuts, copy buttons
  and line-by-line comparisons are new. Worktrees are read from Git when a view
  needs them, and disk use is measured only on request. See
  [Find your way in the dashboard](https://github.com/pioootrek/worktree-control/blob/main/docs/dashboard.md).

- **The dashboard snapshot is gone on the authorization integration branch.**
  `GET /api/dashboard`, `GET /api/dashboard/live`, `GET /api/events` and
  `POST /api/projects/<id>/metadata/refresh` answer 404. The dashboard uses the
  shared operations and the new `events.subscribe` stream, and each event
  refreshes only what it names. `project.worktrees` also reads one registration
  and long worktree lists, and with `insights` returns the last commit, merge
  state, default branch and last launch, with null for unknown.
  `project.status` shows why a server failed to start. `doctor` and
  `service status` use the same operations; `service status` now shows the
  server slots without a token in every mode. See
  [replacements](docs/authentication.md#replace-old-browser-and-cli-reads-integration-branch).

- **Accounts on the authorization integration branch.** Schema 57 converts
  owners to human accounts during the explicit upgrade. Only a sole, active
  owner receives an installation admin grant. Owner sessions and the old
  owner and agent management commands are retired. In `better-auth`, use
  [account list, get, create and disable](docs/authentication.md#manage-accounts-integration-branch).
  A fresh account has no privileges. Only the local operator can disable
  the last active human admin.

- **Local authorship on the authorization integration branch.** A Knowledge
  thread created through the private socket or the offline CLI now names
  `operator` as its author. History records `local_socket` or `local_lock`.
  Existing entries keep their original authors. The new ID is reserved for
  attribution and cannot receive credentials or grants.

- **Rollback protection for idempotency keys on the authorization integration
  branch.** Schema 55 advances the security checkpoint when a key is reserved,
  started, completed, repaired or removed. Ordinary startup refuses a database
  rolled back past a completed write while the later witness remains in place.
  After an explicit restore, reconcile effects made since the backup before
  retrying them.

- **Recovery after an interrupted write on the authorization integration
  branch.** Schema 54 uses one epoch per transaction across all fenced rows.
  If the controller stops after SQLite commits but before the final
  confirmation, startup can finish confirmation when the prepared witness
  matches the committed database. This preserves current credentials and
  grants without replaying the write. See
  [recovery after an unclean stop](docs/authentication.md#after-an-unclean-stop-or-a-storage-failure).

- **Unreleased authorization integration:** `upgrade inspect` names every
  Knowledge project ID outside the contract grammar
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`, active and archived alike, as
  `projectIds` (count, the first 100 in a stable order, a `truncated` flag and
  each project's status), in "upgrade needed" and in "current". IDs are written
  as inert JSON strings, and one fixed line in the operator's lines names no ID.
  The report is beside the plan: the plan hash and `upgrade apply` are
  unchanged, and no ID is changed. Prevention in create and import and a repair
  procedure are still missing.

- **Unreleased authorization integration:** the read-only `session.describe`
  operation describes the caller's current authority on every surface:
  `POST /api/operations/session.describe` on the API (bearer, and the browser
  session cookie in `better-auth` mode with a configured public origin), on the
  private unix socket and on the configured HTTPS worker listener;
  `POST /mcp/operations` (tool `session_describe`) on the MCP port; and the new
  command `worktree-control session describe`, which asks a running controller
  through its private socket or, when no controller holds the lock, reads
  offline. Reads use current authorization inside admission, bounded JSON and
  request lifetimes. Existing routes
  retain their authentication. See
  [authentication](docs/authentication.md) and the
  [authorization contract](docs/authorization-contract.md).

- **Unreleased authorization integration:** schema 53 adds the records of
  the new operations runner's idempotency keys and the controller's store for
  them. At each start the controller creates or loads the private file
  `state.sqlite3.operation-key` (32 bytes, mode 0600, not in backups) and
  repairs the records; a recovery (`auth fence resume`, also after a restore)
  turns every surviving record into an unknown outcome. The new `knowledge.create_thread`
  operation uses this store. See
  [authentication](docs/authentication.md#operation-idempotency-records-and-their-key-integration-branch).

- **Explicit offline upgrade (unreleased integration branch).** This build
  targets schema 64 and no longer migrates an existing
  database at start. Every ordinary opening of the store (the controller, the
  service and `service install`, and the offline `auth`, `identity`,
  `knowledge`, `project`, `doctor`, `config mcp`, `remote-verification` and
  project export and import commands) refuses a database that is not current
  with `upgrade_required` (JSON body on stderr, exit code 1) before it writes
  anything; fence refusals take precedence. With a restore handoff pending,
  `service install` still proceeds without opening the database and issues no
  token; the service's start completes the restore and is then refused until
  `auth fence resume` and the upgrade. New commands: `upgrade inspect
  [--decisions <file>]` and `upgrade apply --expect <plan hash> --backup-dir
  <dir>`. `auth fence establish` now requires `--backup-dir` and writes a
  `pre-establishment-v<n>-<UUID>` backup first; establish and resume point to
  `upgrade inspect`. The upgrade revokes every old grant, agent token, worker
  token and owner session, releases claims and interrupts pending work; it
  keeps the installation token, the mode, accounts, passwords, factors,
  projects and history. See the [retired commands and available replacements](docs/authentication.md#retire-owner-sessions-integration-branch).
  `--backup-before-migration` is deprecated: still accepted, takes no copy and
  prints a notice. The backup catalogue accepts and protects
  `pre-upgrade-v<n>-<UUID>` and `pre-establishment-v<n>-<UUID>`; operators
  remove them. See
  [the unreleased upgrade procedure](docs/package-trial.md#unreleased-integration-build-the-explicit-upgrade-to-schema-64).

- In a Node.js project, an invalid `scripts/worktree-control-presets.json` now
  fails Node.js preset discovery. Before, only Godot projects read the file.

- **Runtime links are owner or installation only.** `knowledge_link_runtime`
  (linking, re-pointing or unlinking the runtime project of a Knowledge
  project) now refuses agents, workers and ordinary accounts with
  `knowledge_forbidden`, even when they hold `knowledge:write`. Before, an
  agent with `knowledge:write` on its own Knowledge project could attach any
  unlinked runtime project to it. Affects account mode (`better-auth`) and
  agent tokens; in `open` and `token` mode the installation links as before.
  Existing links are untouched. See
  [authentication](docs/authentication.md).

### Fixed

- On a narrow screen, pressing the browser's Back button before a Knowledge
  record has finished loading returns keyboard focus to the record's link in
  the list, instead of losing it.
- **The controller starts again after a loss of power.** Power lost shortly after
  a start could leave an empty ownership lock, and every later start refused
  until somebody removed it by hand. On Linux, an unrelated process that got the
  controller's old PID after a reboot no longer counts as a running controller.
  See [troubleshooting](docs/user-service.md#the-controller-does-not-start-after-a-loss-of-power).

### Known issues

- **In `open` mode the HTTPS worker listener needs no credential, so it stays
  on loopback unless the operator accepts the exposure.** Before
  this integration build that port refused every caller without a worker
  token. Now, in `open` mode, a caller with no credential that can reach the
  worker port and complete TLS receives the installation's authority
  description: actor kind, mode, listener, `fullAuthority: true`, the
  installation permissions, up to 500 project IDs with the permissions held on
  each (fewer when the response byte budget is reached), `projectsTruncated`
  and `freshLogin`. It receives no project names, paths, secrets or history,
  but with the ID of a registered worker it can take that worker's queued work
  and report results for it. Affected: an installation in `open` mode that
  configures the worker listener on an address other than loopback. The
  controller now refuses to start there. Bind the listener to `127.0.0.1` or
  `::1`, switch the installation to `token` or `better-auth` mode, or accept the
  exposure with `"acknowledgeOpenModeExposure": true` in the `listener` of the
  remote verification configuration. In the other two modes the port accepts
  only the installation token or an agent token.

- **A stop the controller cannot catch, or a storage failure, during a
  protected write can leave the installation refusing to start until
  `auth fence resume`.** Resume removes all credentials, grants and the
  installation token. The problem has been present since 0.2.0. On the
  integration branch, an announcement alone, the previous database epoch
  after a crash, or a legacy pending witness still requires explicit recovery.
  See
  [After an unclean stop or a storage failure](docs/authentication.md#after-an-unclean-stop-or-a-storage-failure).

## 0.2.0 - 2026-11-09

Optional individual accounts with per-project permissions,
scoped agent credentials, an external security fence, Godot support and
verification history. Schema 28 → 49. Upgrading a `0.1.1` installation needs one
protected offline step before the first start; follow
[Upgrade from 0.1.1 to 0.2.0](docs/package-trial.md#upgrade-from-011-to-020).
Linux x64 is verified; macOS and Windows remain unverified.

### Upgrade notes

- The first `0.2.0` start on a `0.1.1` database refuses until
  `auth fence inspect` and `auth fence establish --expect <preflight>` have run
  with the controller stopped. Establishment applies migrations 29–49, so take
  a `backup create` with `0.1.1` first. Existing `token` and `open` modes, the
  installation token, owner and agent principals, agent tokens, Knowledge
  grants and history are preserved; existing tokens gain no permissions.
- There is no downgrade. `0.1.1` refuses a schema-49 database.
- After an application restore or a raw database rollback with the current
  witness retained, the next start refuses until a
  protected `auth fence resume` quarantines restored credentials, sessions and
  grants. Never replace the entire data directory with a pre-upgrade copy:
  without its witness, that copy cannot be distinguished from a never-upgraded
  installation and can revive old credentials.

### Added

- **Account mode (`better-auth`), optional.** Individual sign-in for the owner
  and for ordinary human accounts created with the protected CLI, optional TOTP
  and passkeys, explicit per-project Knowledge memberships and runtime
  permissions (`projects:read`, `claims:manage`, `runtime:control`,
  `tests:run`, `profiles:select`, `config:write`), session-bound human claims
  and test runs, protected password and factor-loss recovery, and a separate
  account dashboard (Projects, Knowledge, Security). Selected only through
  `auth mode set better-auth` and a restart; requires a canonical HTTPS
  `--public-url`, the owner's enrollment and a current fence; never falls back
  to token or open access. The installation token confers no authority in this
  mode. See [authentication](docs/authentication.md#account-mode-better-auth).
- **Optional provider artifact.** Account mode needs the separately installed
  provider `@worktree-control/auth-provider-better-auth-proof` (historical name,
  package version `0.0.0`, implementation `0.0.0-proof.5`), MIT licensed with
  bundled notices. It is attached to the GitHub Release, not published to npm,
  ships a pinned `npm-shrinkwrap.json`, and is installed with `npm ci` into its
  own directory. It is built twice and refused unless both builds match. See
  [release packaging](docs/release-packaging.md).
- **Scoped runtime agents.** Owner-sponsored delegations and per-credential
  project/action ceilings for MCP: filtered project discovery, own claims,
  start/restart/stop under an own claim, literal profile selection, preset
  timeout configuration and finite tests, plus compact status and bounded
  status waits. Explicit diagnostic permissions `logs:read`, `storage:read` and
  `capacity:read` expose bounded runtime and own-run logs, cached storage and
  aggregate capacity. Existing credentials receive no backfill.
- **Knowledge roles.** Optional project-scoped `reader`, `operator` and
  `manager` role ceilings over existing Knowledge grants, enforced by one
  shared policy across HTTP, MCP and CLI.
- **External security fence** (migration 49): a private witness outside the
  application backup detects supported restores and raw database rollback, and
  `auth fence inspect|establish|resume` provides the protected offline
  workflow.
- **Godot.** Verification-only projects with `godot:check` and
  `godot:export-macos` presets; project-defined presets in
  `scripts/worktree-control-presets.json`; and the opt-in `godot-web` launch
  preset, which serves complete Web export generations on the project port,
  exports through the test queue and reloads the page after each build
  (`project add --preset godot-web`, `project godot-web`,
  `project rebuild-web`, MCP `configure_godot_web`, `rebuild_web_export`,
  `get_web_export_status`). Live reload restarts the game. See
  [Godot Web preview](docs/godot-web.md).
- **Verification history.** Bounded run phase telemetry, passive per-run RSS
  and CPU observations, history, metrics and run comparison over HTTP and MCP
  (`list_test_runs`, `get_test_run_summary`, `get_test_metrics`,
  `compare_test_runs`), and dashboard test history.
- **Per-project test timeouts** for each preset.
- **Knowledge.** A task's recorded current state shown before its history;
  bounded supersession history in context exports; filtering imported tasks and
  threads by legacy ID.
- **Encrypted DEV vault** for DEV environment profiles; agent requests need
  explicit owner approval with a signed owner proof. Execution use is not
  available.
- **Remote verification worker (experimental, opt-in).** Foundations for
  customer-owned workers that check an exact commit; the complete remote
  workflow is not available yet.
- `server.json` for the official MCP Registry.

### Changed

- `service install` inspects systemd type-wide and prefix drop-ins and
  preserves migration policy.
- Backup limit refusals keep their specific diagnostic evidence.

### Known limitations

- The full provider proof suite is not green: the 2026-11-08 run on `370bac2`
  reproduced exactly five historical native/older bounded
  `factor-compatibility` failures (1,107 of 1,112 pass, zero skips). Those
  fixtures are not shipped. The installed acceptance and production-composition
  tests of the integrated route pass; these are separate results.
- Account dashboard: Knowledge and Security views do not re-check the session
  on their own; other tabs learn of a sign-out on their next request; the
  configuration panel's reload is not bound to the latest request. No hardware
  passkey or manual visual QA was done.
- Not provided: ENV roles, invitations, signup, browser account recovery,
  delegated account administration, recovery codes, and Knowledge attachments,
  exports, live updates, backups, schedules and project settings in the
  account dashboard.

## 0.1.1 - 2026-10-08

First-run fixes for new installations, bounded MCP sessions and a safer service
installer. No schema migration.

### Changed

- Two-command install: `start` and `service install` issue the installation
  token on a fresh token-mode installation, print it once to an interactive
  terminal and continue. The token never reaches a service log: without an
  interactive terminal, or under `--service-mode`, both commands refuse and
  point at `auth token generate`, which is unchanged. (#91)
- `worktree-control --help`, `-h`, `help`, `--version` and `-v` print help or
  the version and exit without starting a controller. In 0.1.0 every
  leading-dash argument ran `start` against the default data directory. (#91)
- `service install` rejects unknown options before any effect. In 0.1.0,
  `service install --help` performed an installation with default settings.
  Install now inherits the installed settings, prints the changes, offers a
  read-only `--print`, requires `--yes` for deliberate legacy setting changes
  and `--unset STARTUP_FLAG` to reset one. Ambiguous or custom unit definitions
  and uninspected systemd overrides are refused; resource drop-ins are
  preserved. (#87, #89)
- MCP sessions are bounded: at most 64 sessions globally and 32 per credential.
  Claim renewal stops 15 minutes after the last qualifying call (`tools/call`
  or `resources/read`) and the lease expires with its remaining TTL, so an
  abandoned claim becomes available within 45 minutes instead of up to 8 hours.
  Sessions whose transport ended close after 15 minutes (never-used ones after
  60 seconds), sessions with an open stream after 60 minutes without activity.
  Closing drains accepted calls for up to 120 seconds and never stops a managed
  server, cancels an accepted test job or terminates a client process. New
  `start`/`service install` options: `--mcp-claim-renewal-idle-minutes`,
  `--mcp-session-idle-minutes`, `--mcp-open-session-idle-minutes`,
  `--mcp-reconnect-grace-seconds`, `--mcp-drain-seconds`, `--mcp-max-sessions`,
  `--mcp-max-sessions-per-credential`. Agents doing long work without MCP calls
  should call a tool or `renew_project_claim` at least every 30 minutes. (#86)

### Added

- Dashboard Resources → Sessions: owner-only MCP session diagnostics (activity,
  renewal state, close deadlines, admission counters, recent closures,
  controller RSS/CPU) through a GET-only `/api/mcp/diagnostics` endpoint; agent
  and worker credentials are rejected. (#88, #89)
- `mcp diagnostics` reports the new close reasons (`idle-expired`,
  `abandoned-transport`, `admission-refused`), per-session transport and
  renewal policy state, and lists claim holders first. (#86)
- Documentation: a stable local hostnames recipe (`docs/local-hostnames.md`,
  `http://<project>.localhost` through a reverse proxy on the stable port) and
  a README note that managed servers receive the project port as `PORT`. npm
  keywords for coding-agent users. (#90)

### Fixed

- `service install` fails on a corrupt or unreadable restore handoff record
  instead of installing a unit that would crash-loop. (#91)
- Service installation decodes quoted systemd drop-in paths without shell
  evaluation, and a no-op legacy setting no longer demands `--yes`. (#89)
- The dashboard keeps RAM/CPU updates flowing when a diagnostics read times
  out, and a new installation can return from Resources to Worktrees to
  register its first project. (#89)

### Platform status

Unchanged from 0.1.0: Linux x64 verified (Node.js 22.23.2 and 24.21.0 on
Ubuntu 24.04 in CI, including the packaged systemd user-service lifecycle and
a first-run token smoke under a pseudo-terminal); the macOS LaunchAgent
installer is unverified on a real host; Windows is unsupported.

Upgrade note: in 0.1.0, `service install --help` performs an installation and
`--help`/`--version` start a controller. Upgrade before exploring the CLI.

## 0.1.0 - 2026-10-05

First public release of the npm package `worktree-control`.

### What it is

Worktree Control is a local control plane for development servers and Git
worktrees. One Node.js controller serves a browser dashboard, a CLI and an MCP
endpoint, keeps its state in SQLite, and needs no hosted account. It is MIT
licensed.

- Runs one managed development server per registered project on a stable port,
  and moves it between that project's Git worktrees. Humans and agents claim,
  lock and release projects through the controller; a claim release leaves the
  server running.
- Starts Node.js (pnpm, npm, Yarn, Bun), Next.js, Vite, Astro, Nuxt, Angular and
  Django projects. The controller stops only process trees it owns and never an
  unknown process on an occupied port.
- Queues finite test, lint, typecheck and build presets per worktree and records
  which code they checked (branch, commit and local changes around the run).
- Provides project knowledge (backlog, discussions, memory, attachments, handoff
  context and export) through the dashboard, CLI and MCP, with scoped agent
  identities and an installation token.
- Installs as a Linux systemd user service or a macOS LaunchAgent without `sudo`.
- Ships a bundled agent skill at `skills/worktree-control`.
- Offers optional installation backups, scheduled user exports and encrypted
  off-host backup transfer, all disabled until configured.
- The dashboard supports English and Polish, dark and light themes.

New installations run in `token` mode and refuse to start until
`worktree-control auth token generate` has been run.

### Renamed from worktree-switcher

The product, repository and package were called Worktree Switcher until
2026-10-05. The rename changes the package and command names, not the database
schema, backup format or MCP tool names.

- Package `worktree-control`; commands `worktree-control` and the alias `wtc`.
  There is no `worktree-switcher` command.
- User service `worktree-control.service` (Linux) and
  `dev.worktree-control.controller` (macOS).
- Environment variables `WORKTREE_CONTROL_*`. The old `WORKTREE_SWITCHER_*` names
  are still read when the new one is unset, with a one-line warning. The HTTP
  header `X-Worktree-Control-Token` is preferred; the old header name is still
  accepted.
- The bundled skill is `worktree-control`.
- Data directories do not move. An existing `worktree-switcher` data or state
  directory keeps being used while the `worktree-control` one does not exist.
- MCP resource URIs keep the `worktree-switcher://` scheme as a stable client
  contract.
- The `worktree-switcher` package on npm is a different, unrelated project.

Migration path for an installed service: install `worktree-control` into its own
prefix, then run `worktree-control service install` with the legacy service's
options. It stops the legacy unit just before starting the new one, copies
systemd drop-ins, waits for the new service to stay up and removes the legacy
definition; on failure it restores the legacy service. Then update `PATH`,
symlinks, environment variables and scripts. Full steps:
[Upgrading an existing installation](docs/user-service.md#upgrading-an-existing-installation).
Treat it as a package upgrade and rehearse with a copy of your data first
([upgrade and recover](docs/package-trial.md#earlier-upgrades)).

### Platform status

- Linux x64 is the verified platform. CI exercises Node.js 22.23.2 and 24.21.0 on
  Ubuntu 24.04, including a packaged systemd user-service lifecycle.
- macOS: the LaunchAgent installer exists, but its lifecycle is not verified on a
  real host and process metrics are reported as unavailable.
- Windows is unsupported (no process-tree or service management).
- Requires Node.js 22 or newer and Git. The native `better-sqlite3` dependency
  may need a prebuilt binary or local build tools.

### Known limitations

- Pre-1.0: no stability promise for the CLI, configuration or data model.
- Worktree Control runs project code under your OS user. Process ownership and
  preset validation are not a sandbox; use trusted repositories and clients.
- Literal environment values in server profiles are stored in SQLite. Keep
  secrets out of them.
- `open` authentication mode removes authentication and is meant for trusted
  loopback use only.
- Search covers record titles and bodies; attached documents can be read but
  are not searched.
- Local checks use the worktree's files, including uncommitted edits; they are
  not immutable snapshots.
- Remote verification workers, optional accounts, agent-fleet coordination and
  hosted operation are planned and not available. There is no hosted offer.
- Upgrade acceptance evidence is isolated (an exact historical schema-24 package
  to the current schema); it does not establish the state of your installation.
