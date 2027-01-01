---
audience: "authors of scripts and services that call the Worktree Control HTTP API"
last_reviewed: "2027-01-01"
source_of_truth: "replacement of every HTTP route and body action of 0.1.0, 0.1.1 and 0.2.0 in the unreleased authorization upgrade"
status: "active"
---

# HTTP migration

Look up the old route on this page to find what replaces it after the
[authorization upgrade](authorization-upgrade.md). The upgrade is not released.
Two more pages cover [MCP tools](authorization-mcp-migration.md) and
[CLI commands](authorization-cli-migration.md).

Every old `/api/...` route is gone, except the
[sign-in and status routes](#routes-that-stay). There is no compatibility mode.
Each action is now one operation with its own address.

- [Change every request](#change-every-request)
- [Installation and system routes](#installation-and-system-routes)
- [Project routes](#project-routes)
- [Routes that chose an action in the body](#routes-that-chose-an-action-in-the-body)
- [MCP and worker addresses](#mcp-and-worker-addresses)
- [Routes that stay](#routes-that-stay)
- [Operations without HTTP access](#operations-without-http-access)
- [Differences by old version](#differences-by-old-version)

`None` means that nothing replaces the old call. The last column gives the row
in the [operation dispositions](https://github.com/pioootrek/worktree-control/blob/166c0c57ff402befc2f6b5b0f98da0ddd5368117/docs/authorization-operation-dispositions.md#5-disposition-of-every-matrix-row),
which record the reason for each change. You do not need them to migrate. A dash
means that the rows are in the table of actions.

## Change every request

### Send a POST to the operation

Use the same host and port as before. Put the operation ID in the path and its
input in the body, without a wrapper around it.

```sh
curl --fail-with-body "$ORIGIN/api/operations/runtime.start" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: start-2027-01-01-a" \
  --data '{"registrationId":"REGISTRATION_ID","worktreePath":"/srv/app"}'
```

- Use `POST` for reads too. Another method answers `400` with the reason
  `method_not_allowed` and the header `Allow: POST`.
- Send `Content-Type: application/json` and a JSON object. Send `{}` when the
  operation takes no input. Unknown fields are refused.
- Do not add a query string or a trailing slash. Both answer `404`. Old query
  parameters are now body fields.
- Bodies are limited to 64 KiB. Operations that carry content, such as
  Knowledge writes and attachments, accept more.
- Success is always `200` with the result itself. Do not expect `201`, `202` or
  wrappers such as `{"project": ...}` and `{"ok": true}`.

### Use the right ID

| Old value | New field |
| --- | --- |
| `:id` in `/api/projects/...`, and `projectId` in the `/api/runtime/...` bodies and in Vault commands | `registrationId` |
| `projectId` in `/api/knowledge` and in export schedules | `projectId` |
| `reservationId` | `claimId` for claim operations, `reservationId` for `test_run.enqueue` |

A project can now have several registrations, one for each repository on this
machine. Call `project.list` once to see which project each registration belongs
to. `project.status` needs the `projectId`.

### Send the credential of your mode

| Mode | What to send |
| --- | --- |
| `open` | No credential. Any credential answers `401`. |
| `token` | `Authorization: Bearer` with the installation token (`wsi_...`) |
| `better-auth`, scripts | `Authorization: Bearer` with the token of an agent account (`wts_...`) |
| `better-auth`, browser | The session cookie, from the configured HTTPS origin |

Send one credential only. Two of them answer `401` with the reason
`mixed_credentials`. Replace the headers `X-Worktree-Control-Token` and
`X-Worktree-Switcher-Token` with `Authorization`. Pairing tokens, owner sessions
and the old agent and runtime credentials do not work in any mode. The `legacy`
mode is gone. See [Authentication](authentication.md#change-the-client) for how
to get a credential.

In account mode the role of the account decides what it may do. Agents cannot
manage accounts, roles or workers, approve memories or recover the Vault key. A
person needs a login from the last ten minutes to change any of these.

### Open a coordination session for claims and tests

These operations need a coordination session.

- `claim.acquire`, `claim.renew` and `claim.release`
- `test_run.enqueue` and `test_run.cancel`

Call `coordination.open` with `{}`. It returns `sessionId`, `secret` and
`expiresAt`. Send the secret in the header `Coordination-Session`, next to your
normal credential. Use it within two minutes. It then ends after one hour
without use or eight hours in total. `coordination.renew` and
`coordination.close` manage it.

Also send the header when you start, stop, switch or configure a server that you
have claimed, for example with `runtime.start` or `profile.select`. Another session with the same token
does not hold your claim. Only the session that queued a test run can cancel it.

### Move the idempotency key to a header

Send `Idempotency-Key` as a header, with 1 to 128 characters from `A-Z`, `a-z`,
`0-9` and `._:-`. An `idempotencyKey` or `operationId` of an old body is now an
unknown field. There are two exceptions. `backup.status` can look up a backup by
its key, and each entry of `knowledge.check_attachment_batch` keeps its own.

Use the same key only to repeat the same request after a lost answer. Reads
refuse the header with `idempotency_not_supported`. So do `capacity.set` and
`test_queue.set`, which you can simply repeat.

### Read the new errors

```json
{"error":{"category":"conflict","status":409,"reason":"idempotency_conflict","retry":"none","effect":null}}
```

Decide by these fields. There is no translated message any more.

| Status | Categories |
| --- | --- |
| 400 | `invalid_request` |
| 401 | `unauthenticated` |
| 403 | `forbidden`, `login_stale` |
| 404 | `not_found` |
| 409 | `conflict`, `claim_held`, `outcome_unknown` |
| 410 | `gone` |
| 413 | `payload_too_large` |
| 429 | `rate_limited` |
| 500 | `internal` |
| 503 | `busy`, `unavailable` |

| `retry` | What to do |
| --- | --- |
| `retry` | Send the same request again with the same key. Wait for `Retry-After` if it is present. |
| `reauthenticate` | Get a valid credential or sign in again |
| `inspect_first` | The change may have happened. Read the current state before you repeat it. |
| `none` | Change the request |

`effect` says whether a failed change took place. It is `not_started`,
`committed`, `unknown`, `cleanup_unconfirmed` or `null`.

An old route answers every method with `404` and this body.

```json
{"code":"not_found","error":"This API path does not exist. Operations are at /api/operations/{id}."}
```

It can answer `401` with the code `invalid_credential` instead when the request
carries a browser session, or in account mode an old token header or an
installation token. Neither answer means that the operation ran.

## Installation and system routes

| Old route | Method | Replacement | What changes | Row |
| --- | --- | --- | --- | --- |
| `/api/identity` | GET | `session.describe` | Also returns the mode and your permissions | 11.1 |
| `/api/identity/bootstrap` | POST | None | There is no owner to bootstrap. In account mode the operator creates the first administrator on the host with `worktree-control account` and `admin-role`. | 11.2 |
| `/api/identity/admin` | POST | See [its actions](#apiidentityadmin) | One operation for each action | - |
| `/api/runtime/read` | POST | See [its operations](#apiruntimeread) | Was for browser sessions only | - |
| `/api/runtime/mutate` | POST | See [its operations](#apiruntimemutate) | Was for browser sessions only | - |
| `/api/runtime/tests` | POST | See [its operations](#apiruntimetests) | Was for browser sessions only | - |
| `/api/runtime/configuration` | POST | See [its operations](#apiruntimeconfiguration) | Was for browser sessions only | - |
| `/api/knowledge` | POST | See [its operations](#apiknowledge) | The old `input` becomes the whole body | - |
| `/api/dev-vault` | POST | See [its operations](#apidev-vault) | No owner proof and no requests to approve | - |
| `/api/user-backups` | GET | `user_backup.overview` | | 10.1 |
| `/api/user-backups` | POST | See [its actions](#apiuser-backups) | One operation for each action | - |
| `/api/backups` | GET | `backup.overview` | | 9.1 |
| `/api/backups` | POST | See [its actions](#apibackups) | One operation for each action | - |
| `/api/mcp/diagnostics` | GET | `diagnostics.mcp` | Needs the administrator role in account mode | 13.1 |
| `/api/dashboard` | GET | `project.list`, `project.status`, `runtime.metrics`, `events.subscribe`, `session.describe` | No single answer holds everything. List the projects, then read the ones you need. | 2.5 |
| `/api/dashboard/live` | GET | `project.status`, `test_run.history_list`, `test_run.read`, `storage.read`, `capacity.read`, `test_queue.read`, `runtime.metrics`, `events.subscribe` | Call the operation for the section you read. `project.status` covers `runtime` and `reservation`. There is no `version`. Read again after each event. | 13.2 |
| `/api/metrics` | GET | `runtime.metrics` | `limit` and `cursor` move to the body | 6.10 |
| `/api/directories` | GET | `directory.browse` | `path` and `files` move to the body | 13.4 |
| `/api/events` | GET | `events.subscribe` | Still server-sent events, but sent by a `POST` with `{}`. Browser `EventSource` cannot do that, so read the stream with `fetch`. It ends after 30 minutes. Connect again and reread your data. | 13.3 |
| `/api/projects` | POST | `project.create`, `registration.attach` | `project.create` takes `name` and `registration`, which holds `repositoryPath`, `port`, `launchPreset` and `godotWeb`. To add a repository to an existing project use `registration.attach` with its `projectId`. | 2.1 |
| `/api/projects/:id` | DELETE | `registration.detach` | Needs `expectedMappingVersion` from `project.list`. The project and its Knowledge stay. Use `project.archive` to archive the project. | 2.2 |
| `/api/settings/capacity` | POST | `capacity.set` | Same `enabled` and `limit` | 6.5 |
| `/api/settings/test-queue` | POST | `test_queue.set` | Same `limit`. `shortRunSlot` is optional. | 6.7 |
| `/api/test-runs/:id` | GET | `test_run.read` | Send `runId`. Output is no longer included. Read it with `test_run.logs`. | 4.3 |
| `/api/test-runs/:id/cancel` | POST | `test_run.cancel`, `test_run.admin_stop` | `test_run.cancel` needs the session that queued the run. An administrator stops any run with `test_run.admin_stop` and a `reason`. | 4.5 |

## Project routes

Send the old `:id` as `registrationId` in every replacement, unless the table
says otherwise. To change configuration, stop the server first where the old
route required it.

| Old route | Method | Replacement | What changes | Row |
| --- | --- | --- | --- | --- |
| `/api/projects/:id/metadata/refresh` | POST | `project.worktrees`, `test_preset.list` | Each call reads the current state. Neither starts a storage scan. Use `storage.refresh` for that. | 2.3 |
| `/api/projects/:id/operation` | POST | See [its operations](#apiprojectsidoperation) | One operation for each action | - |
| `/api/projects/:id/reservation` | POST | See [its actions](#apiprojectsidreservation) | One operation for each action | - |
| `/api/projects/:id/tests` | POST | `test_run.enqueue` | Same `worktreePath` and `presetId`. Needs a coordination session. If you hold a claim on the worktree, send its ID as `reservationId`. | 4.2 |
| `/api/projects/:id/test-runs` | GET | `test_run.history_list` | Filters move to the body | 4.6 |
| `/api/projects/:id/test-runs/:runId` | GET | `test_run.summary` | Send only `runId` | 4.7 |
| `/api/projects/:id/test-metrics` | GET | `test_run.metrics` | Filters move to the body | 4.8 |
| `/api/projects/:id/test-run-comparison` | GET | `test_run.compare` | Send only `leftRunId` and `rightRunId` | 4.9 |
| `/api/projects/:id/godot-web` | GET | `godot_web.status` | | 5.2 |
| `/api/projects/:id/godot-web` | POST | `godot_web.configure` | Same `config`. Send `null` to remove it. | 5.1 |
| `/api/projects/:id/godot-web/rebuild` | POST | `godot_web.rebuild` | | 5.3 |
| `/api/projects/:id/tls` | POST | `config.tls_set` | Same `mode`, `keyPath`, `certPath` and `caPath` | 2.4 |
| `/api/projects/:id/environment` | POST | `config.environment_structure_set`, `config.environment_values_set` | [Names and values](#names-and-values-are-separate) are separate | 3.1 |
| `/api/projects/:id/environment-profiles` | POST | `profile.structure_save`, `profile.values_set` | [Names and values](#names-and-values-are-separate) are separate. `restart` is gone. Call `runtime.restart` yourself. | 3.3 |
| `/api/projects/:id/environment-profiles` | DELETE | `profile.delete` | Same `name` | 3.5 |
| `/api/projects/:id/environment-profile-selection` | POST | `profile.select` | Needs `name` and `expectedRevision` from `profile.list`. Never restarts the server. | 3.4 |
| `/api/projects/:id/test-environment-profiles` | GET | `test_profile.list` | Shows no values. Read them with `test_profile.values_read`. | 3.6 |
| `/api/projects/:id/test-environment-profiles` | POST | `test_profile.structure_save`, `test_profile.values_set` | [Names and values](#names-and-values-are-separate) are separate | 3.7 |
| `/api/projects/:id/test-environment-profiles` | DELETE | `test_profile.delete` | Same `name` | 3.8 |
| `/api/projects/:id/test-preset-timeouts` | POST | `preset.timeout_set` | Needs `worktreePath`, `presetId`, `timeoutMs` and `expectedRevision`. Send `null` as `timeoutMs` to clear it. | 3.10 |
| `/api/projects/:id/test-preset-profiles` | POST | `test_preset.assign_profile` | Needs `presetId` and `name`. Send `null` as `name` to clear it. | 3.9 |
| `/api/projects/:id/storage/refresh` | POST | `storage.refresh` | Same `worktreePath`. Read the result with `storage.read`. | 6.2 |
| `/api/projects/:id/storage/cache` | DELETE | `storage.cache_delete` | Same `worktreePath`, plus `"cache": "next"` | 6.3 |

### Names and values are separate

One old call that saved an environment is now two calls. Save the names first
with `variableNames`. Retained names keep their values, and a name that you leave
out is removed. Then send `values` with the literals you want to change. Use
`null` to unset a value. In account mode the two calls need different roles. The
`secrets` role covers values.

Both accept `expectedRevision`. The first call returns the new `revision`. Pass it
to the second one.

## Routes that chose an action in the body

These routes took an `action` or `operation` field. Drop that field and call the
operation from the table.

### `/api/identity/admin`

Roles and accounts exist only in account mode. In `open` and `token` mode the
replacements answer `503` with the reason `accounts_not_enabled`. Only a person
can call them.

| Old action | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `renew-owner` | None | There are no owner sessions. Sign in to an account. | 11.4 |
| `create-agent` | `account.create` | Send `{"kind": "agent"}`. It issues no token. | 11.5 |
| `list-agents` | `account.list` | Lists people too | 11.6 |
| `revoke-agent` | `account.disable` | Send `accountId` | 11.7 |
| `issue-agent-token` | `account.token_issue` | An agent has one token. A new one replaces it. The answer shows it once. | 11.8 |
| `list-agent-tokens` | `account.get`, `account.list` | Token details are part of the account | 11.9 |
| `revoke-token` | `account.token_revoke` | Send `accountId` and `tokenId` | 11.10 |
| `create-knowledge-project` | `project.create` | Send `name` without `registration` | 11.11 |
| `grant-knowledge` | `role.grant` | Choose a project role instead of permissions | 11.12 |
| `list-knowledge-grants` | `account.get`, `role.list` | `account.get` shows one account, `role.list` one project | 11.13 |
| `revoke-knowledge-grant` | `role.revoke` | Name the role to remove | 11.14 |
| `set-knowledge-role` | `role.grant` | `reader` and `operator` keep their names. `manager` becomes `maintainer`, which only a person can hold. | 11.15 |
| `list-knowledge-roles` | `role.list` | | 11.16 |
| `revoke-knowledge-role` | `role.revoke` | | 11.17 |
| `set-runtime-delegation` | None | Give the agent account a project role with `role.grant` | 11.18 |
| `revoke-runtime-delegation` | None | Remove the role with `role.revoke` | 11.19 |
| `list-runtime-access` | None | Roles are in `account.get` and `role.list` | 11.20 |
| `issue-runtime-credential` | None | An agent uses its account token from `account.token_issue` | 11.21 |
| `rotate-runtime-credential` | None | Issue the account token again with `account.token_issue` | 11.22 |

`role.grant` and `role.revoke` take `projectId`, `accountId`, `role` and the
`expectedRevision` from `role.list`.

### `/api/runtime/read`

| Old operation | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `list-projects` | `project.list` | Registrations are listed inside each project. Follow `nextCursor`. | 1.1 |
| `project-status` | `project.status` | Send the parent `projectId` from `project.list` | 1.2 |
| `list-worktrees` | `project.worktrees` | Send `registrationId` or `projectId` | 1.4 |

### `/api/runtime/mutate`

| Old operation | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `claim` | `claim.acquire` | `ttlSeconds` is optional, from 30 to 1800. It never starts the server. Call `runtime.start` afterwards. | 1.6 |
| `renew` | `claim.renew` | Send `claimId`. `ttlSeconds` is optional. | 1.7 |
| `release` | `claim.release` | Send `claimId`. The server keeps running. | 1.8 |
| `start` | `runtime.start` | Send no claim ID. The session header proves your claim. | 1.9 |
| `restart` | `runtime.restart` | As `start`, without `worktreePath` | 1.10 |
| `stop` | `runtime.stop` | As `restart`. The claim stays. | 1.11 |

### `/api/runtime/tests`

| Old operation | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `presets` | `test_preset.list` | `worktreePath` is optional | 4.1 |
| `enqueue` | `test_run.enqueue` | Needs a coordination session | 4.2 |
| `status` | `test_run.read` | Send `runId` and `"compact": true` | 4.4 |
| `cancel` | `test_run.cancel` | Needs the session that queued the run | 4.5 |
| `wait` | `test_run.wait` | Send `runId`, `cursor` and `timeoutMs` up to 20000 | 1.5 |

### `/api/runtime/configuration`

| Old operation | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `profiles` | `profile.list`, `profile.values_read` | `profile.list` shows names only. `profile.values_read` returns the values of one profile. | 3.2 |
| `select_environment_profile` | `profile.select` | Needs `expectedRevision` | 3.4 |
| `configuration` | `config.read`, `config.environment_values_read`, `test_preset.list` | `config.read` has the stored timeouts and no values. `test_preset.list` has the presets of a worktree. | 3.11 |
| `set_test_preset_timeout` | `preset.timeout_set` | Needs `expectedRevision` | 3.10 |

### `/api/projects/:id/operation`

| Old operation | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `start` | `runtime.start` | Same `worktreePath` | 1.9 |
| `restart` | `runtime.restart` | | 1.10 |
| `stop` | `runtime.stop` | An administrator can use `runtime.force_stop` under the claim of another session | 1.11 |
| `switch` | `runtime.switch` | Same `worktreePath` | 1.12 |

### `/api/projects/:id/reservation`

| Old action | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `acquire` | `claim.acquire` | Needs a coordination session. The claim now expires unless you renew it. `ttlSeconds` is optional, up to 1800. | 1.13 |
| `release` | `claim.release` | Needs the same session and `claimId` | 1.14 |
| `force-release` | `claim.force_release` | For administrators, not for agents. Send the `forceReleaseClaimId` from `project.status` as `claimId`. | 1.15 |

### `/api/knowledge`

Send the old `input` object as the whole body and move `idempotencyKey` to the
header. The rest of the input keeps its shape, except in the last three rows.

| Old operation | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `memories` | `knowledge.memories` | | 7.1 |
| `memory` | `knowledge.memory` | | 7.2 |
| `create_memory` | `knowledge.create_memory` | | 7.3 |
| `update_memory` | `knowledge.update_memory` | | 7.4 |
| `approve_memory` | `knowledge.approve_memory` | For people only, with a recent login | 7.5 |
| `archive_memory` | `knowledge.archive_memory` | | 7.6 |
| `restore_memory` | `knowledge.restore_memory` | | 7.7 |
| `supersede_memory` | `knowledge.supersede_memory` | | 7.8 |
| `search` | `knowledge.search` | | 7.9 |
| `task_context` | `knowledge.task_context` | | 7.10 |
| `check_context_export` | `knowledge.check_context_export` | | 7.11 |
| `export_context` | `knowledge.export_context` | | 7.12 |
| `threads` | `knowledge.threads` | | 7.15 |
| `reply` | `knowledge.reply` | | 7.16 |
| `thread` | `knowledge.thread` | | 7.17 |
| `replies` | `knowledge.replies` | | 7.18 |
| `tasks` | `knowledge.tasks` | | 7.19 |
| `task` | `knowledge.task` | | 7.20 |
| `relations` | `knowledge.relations` | | 7.21 |
| `history` | `knowledge.history` | | 7.22 |
| `create_thread` | `knowledge.create_thread` | | 7.23 |
| `create_reply` | `knowledge.create_reply` | | 7.24 |
| `create_task` | `knowledge.create_task` | | 7.25 |
| `task_from_thread` | `knowledge.task_from_thread` | | 7.26 |
| `update_task` | `knowledge.update_task` | | 7.27 |
| `task_state` | `knowledge.task_state` | | 7.28 |
| `update_task_state` | `knowledge.update_task_state` | | 7.29 |
| `attachments` | `knowledge.attachments` | | 7.33 |
| `attachment_policy` | `knowledge.attachment_policy` | | 7.34 |
| `check_attachment_batch` | `knowledge.check_attachment_batch` | Keys of the entries stay in the body | 7.35 |
| `attachment` | `knowledge.attachment` | | 7.36 |
| `create_attachment` | `knowledge.create_attachment` | | 7.37 |
| `project` | `project.status` | Returns the project and its registrations | 7.13 |
| `projects` | `project.list` | Returns archived projects too | 7.14 |
| `archive_project` | `project.archive` | Needs the `maintainer` role in account mode | 7.30 |
| `restore_project` | `project.restore` | Needs the `maintainer` role in account mode | 7.31 |
| `link_runtime` | None | A registration belongs to its project from the start. Use `registration.attach` to add one or `registration.move` to change its project. | 7.32 |

### `/api/dev-vault`

The old body held `command` and `proof`. Send only the fields of the operation,
with `registrationId` instead of `projectId`. Leave out `operationId`,
`environment` and the proof. In account mode the `secrets` role replaces
approval of single requests.

| Old operation | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `import` | `vault.import` | Send `name` and either `dotenv` or `values` | 8.1 |
| `update` | `vault.update` | `profileId` becomes `entryId` and `revision` becomes `expectedRevision`. Send changed `values` instead of `dotenv`. | 8.2 |
| `list` | `vault.list` | | 8.3 |
| `read` | `vault.read` | `profileId` becomes `entryId`. The answer contains the secret values. | 8.4 |
| `request` | None | Ask a maintainer for the `secrets` role | 8.5 |
| `requests` | None | There are no requests to list | 8.6 |
| `inspect-request` | None | There are no requests to inspect | 8.7 |
| `approve` | None | Grant the `secrets` role with `role.grant` | 8.8 |
| `reject` | None | There are no requests to reject | 8.9 |
| `revoke` | None | Remove the `secrets` role with `role.revoke` | 8.10 |
| `write` | `vault.update` | Same operation as `update` | 8.11 |
| `use` | None | Read the entry with `vault.read` if your role allows it | 8.12 |
| `audit` | `vault.audit` | | 8.13 |

### `/api/user-backups`

| Old action | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `save` | `user_backup.save` | The fields of `configuration` move to the top level. The server chooses the ID of a new schedule. Send `scheduleId` and `expectedVersion` to change one. Agents cannot own a schedule. | 10.2 |
| `status` | `user_backup.status` | Look up by `scheduleId`, not by key | 10.3 |
| `artifact` | `user_backup.artifact` | Same `executionId` | 10.4 |

### `/api/backups`

| Old action | Replacement | What changes | Row |
| --- | --- | --- | --- |
| `create` | `backup.create` | Send `{}`. Keep the returned `operationId`. | 9.2 |
| `preview` | `backup.preview` | Same `backupId` | 9.3 |
| `restore` | `backup.restore` | Same `backupId` and `confirmation` | 9.4 |
| `status` | `backup.status` | Send `operationId`, or `idempotencyKey` with `request` set to `create` or `restore` | 9.5 |

## MCP and worker addresses

| Old address | Method | Replacement | What changes | Row |
| --- | --- | --- | --- | --- |
| `/mcp` | All | `/mcp/operations` | Same host and port. The old address answers `410`. Tool names and resources changed too. See [MCP migration](authorization-mcp-migration.md). | 13.6, 1.R |
| `/remote-verification/v1/poll` | POST | `/api/operations/worker.poll` | Worker listener only. The old address answers `404`. | 12.5 |
| `/remote-verification/v1/report` | POST | `/api/operations/worker.report` | Worker listener only. The old address answers `404`. | 12.6 |

Do not write a client for the two worker operations. Their protocol has a new
version, so update Worktree Control on the controller and on every worker
together. Workers have no tokens of their own any more. They use the credential
of the mode, which in account mode is the token of an agent account. Register
each worker again with `worker.register` or `worktree-control worker register`.

## Routes that stay

| Route | Method | Purpose | Row |
| --- | --- | --- | --- |
| `/api/auth/status` | GET | Mode and whether sign-in is available, without a credential | 13.5 |
| `/api/auth/sign-in/email` | POST | Sign in with a password | 11.37 |
| `/api/auth/get-session` | GET | Read the browser session | 11.38 |
| `/api/auth/sign-out` | POST | Sign out | 11.39 |
| `/api/auth/change-password` | POST | Change your password | 11.40 |
| `/api/auth/two-factor/enable`, `/api/auth/two-factor/verify-totp` | POST | Set up and use one-time codes | 11.41, 11.42 |
| `/api/auth/passkey/generate-register-options`, `/api/auth/passkey/generate-confirm-options`, `/api/auth/passkey/generate-authenticate-options` | GET | Start a passkey step | 11.43, 11.45, 11.47 |
| `/api/auth/passkey/verify-registration`, `/api/auth/passkey/verify-confirmation`, `/api/auth/passkey/verify-authentication` | POST | Finish a passkey step | 11.44, 11.46, 11.48 |

Everything except the status route works only in account mode, for a browser on
the configured HTTPS origin. The dashboard uses these routes. They are not a way
to sign in a script. Dashboard files are also served as before.

## Operations without HTTP access

These operations exist, but no API address serves them. Run the command on the
host of the controller.

| Operation | Command | Controller |
| --- | --- | --- |
| `knowledge.project_export` | `worktree-control transfer export` | Running or stopped |
| `knowledge.project_import` | `worktree-control transfer import` | Running or stopped |
| `project.create_from_import` | `worktree-control transfer create` | Running or stopped |
| `backup.remote_rebind` | `worktree-control backup remote rebind` | Stopped |
| `worker.recovery_inspect` | `worktree-control remote-verification inspect` | Stopped |
| `worker.recovery_reconcile` | `worktree-control remote-verification reconcile` | Stopped |

The database upgrade, the change of mode and the installation token are also
handled only by CLI commands. So is a backup to a path that you choose, because
`backup.create` over HTTP refuses `path`. See
[CLI migration](authorization-cli-migration.md).

## Differences by old version

The tables list the routes of `0.2.0`. They also cover every route and action of
`0.1.0` and `0.1.1`, which had fewer.

- `0.1.x` had no `/api/auth`, `/api/runtime` or Vault routes, no Godot Web routes
  and no routes for test history, test metrics, comparison or preset timeouts.
- `0.1.x` had no actions for Knowledge roles or runtime credentials and no
  `task_state` or `update_task_state`. It had no remote workers.
- `0.1.0` also had no `/api/mcp/diagnostics`. It arrived in `0.1.1`.

Builds of `main` made after `0.2.0` have the same routes as `0.2.0`. They only
accept two more fields. Both keep their names in the replacements.

- `args` when you queue a test. Send it to `test_run.enqueue`.
- `shortRunSlot` in the test queue settings. Send it to `test_queue.set`.
