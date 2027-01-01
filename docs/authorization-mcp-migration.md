---
audience: "people and agents moving an MCP client from a released Worktree Control to the integration build"
last_reviewed: "2027-01-01"
source_of_truth: "replacement of every MCP tool and resource of release 0.2.0 on the operations endpoint"
status: "active"
---

# Move an MCP client to the operations endpoint

Look up an old tool name here to find the tool that replaces it and what to send
instead. The tables cover all 82 tools and five resources of release `0.2.0`.
Clients of `0.1.0` and `0.1.1` can use the same tables.

**The new surface is not released.** It exists only in the integration build,
which still reports version `0.2.0`. Keep a client on the old tools for as long
as its controller is a released one. Operators upgrade the installation with the
[authorization upgrade guide](authorization-upgrade.md). Other clients have their
own pages for [HTTP routes](authorization-http-migration.md) and
[CLI commands](authorization-cli-migration.md).

The **Row** column refers to the
[operation dispositions](https://github.com/pioootrek/worktree-control/blob/166c0c57ff402befc2f6b5b0f98da0ddd5368117/docs/authorization-operation-dispositions.md#5-disposition-of-every-matrix-row).
You do not need them to migrate.

## Change the connection

Change the path from `/mcp` to `/mcp/operations` on the same host and port. The
default address is `http://127.0.0.1:47832/mcp/operations`. The old path answers
`410 Gone` to every request. Removed names have no aliases. The 32 Knowledge
tools that keep their names still follow the new rules.

| Mode | Credential for MCP |
| --- | --- |
| `token` | The installation token as a bearer token. Agent tokens are refused |
| `better-auth` | The agent's own account token as a bearer token, plus a role on each project it uses. The installation token is refused, and people cannot connect with a browser session |
| `open` | No `Authorization` header. A request that sends one is refused |
| `legacy` | Not available. The upgrade converts the installation to `token` |

The upgrade revokes earlier agent tokens and grants. In `better-auth`, a person
issues a new token with `worktree-control account token-issue` and grants a role
with `worktree-control role grant`. See
[Change the client](authentication.md#change-the-client).

`worktree-control config mcp` prints the new address. In the protected modes it
prints a placeholder instead of the token, so add the token in the private
configuration of the client. An agent must never ask for a token in chat or
fetch one to get around a refusal.

If you copied the `server.json` manifest of `0.2.0`, change its URL to
`/mcp/operations`. Keep the package arguments. Remove the `Authorization` header
in `open` mode. Earlier releases had no such manifest.

## Use the right ID

Released runtime tools called the managed server's ID `projectId`. That ID now
belongs to a **registration**, which is one repository with its server. A
**project** is the parent that holds roles and Knowledge. It can have several
registrations or none.

| What you work with | Send |
| --- | --- |
| Claims, servers, configuration, tests, logs, storage and the Vault | `registrationId` |
| Project status and waits, Knowledge and remote verification | `projectId` |
| `project_worktrees` | One of the two, never both |

Take both IDs from `project_list`. Do not reuse a stored runtime ID as
`projectId`. After the upgrade, a registration can sit in a new, empty project
instead of the Knowledge project you expect. Ask the operator if it does.

Every tool refuses fields it does not know, so remove old arguments instead of
leaving them in.

## Look up a tool

### Identity, projects and status

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `get_identity` | `session_describe` | Returns the actor, the mode and the permissions held on each project. Read those permissions instead of `runtimeAccess` and single action grants. The list can be cut, see `projectsTruncated` | 11.1 |
| `list_projects` | `project_list` | Pass `nextCursor` back as `cursor` until it is `null`. If `registrationsTruncated` is true, continue with `project_status` and `afterRegistrationId` | 1.1 |
| `get_project_status` | `project_status` | Send `projectId`. The answer has no environment values, logs, storage or test runs. Use the tools for those | 1.2 |
| `get_project_status_compact` | `project_status` | Add `compact: true` | 1.3 |
| `list_worktrees` | `project_worktrees` | Check `discovery`. If it is not `complete`, a missing worktree proves nothing | 1.4 |
| `wait_for_status_change` | `project_wait`, `test_run_wait` | Use the first for a project and the second for a test run. See [waits](#wait-for-changes) | 1.5 |

### Claims and the development server

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `claim_project` | `claim_acquire`, `runtime_start`, `runtime_switch` | The claim only reserves. It never starts or moves a server. Start a stopped server with the second tool. Move a running one with the third. Drop `start` and `responseMode` | 1.6, 1.9, 1.12 |
| `renew_project_claim` | `claim_renew` | Send `registrationId` and `claimId`. Optional `ttlSeconds` never shortens the claim | 1.7 |
| `release_project_claim` | `claim_release` | Send `registrationId` and `claimId`. The server keeps running | 1.8 |
| `start_project` | `runtime_start` | Send `registrationId` and the exact `worktreePath`, no claim ID. If the server runs from another worktree the answer is `runtime_busy`, so use `runtime_switch` | 1.9 |
| `restart_project` | `runtime_restart` | Send only `registrationId` | 1.10 |
| `stop_project` | `runtime_stop` | Send only `registrationId`. Your claim stays | 1.11 |

Read `outcome` and `error` in the receipt of a server operation. The old
`leaseHeld` field is gone, so read the claim from `project_status`.

### Configuration and profiles

Reads need `config:read`, which every project role with read access includes.
Structure, timeout and assignment writes need `config:write`, which **no agent
role has**. Ask a maintainer to make those changes. Reading or writing literal
values needs the `secrets` role.

Reads return `revision`, which replaces `configurationRevision`. Send it as
`expectedRevision` to `profile_select` and `preset_timeout_set`, which require
it. The two environment tools and the two tools that save a profile's structure
accept it. The other writes refuse it.

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `get_project_configuration` | `config_read`, `config_environment_values_read` | The first returns structure and names, the second literal values. Discovered presets and their default timeouts moved to `test_preset_list` | 3.11, 4.1 |
| `set_project_environment` | `config_environment_structure_set`, `config_environment_values_set` | Set the variable names first, then the values. Stop the server before either call. A null value clears a variable | 3.1 |
| `list_environment_profiles` | `profile_list`, `profile_values_read` | The list has names only. Read the values of one profile with the second tool | 3.2 |
| `save_environment_profile` | `profile_structure_save`, `profile_values_set` | Save the variable names, then the values | 3.3 |
| `select_environment_profile` | `profile_select` | Send no reservation ID. Stop the server first. An operator role is enough | 3.4 |
| `delete_environment_profile` | `profile_delete` | Needs `config:write` | 3.5 |
| `list_test_environment_profiles` | `test_profile_list`, `test_profile_values_read` | The list has names and policy only | 3.6 |
| `save_test_environment_profile` | `test_profile_structure_save`, `test_profile_values_set` | Save names and policy, then the values | 3.7 |
| `delete_test_environment_profile` | `test_profile_delete` | Needs `config:write` | 3.8 |
| `assign_test_preset_profile` | `test_preset_assign_profile` | Send `presetId` and `name`. A null name removes the assignment | 3.9 |
| `set_test_preset_timeout` | `preset_timeout_set` | The new name has no `test` in it. Send the exact `worktreePath` of the preset. Agents can no longer get the `config:write` permission for it | 3.10 |

### Tests

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `list_test_presets` | `test_preset_list` | Optional `worktreePath` limits the answer to one worktree. `enqueueable` is a hint, and the enqueue checks again | 4.1 |
| `run_test` | `test_run_enqueue` | Send `registrationId`, `worktreePath` and `presetId`. No claim is needed, but another session's claim blocks the run. If you hold the claim, send its ID as `reservationId` and use the claimed worktree. Drop `responseMode` | 4.2 |
| `get_test_run` | `test_run_read` | Output is no longer included. Read it with `test_run_logs` | 4.3 |
| `get_test_run_status` | `test_run_read` | Add `compact: true` | 4.4 |
| `cancel_test_run` | `test_run_cancel` | Send only `runId`, from the session that queued the run | 4.5 |
| `list_test_runs` | `test_run_history_list` | Send `registrationId` with `from` and `to` at most 31 days apart. Add `active: true` for queued and running runs | 4.6 |
| `get_test_run_summary` | `test_run_summary` | Send only `runId` | 4.7 |
| `get_test_metrics` | `test_run_metrics` | Takes the same filters as the history | 4.8 |
| `compare_test_runs` | `test_run_compare` | Send `leftRunId` and `rightRunId` | 4.9 |
| `get_test_run_logs` | `test_run_logs` | Send `runId` and a `limit` of at most 200. Not limited to your own runs | 6.9 |
| `get_test_queue` | `test_queue_read` | Read `admissionAvailable`. Takes no arguments | 6.6 |

Agent accounts can only enqueue runs with a `clean` profile.
A run succeeded only when its phase is `passed`. A run in any other phase,
including a cancelled or timed out one, proves nothing about the code.

### Logs, storage, capacity and Godot Web

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `get_runtime_logs` | `runtime_logs_read` | Returns redacted lines, 40 by default and 400 at most | 6.8 |
| `get_project_storage` | `storage_read` | Returns stored measurements only. `unmeasured` means nobody has measured yet. A maintainer can run `storage_refresh` | 6.1 |
| `get_server_capacity` | `capacity_read`, `capacity_detail_read` | The first gives totals, and names slot holders only where you may manage claims. The second lists all holders and needs installation rights | 6.4 |
| `configure_godot_web` | `godot_web_configure` | Needs `config:write` and a stopped server | 5.1 |
| `get_web_export_status` | `godot_web_status` | Send `registrationId` | 5.2 |
| `rebuild_web_export` | `godot_web_rebuild` | Needs `runtime:control`. `requested` means accepted, not built. Poll the status tool for the result | 5.3 |

### DEV Vault

One tool with an `operation` argument became five tools.

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `dev_vault` | `vault_import`, `vault_update`, `vault_list`, `vault_read`, `vault_audit` | Find your operation in the next table | 8.1, 8.2, 8.3, 8.4, 8.13 |

| Old `dev_vault` operation | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `import` | `vault_import` | Send `registrationId`, `name` and either `dotenv` or `values` | 8.1 |
| `update` | `vault_update` | Send `entryId` and `expectedRevision`. Variables you leave out stay, null removes one. It does not take `dotenv` | 8.2 |
| `list` | `vault_list` | Send `registrationId` | 8.3 |
| `read` | `vault_read` | Send `registrationId` and `entryId`. No approval for each use | 8.4 |
| `write` | `vault_update` | Write directly with the `secrets` role | 8.11 |
| `audit` | `vault_audit` | Needs `roles:manage`, which no agent role has | 8.13 |
| `request`, `requests`, `inspect-request` | None | There are no access requests. Ask a person for the `secrets` role | 8.5, 8.6, 8.7 |
| `approve`, `reject` | None | A person grants the `secrets` role with `worktree-control role grant`, or does not | 8.8, 8.9 |
| `revoke` | None | A person removes the role with `worktree-control role revoke` | 8.10 |
| `use` | None | It never worked in a release | 8.12 |

Send the arguments at the top level, without the `command` wrapper. Replace
`projectId` with `registrationId`, `profileId` with `entryId`, `revision` with
`expectedRevision` and `operationId` with `idempotencyKey`. Remove `proof`,
`environment` and `grantId`.

The `secrets` role gives standing access to every value of the project. In
`token` and `open` mode, every MCP client now has that access too, where
`0.2.0` refused it.

### Remote verification

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `submit_remote_verification` | `remote_verification_submit` | Needs `tests:run`, no separate submit grant. Find the workers in the full `project_status`, not the compact one | 12.1 |
| `get_remote_verification` | `remote_verification_get` | Logs are not included | 12.2 |
| `get_remote_verification_logs` | `remote_verification_get_logs` | Same purpose | 12.3 |
| `cancel_remote_verification` | `remote_verification_cancel` | Cancel your own request. Acceptance does not prove that the worker stopped, so read the request again | 12.4 |

Use the `projectId` from `project_list`. If the submit outcome is uncertain,
do not submit again. Call `remote_verification_list` with `mine: true`, compare
the time, commit, preset and worker, then read the match with
`remote_verification_get`. A new key would create another request.

### Knowledge tools that keep their name

These 32 tools have the same name on the new endpoint. The
[changed rules](#changed-rules-for-knowledge) below apply to all of them.

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `knowledge_memories` | `knowledge_memories` | Common rules only | 7.1 |
| `knowledge_memory` | `knowledge_memory` | Common rules only | 7.2 |
| `knowledge_create_memory` | `knowledge_create_memory` | Common rules only | 7.3 |
| `knowledge_update_memory` | `knowledge_update_memory` | Common rules only | 7.4 |
| `knowledge_approve_memory` | `knowledge_approve_memory` | Available in `token` and `open` mode. In `better-auth` a person approves in the dashboard after a fresh sign-in | 7.5 |
| `knowledge_archive_memory` | `knowledge_archive_memory` | Common rules only | 7.6 |
| `knowledge_restore_memory` | `knowledge_restore_memory` | Common rules only | 7.7 |
| `knowledge_supersede_memory` | `knowledge_supersede_memory` | Common rules only | 7.8 |
| `knowledge_search` | `knowledge_search` | Common rules only | 7.9 |
| `knowledge_task_context` | `knowledge_task_context` | Common rules only. Agents use this instead of an export | 7.10 |
| `knowledge_check_context_export` | `knowledge_check_context_export` | Common rules only | 7.11 |
| `knowledge_export_context` | `knowledge_export_context` | Needs `knowledge:export`, which no agent role has | 7.12 |
| `knowledge_threads` | `knowledge_threads` | Common rules only | 7.15 |
| `knowledge_reply` | `knowledge_reply` | Common rules only | 7.16 |
| `knowledge_thread` | `knowledge_thread` | Common rules only | 7.17 |
| `knowledge_replies` | `knowledge_replies` | Common rules only | 7.18 |
| `knowledge_tasks` | `knowledge_tasks` | Common rules only | 7.19 |
| `knowledge_task` | `knowledge_task` | Common rules only | 7.20 |
| `knowledge_relations` | `knowledge_relations` | Common rules only | 7.21 |
| `knowledge_history` | `knowledge_history` | Common rules only | 7.22 |
| `knowledge_create_thread` | `knowledge_create_thread` | Common rules only | 7.23 |
| `knowledge_create_reply` | `knowledge_create_reply` | Common rules only | 7.24 |
| `knowledge_create_task` | `knowledge_create_task` | Common rules only | 7.25 |
| `knowledge_task_from_thread` | `knowledge_task_from_thread` | Common rules only | 7.26 |
| `knowledge_update_task` | `knowledge_update_task` | Common rules only | 7.27 |
| `knowledge_task_state` | `knowledge_task_state` | Common rules only | 7.28 |
| `knowledge_update_task_state` | `knowledge_update_task_state` | Common rules only | 7.29 |
| `knowledge_attachments` | `knowledge_attachments` | Needs `attachments:read` | 7.33 |
| `knowledge_attachment_policy` | `knowledge_attachment_policy` | Needs `attachments:read` | 7.34 |
| `knowledge_check_attachment_batch` | `knowledge_check_attachment_batch` | Needs both `attachments:read` and `attachments:write` on the active project. The `operator` role includes both. A `reader` alone cannot check a batch. | 7.35 |
| `knowledge_attachment` | `knowledge_attachment` | Needs `attachments:read` | 7.36 |
| `knowledge_create_attachment` | `knowledge_create_attachment` | Needs `attachments:write` | 7.37 |

### Knowledge tools that were retired

| Old tool | New tool | What to do differently | Row |
| --- | --- | --- | --- |
| `knowledge_project` | `project_status` | Returns the revision and whether you may write | 7.13 |
| `knowledge_projects` | `project_list` | Lists only projects you may read | 7.14 |
| `knowledge_archive_project` | `project_archive` | Send `projectId` and `expectedRevision`. Needs `project:manage`, which no agent role has | 7.30 |
| `knowledge_restore_project` | `project_restore` | As for the archive | 7.31 |
| `knowledge_link_runtime` | None | There is no link to set. A registration belongs to one project. A person adds a repository with `registration_attach` or moves one with `registration_move` | 7.32 |

### Changed rules for Knowledge

- A `reader` role reads and an `operator` role writes. Old Knowledge grants have
  no effect.
- Send IDs exactly. Spaces around an ID are no longer removed.
- A title has at most 200 bytes and a body at most 65,536 bytes of UTF-8, so text
  with accented letters or emoji reaches the limit sooner.
- An archived project refuses writes.
- A write still returns the record under `value`, but without a `replayed` flag.

## Look up a resource

The five resource URIs keep their spelling, including the old
`worktree-switcher` scheme. Their content changed to the answers of the new
tools, and each read checks your rights.

| Old resource | New resource | What to do differently | Row |
| --- | --- | --- | --- |
| `worktree-switcher://projects` | Same URI | Holds the first page of `project_list`. Use the tool for more | 1.R |
| `worktree-switcher://capacity` | Same URI | Content of `capacity_read` | 1.R |
| `worktree-switcher://tests/queue` | Same URI | Content of `test_queue_read` | 1.R |
| `worktree-switcher://projects/{projectId}/status` | Same URI | Content of `project_status`. Use the project ID, not the registration ID | 1.R |
| `worktree-switcher://projects/{projectId}/worktrees` | Same URI | Content of `project_worktrees`. Use the project ID, not the registration ID | 1.R |

Send each URI without a query string. A registration without a project has no
resource of its own.

## Check what you may do

In `token` and `open` mode, a client has the full authority of the installation
and sees 137 tools. In `better-auth`, an agent sees 121. **A listed tool is not a
permission.** Each call is checked, and `session_describe` shows what you hold.
In `open` and `token` mode account and role tools appear in the list but return
`accounts_not_enabled`.

| Role for an agent | Allows |
| --- | --- |
| `reader` | Read status, logs, storage, configuration structure, tests, Knowledge and attachments |
| `operator` | Everything of a reader, plus claims, server control, tests, profile selection and writes to Knowledge and attachments |
| `secrets` | Read and write literal values and Vault entries |

The `executor` role is for remote workers. If a call is refused, name the missing
permission and ask a person for the role. Do not switch credentials, endpoints
or clients to get around the refusal. A force release or force stop is never
available through MCP.

## Claims, waits and retries

### Keep a claim

A claim belongs to the MCP session that acquired it.

1. Call `claim_acquire` with `registrationId`, the exact `worktreePath` and a
   short `reason`. `ttlSeconds` is 30 to 1800 and defaults to 1800. Keep the
   returned `claimId`.
2. Call `runtime_start` or `runtime_switch` if the task needs the server.
3. Call `claim_release` when you finish.

The controller can renew the claim for 15 minutes after the last accepted tool
call or resource read. Listing tools, pings and `claim_renew` itself do not count.
Automatic renewal never extends the claim beyond 45 minutes from that activity.
Once tracking stops, ordinary calls do not restart it. Call `claim_renew` before
expiry and keep doing so, or release the claim and acquire it again.

A server can run without a claim, but then others with server control may move or
stop it. Claim it before you rely on it.

A session ends one hour after its last use and after eight hours at most. Make
the first tool call or resource read within two minutes of connecting. A new
session cannot take over the claim of a lost one, even for the same account. Wait
until it expires, then claim again. Claims and test runs need such a session, and
a call without one gets `coordination_session_required`.

### Wait for changes

Call `project_wait` with `projectId`, or `test_run_wait` with `runId`. Send
`"unobserved"` as the first `cursor` to get an answer at once, then send the
cursor you got back. `timeoutMs` is 1 to 20000 and defaults to 10000. An answer
without a change is normal. Cursors of the old tool are not valid, and a session
may hold at most four waits.

### Retry a write

`idempotencyKey` is now optional. It has 1 to 128 characters from letters,
digits and `. _ : -`. Send one whenever a repeat would do harm. If a retry is
appropriate, use the **same key and the same input**. A different input under
that key gives `idempotency_conflict`.

- Keys from the old endpoint mean nothing here. Resolve uncertain writes before
  you switch.
- For claims and test runs, a key works only in the session that used it. To find
  a run after losing the answer, use the same credential and call
  `test_run_lookup_intent` with the original registration, worktree, preset,
  arguments and the key as `originalKey`.
- Never repeat an uncertain remote submit. Follow [Remote verification](#remote-verification).
- `capacity_set` and `test_queue_set` take no key.

### Read an error

An error has `category`, `reason`, `retry` and `effect`. It arrives as a tool
result with `isError`, or as a JSON-RPC error with code `-32000` and the same
fields in `error.data`. Handle both. Follow `retry`.

| `retry` | What to do |
| --- | --- |
| `retry` | Repeat the same call later |
| `reauthenticate` | Report that the credential or sign-in needs attention |
| `inspect_first` | Read the current state before you repeat a write |
| `none` | Change the request or ask for access |

`not_found` also covers things you may not see.

## Move an agent that follows the released skill

1. On the old controller, let queued runs finish, settle uncertain writes and
   release claims.
2. After the upgrade, have the operator change the address and the credential.
   Use the [agent skill](../skills/worktree-control/SKILL.md) from the package
   that runs the controller.
3. Call `session_describe`, then `project_list`. Note the project ID and the
   registration ID for the repository.
4. Find the exact worktree path with `project_worktrees`.
5. Claim if the task needs the server, then start or switch it as a separate
   step.
6. Replace the remaining names with the tables above.

These habits from the released skill no longer work.

| Released habit | Now |
| --- | --- |
| A claim starts or moves the server | Claim first, then call a server tool |
| `start: true`, `responseMode` and `leaseHeld` | Removed |
| Sending the reservation ID to start, restart or stop | Not accepted. The session holds the claim |
| Checking `runtimeAccess` for single actions | Check the permissions in `session_describe` |
| Reading status after a long pause to resume renewal | Call `claim_renew` |
| Reading output from the test run | Call `test_run_logs` |
| Asking for a `config:write` grant to change a timeout | Ask a maintainer to change it |
| Asking a dashboard user to cancel a run | Cancel it from the session that queued it, or ask a maintainer to stop it |

If the client shows no Worktree Control tools, report that the server is not
connected. Do not replace the missing tools with the CLI.

## From other versions

**`0.1.0` and `0.1.1`** have no tool names of their own. They lack the DEV Vault,
Godot Web, remote verification, test history and the task state tools. In
`0.1.0`, an open session renewed its claims for up to eight hours without any
activity. That no longer holds, so follow [Keep a claim](#keep-a-claim).

**Builds of `main` after `0.2.0`** use the old names with two additions that no
release has. Both carry over. The optional `worktreePath` of the preset list
works in `test_preset_list`, and the optional `args` of a test run works in
`test_run_enqueue`.
