---
audience: "people updating scripts and services that call the worktree-control command"
last_reviewed: "2027-01-01"
source_of_truth: "replacements for the CLI commands, options and environment variables of 0.1.0, 0.1.1 and 0.2.0"
status: "active"
---

# CLI migration to the integration build

Look up the command you used in `0.1.0`, `0.1.1` or `0.2.0` and read what the
unreleased integration build offers instead. Use that build only with disposable
synthetic data. The [authorization upgrade guide](authorization-upgrade.md)
covers the data itself. Two sibling pages cover the
[MCP tools](authorization-mcp-migration.md) and the
[HTTP routes](authorization-http-migration.md).

Write `worktree-control` or `wtc` before each command. **None** means that no
command takes over, and the notes then say what to do. The last column points to the
[operation dispositions](https://github.com/pioootrek/worktree-control/blob/166c0c57ff402befc2f6b5b0f98da0ddd5368117/docs/authorization-operation-dispositions.md#5-disposition-of-every-matrix-row),
which record the decision behind each row. You do not need them to migrate.

## Before you change a script

**Do not probe an unknown installation with flags.** `0.1.0` has no `--help` or
`--version`. A first argument that starts with a dash **starts a controller on
the default data directory**, and `service install --help` installs the service.
Identify `0.1.0` by the
[checksum of its package](authorization-upgrade.md#choose-the-artifacts) or by the
version in its `package.json`. In every version, also the integration build,
only the first argument is read as a help or version request, so `start --help`
starts a controller.

### Who the command acts as

The CLI now acts as the local operator of the host. It reads no token from the
environment and accepts none as an argument. Access to the data and state
directories is what protects it. History shows the operator, not an owner or
agent account, so give an agent that needs its own identity
[MCP](authorization-mcp-migration.md) or [HTTP](authorization-http-migration.md)
access instead.

The `account`, `role` and `admin-role` commands work only in `better-auth` mode.
In `open` and `token` mode they answer `accounts_not_enabled`. An agent in `token`
mode uses the installation token, which has full authority. The scoped tokens
that `identity` used to issue have no equivalent there.

### Whether the controller must run

| Commands | Controller |
| --- | --- |
| `projects` except `wait`, `account`, `role`, `admin-role`, `knowledge` except the import commands, `transfer`, `doctor`, `config mcp` | Running or stopped |
| `claim`, `runtime`, `configuration`, `system`, `test-run`, `vault`, `user-backup`, `worker register`, `projects wait`, `session open`, `session renew`, `session close` | Running |
| `remote-verification` with `submit`, `list`, `status`, `logs` or `cancel` | Running |
| `backup create` with a directory | Running or stopped |
| `backup create` without a directory, `backup restore` with a backup ID, and every other `backup` command except `backup remote rebind` | Running |
| `backup restore` with a directory, `backup remote rebind`, `remote-verification inspect`, `remote-verification reconcile`, `knowledge execute-import`, `auth fence`, `upgrade`, `project-ids` | Stopped |

Pass the `--data-dir` and `--state-dir` that the controller uses. They select the
installation.

### Retries, sessions and JSON input

- **Keys.** An `--idempotency-key` has 1 to 128 characters from letters, digits,
  `.`, `_`, `:` and `-`. Use a new key for each intent and the same key only to
  retry it. With a stopped controller, the `projects`, `account`, `role`,
  `admin-role`, `knowledge` and `transfer` writes refuse a key before they change
  anything. `backup create` and `backup restore` accept one in both states.
- **Lost answers.** `admin_outcome_unknown` means that the request was sent and
  its result is unknown. Read the current state before you repeat a write. The
  command never falls back to the stopped path by itself.
- **Sessions.** Run `session open` before `claim acquire`, `claim renew`,
  `claim release`, `test-run test_run.enqueue --input-stdin` or
  `test-run test_run.cancel --input-stdin`. The CLI does not renew
  a claim in the background, so call `claim renew` before it expires. See
  [keep an operator session](authentication.md#keep-an-operator-session-integration-branch).
- **JSON input.** Commands with `--input-stdin` read one JSON object through a pipe
  and refuse a terminal. Send `{}` when the operation takes no input.
- **Output.** Most commands print JSON, and its fields can differ from the
  released ones. Check each field that a script reads.

For example, this replaces `mcp diagnostics`.

```sh
printf '{}' | worktree-control system diagnostics.mcp --input-stdin
```

## Identity

The whole `identity` command is gone. Every action prints the same general
refusal and changes nothing. `REV` is the revision printed by `role list` for the
project. The upgrade resets old grants and tokens, so grant access again even if
the account survived.

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `identity bootstrap-owner` | None | There are no owner sessions. In `better-auth`, [set up the first administrator](authentication.md#set-up-the-first-account) with `account create human`, `account enroll` and `admin-role grant`. | 11.2 |
| `identity recover-owner` | None | For a lost password use `account recover ACCOUNT_ID`. If no administrator is left, create, enroll and appoint a new one. | 11.3 |
| `identity renew-owner` | None | People sign in through the dashboard. Local commands need no session of this kind. | 11.4 |
| `identity create-agent` | `account create agent` | Creates the account without a token. | 11.5 |
| `identity list-agents` | `account list` | Also lists people. Follow the pages with `--cursor`. | 11.6 |
| `identity revoke-agent` | `account disable ACCOUNT_ID` | The ID is now an argument, not `--principal-id`. | 11.7 |
| `identity issue-agent-token` | `account token-issue ACCOUNT_ID` | An agent has one token. A new one ends the old one at once and is printed once. `--label` and `--expires-at` remain. | 11.8 |
| `identity list-agent-tokens` | `account get ACCOUNT_ID` | Shows at most eight tokens. Check `tokensTruncated` before you rely on the list. | 11.9 |
| `identity revoke-token` | `account token-revoke ACCOUNT_ID TOKEN_ID` | Needs the account ID as well as the token ID. | 11.10 |
| `identity create-knowledge-project` | `projects create --name NAME` | Works in every mode. | 11.11 |
| `identity grant-knowledge` | `role grant PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV` | Choose a role instead of a list of permissions. | 11.12 |
| `identity list-knowledge-grants` | `role list PROJECT_ID` | For one account use `account get ACCOUNT_ID`. | 11.13 |
| `identity revoke-knowledge-grant` | `role revoke PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV` | Names the role to remove. | 11.14 |
| `identity set-knowledge-role` | `role grant PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV` | `manager` is now `maintainer` and only a person can hold it. An account can hold several roles, so revoke the one you replace. | 11.15 |
| `identity list-knowledge-roles` | `role list PROJECT_ID` | For one account use `account get ACCOUNT_ID`. | 11.16 |
| `identity revoke-knowledge-role` | `role revoke PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV` | Names the role to remove. | 11.17 |
| `identity set-runtime-delegation` | None | Nobody sponsors an agent any more. Use `role grant` to give the agent account a project role. | 11.18 |
| `identity revoke-runtime-delegation` | None | Use `role revoke` on the agent account. | 11.19 |
| `identity list-runtime-access` | None | Read the roles with `role list` or `account get`. | 11.20 |
| `identity issue-runtime-credential` | None | The one account token from `account token-issue` covers Knowledge and runtime. Its roles decide what it may do. | 11.21 |
| `identity rotate-runtime-credential` | None | Use `account token-issue`, which replaces the account token. | 11.22 |

The roles are `reader`, `operator`, `maintainer`, `secrets` and `executor`. Read
[manage roles](authentication.md#manage-roles-integration-branch) before you
translate old permissions.

## Authentication

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `auth status` | `auth status` | Same form. | 14.1 |
| `auth token generate` | `auth token generate` | Same form. After a `legacy` conversion, run it before the first start. | 14.2 |
| `auth token rotate` | `auth token rotate` | Same form. Every client of the installation token needs the new one. | 14.3 |
| `auth mode set` | `auth mode set` | Takes `open`, `token` or `better-auth` and applies after a restart. | 14.4 |
| `auth fence inspect` | `auth fence inspect` | Same arguments. The answer adds `nextStep`. | 14.5 |
| `auth fence establish` | `auth fence establish --expect HASH --backup-dir DIR` | `--backup-dir` is now required. On a `0.1.x` database this command also moves the schema, which is final. | 14.6 |
| `auth fence resume` | `auth fence resume --expect HASH --mode MODE` | Same arguments. It also moves an older schema, which is final, and ends every credential and grant. | 14.7 |
| `auth provider status` | `auth provider status` | Same form. | 11.23 |
| `auth provider configure` | `auth provider configure` | Needs exactly one of `--input-stdin` and `--input-file ABSOLUTE_PATH`. | 11.24 |
| `auth provider owner create` | None | Use `account create human`, then `account enroll` and `admin-role grant`. | 11.25 |
| `auth provider human create` | `account create human` | Creates the account only. Enroll it next. | 11.26 |
| `auth provider human list` | `account list` | Also lists agents. `--after` is now `--cursor`. | 11.27 |
| `auth provider human disable` | `account disable ACCOUNT_ID` | The ID is an argument, not `--principal-id`. | 11.28 |
| `auth provider enroll` | `account enroll ACCOUNT_ID` | The ID is an argument. The private JSON still holds `email`, `name` and `password`. | 11.35 |
| `auth provider recover` | `account recover ACCOUNT_ID` | The ID is an argument. The private JSON still holds `newPassword` and optional `factors`. It does not enable a disabled account. | 11.36 |
| `auth provider knowledge-access list`, `auth provider runtime-access list` | `role list PROJECT_ID` | One set of roles covers both. For one account use `account get ACCOUNT_ID`. | 11.29, 11.32 |
| `auth provider knowledge-access set`, `auth provider runtime-access set` | `role grant PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV` | Arguments replace the JSON input. | 11.30, 11.33 |
| `auth provider knowledge-access revoke`, `auth provider runtime-access revoke` | `role revoke PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV` | Arguments replace the JSON input. | 11.31, 11.34 |

The removed `auth provider` forms answer only `invalid_input`, with no hint. Pass
enrollment and recovery JSON with `--input-stdin` or
`--input-file ABSOLUTE_PATH`, never as an argument. See
[enroll or recover a human account](authentication.md#enroll-or-recover-a-human-account-integration-branch).

## Projects

One project now holds the Knowledge records and any number of registrations. A
registration is one repository with its port and server. **The ID that the old
`project` commands used is now a registration ID.** Find both IDs with
`projects list`.

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `project list` | `projects list` | Always prints JSON, so drop `--json`. Servers are under `registrations`. Follow the pages with `--cursor`. | 2.5 |
| `project add` | `projects create --name NAME --repository PATH`, or `projects attach PROJECT_ID --name NAME --repository PATH` | Create makes a new project. Attach adds the repository to an existing one, for example one that has only Knowledge. The name is now required. `--port`, `--preset` and `--godot-web-config` remain. | 2.1 |
| `project remove` | `projects detach REGISTRATION_ID --expected-mapping-version N` | Read the version with `projects status`. The project and its Knowledge stay, while the data of the registration goes, test runs included. It is refused while the server runs, tests are pending, Vault entries exist or a remote cleanup is unconfirmed. | 2.2 |
| `project godot-web` | `system godot_web.configure --input-stdin` | Send `registrationId` and `config`. A `config` of `null` replaces `--disable`. Needs a running controller. | 5.1 |
| `project rebuild-web` | `system godot_web.rebuild --input-stdin` | Send `registrationId`. Needs a running controller. | 5.3 |

See [manage projects and registrations](authentication.md#manage-projects-and-registrations-integration-branch).

## Knowledge

Released `knowledge` operations went to the running controller over HTTP with a
token. They now use the operator's authority and also work while the controller is
stopped.

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `knowledge project` | `projects status PROJECT_ID` | Takes the ID as an argument, not in JSON. | 7.13 |
| `knowledge projects` | `projects list` | Includes registrations. Follow the pages with `--cursor`. | 7.14 |
| `knowledge archive_project` | `projects archive PROJECT_ID --expected-revision N` | Takes arguments, not JSON. | 7.30 |
| `knowledge restore_project` | `projects restore PROJECT_ID --expected-revision N` | Takes arguments, not JSON. | 7.31 |
| `knowledge link_runtime` | None | There is no link between two projects. Use `projects attach` to add a repository, or `projects move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N` for one that is registered. | 7.32 |
| `knowledge memories`, `knowledge memory`, `knowledge search`, `knowledge task_context`, `knowledge check_context_export`, `knowledge export_context` | Same commands | Reads take no key. | 7.1, 7.2, 7.9, 7.10, 7.11, 7.12 |
| `knowledge create_memory`, `knowledge update_memory`, `knowledge approve_memory`, `knowledge archive_memory`, `knowledge restore_memory`, `knowledge supersede_memory` | Same commands | Move the key as described below. | 7.3, 7.4, 7.5, 7.6, 7.7, 7.8 |
| `knowledge threads`, `knowledge thread`, `knowledge replies`, `knowledge reply`, `knowledge tasks`, `knowledge task`, `knowledge task_state`, `knowledge relations`, `knowledge history` | Same commands | Reads take no key. | 7.15, 7.16, 7.17, 7.18, 7.19, 7.20, 7.21, 7.22, 7.28 |
| `knowledge create_thread`, `knowledge create_reply`, `knowledge create_task`, `knowledge task_from_thread`, `knowledge update_task`, `knowledge update_task_state` | Same commands | Move the key as described below. `knowledge threads create` is a new form with arguments instead of JSON. | 7.23, 7.24, 7.25, 7.26, 7.27, 7.29 |
| `knowledge attachments`, `knowledge attachment`, `knowledge attachment_policy`, `knowledge check_attachment_batch` | Same commands | The key of each file in `knowledge check_attachment_batch` stays in the JSON. | 7.33, 7.34, 7.35, 7.36 |
| `knowledge create_attachment` | Same command | Move the key as described below. | 7.37 |
| `knowledge plan-import` | `knowledge plan-import` | Same form. | 7.40 |
| `knowledge execute-import` | `knowledge execute-import` | Same flags, no token. The controller must be stopped and `--target-id` must be a valid project ID. | 7.41 |

For the kept writes, remove `idempotencyKey` from the JSON and pass
`--idempotency-key KEY`. The limit falls from 200 characters to 128. JSON with a
duplicate field is refused. See
[use Knowledge content](authentication.md#use-knowledge-content-integration-branch).

## Backups and transfer

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `backup create` | `backup create DIRECTORY` | Prints the status of the request, not the manifest. Without a directory it uses the `--backup-dir` of the running controller. | 9.2 |
| `backup now` | `backup create` | Needs a running controller with `--backup-dir`. | 9.2 |
| `backup list` | `backup overview` | Also shows policy, schedule and requests. | 9.1 |
| `backup restore` | `backup restore ID_OR_DIRECTORY --confirm replace-entire-installation` | An ID needs a running controller, which then stops. A directory needs a stopped one. Prints a status instead of `Backup restored.` and ends all credentials and grants. Continue with `auth fence inspect`. | 9.4 |
| `backup status` | `backup status OPERATION_ID`, or `backup status --idempotency-key KEY --request create` | For a restore write `--request restore`. A key no longer goes with an ID. | 9.5 |
| `backup monitor` | `backup monitor` | Same options and exit codes 0 to 3. | 9.6 |
| `backup remote status` | `backup remote status` | Same arguments. | 9.7 |
| `backup remote reupload` | `backup remote reupload BACKUP_ID` | Same arguments, and it accepts a key. | 9.8 |
| `backup remote retry` | `backup remote retry BACKUP_ID --generation N` | Same arguments, and it accepts a key. | 9.9 |
| `backup remote rebind` | `backup remote rebind` | Same flags. Needs a stopped controller after a completed restore. | 9.10 |
| `backup export-project` | `transfer export PROJECT_ID DIRECTORY` | No owner credential. Works with a running controller too. | 7.38 |
| `backup import-project` | `transfer create DIRECTORY`, or `transfer import PROJECT_ID DIRECTORY` | Create is for a project that this installation does not have. Import adds what an existing project lacks. Every author must already exist here. | 7.39 |
| `backup user-cleanup list` | `user-backup user_export.recovery_list --input-stdin` | Send `{}`. The list has pages with `limit` and `cursor`. | 10.5 |
| `backup user-cleanup preview` | `user-backup user_export.recovery_preview --input-stdin` | Send `executionId`. | 10.6 |
| `backup user-cleanup cleanup` | `user-backup user_export.recovery_cleanup --input-stdin` | Send `executionId` and the `confirmation` hash from the preview. | 10.7 |

Keys of `backup create` and `backup restore` shrink from 256 characters to 128. If
you pass none, the command generates one and prints it on standard error. Save it
to ask for the status later. Read the restore steps in the
[README](../README.md#restore-an-installation) before you replace data.

## Development Vault

The Vault command exists since `0.2.0`. It no longer takes an address, a token or
an owner signature.

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `vault` | `vault OPERATION --input-stdin` | Name the operation as an argument and run it on the controller host while the controller runs. Drop `--endpoint`, `proof` and the `command` wrapper. From another machine use the [HTTP API](authorization-http-migration.md). | 8.1, 8.2, 8.3, 8.4, 8.11, 8.13 |

The old request named its operation in the JSON field `operation`. Look up that
value here. `operationId` is now `--idempotency-key KEY` on writes, `projectId` is
now `registrationId`, `profileId` is now `entryId` and `revision` is now
`expectedRevision`. Leave out `environment`. Find entry IDs with `vault.list`.

| Old `operation` value | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `import` | `vault vault.import --input-stdin` | Send `registrationId`, `name` and either `dotenv` or `values`. | 8.1 |
| `update` | `vault vault.update --input-stdin` | Send `registrationId`, `entryId`, `expectedRevision` and `name` or `values`. It takes no `dotenv`. A variable you leave out stays, and `null` removes it. | 8.2 |
| `list` | `vault vault.list --input-stdin` | Send `registrationId`. | 8.3 |
| `read` | `vault vault.read --input-stdin` | Send `registrationId` and `entryId`. Prints secret values on standard output. | 8.4 |
| `request`, `requests`, `inspect-request` | None | Nobody requests access to one entry any more. In `better-auth`, an administrator or maintainer grants the `secrets` role. | 8.5, 8.6, 8.7 |
| `approve`, `reject` | None | Granting the `secrets` role is the approval. | 8.8, 8.9 |
| `revoke` | None | Remove the `secrets` role with `role revoke`. | 8.10 |
| `write` | `vault vault.update --input-stdin` | Writes directly, without an approved grant. | 8.11 |
| `use` | None | It never worked in a release. | 8.12 |
| `audit` | `vault vault.audit --input-stdin` | Send `registrationId`. | 8.13 |

The word `vault` appears twice on purpose. The first is the command and the second
belongs to the operation name. See
[keep development credentials](authentication.md#keep-development-credentials-integration-branch).

## Remote verification

These commands exist since `0.2.0`. Workers no longer have tokens of their own.

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `remote-verification provision` | `worker register PROJECT_ID --worker ID --name NAME --preset ID` | Needs a running controller and arguments instead of `--file`. Repeat `--preset` for more presets and the command for more projects. `better-auth` also requires `--account ACCOUNT_ID`, and the other modes refuse it. It writes no worker token and lists no callers. | 12.7 |
| `remote-verification revoke-token` | None | In `better-auth`, use `account token-revoke` on the worker's agent account. In `token` mode, `auth token rotate` changes the credential of every client. | 12.8 |
| `remote-verification inspect` | `remote-verification inspect` | Same arguments, no owner credential. Needs a stopped controller on Linux. | 12.9 |
| `remote-verification reconcile` | `remote-verification reconcile` | As above. | 12.10 |

In `better-auth`, the worker's agent account also needs the `executor` role in each
project, and a person or agent who submits needs a role that may run tests. The
commands `submit`, `list`, `status`, `logs` and `cancel` are new on the CLI.
If the outcome of a submit is uncertain, do not submit again. Run
`remote-verification list PROJECT_ID --mine`, compare the time, commit, preset
and worker, then run `remote-verification status REQUEST_ID` for the match.

## Start, service and other commands

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `mcp diagnostics` | `system diagnostics.mcp --input-stdin` | Send `{}`. The answer has totals and no list of sessions. | 13.1 |
| `config mcp` | `config mcp` | Prints the `/mcp/operations` address and a placeholder instead of a real credential. In `open` mode it prints no header. | 13.11 |
| `config path` | `config path` | Same form. | 13.12 |
| `doctor` | `doctor` | Needs no token and lists registrations. | 2.5 |
| `start` | `start` | Refuses a database that needs the [upgrade](authorization-upgrade.md) instead of migrating it, and refuses `legacy` mode. The printed links lead to the sign-in page and hold no secret. | 13.8 |
| `service install` | `service install` | Checks the database and stops before it changes the service if the upgrade or the fence is still due. | 13.9 |
| `service status` | `service status` | Shows the new MCP address and needs no token for capacity. | 13.9 |
| `service url`, `service open` | Same commands | Give the sign-in page without a secret. | 13.9 |
| `service start`, `service stop`, `service restart`, `service uninstall` | Same commands | Same form. | 13.9 |
| `help`, `--help`, `-h`, `--version`, `-v` | Same forms | Not available in `0.1.0`, as described above. The integration build also reports version `0.2.0`. | 13.13 |

The names `worktree-control` and `wtc` both remain. Migrating a service installed
under the old name `worktree-switcher` still needs `service install --yes`.

## Options

| Old option | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `--mcp-claim-renewal-idle-minutes`, `--mcp-session-idle-minutes`, `--mcp-open-session-idle-minutes`, `--mcp-reconnect-grace-seconds`, `--mcp-drain-seconds`, `--mcp-max-sessions`, `--mcp-max-sessions-per-credential` | None | The MCP limits are fixed. `start` accepts each of these with a value, prints a warning and ignores it. `service install` refuses them on the command line. | 13.8, 13.9 |
| `--backup-before-migration` | None | Still accepted but takes no copy. `auth fence establish` and `upgrade apply` make the backup in their `--backup-dir`. | 13.8 |
| `--backup-ui-actions` | `--backup-ui-actions` | Now also limits create and restore over the API and MCP. The local CLI is not limited. | 9.2, 9.4 |
| `--remote-verification-config` | `--remote-verification-config` | The files need changes. See below. | 13.8 |
| `--endpoint` of the Vault command | `--data-dir PATH` and `--state-dir PATH` | Select the local installation instead of an address. | 8.1 |
| `--principal-id` | None | Pass the account ID as an argument to `account` and `role`. It remains only on `auth provider status`. | 11.23 |

To remove the retired MCP options from an installed service, preview with
`service install --refresh --print` and then run `service install --refresh`. See
[installed services and old MCP options](authentication.md#installed-services-and-old-mcp-options).

In the remote verification files, `mappings[].projectId` is the ID of the shared
project. The worker's `tokenFile` holds the installation token in `token` mode or
the agent's account token in `better-auth` mode. An `open` broker needs none. A
listener in `open` mode that is reachable beyond loopback needs
`acknowledgeOpenModeExposure`. Upgrade the broker and its workers together because
the worker protocol changed.

## Environment variables

| Old variable | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `WORKTREE_CONTROL_TOKEN`, `WORKTREE_SWITCHER_TOKEN` | None | Local commands need no token. Remove them from scripts and services. | 13.11 |
| `WORKTREE_CONTROL_OWNER_TOKEN`, `WORKTREE_SWITCHER_OWNER_TOKEN` | None | Owner sessions are gone. | 11.2 |
| `WORKTREE_CONTROL_KNOWLEDGE_TOKEN`, `WORKTREE_SWITCHER_KNOWLEDGE_TOKEN` | None | Local `knowledge` commands act as the operator. An agent uses MCP or HTTP with its own credential. | - |
| `WORKTREE_CONTROL_DEV_VAULT_TOKEN` | None | The local `vault` command needs no token. | 8.4 |
| `WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE`, `WORKTREE_CONTROL_DEV_VAULT_OWNER_PUBLIC_KEY_FILE` | None | Owner signatures are gone. | 8.1, 8.2 |
| `WORKTREE_CONTROL_DEV_VAULT_KEY_FILE` | `WORKTREE_CONTROL_DEV_VAULT_KEY_FILE` | Keep it. Without the same key the stored entries cannot be read. | - |
| `WORKTREE_CONTROL_DATA_DIR`, `WORKTREE_CONTROL_STATE_DIR` | Same variables | No change. | - |
| `WORKTREE_SWITCHER_DATA_DIR`, `WORKTREE_SWITCHER_STATE_DIR` | `WORKTREE_CONTROL_DATA_DIR`, `WORKTREE_CONTROL_STATE_DIR` | The old names still work with a warning. Move to the new ones. | - |

`WORKTREE_CONTROL_DEV_VAULT_RECOVERY_KEY_FILE` is new and serves
`vault vault.recover_key`.

## Commands that only existed on main

No release contains these forms. They matter only if you ran a build from `main`
after `0.2.0`.

| Old command | Replacement | What to do differently | Row |
| --- | --- | --- | --- |
| `test-run inspect` | `test-run test_run.admin_inspect --input-stdin` | Send `runId`. Drop `--project`. | 4.10 |
| `test-run stop` | `test-run test_run.admin_stop --input-stdin` | Send `runId`, `reason` and optional `waitMs`, which counts milliseconds instead of the seconds of `--wait-seconds`. `--request-id` is now `--idempotency-key`. | 4.11 |
| `test-run wait` | `test-run wait` | Same form and exit codes. | - |
| `sandbox` | `sandbox` | `--permissions` is gone. The descriptor is `worktree-control-sandbox/2`, creates no agent and gives you `installationToken`. See [test sandbox](test-sandbox.md). | 13.10 |

## Coming from 0.1.x

Every command of `0.1.0` and `0.1.1` also exists in `0.2.0`, so the tables above
cover them. Some of them behaved differently in the earlier versions.

| Topic | In `0.1.x` | On the integration build |
| --- | --- | --- |
| Help and version flags | `0.1.0` has none and starts a controller. `help` prints a list and exits with code 1. | Available as the first argument |
| `service install` | `0.1.0` accepts unknown options and has no `--print`, `--yes` or `--unset`. | Checks its options. Preview an old definition with `--refresh --print`. |
| First token | `0.1.0` needs `auth token generate` before the first start. `0.1.1` prints the token once at the first start and only in an interactive terminal. | As in `0.1.1`. Without a terminal, run `auth token generate` first. |
| `auth mode set better-auth` | Always refused | Available with the separate provider |
| Claim renewal | An open `0.1.0` MCP session renews its claims. `0.1.1` stops 15 minutes after the last activity. | MCP stops 15 minutes after the last activity. The CLI never renews by itself. |
| MCP session options | Not in `0.1.0` | Retired |
| Not yet available | `vault`, `remote-verification`, `auth fence`, `auth provider`, the Knowledge task state, and the identity actions for Knowledge roles, runtime delegation and runtime credentials | See the tables above |
