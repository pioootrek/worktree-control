---
audience: "people running Worktree Control and choosing how callers authenticate"
last_reviewed: "2027-01-02"
source_of_truth: "authentication modes, identities, optional account mode and protected recovery for the 0.2.0 release candidate"
status: "active"
---

# Authentication

To upgrade with the unreleased integration build, recover an interrupted
upgrade or return to a previous release, follow the
[authorization upgrade guide](authorization-upgrade.md). This page keeps the
detailed reference.

This guide describes the `0.2.0` release candidate. It covers the three
authentication modes, owner and agent identities, the optional individual
account mode and the protected recovery commands. For upgrading a `0.1.1`
installation, read [Upgrade from 0.1.1 to 0.2.0](package-trial.md#upgrade-from-011-to-020)
first. Implementation history and internal contracts are kept in the
[authentication reference](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication-reference.md).

Sections marked **integration branch** describe the unreleased authorization
changes. On that branch, use [account administration](#manage-accounts-integration-branch)
for people and agents, [enrollment and recovery](#enroll-or-recover-a-human-account-integration-branch)
for human sign-in, [agent tokens](#manage-agent-tokens-integration-branch)
for agent sign-in and [role administration](#manage-roles-integration-branch)
for access. The [upgrade](#owner-accounts-at-upgrade) converts old
owners to human accounts. The release candidate's instructions for owner
sessions, issuing agent credentials, Knowledge grants and roles, runtime delegations and provider
membership commands no longer apply on the integration branch. See the
[list of retired commands](#retire-owner-sessions-integration-branch) and
[replacement MCP reads](#project-resources-on-mcp-integration-branch).
For browser and CLI changes, see
[project and identity reads](#replace-old-browser-and-cli-reads-integration-branch)
and [Knowledge content](#use-knowledge-content-integration-branch).
If an MCP client is configured with `/mcp`, start with
[Move MCP clients from `/mcp`](#move-mcp-clients-from-mcp-integration-branch).
The integration branch also has no `legacy` mode. Before upgrading an
installation that still uses it, read
[Convert a legacy installation](#convert-a-legacy-installation-integration-branch).

## Describe local authority (integration branch)

`worktree-control session describe` prints the local operator's authority as
JSON. It requires no token. With a running controller it uses the private unix
socket, reporting listener `unix`:

```bash
worktree-control session describe --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
```

After stopping that same example controller, the identical command acquires the
singleton lock and reads offline, reporting listener `offline`:

```bash
worktree-control session describe --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
```

Use directories of an existing synthetic installation, or substitute your own
installation directories. The lock selects the path; there is no path-selection
flag. A taken lock with an unavailable socket fails with exit 1 and never opens
the database offline. All three supported modes report operator authority.
An installation still stored in [`legacy` mode](#convert-a-legacy-installation-integration-branch)
is refused until it is upgraded. Success exits 0. Operations
failures print public category, reason and retry fields as JSON on stderr.
Offline output is committed to the process's stdout stream inside the admitted
phase and drains asynchronously; the socket path writes after validating the reply.
Slow or late readers receive the complete JSON and exit 0, with no drain deadline.
The process stays alive for pending writes; offline cleanup drains and closes the
store, then releases the lock without waiting for stdout to flush.
A stdout whose reader has gone away, or a failing stdout stream, exits 1 with
`unavailable / output_unavailable` in that error envelope, without a stack
trace; if stderr is also closed, exit 1 is silent. Node replaces a standard
descriptor that is already closed when the process starts with the null
device, so that case succeeds and prints nothing. If a pipe closes
mid-write, a consumer may receive truncated JSON on stdout; the command exits 1
with the sanitized error on usable stderr.
See the [error mapping](authorization-contract.md#mounted-cli-boundary-d1a-8b).

## Keep an operator session (integration branch)

Use the running controller's private unix socket for a sequence of project
reads. In this example the project list establishes first use.

```bash
worktree-control session open --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
worktree-control projects list --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
worktree-control session renew --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
worktree-control session close --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
```

Open saves the secret in `operator-session.json` in the private state
directory, with permissions `0600`. Keep that file private. The controller
checks the installation, active mode and policy generation on each bound
request. Close removes the matching file after confirmation. The three
lifecycle commands require an online controller. Offline project reads
ignore this file, and `session describe` works independently of it.

Use a session within two minutes of opening it. Renewal alone cannot
extend this first deadline. After first use the idle window is one hour,
subject to an eight-hour lifetime from open. A replacement session has a
new identity and cannot inherit another session's claims.

After an interrupted command, first check that no command is changing
the file. A leftover empty `.operator-session.lock` directory in the state
directory can then be removed. Leave the controller lock alone. A crash
during publication can leave a second name for the same file. Check
ownership and inode before removing the matching `.operator-session-*.tmp`
alias. The CLI refuses files with extra links, unsafe permissions or a
malformed record. Never print the file contents to diagnose a refusal.

An expired session or a change of installation can also leave a valid
file that the controller refuses. Check the selected state directory and
the running installation first. If you have confirmed the session is
obsolete and no command is using the file, remove only the obsolete
`operator-session.json` and run `session open` again. Removing a local file
does not close a live session on a controller.

## Describe authority through each listener (integration branch)

These requests use an existing synthetic installation. Set `WTC_API` and
`WTC_MCP` to its API and MCP origins, and `WTC_WORKER` to its HTTPS worker
origin. Read the installation token in token mode, or an agent token in better-auth
mode, without echo. Keep secrets out of shell history; do not replace the
placeholder by typing a token into an assignment. Open mode omits the Authorization header entirely; supplying a token
there refuses `credential_in_open_mode`.

```bash
WTC_API='http://127.0.0.1:4310'
WTC_MCP='http://127.0.0.1:4311'
WTC_WORKER='https://127.0.0.1:4312'
# Press Enter in open mode. Otherwise enter the installation or agent token.
IFS= read -r -s -p 'Bearer token (empty for open mode): ' WTC_BEARER
printf '\n'
WTC_HEADER_FILE=$(mktemp)
chmod 600 "$WTC_HEADER_FILE"
trap 'rm -f -- "$WTC_HEADER_FILE"; unset WTC_BEARER WTC_HEADER_FILE' EXIT
if [[ -n $WTC_BEARER ]]; then
  printf 'Authorization: Bearer %s\n' "$WTC_BEARER" > "$WTC_HEADER_FILE"
fi
unset WTC_BEARER
```

These Bash examples assume curl 7.76.0 or newer (`--fail-with-body`). Its
[7.76.0 header manual](https://github.com/curl/curl/blob/curl-7_76_0/docs/cmdline-opts/header.d)
supports `-H @file` (available since 7.55.0). The private header file keeps the
secret out of curl's argument list and leaves stdin available for MCP JSON.
After the last request, run `rm -f -- "$WTC_HEADER_FILE"; unset WTC_HEADER_FILE`;
the exit trap also removes it when the shell exits.

API bearer (`operations-api-${mode}` in the installed RBAC script):

```bash
curl --fail-with-body "$WTC_API/api/operations/session.describe" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' --data '{}'
```

A missing token in token/account mode refuses `credential_required` (401).
The token-mode response has this shape; permission arrays and project IDs depend
on the fixture. The account-mode agent has `actor.kind: "agent"`, its own
`accountId`, `fullAuthority: false` and fresh login `unavailable`.

```json
{"actor":{"kind":"installation","accountId":null},"mode":"token","listener":"api","fullAuthority":true,"installationPermissions":["accounts:manage"],"projects":[{"projectId":"example","permissions":["project:read"]}],"projectsTruncated":false,"freshLogin":{"state":"exempt","validUntil":null}}
```

Arrays above are abbreviated examples, not the complete installation permission
set. Refusals use a closed envelope, for example:

```json
{"error":{"category":"unauthenticated","status":401,"reason":"credential_required","retry":"reauthenticate","effect":null}}
```

For a provider cookie, sign in through the configured HTTPS browser origin in
better-auth mode, then run this in that origin's developer console. The browser
sends its existing secure, HttpOnly session cookie and canonical Origin. Do not
copy a cookie into a curl command. The installed provider acceptance step
`public-packaged-login-and-transport-denial-matrix` performs this login and POST.

```javascript
await (await fetch('/api/operations/session.describe', {
  method: 'POST', credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json' }, body: '{}'
})).json()
```

The DTO has `actor.kind: "human"`, the account ID, `mode: "better-auth"` and
`listener: "api"`; fresh login reports `satisfied` with an ISO `validUntil`, or
`stale`. An expired or signed-out cookie refuses `invalid_credential` (401).
A wrong Origin refuses `origin_forbidden` (403), verified by the installed
`public-packaged-login-and-transport-denial-matrix` step. Signed-out cookies are
verified by installed `logout-and-ordinary-restart`. Expiry is verified by
`session expired: unauthenticated at admission, before the effect and at release`
in `provider-session-verifier.test.ts`, not by the installed script. Adding a bearer to the cookie
refuses `mixed_credentials`, even if the cookie is invalid.

The private admin socket accepts the machine operator without a credential
(`operations-unix-${mode}`). Use the controller's actual state directory:

```bash
curl --fail-with-body --unix-socket /tmp/wtc-example/state/admin.sock \
  http://localhost/api/operations/session.describe \
  -H 'Content-Type: application/json' --data '{}'
```

The same DTO has `actor: {"kind":"operator","accountId":null}`, the active
mode, `listener: "unix"`, `fullAuthority: true` and fresh login `exempt`.
A supplied bearer refuses `credential_on_local_listener` (401). Browser headers
refuse `browser_headers_on_unix`; a recognized provider cookie refuses
`provider_cookie_not_supported`. All three unix refusals are verified by
installed `operations-unix-${mode}`. Filesystem access failures occur before HTTP.

The configured worker listener requires TLS. Point `--cacert` to the fixture CA
that signed its certificate (`operations-worker-${mode}`); do not disable
certificate verification:

```bash
curl --fail-with-body --cacert /tmp/wtc-example/worker-ca.pem \
  "$WTC_WORKER/api/operations/session.describe" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' --data '{}'
```

The DTO has `listener: "worker"`, the active mode and installation authority in
open/token modes, or the agent's authority in better-auth mode. Missing credentials
refuse `credential_required` outside open mode. A worker token of an earlier
release refuses `credential_not_accepted_here` in token mode and
`invalid_credential` in better-auth mode; provider cookies refuse `provider_cookie_not_supported`. All
are verified by installed `operations-worker-${mode}`.

The same listener serves `worker.poll` and `worker.report` to remote
verification workers, with the credentials above.
[Connect a worker](remote-verification-plan.md#connect-a-worker-integration-branch)
describes registration, the worker's configuration and credential file and the
log codes.

> **Open mode and an exposed worker port.** In `open` mode this request needs no
> credential, so anyone who can reach the worker port and complete TLS receives
> the installation's authority description, including up to 500 project IDs
> with their permissions (no names, paths, secrets or history), and can also
> take and report work as any registered worker. The controller therefore
> refuses to start in `open` mode with a worker listener on anything but
> `127.0.0.0/8` or `::1`. To accept the exposure, set
> `"acknowledgeOpenModeExposure": true` in the `listener` of the remote
> verification configuration; otherwise use `token` or `better-auth` mode. See
> [the worker boundary](authorization-contract.md#mounted-worker-boundary).

MCP uses a separate port and the exact `/mcp/operations` path. Each POST
authenticates independently. A successful initialize returns a secret
`Mcp-Session-Id` header. Let the SDK send it with subsequent requests and
use DELETE on the same endpoint to close the session. Keep the header out
of debug logs. A disconnect alone leaves the session open.

Use a tool or read a project resource within two minutes. Listing tools,
listing resources and sending pings leave that first deadline unchanged.
After first use, a qualifying request or a bound ping can extend the
deadline to one hour from now, up to eight hours from initialization.
After expiry, initialize again. If a write lost its reply, check the
outcome before deciding whether to submit another write.

MCP sessions share 64 places, with up to 32 per account in
account mode. In token and open modes, all callers share one installation
allowance of 32. Initialization also has a burst limit of eight per owner
and sixteen overall. The controller restores one attempt every ten seconds
per owner and one every five seconds overall. Follow `Retry-After` on
refusal. A closed or revoked session can still occupy a place while its
last request finishes. [MCP diagnostics](mcp-diagnostics.md#shared-mcp-capacity)
show how many places are taken.

The following raw requests demonstrate that listing tools and describing
authority also work without presenting the handle. They discard the
initialize header, so the unused session expires after two minutes.
The installed RBAC script exercises these messages in `describe-rpc-${mode}`
and also uses the SDK client.

```bash
curl --fail-with-body "$WTC_MCP/mcp/operations" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' --data-binary @- <<'JSON'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"authority-example","version":"1"}}}
JSON
curl --fail-with-body "$WTC_MCP/mcp/operations" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' --data-binary @- <<'JSON'
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
JSON
curl --fail-with-body "$WTC_MCP/mcp/operations" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' --data-binary @- <<'JSON'
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"session_describe","arguments":{}}}
JSON
```

Replies retain JSON-RPC `id`. Initialize returns `result.protocolVersion` and
server capabilities. The list includes `session_describe`, the three project
reads and the [Knowledge content tools](#use-knowledge-content-integration-branch)
available to the caller. The installation also sees
[account tools](#manage-accounts-integration-branch).
Call returns the DTO in `result.structuredContent`, plus its JSON text in
`result.content`, with `listener: "mcp"`. Missing credentials refuse
`credential_required` before SDK dispatch (installed `describe-rpc-${mode}`).
Legacy secret header names always
refuse `legacy_credential`, even when their value is a valid token. Tool argument
refusals appear in a tool result with `isError: true`; release refusals after SDK
construction use JSON-RPC error `-32000` with the public error in `error.data`.
Tool-argument refusals are verified by `describe-rpc-${mode}` in the installed
script and `returns safe tool refusals without losing operations reasons` in
`mcp-request-adapter.test.ts`. Post-SDK release refusals are verified by
`post-SDK-buffer release rechecks %s` in `http-boundary-conformance.test.ts`,
not by the installed script.

The [local CLI examples](#describe-local-authority-integration-branch) above run
the same command through the socket while the fixture controller owns the lock,
and offline once it stops. Installed steps `operations-unix-${mode}` compare the
CLI output with the socket DTO; `operations-offline-${mode}` checks operator,
listener and mode offline. The common socket refusal is `admin_socket_missing`
(exit 1, no offline fallback). An older database offline reports the existing
`upgrade_required` diagnostic and `nextStep: "upgrade inspect"`; the installed
`upgrade-required-offline-session-describe` step verifies it on the released
baseline. CLI accepts no token or path-selection switch.

Verification mapping covers request bytes and response semantics with dynamically
allocated fixture ports, paths and secrets. The scripts use Node HTTP/TLS clients
and the installed CLI, so the shell's curl executable itself is not under test.
See the complete [gate evidence and artifact matrix](authorization-gate-evidence.md).

## Read projects through each listener (integration branch)

The first project read family (D2a) is `project.list`, `project.status` and
`project.worktrees`. It is served on the API listener, the private unix socket,
MCP and the CLI. The HTTPS worker listener does not serve it in any mode; such a
request is refused with `operation_not_found` (404). Use the same synthetic installation,
`WTC_API`, `WTC_MCP` and private header file as in the
[previous section](#describe-authority-through-each-listener-integration-branch).
A project is a Knowledge project; its registrations carry the port, runtime phase
and worktree. A project with no registration has an empty list.

```bash
curl --fail-with-body "$WTC_API/api/operations/project.list" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' --data '{"limit":50}'
curl --fail-with-body "$WTC_API/api/operations/project.status" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' --data '{"projectId":"example"}'
curl --fail-with-body "$WTC_API/api/operations/project.worktrees" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' --data '{"projectId":"example"}'
```

`project.list` returns `{"items":[...],"nextCursor":null}`. It filters items before
pagination; pass `nextCursor` back as `cursor` for the next page (`limit` 1 to 100,
default 50). Each item has `projectId`, `name`, `status` (`active` or `archived`),
up to 16 `registrations` sorted by ID and `registrationsTruncated`. A registration
lists `registrationId`, `mappingVersion`, `name`, `port`, `phase`, `worktreePath` and `claim`
(`none`, `own` or `other`). A live claim adds `claimWorktreePath`, which
can differ from the selected or running worktree.
A registration without a project appears only to full authority, as an item with
`projectId: null`.

`project.status` adds the project's Knowledge `revision`, whether the caller may
write Knowledge there (`writable`), and per registration `selectedWorktreePath`,
`startedAt`, `managedServer` and `failure`. `failure` tells why a server in the
phase `failed` is not running: a `code`, and with `logs:read` the redacted
`details`. `repositoryPath` and `launch` (executable and arguments) appear only
with `config:read` on the project. `claimHolder` appears only with `claims:manage`
and an active claim, and names only the holder (`kind`, `accountId`), never the
claim's reason or times. An authorized holder sees the ID, path and expiry
in `ownClaim`. A human administrator on API or unix can see another
session's `forceReleaseClaimId`. For parentless registrations the claim action
fields and the placement, `failure` and `repositoryPath` appear on the list instead. `{"compact":true}` returns the list's registration
entries instead. When `registrationsTruncated` is true, call `project.status`
with the same project ID and the last registration ID in `afterRegistrationId`.
Repeat until the flag is false. Use `--after-registration-id` in the CLI.
Each page reflects the current assignments and permissions.

`project.worktrees` discovers Git worktrees on every call. For
each registration it returns `discovery` (`complete`, `partial` when Git could
not read a tree's status within 6 s of the call's start, or `unavailable`) and
up to 64 worktrees in total with
`path`, `branch`, `head`, `shortHead`, `detached`, `locked`, `prunable` and
`dirty` (null when its status could not be read).
To read one registration, also one without a project, send
`{"registrationId":"..."}` instead of the project ID. When its
`worktreesTruncated` is true, repeat the call with the last path returned in
`afterWorktreePath`. `"insights":true` adds the last commit, merge state,
default-branch flag and last launch of each tree; null means unknown, not "no".

An account with no role on any project gets an empty list. A hidden project and a
missing project both refuse `resource_not_found` (404). A project visible only
through `secrets` or `executor` refuses `permission_denied` (403). The installed
RBAC script verifies this in `project-reads-${mode}` with the account-mode agent,
which holds no role after the upgrade's authority reset. In the same lane the
upgraded owner, signed in with a provider cookie, holds the installation `admin`
role and reads every project, while the agent's read of the same project is
refused.

The script reads real Git repositories. In the released-baseline lane, 0.1.1
registers two repositories, and its agent links each one to a Knowledge project
with `link_runtime`. The first repository has `main` and a linked, modified
`feature` worktree. The second belongs to a neighbouring project. Every
`upgrade inspect` passes both links as accepted `links` decisions: the first
upgrade, the repeated upgrade after a raw database rollback, and the upgrade
after each 0.1.1 backup restore. The script then checks the registrations'
parents. Permitted callers read each project's exact worktrees (path, branch,
head and dirty state) and nothing of the other project: installation authority
over HTTP and MCP, the local operator through the CLI socket, and the admin
cookie. Callers without a role get, for both existing projects, the same
refusal as for a missing project, and no answer contains a fixture path.
In the fresh lane the operator creates both projects and attaches their
repositories through the project commands. Each registration has a parent
from creation. Before the first admin grant, the human account sees no
projects. A registration left without a parent by an upgrade appears as
a separate `projectId: null` item to callers with full authority only.

To give an account read access to a single project, [grant the project
role](#manage-roles-integration-branch) `reader`. Check the result using that
account's session or agent token. The private unix socket always acts as
the local operator and can read all projects. The installed package test
grants an agent `reader` and checks over the API and MCP that it sees just
that project and its worktrees. In both lanes the neighbouring project
gives the same response as a missing project.

Over MCP, `tools/list` includes `project_list`, `project_status`,
`project_worktrees` and `project_wait`. Call a project tool with the same
arguments as the HTTP body:

```bash
curl --fail-with-body "$WTC_MCP/mcp/operations" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' --data-binary @- <<'JSON'
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"project_list","arguments":{"limit":50}}}
JSON
```

For `project_list`, `project_status` and `project_worktrees`, an application
refusal gives a tool result with `isError: true` and the public error in
`structuredContent`. If authority changes after the SDK prepares the reply,
the caller receives a JSON-RPC error carrying the fresh public error.
[`project_wait`](#wait-for-a-project-change-integration-branch) uses
JSON-RPC errors for application refusals as well. A targeted project call
reads neither `session describe` nor the full project list. A call the MCP SDK
refuses, for example without `text/event-stream` in `Accept` or with an
unsupported `Mcp-Protocol-Version`, gets the SDK's error and runs no project
read or Git discovery. The CLI commands below use the private socket
while a controller owns the lock. They also work offline, where every
registration reports `phase: "stopped"`.

```bash
worktree-control projects list --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
worktree-control projects status example --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
worktree-control projects worktrees example --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
worktree-control projects worktrees --registration-id example-app --insights --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
```

### Manage projects and registrations (integration branch)

A project holds Knowledge and roles. A registration connects one repository
on this machine to a project. Use the project ID to grant access, archive
or restore. Use the registration ID to move or detach that repository.

In the [dashboard](dashboard.md), open the project list at the top and
select **Manage projects**. You can also find the command in the palette
(`Ctrl+K`, or `⌘K` on a Mac). Select a project to add a repository or
change its status. To detach a registration, you can also open it in
**Configuration** and select **Detach registration**. To move a repository,
choose **Move** beside its registration and check both project names.
For a registration without a parent, choose **Assign to a project**.
If the mapping changes while the dialog is open, review the new owner
before choosing **Use the current state**. You still have to confirm
the change. If the result is uncertain, check the refreshed list before
trying again. Within the same dialog session, retrying the same change
reuses its key while the outcome remains uncertain, even if an intervening
attempt reports that the operation is still in progress or the controller
is busy. Closing the dialog discards the key for that attempt.

The local operator can create a project with or without a repository.
For example, in a disposable installation with a Git repository at
`/tmp/wtc-example/game`, the following commands create a project with
one registration and show its IDs.

```bash
worktree-control projects create --name Game --repository /tmp/wtc-example/game --preset none --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
worktree-control projects list --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
```

Omit both `--repository` and `--preset` to create only the project.
Use `projects attach PROJECT_ID --name NAME --repository PATH` for another
repository. For a Godot Web registration, use `--preset godot-web` and
optionally `--godot-web-config FILE`. The CLI accepts up to 64 KiB of
UTF-8 JSON in this file. Without `--port`, the controller selects a port
from 3000 through 3999. Registration does not start a development server.

| Former entry point | Operation | Operator command after `worktree-control projects` |
| --- | --- | --- |
| `identity create-knowledge-project`, `/api/identity/admin` | `project.create` | `create --name NAME` |
| `project add`, `POST /api/projects` | `project.create` | `create --name NAME --repository PATH` |
| `archive_project`, `restore_project` | `project.archive`, `project.restore` | `archive PROJECT_ID --expected-revision N`, `restore PROJECT_ID --expected-revision N` |
| `link_runtime` with a new repository | `registration.attach` | `attach PROJECT_ID --name NAME --repository PATH` |
| `link_runtime` with an existing registration | `registration.move` | `move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N` |
| `project remove`, `DELETE /api/projects/ID` | `registration.detach` | `detach REGISTRATION_ID --expected-mapping-version N` |

Use the [operation inputs](authorization-contract.md#project-and-registration-writes-d3-3)
on the API and on `/mcp/operations`. The MCP tool names use underscores,
for example `registration_move`. Creating a project requires
`projects:create`. The other actions require `project:manage`. A move
requires it on both projects. Only full authority can act on a registration
without a parent. The destination must be active.

Before making a change, read `projects status PROJECT_ID`. Archive and
restore use the project's `revision`. Move and detach use the registration's
`mappingVersion`. For a parentless registration use `projects list`.
If the version is null, the registration has no usable stamp. Do not guess
a value. On a conflict, refresh and check which project owns the repository
before deciding whether to repeat the action.

Stop the server separately and let pending work finish before moving
or detaching. **A move transfers access to historical Vault data, test
history and storage samples with the registration.** A Vault blocks
detachment. Detaching removes registration data including test runs.
It preserves the project, grants, Knowledge and Knowledge history.
Archive the project separately if needed.

If cleanup of a remote test is still unconfirmed, the controller and
offline CLI both refuse to move or detach its registration. If the
local run is missing and ownership is unclear, the refusal applies to
all registrations. A configured worker can collect a local result once
the run has finished and its cleanup report is final. Collection happens
on a subsequent poll or when the worker next starts. Restarting the
controller alone cannot collect the result without that worker.

For online retries supply `--idempotency-key KEY` on the first attempt
and reuse it with exactly the same command. Offline writes cannot use
a key. Check the current state before repeating an unkeyed command
whose answer was lost.

### Project resources on MCP (integration branch)

Point the MCP client at `/mcp/operations` for identity and project reads.
Use `session_describe` for authority and `project_list` for discovery. They
replace `get_identity` and `list_projects`. `get_project_status` and
`get_project_status_compact` become `project_status`, with `compact: true`
for the shorter view. `project_worktrees` replaces `list_worktrees`. The
three project resources are served on the same endpoint.

**Scoped agents in token mode lose project discovery.** In this mode
`/mcp/operations` accepts only the installation token. It rejects a scoped
`wts_` token with `credential_not_accepted_here`. Keep the installation token
private. Claims, server control and [test runs](#run-tests-integration-branch)
are also available only through the operations endpoint. For agents in
account mode, use a [Better Auth agent token](#manage-agent-tokens-integration-branch)
and [grant a project role](#manage-roles-integration-branch) with `project:read`.

| Resource URI | JSON in the text of the single content item |
| --- | --- |
| `worktree-switcher://projects` | First page of `project.list` |
| `worktree-switcher://projects/{projectId}/status` | Detailed `project.status` |
| `worktree-switcher://projects/{projectId}/worktrees` | `project.worktrees` grouped by registration |

Use the project ID from the list verbatim. Each resource read checks current
access. For example, a saved URI stops working when the reader loses access.
Resource failures carry the public error in JSON-RPC `error.data`. A tool
call and a resource read return the same project fields.

`resources/list` includes the root on the first page and two addresses for
each readable project, including archived projects. Follow `nextCursor`
until it is absent. To page through the project data itself, pass the
cursor from `project_list` back to that tool. The resource URI takes no
query parameters. A registration with a null project ID has no individual
resource URI.

For a registration without a parent, full authority can use
`test_preset_list` to identify worktree paths.

### Reserve and operate a server (integration branch)

Use one session on `/mcp/operations`. Take the **registration ID** from
`project_status` and the exact path from `project_worktrees`. A project
can have several registrations. Each has a separate server and claim.

1. To reserve the worktree, call `claim_acquire` with `registrationId` and
   `worktreePath`. Save the returned `claimId`. The server stays as it was.
   You need `claims:manage` to acquire, renew or release.
2. To start it, call `runtime_start` with the same registration and path.
   Use `runtime_switch` to move to another discovered path. It moves your
   claim too. `runtime_restart` and `runtime_stop` take the registration ID
   and preserve any claim. These four calls need `runtime:control`.
   They also work without a claim while the slot is empty.
3. Use `claim_renew` or `claim_release` with `registrationId` and `claimId`
   on the acquiring session. A second session of the same account has no
   holder rights. Releasing leaves a running server up.
4. Read resource samples with `runtime_metrics`. Pass `nextCursor` as
   `cursor` to read another page.

Supply a distinct `idempotencyKey` for each write and reuse it only to
retry that intent. Acquire and renew accept `ttlSeconds` from 30 to 1800,
default 1800. MCP can renew under current authorization for up to 15
minutes after qualifying activity. Discovery and keepalive do not count.
Closing the session stops renewal. An abandoned claim expires within
45 minutes of the last activity.

On HTTP use the same operations with dotted names under
`POST /api/operations/`, for example `claim.acquire` and `runtime.start`.
On the online CLI, first open an operator session with `session open`.
Use the same operator session file throughout. For example, with the
registration ID and path in shell variables, run these commands in order.

```sh
worktree-control claim acquire "$registration" --worktree "$path"
worktree-control runtime start "$registration" --worktree "$path"
worktree-control runtime stop "$registration"
worktree-control claim release "$registration" --claim-id "$claim"
```

Set `claim` to the ID returned by the first command. The dashboard and
online CLI also support two separate administrator actions.
`runtime force-stop` stops a verified managed process and preserves the
claim. `claim force-release` releases the named claim and preserves the
process. Neither action is available on MCP.

While a claim is live, use the holding session for configuration changes.
Legacy test admission cannot prove session ownership. Release the claim
before using it. The older reservation tools and `/api/runtime/mutate`
are retired on this branch.

### Configure a registration (integration branch)

Use the same `registrationId` and coordination session for configuration
and server control. You can also write without a claim while the slot is
empty. Another tab or connection of the same account has its own session.

| Task | MCP tools on `/mcp/operations` | Required permission |
| --- | --- | --- |
| Inspect launch settings, TLS paths, variable names, profiles and assignments | `config_read`, `profile_list`, `test_profile_list` | `config:read` |
| Change TLS or the selected environment's variable names | `config_tls_set`, `config_environment_structure_set` | `config:write` |
| Create, edit or remove profiles | `profile_structure_save`, `profile_delete`, `test_profile_structure_save`, `test_profile_delete` | `config:write` |
| Read literal values | `config_environment_values_read`, `profile_values_read`, `test_profile_values_read` | `secrets:read` |
| Change literal values | `config_environment_values_set`, `profile_values_set`, `test_profile_values_set` | `secrets:write` |
| Select a development profile | `profile_select` | `profiles:select` |
| Discover test presets | `test_preset_list` | `tests:read` |
| Assign a profile or set a timeout | `test_preset_assign_profile`, `preset_timeout_set` | `config:write` |

For example, to create a development profile, call `profile_structure_save`
with `registrationId`, `name` and the complete `variableNames` list.
Retained names keep their values. New names start unset. Send a separate
`profile_values_set` with the same registration and profile name and a
`values` object. Omit a key to keep its value, use `null` to unset it or
`""` to set an empty string. Only the explicit values reads return literals.
Each write accepts its own `idempotencyKey`. If a response is lost, retry
the same input with the same key.

When editing a snapshot, send its `revision` as `expectedRevision` with
`profile_structure_save`, `test_profile_structure_save`,
`config_environment_structure_set` or `config_environment_values_set`.
For active values use the revision from `config_environment_values_read`.
If another session changes the configuration or selects a different profile,
reload and review the edit before trying again. Omit the revision only for
an intentional write without a prior read.

Stop the managed server before editing the selected environment, changing
TLS or selecting a profile. Pass the current `revision` as `expectedRevision`
for selection and timeout changes. Start the server explicitly afterwards.
For a timeout, use an exact `worktreePath` and `presetId` from
`test_preset_list`. Set `timeoutMs` to `null` to clear the override.
The `enqueueable` flag describes eligibility at discovery time.
[`test_run_enqueue`](#run-tests-integration-branch) checks again.

An omitted worktree has no discovery result. Check its manifest and
package metadata before retrying. If every worktree fails discovery,
the query reports that discovery is unavailable. The response omits
argument values. For the optional `args` of `test_run_enqueue`, consult the
allowlist in `scripts/worktree-control-presets.json` in that worktree.

HTTP uses `POST /api/operations/<operation>`. The online CLI takes the
same [operation ID and JSON input](authorization-contract.md#configuration-and-presets-d3-6)
through a pipe. For example, to inspect profiles, substitute the ID of
your registration in this command.

```sh
printf '%s' '{"registrationId":"my-registration"}' |
  worktree-control configuration profile.list --input-stdin
```

Use a private source for literal writes. Literal reads print values to
standard output. Keep that output out of logs and shared terminals.

### Keep development credentials (integration branch)

The [DEV Vault](dev-environment-vault.md) of a registration stores named,
encrypted sets of variables. Configure its key file first.

| Task | MCP tools on `/mcp/operations` | Required permission |
| --- | --- | --- |
| Find an entry and see its variable names | `vault_list` | `secrets:read` |
| Read the values of one entry | `vault_read` | `secrets:read` |
| Add or change an entry | `vault_import`, `vault_update` | `secrets:write` |
| See who changed what | `vault_audit` | `roles:manage` |
| Move every Vault to a new key | `vault_recover_key` | installation `vault:recover`, full authority |

The `secrets` role covers the first three rows, for people and agents alike. No
request or approval follows. Grant it with
[role management](#manage-roles-integration-branch). No claim is needed. HTTP
and the CLI take the same input:
`worktree-control vault vault.list --input-stdin`.

| Retired access | Replacement |
| --- | --- |
| `/api/dev-vault` and the `dev_vault` tool on `/mcp` | The operations above |
| `vault --endpoint URL` with `WORKTREE_CONTROL_DEV_VAULT_TOKEN` or an owner key | `vault OPERATION --input-stdin` on the controller host |
| Requests, approvals and grants of the Vault | The `secrets` role. Grants given earlier have no effect |
| `WORKTREE_CONTROL_DEV_VAULT_OWNER_PUBLIC_KEY_FILE` | Remove it. Nothing is signed any more |

### Copy and restore the installation (integration branch)

The `backup.*` operations need installation `backups:manage`:

| Mode | Who reaches them |
| --- | --- |
| `token` | The installation token on the API and `/mcp/operations`; the local operator on the CLI |
| `open` | Anyone on the API and `/mcp/operations`; the local operator on the CLI |
| `better-auth` | An `admin` account on the API; the local operator on the CLI |
| `legacy` | Nobody through a running controller; only the CLI commands for a stopped one |

Released versions accepted only the installation token over the network, so
`open` mode could not reach installation backups. It can now read and preview
them, and create or restore where the operator of the host allows it with
`--backup-ui-actions`. The dashboard shows them to every session that has
`backups:manage`: the installation token, `open` mode and an `admin` account.

A copy and a restore run after their answer. The controller records who asked,
never the credential or the session, and checks that principal's permission
again before the work starts. A restore ends every session, password, token and
grant, and leaves the controller stopped until `auth fence resume` on the host.
Read the [restore procedure](../README.md#restore-an-installation) first. The
[README](../README.md#optional-installation-backups) has the commands, the
[refusals](../README.md#refusals) and the
[table of replaced commands](../README.md#replace-the-released-backup-commands).

### Move a project between installations (integration branch)

`transfer` writes one Knowledge project to a new directory on the controller's
host, or reads it back. The commands act as the local operator, through the
running controller or offline. The API and MCP do not have these operations,
because their input is a host path.

```bash
worktree-control transfer export PROJECT_ID /private/exports/example
worktree-control transfer create /private/exports/example
worktree-control transfer import PROJECT_ID /private/exports/example
```

- **`export`** needs a directory that does not exist yet. The directory gets
  mode 0700 and its files 0600.
- **`create`** adds a project this installation does not have, under the ID
  and name in the export. Every author in it must already exist here. Import
  creates no account and grants no role, so
  [assign roles](#manage-roles-integration-branch) afterwards.
- **`import`** adds what the project of the same ID lacks. A record that is
  already there with the same content stays as it is and is counted under
  `present`. A record with the same ID and other content, or in another
  project, stops the whole import. The project keeps its name.

A project's
[import origins](architecture.md#knowledge-import-origins-schema-step-64-integration-branch-only)
travel with it, so the destination also refuses a new import of those sources.
Such an export uses format 2 and needs a destination at schema 64 or later.
They are not counted among the records.

A relative directory is resolved where you run the command. The answer holds
the project ID, format, record counts and bytes. An online command can take up
to about ten minutes and accepts `--idempotency-key KEY`. Offline a key is
refused before anything is written. The controller runs one transfer at a time.

| Reason | Meaning |
| --- | --- |
| `transfer_directory_unusable` | The directory, or for an export its parent, is missing or not a directory, or an export would lie in the controller's own data or state directory |
| `export_destination_exists` | Something already has the export's name |
| `project_not_exportable` | A stored record would not pass the importer's checks |
| `bundle_unsupported` | The format is unknown, the source schema is newer than the destination's, too old for the format or for import origins, or 50 to 63 |
| `bundle_integrity` | A size or SHA-256 differs from the manifest, or a file changed while it was read |
| `bundle_unexpected_entry` | The directory holds something the manifest does not declare |
| `bundle_invalid` | Any other defect: a missing or linked file, a bad record or project ID, a record or history entry of another project, or text that is not valid Unicode |
| `bundle_author_missing` | An author of the project does not exist here |
| `bundle_project_mismatch` | The export belongs to another project than the one named |
| `bundle_record_conflict` | A record exists with other content or in another project, or the bundle contradicts the project's import origins |
| `project_exists`, `project_archived`, `project_limit`, `revision_exhausted` | The state of the destination, or of the exported project, rules it out |
| `transfer_limit_exceeded` | More than 64 MiB of project data, or more attachments than this installation allows |
| `transfer_in_progress` | Another transfer runs. Try again later |
| `transfer_failed`, `transfer_unavailable`, `request_cancelled` | The controller could not finish. Its log has the system's error code |

After an uncertain answer, look before you repeat. A finished export has its
directory, and `import` is safe to repeat: it counts what is already present.
The [contract](authorization-contract.md#project-transfer-d3-10b) lists what
an interruption leaves.

| Retired command | Replacement |
| --- | --- |
| `backup export-project PROJECT_ID DIRECTORY` | `transfer export PROJECT_ID DIRECTORY` |
| `backup import-project DIRECTORY` | `transfer create DIRECTORY`, or `transfer import PROJECT_ID DIRECTORY` |

### Wait for a project change (integration branch)

Use `project_wait` on `/mcp/operations` or send a POST request to
`/api/operations/project.wait`. You need `project:read` on the project.
Use the project ID from `project_list`. On the first call, supply an
initial cursor such as `unobserved` to get the current state immediately.

```json
{ "projectId": "my-project", "cursor": "unobserved", "timeoutMs": 10000 }
```

Pass the returned `cursor` unchanged on the next call. The default wait
is 10 seconds. You can set `timeoutMs` from 1 to 20000 milliseconds.
Each call returns at most one change. When `changed` is true, `status`
contains the first compact page. If `registrationsTruncated` is true,
continue with `project_status` using the last registration ID as
`afterRegistrationId`. A timeout with `changed: false` omits `status`.
Use `retryAfterMs` to pace the next call. A cursor grants no access.
On MCP, a refused wait after dispatch returns JSON-RPC error `-32000`
with the request ID and the public error in `error.data`. A timeout with
no change is a successful result.

On the controller host, the equivalent command is
`worktree-control projects wait my-project --cursor unobserved --timeout-ms 10000`.
It requires the running controller's private socket. A stopped controller
cannot observe runtime changes.

Keep using the same coordination session for successive waits. Without
a session, the cursor and the limit of four waits belong to the caller's
durable identity. In open and token modes the local operator and the
installation share that identity. In account mode each account and the
local operator have separate identities.

A controller restart or a change of binding gives you a fresh snapshot.
A change to a registration beyond the first page also changes the cursor,
even when the first page looks identical.

To wait for a test run, use [`test_run_wait`](#run-tests-integration-branch).
The released `wait_for_status_change` tool has no counterpart of that name.

### Run tests (integration branch)

Test runs share the `/mcp/operations` session with project reads, claims and
configuration. Find the `registrationId`, `worktreePath` and `presetId` with
`test_preset_list`, then queue the run.

```json
{
  "registrationId": "my-registration",
  "worktreePath": "/home/me/project",
  "presetId": "node:test",
  "idempotencyKey": "tests-2026-12-23-1"
}
```

Keep the `runId` from the answer. Pass the returned `cursor` to
`test_run_wait` until `phase` is final. A run has succeeded only when the phase
is `passed`.
If a wait fails with `release_payload_changed`, the run changed while the answer
was being sent. Repeat the wait with the same cursor.

| Task | MCP tools on `/mcp/operations` | Required permission |
| --- | --- | --- |
| Queue a run or cancel your own | `test_run_enqueue`, `test_run_cancel` | `tests:run` |
| Follow a run | `test_run_read`, `test_run_wait` | `tests:read` |
| Read its output | `test_run_logs` | `tests:read` and `logs:read` |
| Browse and compare finished runs | `test_run_history_list`, `test_run_summary`, `test_run_metrics`, `test_run_compare` | `tests:read` |
| Find a run after losing the answer | `test_run_lookup_intent` | `tests:run`, with the original credential |
| Examine a stuck run | `test_run_admin_inspect` | `tests:read`. Holder, command, log and audit fields need their own permissions. |
| Stop a run that belongs to someone else | `test_run_admin_stop` | `runtime:administer` |
| Read the queue | `test_queue_read` | `project:read` on any project |
| Change the parallel limit | `test_queue_set` | `settings:write` |

You do not need a claim to run tests. If your session holds the claim on the
registration, pass its `claimId` as `reservationId` and use the claimed
worktree. A claim held by another session refuses the run. The controller
checks this again when the run starts, so a claim taken while an unclaimed run
waits in the queue also ends that run.

A queued run does not need your connection. An unclaimed run starts even after
your session ends, provided the credential still has `tests:run`. A run
queued under your claim also needs that session and claim when it starts.

If the connection drops before the answer arrives, repeat the same call with
the same `idempotencyKey`. When you no longer have a session that can repeat
it, call `test_run_lookup_intent` with the same registration, worktree, preset
and arguments and pass the key as `originalKey`.

- `found` returns the status of the run.
- `unavailable` and `ambiguous` say nothing about whether work has stopped.
- A not-found answer after rotating the credential does not mean that the run
  never existed. The new credential cannot see the old request.

`test_run_logs` returns the end of the output. If `truncated` is true, earlier
or longer output is, or may be, missing. If `test_queue_read` returns
`admissionAvailable: false`, the queue admits no further run even when slots are free.
The usual cause is an unconfirmed cleanup after a restart, and
`test_run_admin_inspect` shows the evidence.

Only the session that queued a run can cancel it. A cancelled run can remain
`running` while the controller cleans up. Check `releaseSafe` before you reuse
its worktree. To stop a run left by another session, an administrator uses
`test_run_admin_stop` with a `reason`.

The queue resource moved to `worktree-switcher://tests/queue` on the
operations endpoint. HTTP uses `POST /api/operations/<operation>`. On the
controller host, pass the operation ID and its JSON input through a pipe.

```sh
printf '%s' '{"runId":"RUN_ID"}' |
  worktree-control test-run test_run.admin_inspect --input-stdin
```

Enqueue, cancel and administrative stop accept `--idempotency-key KEY`.
To wait there for up to 16 runs with one command, use
[`worktree-control test-run wait`](test-run-administration.md#wait-for-runs-in-one-command).

| Retired access | Replacement |
| --- | --- |
| `run_test`, `get_test_run`, `get_test_run_status`, `cancel_test_run` on `/mcp` | `test_run_enqueue`, `test_run_read`, `test_run_cancel` |
| `list_test_runs`, `get_test_run_summary`, `get_test_metrics`, `compare_test_runs`, `get_test_run_logs` | `test_run_history_list`, `test_run_summary`, `test_run_metrics`, `test_run_compare`, `test_run_logs` |
| `get_test_queue` and `wait_for_status_change` | `test_queue_read`, `test_run_wait` |
| Test run and queue routes under `/api/`, cookie `/api/runtime/tests` | The same operations under `/api/operations/` |
| `worktree-control test-run inspect` and `test-run stop` | `test-run test_run.admin_inspect` and `test-run test_run.admin_stop` |

A status no longer contains the command or an output tail, for any caller.
A scoped `wts_` token in token mode cannot use `/mcp/operations`, so it can no
longer run tests. Use account mode with an agent token and a project role.

### Storage, capacity, logs and Godot Web (integration branch)

These tools share the `/mcp/operations` session with the ones above. HTTP uses
`POST /api/operations/<operation>`.

| Task | MCP tool on `/mcp/operations` | Required permission |
| --- | --- | --- |
| See measured disk use | `storage_read` | `storage:read` |
| Measure a worktree now | `storage_refresh` | `storage:manage` |
| Delete a worktree's `.next` directory | `storage_cache_delete` | `storage:manage` |
| See free server slots | `capacity_read` | `project:read` on any project. Holders need `claims:manage`. |
| See every slot holder | `capacity_detail_read` | installation `capacity:read` |
| Change the server limit | `capacity_set` | installation `capacity:write` |
| Read the output of a server | `runtime_logs_read` | `logs:read` |
| Examine MCP sessions | `diagnostics_mcp` | installation `diagnostics:read` |
| Choose a directory on the controller host | `directory_browse` | installation `projects:create` |
| See the state of a Web export | `godot_web_status` | `project:read`. Failure text needs `logs:read`, settings need `config:read`. |
| Change the Web export settings | `godot_web_configure` | `config:write` |
| Export again | `godot_web_rebuild` | `runtime:control` |

The controller no longer measures storage on its own. A worktree is
`unmeasured` until someone requests a measurement. Read it again after
`storage_refresh` until its status is `available` or `unavailable`.

Before deleting `.next`, stop the server on that worktree, release its claim
and wait for its tests and measurements. The controller refuses otherwise. If
the answer is `outcome_unknown`, repeat the call with the same
`idempotencyKey`. It does not delete again and returns the recorded outcome if
there is one. If it answers `outcome_unknown` too, measure the worktree to see
what is left, and use a new key to delete again.

On the controller host, pass the operation ID and its JSON input through a pipe.

```sh
printf '%s' '{"enabled":true,"limit":2}' |
  worktree-control system capacity.set --input-stdin
```

`storage.refresh`, `storage.cache_delete`, `godot_web.configure` and
`godot_web.rebuild` accept `--idempotency-key KEY`.

| Retired access | Replacement |
| --- | --- |
| `get_project_storage`, `get_server_capacity`, `get_runtime_logs` on `/mcp` | `storage_read`, `capacity_read`, `runtime_logs_read` |
| `configure_godot_web`, `get_web_export_status`, `rebuild_web_export` | `godot_web_configure`, `godot_web_status`, `godot_web_rebuild` |
| `/api/settings/capacity`, `/api/directories`, `/api/mcp/diagnostics` | `capacity.set`, `directory.browse`, `diagnostics.mcp` |
| `/api/projects/<id>/storage/…` and `/api/projects/<id>/godot-web…` | `storage.refresh`, `storage.cache_delete`, `godot_web.*` |
| `worktree-control mcp diagnostics` | `system diagnostics.mcp` |
| `worktree-control project godot-web` and `project rebuild-web` | `system godot_web.configure` and `system godot_web.rebuild` |

### Replace old browser and CLI reads (integration branch)

Use `worktree-control projects list` in scripts. The singular `project list`
command is gone. The new command prints JSON by default. Follow `nextCursor`
with `--cursor` while the cursor is non-null. Look for each managed server
in an item's `registrations` array. Use the registration ID for commands
that still act on a server and the parent project ID for `projects status`
and `projects worktrees`. A project can have no servers, and a server
without a parent has no project details to open.

| Retired request | Replacement POST under `/api/operations/` | Input |
| --- | --- | --- |
| `GET /api/identity` | `session.describe` | `{}` |
| `/api/runtime/read` with `list-projects` | `project.list` | `{}` for the first page |
| `/api/runtime/read` with `project-status` | `project.status` | `{"projectId":"example"}` |
| `/api/runtime/read` with `list-worktrees` | `project.worktrees` | `{"projectId":"example"}` |
| `GET /api/dashboard`, `GET /api/dashboard/live` | `project.list`, `project.status`, `runtime.metrics`, `capacity.read`, `test_queue.read`, `storage.read`, `test_run.history_list` | One read for each part you need |
| `GET /api/events` | `events.subscribe` | `{}` |
| `/api/projects/<id>/metadata/refresh` | `project.worktrees`, `test_preset.list` | The IDs of the project and registration |

A browser in account mode uses its session cookie. In token mode send only
the installation bearer. In open mode send no credential. Use one credential
per request. A refusal ends the request. The session description gives a
bounded summary of access. Each project operation checks current permissions
again, including after Git discovery.

`events.subscribe` keeps its response open and sends server-sent events. Each
one says what changed, for example `changed` with the kinds and registration
IDs, and you read the new state from the operations above. Read everything
again after each `ready`, because changes missed while disconnected are not
sent later. The stream ends after 30 minutes, when your access ends or when the
installation token is rotated. Connect again after a short pause.

```sh
curl --no-buffer "$WTC_API/api/operations/events.subscribe" \
  -H "Authorization: Bearer $WORKTREE_CONTROL_TOKEN" \
  -H 'Content-Type: application/json' --data '{}'
```

The dashboard opens a coordination session for the tab when it first
requests the project list. It sends the handle in `Coordination-Session`
on the list, status, worktree, project management and Knowledge content requests. The handle is a secret and
works only alongside the original login or open-mode identity. Reloading
can continue a session if the tab can establish exclusive use. A second
tab starts its own session. The dashboard keeps the secret in tab storage
only while holding an exclusive Web Lock. If either facility is unavailable,
the session lives in memory and a reload opens a new one. Signing out
discards the local session and attempts to close it on the controller.

If the controller explicitly refuses an expired or stale coordination
handle, the dashboard can replace it and restart a safe read once. A
paginated list starts again at the first page. This recovery keeps the
login and never repeats a write. If the controller has no room for an
initial session, the dashboard can still read projects and
use Knowledge in token and open modes. After losing a binding, the tab
needs a new one to continue. An account session always requires a binding
for project reads and Knowledge content because another tab can change
the login cookie during a request.

If the controller also refuses the replacement binding, the dashboard hides
the projects and reports why. You stay signed in.
After a capacity refusal the tab waits 30 seconds before trying to open
another session. Refresh the project list once a place is available.

Closing a tab can leave a session in use until its
deadline. An unused session expires after two minutes. Once used, it
expires after an hour of inactivity or eight hours from opening,
whichever comes first.

The dashboard accepts an installation token in token mode and starts
without one in open mode. No address signs it in. A link from an earlier
version that carries a token is not used, and the dashboard removes the token
from the address and says so. A controller does not start over an installation
still stored in `legacy` mode.
[Convert it first](#convert-a-legacy-installation-integration-branch).
If the controller explicitly reports
`credential_in_open_mode`, the dashboard discards the stored token and
starts a new session without credentials.

When the dashboard refreshes the project list and the server snapshots
together, a credential refusal (401) from either request ends the session and clears the stored
installation token without waiting for the other request. A late reply
cannot refresh the next session. If you started an action before losing
access, check its outcome after signing in again. The controller may
have completed it even if the dashboard showed no confirmation.

After receiving a 401 on a session or project read, the browser allows
one second to read the reason. If the reply breaks off or the reason
does not arrive in time, you must sign in again. Only a complete, valid
`credential_in_open_mode` refusal can switch the dashboard to open mode.

The dashboard reads `project.list` and uses compact
`project.status` pages for projects with more than 16 registrations.
If a listed registration has no corresponding runtime snapshot, the
dashboard reports the incomplete view. It hides the projects when
the controller refuses the list, including during temporary unavailability.
If the connection fails before the dashboard receives an answer, it can
keep the last successful view of the same session with a warning.
Reload the page or return to the window to request a fresh list.

Knowledge shares the current dashboard session. In account mode the browser
uses the provider cookie. In token mode it sends the installation token.
In open mode it sends no credential. There is no separate Knowledge sign-in.
The controller checks access to the content and decides each approval.

After someone grants your first project role, select **Refresh** in
Knowledge. The dashboard checks your identity and lists the
projects you can read. It selects the first project if you have none
selected. If either check fails, the dashboard shows a read error.
Try **Refresh** again when the controller is available.

On the integration branch, the dashboard uses the signed-in session for
attachment files and capacity. A project reader can list and download
files and inspect capacity, including on an archived project. Operators
can also check a batch and upload files to an active project through the
[attachment operations](knowledge-evidence.md#application-operations).

If a session expires during a save, the controller can finish the write
before it refuses to return the result. An incomplete error response can
also leave the outcome unknown. The dashboard never resends a content
write automatically. Check the record and its history before editing
again. If the memory panel still offers a retry, it sends the original
request with the same idempotency key. A failure to open a session before
the dashboard sent the write leaves the record unchanged.

If the browser runs out of session storage, the editor still lets you
save. Copy your latest edits before closing the editor or reloading the
tab. A recovered draft can contain an earlier version of your text.
If you see a retry conflict, check the saved record and its history
before submitting another change.

In token and open modes, you can reload the same tab and recover
a Knowledge draft during the same session if session storage is available.
Save your work before signing out, following a new sign-in link or switching
modes. A new session cannot resume the previous session's drafts, including
drafts created before the dashboard began tracking their session. If the
controller requires sign-in when you reload an open dashboard, the 401
ends that draft session. A temporary connection failure preserves it.

When the installation session ends, the dashboard closes its dialogs and
discards unsent form edits. A create or restore request can outlive the
session. The tab keeps its key, never a credential, so that after you sign in
again as the same account, or again with installation access, you can ask what
became of it. Close the tab to discard its session storage. The
[Exports view](dashboard.md#exports) uses the same session and no credential of
its own. The dashboard removes the one an earlier version stored.

An account sees the same [dashboard](dashboard.md) as the installation. The
project list contains the projects where your role grants `project:read`. A
project can appear there before anyone attaches a repository to it. The
sidebar shows only the views your roles allow, and a control you may not
use is left out. The controller still checks every request.

Every session uses the same [claim and server operations](#reserve-and-operate-a-server-integration-branch),
reads its data from the shared operations and follows changes with
`events.subscribe`. In an account session, the dashboard also reads your
rights and the project list again every minute while the page is visible,
because a role can change without an event. This does not scan Git. See
[when the dashboard reads Git](dashboard.md#when-the-dashboard-reads-git).

## Use Knowledge content (integration branch)

Use the [content operations](authorization-contract.md#knowledge-content-and-approvals-d3-2a)
for memories, search, context, threads, replies, tasks, relations and history.
Use `project.list` to discover projects and `project.status` for one project's
revision and write access. For example, to read a task, send the same input
object through one of these entry points.

| Client | Entry point |
| --- | --- |
| API | `POST /api/operations/knowledge.task` with `{"projectId":"example","taskId":"task-1"}` |
| MCP | `knowledge_task` with those arguments on `/mcp/operations` |
| Local CLI | `worktree-control knowledge task --json '{"projectId":"example","taskId":"task-1"}'` |

For files and capacity, use the same entry points with `attachments`,
`attachment`, `attachment_policy`, `check_attachment_batch` or
`create_attachment`. For example, to check capacity from the CLI, run
`worktree-control knowledge attachment_policy --json '{"projectId":"example"}'`.

Move content and attachment clients off `/api/knowledge` and
[the `/mcp` address](#move-mcp-clients-from-mcp-integration-branch).
Reconcile any write whose result you lost before switching. The new
operations cannot replay a write from the old idempotency table. Pass
an optional key as the HTTP `Idempotency-Key` header, the MCP
`idempotencyKey` argument or the online CLI `--idempotency-key` option.
Omit it from the JSON input for the API and CLI.

Before upgrading, copy any unsaved text you want to keep. Older account
drafts can have the same storage key for different projects or records.
The new dashboard leaves those entries in the tab's session storage and
does not reopen them automatically. New drafts identify the account,
project and editor separately. Creating a memory has its own draft even
when the project already has a memory with the ID `new`.

If the old dashboard lost the answer to a save, check the project history
before saving again. Even a recovered draft with the original key would
start a fresh request after the switch.

For a longer input, replace `--json` and its argument with `--input-file PATH`
or `--input-file -` to read standard input. The content CLI uses the
running controller's private socket or takes the offline controller lock.
A failed request to the socket ends the command. If the result of a write
is uncertain, inspect the record before repeating an unkeyed request.
Offline writes with a key return `idempotency_unavailable` before writing.
Use `projects list` and `projects status PROJECT_ID` in place of
`knowledge projects` and `knowledge project`.

Readers can browse content. Operators can also write. Maintainers can
export context and approve memories. An account approval needs a human
who signed in less than ten minutes ago. MCP exposes `knowledge_approve_memory`
only to full authority. An approval from a provider session or a local
operator records who approved that revision. It does not establish owner
consent in the task assessment.

### Import a Hub plan locally

Run `knowledge plan-import` on the host that holds the source and validator
repositories. It reads the pinned commit and produces a plan without
writing project data. Review the plan before executing it.

Stop the controller before running `knowledge execute-import`. This command
requires the exclusive controller lock in every authentication mode. It
does not use a token or connect to a running controller. For a new project,
use an exact, unpadded [project ID](#the-explicit-upgrade-unreleased-integration-build).

```bash
worktree-control knowledge execute-import --plan-file plan.json \
  --target-id example --target-name "Example"
```

For an existing project, also supply `--expected-target-revision` with its
current revision and keep the project name unchanged. If the result says
`staging`, repeat the command with the same plan and target until it says
`published`. The local operator cannot resume or replay a batch created
under another identity. A new batch ID still finds the original batch
when the source ID, commit, plan hash and target project all match.
Inspect its state before planning another import.

On the integration branch, a new import is refused with `revision_conflict`,
and changes nothing, in two cases. The source has a recorded
[import origin](architecture.md#knowledge-import-origins-schema-step-64-integration-branch-only)
in the project, because it was imported under an earlier project ID and a new
import would duplicate its records. This also stops a staging or failed batch,
at every later commit of that source. Or the import would write a record that
belongs to another project or source, or whose origin is not proven. A
published batch still replays under the checks above, and other sources import
as before.

New batches record `operator` and `local_lock`. Publication grants
no project role to the operator. [Assign roles](#manage-roles-integration-branch)
to the people and agents who need access to the new project.

## Write a Knowledge thread through each listener (integration branch)

`knowledge.create_thread` (D2b-2) is the first write on the new surface. It is
served on the API listener, the private unix socket, MCP and the CLI, never on
the HTTPS worker listener. It needs `knowledge:write` and `knowledge:read` on the
project (an `operator` role or more), or full authority. An archived project
refuses `project_archived` (409). `title` and `body` are trimmed: 1 to 200 and 1
to 65,536 UTF-8 bytes. Pass an idempotency key to make a retry safe; without
one, repeating the call after an uncertain answer can create a second thread.

```bash
curl --fail-with-body "$WTC_API/api/operations/knowledge.create_thread" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: plan-2026-11-23' \
  --data '{"projectId":"example","title":"Release plan","body":"First draft."}'
```

The answer is `{"thread":{...}}` with `id`, `projectId`, `title`, `body`,
`revision`, `createdBy`, `createdAt` and `updatedAt`. The same request with the
same key from the same caller returns the same answer and writes nothing; the
same key with a different request refuses `idempotency_conflict` (409). Keys are
1 to 128 characters of `A-Z a-z 0-9 . _ : -`. Keys are separate per caller and
operation. The controller records the authenticated caller as the author.

From schema 56, a local write returns `createdBy: "operator"`. The thread
and its creation event record the same author. History shows `local_socket`
when the CLI uses the running controller's private socket and `local_lock`
when it holds the controller lock offline. These values identify the access
path. They cannot identify which person or process used the OS account.
Earlier `installation` / `none` events retain their original labels.

The reserved author cannot sign in, receive a token or hold a project role.
The project role named `operator` still grants its usual project permissions
to an account. A write using that account records the account's own ID.

When you transfer a project with local authorship or
[import origins](architecture.md#knowledge-import-origins-schema-step-64-integration-branch-only),
use a reader that supports
[Knowledge export format 2](architecture.md#knowledge-project-transfer-and-local-authorship).
Format 2 has a floor of source schema 56, and 64 when it carries import
origins. The integration build, at schema 64, also refuses either format when
the manifest declares schema 50 to 63, so export again from an installation at
schema 64. A format 1
project that uses the now-reserved ID `operator` for a historical principal
is ambiguous. Import refuses it before copying attachments. For either
format, the destination must already have every historical author,
including each task-state writer. A missing writer or a writer ID with
leading or trailing whitespace also stops the import.

Over MCP the tool is `knowledge_create_thread`, with the key as the optional
`idempotencyKey` argument. A refusal is a JSON-RPC error whose `data` is the
public error, not a tool result with `isError`:

```bash
curl --fail-with-body "$WTC_MCP/mcp/operations" \
  -H "@$WTC_HEADER_FILE" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' --data-binary @- <<'JSON'
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"knowledge_create_thread","arguments":{"projectId":"example","title":"Release plan","body":"First draft.","idempotencyKey":"plan-2026-11-23"}}}
JSON
```

The local operator uses the CLI. It goes through the private socket while a
controller owns the lock and writes offline otherwise. Offline, a key is
refused with `idempotency_unavailable` before anything is written, so an offline
write runs only without one. Read the body from a file or from standard input
with `--body-file PATH` or `--body-file -` (at most 256 KiB):

```bash
worktree-control knowledge threads create --project example --title "Release plan" \
  --body-file notes.md --idempotency-key plan-2026-11-23 \
  --data-dir /tmp/wtc-example/data --state-dir /tmp/wtc-example/state
```

If the socket breaks after the request was sent, the CLI answers
`admin_outcome_unknown` and never retries offline: check the project's threads
before repeating the write. If standard output fails after the thread was
written, the CLI exits 1 with an error whose `effect` is `committed`: the thread
exists, so do not repeat the write. The generic `knowledge create_thread`
command uses the same operation as `knowledge threads create`.

## Manage accounts (integration branch)

### Set up the first account

[Turn on account mode](#turn-on-account-mode) takes a fresh integration
installation from the provider build to a signed-in administrator. The
integration build checks the configured provider, its storage and its ability
to serve production accounts even when the account list is empty.

Enrollment enables sign-in. A fresh installation has **no administrator**.
The local operator can [appoint the first administrator](#manage-roles-integration-branch)
after checking the account ID and enrollment. On an upgraded installation
check the [one-time admin decision](#owner-accounts-at-upgrade) before creating
another account for someone who already has one.

### Use the CLI

Use the local CLI in `better-auth` mode. It takes no credential. With a
running controller it uses the private socket. Otherwise it holds the
controller lock for the entire command. Use the same `--data-dir` and
`--state-dir` as the controller if you selected custom directories.

```bash
worktree-control account list --limit 20
worktree-control account create human
worktree-control account create agent
```

Each create returns an `account.accountId`. Creating a human leaves enrollment
to a separate step. Creating an agent issues no token. Both accounts start
without roles.

Use `account list --cursor ID` with the previous page's `nextCursor`
until it is `null`. Use `account get ID` to see the account's stored roles.
For agents, both commands show metadata for up to eight tokens. Check
`tokensTruncated` before assuming the list is complete.

**Disabling an account** with `account disable ID` ends access and revokes
active credentials. If `sessionsRemaining` is true, repeat the command
with a new key or without a key to finish removing provider sessions.
The account keeps its history, enrollment mappings and stored roles.
An active mapping alone does not let a disabled person sign in.
Only the local operator can disable the last active installation admin.
Doing so can leave the installation without a human administrator.

With a running controller, add `--idempotency-key KEY` to `create` or
`disable` to let the same operator retrieve the original result by repeating
the same request. Use a distinct key for each new action. Offline, the CLI
refuses a key with `idempotency_unavailable` before writing. If the socket
fails after submission, the CLI reports `admin_outcome_unknown` and never
retries offline. If you get `previous_attempt_outcome_unknown`, the controller
has kept the attempt but cannot return a confirmed result. Reusing the key
will not repeat the write. Inspect the accounts first. Using a different
key or omitting the key can create a second account.

### Use the dashboard

In account mode, open **Accounts** to select a person or agent and inspect
their roles, enrollment and token metadata. A person without permission to
manage accounts can still use their other views. In `open` and `token`,
the **Accounts** view explains why account administration is unavailable.

To disable an account, select it and type its full ID in the confirmation
dialog. Disabling your own account ends your session. If a change requires
a fresh login, sign in again. If the result is uncertain, check the account
list before submitting another request. **Retry the same request** reuses
the current dialog's key. Closing the dialog and opening a new one starts a
new request.

### Use HTTP and MCP

The HTTP operations are `POST /api/operations/account.list`, `account.get`,
`account.create` and `account.disable` under the same prefix. A signed-in
human needs installation permission `accounts:manage` and a login less
than ten minutes old for writes. See the [request and response fields](authorization-contract.md#account-administration-d3-1a).
In `open` and `token`, valid account requests return `accounts_not_enabled`.
On `/mcp/operations` in those modes, the installation sees 122 tools.
All eight account tools return the same refusal. They are `account_list`,
`account_get`, `account_create`, `account_disable`, `account_enroll`,
`account_recover`, `account_token_issue` and `account_token_revoke`.
In `better-auth`, MCP accepts agents only. Agents see 107 tools. Account
and role administration and memory approval are unavailable to them.
Project management tools appear in the catalogue, but the roles available
to agents grant neither `projects:create` nor `project:manage`.
The worker listener has no account routes.

## Enroll or recover a human account (integration branch)

In `better-auth`, open **Accounts** and select an active human account.
You need `accounts:manage` and a fresh login.

- If the account has no enrollment history, choose **Set up sign-in**.
  Enter the person's email address, name and initial password.
- If the account has an active enrollment, choose **Set a new password**.
  Keep the existing sign-in factors unless the person lost access to them.
  To remove them, choose **Remove them** and type the account ID to confirm.
- If the sign-in was revoked, neither action is available.

Enter the password twice. Give it to the person through a secure channel.
Neither action grants roles or starts a session. If the answer is lost,
**Retry the same request** uses the original input and key while the
dialog remains open. Editing the password or closing and reopening the
dialog starts a new request.

The local operator can do both without an existing administrator. Check
the account ID and enrollment with `worktree-control account get ID`.
If you just switched a running controller to `better-auth`, restart it
before submitting the request. A stopped controller uses the saved mode.

```bash
worktree-control account enroll ID --input-file /private/enroll.json
worktree-control account recover ID --input-file /private/recover.json
```

Choose the command for the account's current state. Supply one UTF-8 JSON
object of at most 8 KiB. Put the account ID only on the command line.
Keep passwords out of command arguments and shell history.

- With `--input-file`, use an absolute path outside Git working trees.
  You must own the file and its parent directory. Make both private
  (for example, file mode `0600` and directory mode `0700`). Avoid links
  anywhere in the path. Delete the file after use.
- With `--input-stdin`, pipe the object from a trusted source within ten
  seconds. The CLI refuses input from an interactive terminal.

| Action | JSON fields |
| --- | --- |
| Enroll | `email`, `name` and `password` |
| Recover | `newPassword` and optionally `factors` |

Use a password of 12 to 256 UTF-16 code units. Recovery ends all sessions
for that account. It keeps existing factors by default. Choose
`"factors": "reset"` only when you intend to remove the account's TOTP and
passkey bindings. The person can enroll new factors after signing in.
If you recover your own account, the change ends your session before
the controller can send the receipt. An HTTP 401 with `effect: "committed"`
means the change was saved. Sign in again with the new password.

If you lose the answer and then see the sign-in screen, the session
ending alone cannot tell you whether the change succeeded. Try the new
password first, then the old one if needed. Check the account before
requesting another reset. Leaving the page clears the password fields
and closes the dialog. Returning with **Back** never resubmits the change.

If the last administrator loses access, the operator can recover that
account while it is active. A disabled account stays disabled. In that
case, create and enroll another human and [grant the administrator
role](#manage-roles-integration-branch).

A successful request returns `accountId` and `revision`. The revision
identifies that change in the audit history. A later password change can
supersede it. With a running controller you can supply
`--idempotency-key KEY`. If the answer is lost, retry with the same
identity, key and input. For example, if you omitted `factors`, leave it
out again. Adding `"factors": "preserve"` changes the request and causes
a key conflict even though it selects the default. An authorized retry
returns the receipt while the result is retained. If the original request
never arrived or the record expired (24 hours after its last write), a
retry can perform the change. Recovery can replace a newer password, end
newer sessions and, with `"factors": "reset"`, remove factors added since
the first attempt.

Offline commands refuse keys. If cleanup fails, the CLI reports
`disposal_unconfirmed` and keeps the locks for operator recovery.
`committed: true` confirms the change. An effect of `unknown` or
`cleanup_unconfirmed` means the password may have changed. Once the
operator has restored access, check enrollment and try signing in before
requesting another reset.

The HTTP operations are `POST /api/operations/account.enroll` and
`POST /api/operations/account.recover`. Include `accountId` alongside the
JSON fields. The MCP tools `account_enroll` and `account_recover` follow
the [account tool restrictions](#use-http-and-mcp). Agents cannot use them.

## Manage agent tokens (integration branch)

In `better-auth`, open **Accounts** and select an active agent. A human
administrator needs a fresh login to issue or revoke a token. The local
operator can also use the CLI. Agents cannot issue their own tokens.
Assign [project roles](#manage-roles-integration-branch) separately.

**Issuing a token immediately replaces the previous one.** Arrange the
switch with the agent first. Stop clients using the old credential, issue
the replacement, put it in the agent's secret store and start the clients
again. The controller denies the next authenticated request with the old
token, including on an established connection. Issuing a token leaves the
agent's roles unchanged.

**Before switching modes**, revoke any token you want to retire.
An account token works only in `better-auth`. Restarting in `token` mode
blocks it on MCP and the older HTTP endpoints too. Switching modes does
not revoke the credential. If you return to `better-auth`, an unexpired,
unrevoked token can work again.

Use the agent's account ID from `account get`. Choose a private terminal
where stdout is neither logged nor recorded.

```bash
worktree-control account token-issue AGENT_ID --label "Build agent"
```

By default the token has no expiry. For a time limit, add `--expires-at`
with a future UTC timestamp including milliseconds, such as
`2030-01-01T00:00:00.000Z`. The label is visible in account details.
Keep secrets out of it.

The first successful response contains `accountId`, `tokenId`, `expiresAt`
and the secret `token`. Save the token immediately. Keep its ID for revocation.
Account details show metadata only. Never put the secret in a command line,
issue, screenshot or log.

**If the response is lost**, check `account get AGENT_ID` before acting.
If you supplied `--idempotency-key` on the original connected request,
the same caller can repeat the identical request with that key.

- If the request is still in progress, wait before retrying. The dashboard
  sends the original label and expiry with the same key, even after that
  expiry has passed. Editing either field starts a separate request.
- A completed request returns only its receipt while the controller
  retains it. The receipt identifies the original issue even if someone
  has since replaced or revoked the token. It cannot recover the secret.
- An unknown outcome can leave a token active without a recoverable
  secret. To obtain a new secret, deliberately issue a replacement with
  a new key.
- If the first request never reached the controller, or its record has
  expired, the command can issue a new token. The controller keeps a
  completed or unknown result for 24 hours after its last write. Offline
  commands do not accept keys.

If you lose permission while the controller is processing the request,
it may confirm that it saved the change while withholding the result.
For an issue, the old token has already stopped working. Ask an
administrator or the local operator to check the account and arrange a
replacement if needed.

To revoke a particular token without issuing another, use its ID.

```bash
worktree-control account token-revoke AGENT_ID TOKEN_ID
```

A repeated revocation with a new request returns `changed: false` for a
token that was already revoked. It leaves any replacement alone.
An unknown token or one belonging to another account is refused.
Use `account disable` to stop all access by the account.

A [remote verification worker](remote-verification-plan.md#connect-a-worker-integration-branch)
has no credential of its own. In `better-auth` it signs in with the token of an
agent account that holds `executor`. Issuing or revoking that account's token
changes the worker's access too.

| Refusal | What to check |
| --- | --- |
| `invalid_token_recipient` | Select an agent. Human accounts use provider sign-in. |
| `account_disabled` | This agent can no longer receive a token. Check its status before changing clients. |
| `invalid_token_expiry` | For a new issue, use a real future instant in UTC with milliseconds. The dashboard converts local time to UTC. |
| `token_not_found` | Check both IDs against the same agent. Keep the token secret out of the token ID field. |
| `idempotency_conflict` | The key was used with different input. Review the earlier action before deciding whether to replace the token. |

See the [token operation fields and access rules](authorization-contract.md#agent-tokens-d3-1c)
for HTTP and MCP.

## Manage roles (integration branch)

Select `better-auth` first. The local operator can manage roles through the
private socket or offline under the controller lock. Use the same data and
state directories as for [account administration](#manage-accounts-integration-branch).

### Manage roles in the dashboard

If you maintain a project, open **Roles**, enter its durable project ID
and select **Open**. You can manage this project without access to the
installation's account list. To add a role, select **Grant role**, enter
the exact account ID and choose a role. Confirm `maintainer` or `secrets`
by typing the account ID again. To remove a role, use the revoke button
beside it. Removing your own `maintainer` role can end your access to this
view immediately.

When choosing maintainers, consider what they can learn about other
accounts. A grant request for an exact ID can tell a maintainer that
the account is missing, is disabled or has the wrong kind for the role.
For example, only humans can hold `maintainer` and only agents can hold
`executor`. These checks also apply to accounts outside the project.

An installation administrator can also open **Accounts**, select a human
account and grant or revoke the administrator role by confirming the ID.
For project roles already shown in the account details, **Manage** opens
the corresponding project in **Roles**.

If a stored role is incompatible with the account type, the dashboard
marks it as ineffective. It grants no permissions. You can still revoke
it. The limit of 5,001 stored roles applies to each account across the
installation and all projects. Removing a role from another account
will not free space for this one.

If someone changed the roles while you had the dialog open, select
**Refresh roles** and review the current assignments before trying again.
If the dashboard says your change was saved before you lost access, avoid
submitting it again. If the outcome is uncertain, ask another administrator
or the local operator to check the current roles first.

### Appoint an installation administrator

Run `worktree-control account get HUMAN_ID`. Check the ID, active status,
enrollment and stored roles. Copy `account.adminRevision` from that response
into the grant command, replacing `REV`. Only a human can hold `admin`.

```bash
worktree-control admin-role grant HUMAN_ID --expected-revision REV
worktree-control account get HUMAN_ID
```

Check that `account.roles.installation` contains `admin`. If the last
administrator loses access, the local operator can use the same procedure
with another enrolled human. To remove an administrator, read the current
revision again and run `worktree-control admin-role revoke HUMAN_ID
--expected-revision REV`. Only the local operator can remove the last active
administrator. Confirm that another administrator can sign in first.

### Change access to a project

Use the durable project ID, even when the project has several registrations.
Read the current grants before each change. Copy the top-level `revision`
from `role list` into the next command. Use the updated revision after a
change. A grant or revocation for **any** account on that project can change it.

```bash
worktree-control role list PROJECT_ID
worktree-control role grant PROJECT_ID ACCOUNT_ID operator --expected-revision REV
worktree-control role list PROJECT_ID
worktree-control role revoke PROJECT_ID ACCOUNT_ID operator --expected-revision NEW_REV
```

Each page lists up to 20 accounts. Pass `--cursor ID` with the previous
page's `nextCursor` until it is `null`. If the revision changes between
pages, start again to review the current set.

| Project role | Who can hold it | What it adds |
| --- | --- | --- |
| `reader` | Human or agent | Read the project, Knowledge, attachments, logs, storage, configuration and test results |
| `operator` | Human or agent | Reader access plus writes to Knowledge and attachments, claims, runtime control, tests and profile selection |
| `maintainer` | Human | Operator access plus project administration, including the ability to assign all five project roles |
| `secrets` | Human or agent | Read and write secrets |
| `executor` | Agent | Execute assigned work |

Roles combine. Removing `reader` from an account that also has `operator`
leaves its read access intact. Installation administrators have maintainer
permissions on every project. Access to secrets always requires a separate
`secrets` grant. Check the [permission table](authorization-contract.md#permissions-and-roles)
when deciding which roles to assign. The shared operations, including
the Knowledge content operations, apply these grants. Assigning a role creates
no legacy Knowledge grant, provider membership or runtime delegation.
Commands that still check those older permissions may therefore deny
the same account.

If a change returns `role_revision_conflict`, read the roles again and
review the difference before submitting a new request with a new key.
For a lost reply, check the current roles first. A connected retry with the
original key and identical input can return the original result, even if a
later change has superseded it. An offline command cannot use a key.

## Retire owner sessions (integration branch)

After the [account upgrade](#owner-accounts-at-upgrade), sign in as a human
through the configured provider or use the local `account` commands.
The old session cannot authenticate the converted account. The upgrade keeps
the original author IDs on historical records.

Remove obsolete `WORKTREE_CONTROL_OWNER_TOKEN` and
`WORKTREE_SWITCHER_OWNER_TOKEN` values from scripts and service environments.
Local project and Knowledge content commands use operator authority
through the socket or the offline lock. Shared operations reject
credentials in `open` mode.

Update scripts when moving from the release candidate to the integration branch.

| Former entry point | Action on the integration branch |
| --- | --- |
| `auth provider owner create` and `auth provider human create`, `list` or `disable` | Use the shared `account` commands. |
| `auth provider enroll` and `auth provider recover` | Use [`account enroll` or `account recover`](#enroll-or-recover-a-human-account-integration-branch) in `better-auth`. Only `status` and `configure` remain under `auth provider`. |
| `identity bootstrap-owner`, `recover-owner`, `renew-owner`, `/api/identity/bootstrap` and the private `identity-admin` socket command | Remove these calls. There is no owner session to issue or renew. |
| `identity create-agent`, `list-agents`, `revoke-agent` and `list-agent-tokens`, including their HTTP actions | Use `account create agent`, `account list`, `account disable` and `account get` in `better-auth`. Check the token truncation flag before relying on the result. |
| Knowledge grant and role commands, runtime delegation management, provider `knowledge-access` and `runtime-access` | Use `role list`, `role grant` and `role revoke` in `better-auth`. Inspect one account with `account get`. |
| `identity issue-agent-token`, `revoke-token`, `issue-runtime-credential` and `rotate-runtime-credential`, including their HTTP actions | Use [agent tokens](#manage-agent-tokens-integration-branch) in `better-auth`. Replace a credential by issuing a new one. |
| `identity create-knowledge-project` | Use [`projects create --name NAME`](#manage-projects-and-registrations-integration-branch). |

The upgrade revokes the old runtime delegations and the credentials they
depended on, even if the former sponsor retains an active human account.
Runtime delegation, which required a live owner session, remains unavailable.
Creating a human or holding the controller lock does not supply that proof.
[Worker recovery](authorization-contract.md#worker-recovery-d3-12) no longer
needs an owner session: the operator that holds the lock of the stopped
controller runs it.

## Move MCP clients from `/mcp` (integration branch)

Released versions serve MCP at `/mcp`. The integration build serves it only
at `/mcp/operations`, on the same host and port. Change the address in every
client before or right after the
[upgrade](#upgrade-an-installation-from-020).

### What an old client sees

Every request to `/mcp` or `/mcp/`, with or without a query string, gets
`410 Gone` and this JSON-RPC error:

```json
{"jsonrpc":"2.0","error":{"code":-32000,"message":"The MCP address /mcp was removed. Add /operations to its end: /mcp/operations on the same host and port."},"id":null}
```

The method and the credential make no difference, because the controller
answers before authentication. Other unknown paths get `404`.

Many clients show only "410 Gone". The controller therefore counts these
requests and writes `mcp.removed_address_requested` to its log, at most once
in ten minutes. The log line holds the count and nothing from the request.
The **System** view shows a warning with the same count, and
[`diagnostics.mcp`](mcp-diagnostics.md#integration-branch) returns it as
`removedAddressRequests`. The count starts again when the controller restarts.

### Change the client

Set the address to `http://127.0.0.1:47832/mcp/operations`, or use your own
`--mcp-port`. `worktree-control config mcp` prints the address and the header
for the current mode. The credential depends on the mode.

| Mode | What the client sends |
| --- | --- |
| `token` | The installation token. A scoped `wts_` agent token is refused with `credential_not_accepted_here`. |
| `better-auth` | The agent's own [account token](#manage-agent-tokens-integration-branch). Grant the agent a [project role](#manage-roles-integration-branch). |
| `open` | Nothing. Remove the `Authorization` header, or the request is refused with `credential_in_open_mode`. |
| `legacy` | The integration build does not run this mode. [Convert the installation](#convert-a-legacy-installation-integration-branch) to `token` with the explicit upgrade. |

The [explicit upgrade](#the-explicit-upgrade-unreleased-integration-build)
revokes earlier agent tokens and releases claims. In `better-auth`, issue new
agent tokens and claim again.

Tool names differ on the new address. See the replacements for
[project reads](#project-resources-on-mcp-integration-branch),
[claims and server control](#reserve-and-operate-a-server-integration-branch),
[test runs](#run-tests-integration-branch) and
[storage, capacity and logs](#storage-capacity-logs-and-godot-web-integration-branch).

The controller no longer creates, reads, prints or deletes the `mcp-token`
file. An existing file stays in the data directory and opens nothing.
[Remove it yourself](#what-the-integration-build-no-longer-accepts) when you no
longer need the previous version.

### Installed services and old MCP options

Releases from `0.1.1` accept seven session options:
`--mcp-claim-renewal-idle-minutes`, `--mcp-session-idle-minutes`,
`--mcp-open-session-idle-minutes`, `--mcp-reconnect-grace-seconds`,
`--mcp-drain-seconds`, `--mcp-max-sessions` and
`--mcp-max-sessions-per-credential`. On the integration build they have no
effect.

- `start` still accepts them, each with a value, and prints a warning that
  names them. A service definition that carries them keeps starting.
- `service install` refuses any of them typed on the command line. It drops
  the ones it finds in the installed definition and lists each as a changed
  setting. Preview with `--print`. An installed definition changes only with
  `service install --refresh`. Migrating a legacy `worktree-switcher` service
  also needs `--yes`.

A [test sandbox](test-sandbox.md) suite also has to follow the new descriptor.

## What this release provides

This section and the next describe `0.2.0`. The integration build has no
[`legacy` mode](#convert-a-legacy-installation-integration-branch) and none of
the [retired owner sessions](#retire-owner-sessions-integration-branch).

Implemented in `0.2.0`:

- **Modes.** `token` (the default for new installations), `open`, and the
  optional individual account mode `better-auth`. Installations that predate
  modes keep `legacy` until migrated.
- **Owner and agent identities** in every mode except `open`: Knowledge grants
  and project roles, owner-sponsored scoped runtime credentials for agents, and
  explicit diagnostic grants (logs, cached storage, aggregate capacity).
- **Account mode** with the separately installed optional provider: password
  sign-in for the existing owner and for ordinary human accounts created by the
  operator, optional TOTP and passkeys, per-project human Knowledge and runtime
  permissions, an account dashboard, and protected CLI recovery.
- **External security fence** (schema 49): detects a restored or rolled-back
  database and requires a protected resume that quarantines restored
  credentials, sessions and grants.

Not provided: ENV roles, invitations, self-service signup, browser account
recovery, delegated (non-owner) account administration, factor removal or
replacement in the browser, recovery codes, a hosted or SaaS account service,
and any commercial license or entitlement. Accounts are optional; `token` and
`open` modes work without the provider.

## Modes

One authentication policy applies to the dashboard, the HTTP API, live updates,
MCP and the online CLI.

| Mode | Who uses it | Access |
| --- | --- | --- |
| `token` | New installations | One shared installation token with installation-wide authority, including Knowledge; cannot sponsor scoped runtime agents |
| `open` | Explicit choice on a trusted loopback machine | Anonymous installation-wide authority; cannot sponsor scoped runtime agents |
| `better-auth` | Explicit protected CLI selection after provider setup | Individual human sessions and individual agent credentials; operations without an account-mode route are denied |
| `legacy` | Installations created before modes existed | Browser pairing token, MCP `mcp-token`, owner sessions for Knowledge |

In `0.2.0`, scoped agent tokens from `identity` commands work in `legacy`,
`token` and `better-auth` modes. Owner sessions work in `legacy` and `token`
modes; in account mode they authorize only protected local administration over
the private socket. `legacy` is upgrade compatibility only and cannot be
selected again. The integration branch
[removes it](#convert-a-legacy-installation-integration-branch).

### How a mode is selected

- **CLI only.** `worktree-control auth mode set <open|token|better-auth>` is the
  only selector. The dashboard, HTTP API and MCP have none.
- **Restart only.** The command stores the selection for the next start. The
  running controller keeps its mode until an explicit restart. Selecting the
  active mode cancels a pending selection.
- **No fallback.** A controller whose stored mode cannot start refuses to start.
  A missing or failed provider, a different HTTPS origin, an unenrolled owner or
  a failed security fence never falls back to `token` or `open`.
- **Live revocation.** Only the mode is captured at boot. Token rotation and
  revocation of principals, credentials, sessions, roles and delegations take
  effect immediately, even with a pending selection.

## The `auth` command

```bash
worktree-control auth status
worktree-control auth token generate
worktree-control auth token rotate
worktree-control auth mode set <open|token|better-auth>
worktree-control auth fence inspect
worktree-control auth fence establish --expect <preflight>
worktree-control auth fence resume --expect <preflight> --mode <token|open|better-auth>
worktree-control auth provider <subcommand>
```

When the controller is stopped, `auth status`, `auth token` and `auth mode`
open the database under the controller's singleton lock. When it runs, they
talk to it through an owner-only Unix socket, `admin.sock` in the state
directory. The socket is `0600` inside a `0700` directory. Access to this
private IPC channel is OS-user authority, not proof of which executable made
the request. `auth fence` commands work only with the controller stopped; see
[External security fence](#external-security-fence-and-protected-resume-p3b).
`auth provider` commands are described under
[Protected provider maintenance](#protected-provider-maintenance).

`auth mode set` saves the next-start selection and its audit atomically. It does
not restart the service, rebind listeners, disconnect clients or change live
access links. Selecting the same configured mode is a no-op. Changing modes
never generates or rotates a token; select `token` only after explicitly
generating one. A change also cancels the waiting remote verification requests
of the installation. `auth mode set better-auth` first loads the configured provider
and checks account readiness; it refuses with `auth_provider_unavailable` when
any requirement is missing.

Private CLI/admin status reports `mode`, `activeMode`, `configuredMode` and
`restartRequired`, alongside the existing safe token metadata and generation.
For example, running token mode after selecting open reports
`mode: token, activeMode: token, configuredMode: open, restartRequired: true`.
When stopped, `activeMode` is null, `mode` is the configured selection, and
`restartRequired` is false. These fields are private administration data, not
public browser metadata. The public `GET /api/auth/status` returns only the
active `mode` and `loginAvailable`.

Rotation invalidates the previous bearer and retained installation actors
immediately, even with a pending mode. It also closes MCP sessions and live
dashboard connections. Token generation and future-mode selection do not
disconnect them. New selectors are refused after maintenance begins, including
selectors queued behind database work.

`token generate` and `token rotate` print the token once. The first `start` or
`service install` of a new installation does the same; see
[Use token mode](#use-token-mode). The controller stores only a hash; a lost
token cannot be recovered, only rotated. Save the token in a password manager
and keep it out of issues, logs and shared shell history.

There is no command to return to `legacy`.

On the integration branch, `auth mode set` and `auth token rotate` also refuse
while a converted installation
[waits for its token](#convert-a-legacy-installation-integration-branch).

## Use token mode

A new installation starts in `token` mode without a token. The first
`worktree-control start` or `worktree-control service install` run from an
interactive terminal creates it, exactly as `auth token generate` would, and
prints it once with a reminder to save it. `start` then keeps running;
`service install` prints the token before the service starts, so it never
reaches the service log. Save the token in a password manager straight away.
If you lose it, run `worktree-control auth token rotate`.

The controller prints a new token only to an interactive terminal. When output
goes to a pipe, a file or a service log (CI, scripts, `--service-mode`), `start`
and `service install` refuse and ask you to run `auth token generate` first.
Run it in a terminal, save the token, then repeat the command.

- **Browser:** the dashboard asks for the token and keeps it for the browser
  tab's session. **Sign out** forgets it. `service open` opens the dashboard in
  a browser and `service url` prints its address, both without a secret.
- **CLI against a running controller (`0.2.0`):** export
  `WORKTREE_CONTROL_TOKEN`. Offline `project` and `auth` commands need no token.
  On the integration branch, the local operator commands, `doctor` and
  `config mcp` among them, use the private socket or the lock and read no token.
- **Knowledge and identity administration (`0.2.0`):** `identity`, `knowledge` and
  `backup` project commands accept `WORKTREE_CONTROL_TOKEN` when no owner or
  knowledge token is set. The installation token retains compatibility administration authority.
  New runtime delegation/credential commands require a real owner session.
- **MCP:** send `Authorization: Bearer <token>`. In `0.2.0`, `config mcp`
  prints a placeholder, or the real token when `WORKTREE_CONTROL_TOKEN` is set.
  On the integration branch it prints a placeholder in `token` and
  `better-auth` modes and no `Authorization` header in `open` mode. Put the
  credential into the client's private configuration yourself.

On the integration branch, [Knowledge content commands](#use-knowledge-content-integration-branch)
use local operator authority even when a token is set. [Hub import](#import-a-hub-plan-locally)
requires the controller to be stopped.

Before the 2026-10-05 rename these variables were named `WORKTREE_SWITCHER_*`
and the dashboard header `X-Worktree-Switcher-Token`. The CLI still reads a
legacy variable when its `WORKTREE_CONTROL_*` name is unset and prints a
deprecation warning; the controller still accepts the legacy header. Move
scripts to the new names.

## Use open mode

`open` removes authentication. Use it only on a trusted, single-user machine
with the controller bound to loopback. The dashboard shows a red **open mode**
badge and the controller prints its listening address on start.

```bash
worktree-control auth mode set open
worktree-control service restart
```

The explicit restart activates the selection. Until then, the running controller
continues to enforce its previous mode.

### CLI in open mode

On the integration branch, an open browser or MCP client writes Knowledge as
`installation` with method `none`. The [content CLI](#use-knowledge-content-integration-branch)
writes as `operator` with method `local_socket` or `local_lock` in every mode.
[Hub import](#import-a-hub-plan-locally) records `operator` and `local_lock`.

#### CLI behaviour in the 0.2.0 release candidate

In `open` mode the CLI ignores token environment variables. The online
Knowledge CLI and identity administration omit the `Authorization` header.
The controller applies the active mode. Offline identity administration, Hub
`knowledge execute-import` and logical `backup export-project` /
`import-project` read the persisted mode after acquiring the singleton lock.
(The integration branch replaces the last two with
[`transfer`](#move-a-project-between-installations-integration-branch).)
Every such caller acts as the anonymous installation authority. Knowledge
history records `authenticationMethod: none`. Hub import batches from this
release record the `installation` principal in open mode.

Runtime delegation and credential administration reject anonymous authority.
Use `token`, `legacy` or `better-auth` mode with an owner session. In `token`
and `legacy` modes the commands above reject a missing, invalid or revoked
credential, and scoped agent tokens keep their grants.

## Move a legacy installation to token mode

These steps run on `0.2.0`, while the controller still supports `legacy`. The
integration build cannot run them. It
[converts the mode during the upgrade](#convert-a-legacy-installation-integration-branch).

1. Stop the controller and take a backup:
   `worktree-control service stop`, then
   `worktree-control backup create <directory>`, then
   `worktree-control service start`. On the integration branch the command
   prints the request: check that `state` is `succeeded`.
2. Generate the token and save it privately:
   `worktree-control auth token generate`. Token mode cannot be selected
   without it.
3. Select the next-start mode: `worktree-control auth mode set token`.
   Pairing keeps working in the running legacy boot, and so does `mcp-token`
   in released versions.
4. Restart explicitly with `worktree-control service restart`. The new boot
   applies token mode and stops accepting pairing and `mcp-token`. Sign in to
   the dashboard with the token in each browser.
5. Replace the bearer token in installation MCP clients with the installation
   token. In the 0.2.0 release candidate, agents keep their scoped `wts_`
   tokens. For the integration branch, see
   [Move MCP clients from `/mcp`](#move-mcp-clients-from-mcp-integration-branch).
6. Export `WORKTREE_CONTROL_TOKEN` where you run online CLI commands.

If a client still fails, run `auth status` to confirm the mode and the token
prefix. Rotate the token if it may have leaked.

## Upgrade notes and breaking changes

These notes describe `0.2.0` and the move from installations created before
modes existed (schema 25). For `0.1.1` to `0.2.0`, follow
[Upgrade from 0.1.1 to 0.2.0](package-trial.md#upgrade-from-011-to-020). The
unreleased integration build's explicit upgrade to schema 64 has its own
[upgrade guide](authorization-upgrade.md). Reference details are in
[The explicit upgrade (unreleased integration build)](#the-explicit-upgrade-unreleased-integration-build).

Upgrading an existing installation keeps it in `legacy` mode. The pairing link,
`mcp-token` and owner sessions keep working until you migrate. These changes
apply after the upgrade:

- **No downgrade.** The upgrade applies database migration 25. Controller
  backups record schema version 25, and older versions refuse to restore them.
- **No return to `legacy`.** After a restart activates `token` or `open`,
  the pairing link and `mcp-token` stop working. A pending selection can still
  be cancelled by selecting another supported mode; `legacy` is never selectable.
- **Knowledge exports.** History entries can record the `installation_token`
  and `none` authentication methods. Older versions reject such exports.
- **Owner bootstrap in `0.2.0`.** `/api/identity/bootstrap` works only in
  `legacy` mode, and the offline `identity bootstrap-owner` command works as
  before. The integration build has neither.

New installations differ from earlier releases:

- The first interactive `start` or `service install` creates the installation
  token and prints it once. Without an interactive terminal, both refuse until
  `auth token generate` creates it.
- The controller prints no pairing link. `service open` opens the sign-in page
  and `service url` prints its address.
- `config mcp` prints a token placeholder unless `WORKTREE_CONTROL_TOKEN` is
  set.
- Online CLI commands need `WORKTREE_CONTROL_TOKEN`.

## The explicit upgrade (unreleased integration build)

The integration build mounts the read-only `session.describe` operation on
API (bearer and supported better-auth cookies), the private socket, the configured
worker listener and MCP, plus the lock-first CLI paths described above. In `token` mode, with the installation bearer
already in `WTC_INSTALLATION_TOKEN` and the controller using its default port:

```sh
curl --fail-with-body -X POST http://127.0.0.1:47831/api/operations/session.describe \
  -H "Authorization: Bearer $WTC_INSTALLATION_TOKEN" \
  -H 'Content-Type: application/json' --data '{}'
```

For the local operator, set `WTC_ADMIN_SOCKET` to the running controller's
private admin socket path. No credential is needed:

```sh
curl --fail-with-body --unix-socket "$WTC_ADMIN_SOCKET" \
  -X POST http://localhost/api/operations/session.describe \
  -H 'Content-Type: application/json' --data '{}'
```

The API accepts a provider cookie in better-auth mode with the configured public
origin and cookie boundary. A cookie combined with a bearer is refused. The unix,
worker and MCP listeners refuse provider cookies in every mode.
Existing routes retain their authentication. Responses describe authority as
an informational hint; every later operation must authorize again.


The unreleased `integration/auth-unification` build runs schema 64. An
ordinary start never migrates an existing database. Check which of these
four states applies before starting the controller.

| State | Recognised by | Ordinary opening | Operator runs |
| --- | --- | --- | --- |
| Current | trusted fence, schema 64, upgrade marker `complete` | admitted | ordinary start |
| Upgrade needed | trusted fence, and schema below 64 or marker `pending` | `upgrade_required` | `upgrade inspect`, then `upgrade apply --expect <plan hash> --backup-dir <dir>` |
| Pre-fence (the public `0.1.1` package) | no fence | `security_fence_establishment_required` | `auth fence inspect`, then `auth fence establish --expect <hash> --backup-dir <dir>` to reach structure 64 with a pending marker. Continue with the upgrade. |
| Fenced | an unresolved or mismatched witness, or an unacknowledged restore | `security_fence_recovery_required` | `auth fence inspect`, then `auth fence resume`; then upgrade needed |

Check the inspection's `nextStep` before using the command in the table.
A Knowledge [project ID outside the grammar](#knowledge-project-ids-that-stop-the-upgrade)
stops the upgrade until you
[repair it](#repair-the-project-ids).
An [operator ID collision](#operator-id-collisions) or an
[unreadable owner identity](#unsupported-account-ids) requires intervention
before the controller can establish or resume the fence.

To move a `0.2.0` user service, follow
[Upgrade an installation from 0.2.0](#upgrade-an-installation-from-020).

An ordinary start can [finish confirmation after a crash](#after-an-unclean-stop-or-a-storage-failure)
before admitting a current installation. Until then, `upgrade inspect` reports
`fenced` with `nextStep: "start the controller"`. In this case restart normally
with the same paths. Running `upgrade apply` would fail with
`upgrade_wrong_state`. Confirmation never changes the schema.

A fresh installation is created at schema 64 with the marker `complete`. A
schema-64 database without a marker row is corrupt and refused by the database
validation, never treated as needing the upgrade.

#### Databases from earlier integration builds

Schema steps 50 to 64 are frozen as one transition. The build remains
unreleased, and the freeze promises no support for data that an earlier build
migrated. Released versions through schema 49 upgrade as before.

- **Unrecognized history** means that a recorded migration name or checksum
  differs from this build's. Opening the database reports
  `upgrade_history_unrecognized`, at schema 64 too. Backup verification and
  restore report only a general failure. The cause can be a provisional build,
  an edit, corruption or an unsupported version.
- **Schema 50 to 63** with a recognized history is refused as
  `upgrade_intermediate_schema`, whatever its marker or fence. Ordinary starts,
  upgrade and fence commands, backup verification and restore refuse it. If the
  history also differs, you get the unrecognized history answer instead.

Neither refusal migrates the database or publishes a witness. The `auth fence`
commands can still finish an interrupted restore and tighten file permissions
before they read the schema. In both cases:

1. Keep the original database, its WAL, the witness, backups and any unfinished
   restore. Do not edit the migration table, the marker or the witness.
2. If a backup taken at a released schema exists, restore it into a separate,
   isolated installation and follow the upgrade from there. Check that it
   verifies; it does not contain later writes.
3. Otherwise, have an isolated copy reviewed before running anything else on the
   original.

The backup catalog listing reads manifests only. It shows a copy that declares
schema 50 to 63 as unsupported. It does not check the migration history; only
verification reads a copy's database.

A schema 64 database with recognized history and a pending marker is a normal
upgrade source, for example after `auth fence establish` or `resume`. At schema
49, do not reuse an upgrade plan from an earlier build; run `upgrade inspect`
again. With the database and witness unchanged since that plan, `upgrade apply`
typically answers `upgrade_step_mismatch`; after a change it answers
`upgrade_base_changed`, and a plan in an older shape is `upgrade_plan_invalid`.
A repair plan is a separate case, see
[repair the project IDs](#repair-the-project-ids). Older releases refuse
schema 64. To return to one, follow
[Return to a previous release](authorization-upgrade.md#return-to-a-previous-release).
It restores a backup taken before the upgrade into a separate installation,
and later writes are not in it. After a project ID repair, the upgrade's own
backup already holds the new IDs. Read
[the pre-repair backup](#the-pre-repair-backup-and-rollback).

To test the transition, use fresh, isolated synthetic fixtures.

### Convert a legacy installation (integration branch)

The integration build runs `open`, `token` and `better-auth`. An installation
created before authentication modes can still be stored as `legacy`. No start,
restart or ordinary upgrade changes that by itself. The only way out in this
build is the explicit upgrade, only to `token`, and only when you confirm it.

Add the key `convertLegacyTo` to your JSON decisions file. If the upgrade needs
no other decision, the whole file is:

```json
{"convertLegacyTo":"token"}
```

With the controller stopped, run these commands in this order. Use the same
`--data-dir` and `--state-dir` on each, if you use custom directories.

```bash
worktree-control upgrade inspect --decisions decisions.json
worktree-control upgrade apply --expect PLAN_HASH --backup-dir <dir>
worktree-control auth token generate
```

Then start the controller, or refresh and start the user service with
`worktree-control service install --refresh`. A `0.1.1` installation has to
[establish its fence](#the-explicit-upgrade-unreleased-integration-build)
before the inspection.

The conversion stores `token` mode without a token. A token that was stored but
unused in `legacy` mode is cleared and never becomes valid. `upgrade inspect`
says whether there was one, without showing it.

`auth token generate` runs offline and prints the new token once. Save it in a
password manager, then give it to your browser and MCP clients. Until you run
it, `start` and `service install` refuse, also in an interactive terminal, and
so do `auth mode set` and `auth token rotate`. `auth status` reports
`requiresTokenGeneration`.

An installation in `open`, `token` or `better-auth` mode needs no
`convertLegacyTo` decision, and the upgrade keeps its mode and installation
token. It may still need other [upgrade decisions](#upgrade-decisions), such as
project mappings.

The upgrade refuses these cases without converting anything.

| Code | Cause and what to do |
| --- | --- |
| `upgrade_legacy_confirmation_required` | The mode is `legacy` and the decision is missing. Add it and inspect again. |
| `upgrade_decisions_invalid` | The value is not `"token"`, or the stored mode is not `legacy`. Correct or remove the key. |
| `upgrade_authentication_malformed` | The stored policy is damaged, or its generation cannot advance. Keep the database, its witness and backups. |
| `upgrade_authentication_unsupported` | A completed database holds the retired `legacy` mode. Keep the database, its witness and backups. See [databases from earlier integration builds](#databases-from-earlier-integration-builds). |

[A protected resume](#protected-operator-workflow) is a different path. It sets
the mode you give to `auth fence resume --mode` and removes the installation
token, so remove `convertLegacyTo` from the decisions file afterwards. A new
installation needs no conversion either.

#### What the integration build no longer accepts

- **Browser pairing.** Neither the controller nor the CLI prints a pairing link.
  A bookmarked link with a token signs nobody in, and the dashboard removes the
  token from the address without using it. `service open` opens a browser and
  `service url` prints the address. For a supported mode, both use only the
  origin from the access record, even when an earlier version left a pairing
  link there. Both refuse a record with a missing or unsupported mode, such as
  an old `legacy` record.
- **The `mcp-token` file.** It is never read or deleted for you. Once you no
  longer need the previous version, delete `mcp-token` from your data directory
  yourself. Keep its content out of logs and issues.
- **Token variables for local diagnostics.** `doctor` and `config mcp` need
  no token and ignore `WORKTREE_CONTROL_TOKEN`. `config mcp` never prints a
  credential. It prints no `Authorization` header in `open` mode and only a
  placeholder in `token` or `better-auth` mode.

### Upgrade an installation from 0.2.0

These are the commands that move a `0.2.0` user service (schema 49) to the
integration build (schema 64). Read
[Before you start](authorization-upgrade.md#before-you-start) and
[Review the plan](authorization-upgrade.md#review-the-plan) first. Schema steps
50 to 64 are frozen, but the build is unreleased. Use disposable test data in isolated directories, and treat the
upgraded database as disposable.

**Stop unless the installation is isolated and disposable.** The commands below
act on the current OS user's installation by default. Use a separate throwaway
OS user, VM or container with its own `HOME`, npm prefix and user service, and
a `0.2.0` installation there that holds only synthetic data. No live service or
real installation may be reachable from it.

Run the commands as the installation's OS user. If you use custom directories,
add the same `--data-dir` and `--state-dir` to the `backup`, `auth`, `upgrade`,
`service status`, `account`, `role`, `admin-role`, `projects` and `config mcp`
commands. `service install` reads them from the installed definition.

The upgrade stops the managed servers and tests, revokes every agent token and
moves the MCP endpoint. Plan the change with the people whose agents connect.

1. **Build the package** in a checkout of the integration branch:

   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   pnpm package:trial
   (cd dist/package-trial && sha256sum --check SHA256SUMS)
   ```

   Keep this build and its checksums for comparison. Stop if verification fails.
   The tarball is `dist/package-trial/worktree-control-0.2.0.tgz`. That
   directory must be empty before `pnpm package:trial`. The integration build
   reports version `0.2.0`, like the release, so `--version` cannot tell them
   apart.

2. **Let the agents finish** on `0.2.0` and stop them. The upgrade releases
   every claim that is still active, also an expired one. In `legacy` mode,
   either [move to token mode](#move-a-legacy-installation-to-token-mode) now
   with `0.2.0`, or keep the mode and
   [confirm the conversion](#convert-a-legacy-installation-integration-branch)
   in steps 5 and 6.

3. **Keep the controller offline and back up** with `0.2.0`. A stopped but
   enabled unit can restart during the package swap or upgrade. For a standard
   systemd user service, [inspect, disable and stop the unit](authorization-upgrade.md#keep-the-service-offline).
   Here the executable must be in the **one prefix** you replace in step 4,
   with this installation's data and state paths. Confirm `disabled` and
   `inactive` before proceeding.

   For a foreground controller, stop it with `Ctrl-C` and wait for it to exit.
   These systemd instructions do not cover launchd or custom units. Do not
   proceed if another login or reboot could start the controller.

   The parent of the new backup directory must be private (mode `0700`) or
   not exist yet.

   ```bash
   umask 077
   worktree-control backup create "$HOME/worktree-control-backups/0.2.0-before-upgrade"
   ```

4. **Replace the package** in the prefix that holds `0.2.0`. Do not start it.

   ```bash
   npm install --global --prefix "$HOME/.local/worktree-control" \
     ./dist/package-trial/worktree-control-0.2.0.tgz
   ```

   Check that the CLI resolves to this prefix and matches the build from step 1.
   Repeat this check before re-enabling the service after a return.

   ```bash
   command -v worktree-control
   diff -qr dist/cli "$HOME/.local/worktree-control/lib/node_modules/worktree-control/dist/cli"
   ```

   Stop if the path is unexpected or the comparison fails.

5. **Inspect the upgrade.**

   ```bash
   worktree-control upgrade inspect
   ```

   For a `legacy` installation, add `--decisions <file>` with
   [`convertLegacyTo`](#convert-a-legacy-installation-integration-branch).

   It must report `state: "upgrade_needed"`. If `nextStep` is
   `"project-ids inspect"`, [the upgrade cannot
   continue](#knowledge-project-ids-that-stop-the-upgrade). Otherwise read `planHash`,
   [`review.accounts`](#owner-accounts-at-upgrade) and
   `review.authority.reservations`, which counts the claims that the upgrade
   will release.

6. **Apply the plan** that you read:

   ```bash
   worktree-control upgrade apply --expect PLAN_HASH \
     --backup-dir "$HOME/worktree-control-backups/upgrade"
   ```

   It reports `state: "current"` and `schemaVersion: 64`, after writing its own
   `pre-upgrade-v49-<UUID>` backup into that directory and
   [rehearsing](#rehearsal-before-the-database-is-fenced) the upgrade on a copy.

   After a conversion, run `worktree-control auth token generate` now. Steps 8
   and 10 then use the new token.

7. **Account mode only: replace the provider.** The `0.2.0` provider cannot
   enroll or recover accounts in this build. Run step 1 of
   [Turn on account mode](#turn-on-account-mode), then
   [configure the new module](#protected-provider-maintenance) with the same
   origin and `"signingSecret":{"kind":"preserve"}`.

8. **Refresh the service definition.** For a foreground controller, run
   `worktree-control start` with your usual options instead and go to step 9.

   Confirm the unit is still disabled and inactive. Use the new package to
   preview the definition.

   ```bash
   worktree-control service install --print
   ```

   The preview lists each [retired MCP option](#installed-services-and-old-mcp-options)
   that the refresh removes. Check the executable, remaining options and both
   paths. Only then refresh, which starts and enables the service.

   ```bash
   worktree-control service install --refresh
   ```

   If the [refresh fails](authorization-upgrade.md#if-the-refresh-fails),
   follow the systemd recovery checks there. Keep using this prefix for the
   preview and refresh. Never run an older package against upgraded data.

9. **Check the service and access.** For systemd, run these checks twice,
   about ten seconds apart. Expect `enabled`, `active`, the same controller PID
   and a `Dashboard:` line both times. If startup fails, follow the
   [failed refresh procedure](authorization-upgrade.md#if-the-refresh-fails).

   ```bash
   systemctl --user is-enabled worktree-control.service
   systemctl --user is-active worktree-control.service
   worktree-control service status
   ```

   For both service and foreground installations, check the mode, projects and
   MCP address.

   ```bash
   worktree-control auth status
   worktree-control projects list
   worktree-control config mcp
   ```

   The mode is the one you had (`token` after a conversion), your projects are
   listed and the MCP address ends in `/mcp/operations`.

10. **Move the MCP clients.** Change each address to `/mcp/operations` and give
    each client the [credential for the mode](#change-the-client). The upgrade
    keeps the installation token, except after a conversion from `legacy`, where
    you use the one from step 6. It revokes the agent tokens, so in
    `better-auth` issue new ones and grant roles, as in step 9 of
    [Turn on account mode](#turn-on-account-mode). `token` mode accepts no
    agent token, only the installation token.

Sign in to the dashboard again and claim again where you need to. Remote
verification brokers and workers must be upgraded together. See
[worker registration](remote-verification-plan.md#upgrade-an-existing-worker-integration-branch).

The one-prefix Ubuntu trial covered a reboot after the package swap and a
failed refresh with the unit enabled. The [reboots with the unit disabled](authorization-upgrade.md#what-has-been-tested)
used two prefixes.

#### If apply fails

Start with [After an interruption](authorization-upgrade.md#after-an-interruption).
The commands below recover an interrupted upgrade from `0.2.0`. Run them with
the integration build's CLI on the same isolated instance, not with the released
`0.2.0` CLI. Going back to `0.2.0` is a separate procedure, described in
[Return to a previous release](authorization-upgrade.md#return-to-a-previous-release).

After `upgrade_outcome_uncertain`, the database is fenced and no ordinary start
works. `details` name the refusal that stopped the upgrade, when there was one.
With the service still disabled and stopped, resume the fence with your mode
(`token`, `open` or `better-auth`), then inspect and apply again. Skip the apply if the
inspection reports `state: "current"`.

```bash
worktree-control auth fence inspect
worktree-control auth fence resume --expect PREFLIGHT --mode token
worktree-control upgrade inspect
worktree-control upgrade apply --expect PLAN_HASH --backup-dir "$HOME/worktree-control-backups/upgrade"
```

Resume [revokes every credential and grant](#protected-operator-workflow),
releases the claims and removes the installation token. In `token` mode, run
`worktree-control auth token generate` after the apply and give the new token
to the clients. Continue at step 7. In `better-auth`, resume also removes
passwords and second factors, so after that step
[restore each person's sign-in and grant roles again](#after-an-unclean-stop-or-a-storage-failure).
For any other error, follow its `nextStep`.

The following two errors happen before the database is fenced. The database,
its witness, credentials and plan are unchanged, so no resume is needed.

- `upgrade_backup_failed`. Read
  [`backupCategory`](#why-a-backup-failed) and fix that cause. Check that the
  backup directory has free space for the database and attachments. An existing
  directory must belong to you with mode `0700`, and no parent may be writable
  by group or others. An interrupted attempt can leave a hidden `.partial-`
  directory, which is not a usable backup. Apply again with the same plan hash.
- `upgrade_rehearsal_failed`. The backup of this run was kept. Fix the cause
  named in `details`, run `worktree-control upgrade inspect` and apply the plan
  hash it reports. See the
  [rehearsal](#rehearsal-before-the-database-is-fenced).

### Why a backup failed

`upgrade_backup_failed` from `upgrade apply` and `security_fence_backup_failed`
from `auth fence establish --backup-dir` carry `backupCategory`. It is one value
from a closed list. The answer does not include the underlying error or its
path.

| `backupCategory` | What to check |
| --- | --- |
| `destination` | The backup directory or the new backup path was refused. Check its owner, mode `0700` and parent directories, and that nothing else is in the way. |
| `capacity` | Free space or quota. |
| `io` | Another host fault, such as a disk, memory, open file, lock or permission fault. |
| `validation` | The snapshot, manifest or attachments were refused. Keep the database and its witness and check the stored attachments. |
| `unknown` | No cause could be proved. Check the destination, space and the host before you try again. |

### Rehearsal before the database is fenced

`upgrade apply` and `auth fence establish --backup-dir` run their database
transaction on a private copy of the backup they just made, before they fence
the live database. A problem that the data itself causes then stops the command
without revoking anything. Inspection, `auth fence resume`, an already applied
plan and establishment on a trusted fence run no rehearsal.

Plan for the following on the volume that holds the database.

- Free space of at least the database size plus 16 MiB for the copy. After the
  rehearsal the command also checks for the space that the live run's changes
  need. These checks cannot rule out running out of space later.
- A longer stop, by one database copy and one more run of the transaction and
  validation. The increase has not been measured.

The backup directory needs its own space. Every attempt takes a new backup and
none is deleted, so remove the old ones yourself when you no longer need them.

The copy is in the private directory `<database>.rehearsal` beside the
database. It holds the same secrets as a backup. The command tries to remove
it, also after a failure. After a crash or a failed cleanup, the next attempt
that reaches the rehearsal removes leftovers it recognizes. Database files are
removed only when the directory carries the private marker that the command
wrote for this database before the copy, and every entry passes the ownership
and file checks. An empty directory, or one holding only a partly written
marker, is also removed. Database files without the marker are never removed
automatically, even a lone private `state.sqlite3`. The same applies after you
move the data directory to another path. Inspect such a directory and move it
away yourself. Do not delete files you are unsure of. Keep them private.

The error names one of these causes.

| Category | What to do |
| --- | --- |
| `transaction` or `validation` | The live run could have failed the same way after fencing the database. Retrying without a change can fail again, although a temporary or time-dependent fault may not. Keep the database, witness and backup, and use the `details` to find the cause. |
| `capacity` | Free space on the database volume, then try again. |
| `io` | Check the disk, memory and permissions on both the database and backup volumes. The rehearsal can also report `io` if it cannot read the backup or the copied database fails a size or checksum check. |
| `storage` | The `.rehearsal` directory holds something unexpected, lacks this database's marker or is not private to you. Nothing in it was removed. Inspect it, move it to a private location and try again. Keep files you are unsure of. |
| `cleanup` | The rehearsal passed, but cleanup failed. The copy or its directory may remain. If `<database>.rehearsal` exists, check which files are left, then try again so the command can remove recognized leftovers. If it refuses them as `storage`, follow that row. |

For `io`, check the backup directory you passed to the command. Verify that
the backup's `state.sqlite3` is readable and that its size and SHA-256 match
`database.size` and `database.sha256` in `manifest.json`. Keep the files for
diagnosis. Do not restore a suspect
backup or edit its manifest. After you fix the cause, the next attempt
creates a new backup.

A passed rehearsal does not guarantee the live run. For example, a claim can
expire between the two, or the disk can fill. A failure after fencing is still
recovered as described above.

### Owner accounts at upgrade

Before approving the plan, check `review.accounts` in the output of
`upgrade inspect`. When `conversion` is `convert`, the plan lists every
owner ID and status. Only **one owner in total, with active status** qualifies
for an installation `admin` grant. For example, an active owner and a revoked
owner together qualify for no grant. A fresh installation has no initial admin.

`upgrade apply` converts all owners to human accounts. It preserves their
IDs, active or revoked status, provider mappings, passwords, factors and
historical authorship. Old owner sessions stay revoked. An enrolled person
can sign in through the configured provider if the account is active.

**After quarantine of an already converted database, no admin grant
returns automatically.** Look for `conversion: "recorded"` and the reason
`already_converted`. The statuses listed there describe the accounts at
conversion. If the installation started at schema 57 or later, the review instead
shows `conversion: "fresh"` and `no_owner`. Neither case creates a grant.
The [continuity record](architecture.md#owner-continuity-schema-step-57-integration-branch-only)
lets the controller verify the database even after a former owner has
been disabled. The local operator retains access through the private
socket or offline under the controller lock. Review the surviving accounts
before [granting roles again](#manage-roles-integration-branch).

### Unsupported account IDs

The fence first checks whether the database still matches the recorded
owners. An oversized or unreadable historical owner ID can stop the upgrade
at this check, before an account report is available. If inspection returns
a pre-fence or fenced state with the next step `resolve the owner continuity
failure`, look for `ownerContinuity.reason` in the output of
`auth fence inspect`.

- `owner_id` means the reader cannot recover an exact historical owner ID.
- `owner_count` means the database has more than 64 owners.
- `record` means the reader found inconsistent conversion data.

After conversion at schema 57, the database cannot open if its conversion
record is missing or inconsistent, or if an old owner session lacks a
recorded revocation. No inspection result or reason field is available.
`upgrade inspect` and `upgrade apply` return `upgrade_failed` with the next
step `resolve the owner continuity failure`. The three `auth fence` commands
(`inspect`, `establish` and `resume`) return `security_fence_pending`.
Check the accompanying message for the owner continuity failure. Both
codes can also indicate other problems.

In all these cases, stop the upgrade.
Both `auth fence establish` and `auth fence resume` need the same owner
identity and cannot repair it. Preserve the database, its witness and
backups together. Before any repair, have a reviewer check the stored IDs,
their references, the conversion record and its members. For each former
owner session, check both the revocation status and its timestamp.
Truncating an ID or substituting a
character for invalid bytes can identify a different account.

When the database reaches `upgrade_needed`, both `upgrade inspect` and
`upgrade apply` check all owner, human and agent IDs, including revoked
accounts. IDs must start with an ASCII letter or digit and contain 1 to 160
ASCII letters, digits, periods, underscores, colons or hyphens.

If either command reports `upgrade_account_id_unsupported`, keep the database,
its witness and backups together. Check `details.count` for the total and
`details.findings` for up to 100 affected rows. Each problem identifies
the row by its SQLite rowid. The displayed ID may be escaped, shortened
or replaced with the rowid if the stored bytes cannot be displayed as
text. A truncated list can omit rows. Arrange a reviewed migration of
the affected IDs and their references
before running `upgrade inspect` again. The refusal leaves any existing plan
in place. It takes no upgrade backup and changes no account.

### Operator ID collisions

Schema 56 reserves the principal ID `operator` for local authorship.
`upgrade inspect` tells you whether the upgrade will create this author or
keep the existing reserved row. There is no decision to supply for it.
The upgrade keeps all previous author labels, including `installation` with
method `none`.

If an older database already uses that ID, stop the upgrade. The
`nextStep` value `"resolve the operator ID collision"` means the existing
principal needs a reviewed migration. Keep the database, its witness and
backups together. Neither command family renames or converts an account.
Editing the live tables or deleting the witness can invalidate the security
checkpoint.

- `auth fence inspect` includes `operatorCollision` only when it finds a
  conflict. The report retains the witness diagnostics. Resolve the ID
  conflict first, even if `establishmentAllowed` is true.
- `upgrade inspect` refuses with `upgrade_operator_collision` even when
  the database still needs fence establishment or recovery. It writes no
  plan. When the database is ready for upgrade, `upgrade apply` checks
  again before taking a backup.
- `auth fence establish` and `auth fence resume` report
  `security_fence_operator_collision` even when the fence is already
  trusted. They leave the database and witness unchanged.

### Ordinary admission

Every ordinary opening (the controller, the service and `service install`, and
the offline `auth`, `auth provider`, `knowledge`,
`doctor`, `config mcp`, `remote-verification` and `transfer`
commands) checks admission before ordinary database writes. A fence refusal
takes precedence over `upgrade_required`. With a restore handoff pending,
`service install` does not open the database, so it proceeds, issues no token
and starts the service; that start completes the restore and is then refused
until `auth fence resume` and the upgrade. The refusal is printed as one JSON
body on stderr with exit code 1:

```json
{"code":"upgrade_required","error":"upgrade_required: This database requires an explicit offline upgrade before ordinary access. Next step: upgrade inspect.","nextStep":"upgrade inspect","state":"upgrade_needed"}
```

The upgrade commands run offline only, with the controller stopped:

```sh
worktree-control upgrade inspect [--decisions <file>] --data-dir /private/installation
worktree-control upgrade apply --expect <plan hash> --backup-dir /private/backups --data-dir /private/installation
```

`upgrade inspect` writes nothing except, in "upgrade needed" without a
[refusal](#knowledge-project-ids-that-stop-the-upgrade), the plan it
reports: its hash, the operator's lines and the review. A
[decisions file](#upgrade-decisions) changes the project mapping.
`upgrade apply` writes `pre-upgrade-v<source schema>-<UUID>` into
the backup directory first, [rehearses](#rehearsal-before-the-database-is-fenced)
the plan on a private copy of it, then executes exactly the inspected plan. Its
errors are `UpgradeError` bodies (`code`, `error`, `nextStep`, `state`,
`committed` and bounded `details` when they apply); see
[the explicit offline upgrade](architecture.md#explicit-offline-upgrade-integration-branch-only).

#### Knowledge project IDs that stop the upgrade

A Knowledge project ID must match
`^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`. Project creation and Hub import enforce
this. Pass the exact ID to `knowledge execute-import --target-id`, because
surrounding spaces cause a refusal, also on resume. An older installation may
hold other IDs. The new authorization cannot name such a project: the resolver
leaves it out, and one grant on it makes the grants snapshot refuse the whole
account. While the database is in "upgrade needed", any such ID, active or
archived, stops the upgrade:

- `upgrade inspect` succeeds with `nextStep: "project-ids inspect"` and a
  `projectIds` report. It gives no plan hash, acts, review or decisions. A plan
  file from an earlier inspection stays in place but cannot be applied.
- `upgrade apply` refuses with `upgrade_project_ids_invalid` before it reads a
  plan, takes a backup or writes the database or witness.

Other refusals can come first: an intermediate schema, an
[operator ID collision](#operator-id-collisions), an
[unsupported account ID](#unsupported-account-ids) and, in `apply`, the owner
continuity check. A pre-fence or fenced state is also reported first. Follow its
`nextStep`, then inspect again. In the "current" state `upgrade inspect` still
reports such IDs, without refusing anything.

The report has `count`, `projects`, `limit` (100), `truncated` and, when the
count is above zero, a fixed `notice`. Each entry has the stored `id` and its
`status`: `active`, `archived`, or `null` for any other stored value. An ID of
more than 200 characters is cut and marked `idCut`. `id` is `null` when the
[stored value cannot be shown as text](#list-the-invalid-project-ids).

To continue, give every such project a new ID with the
[offline repair](#repair-the-project-ids). It is part of the unreleased
integration build only. Do not edit the tables with SQL, delete the plan or
witness, or rename anything by hand. The `current` state has no repair: the
command refuses a completed upgrade.

#### List the invalid project IDs

`project-ids inspect` reads the database offline and changes no data. Stop the
controller first and use the same directories as for the upgrade:

```sh
worktree-control project-ids inspect --data-dir /private/installation
```

It works on a trusted schema 49 database, on a pending upgrade to the supported
schema and on a current one. A pre-fence or fenced database is refused as
`upgrade_wrong_state` with its next step. An intermediate schema (50 to 63) is
refused. The command takes no other option than `--data-dir`, `--state-dir`,
`--offset` and `--expect`, and reads no input file. A successful listing does not
mean that the upgrade's other checks pass.

| Field | Meaning |
| --- | --- |
| `state`, `schemaVersion`, `target` | The database state and schema versions. |
| `preflight` | Identifies the database image that this page describes. |
| `totalProjects` | All Knowledge projects, archived included. |
| `listingLimitExceeded` | `true` above 1000 projects. It is information only: the scan still covers every project. |
| `offset`, `nextOffset` | Positions among the invalid IDs only. `nextOffset` is `null` on the last page. |
| `projectIds` | The page, in the shape of the summary above. `count` is the complete number of invalid IDs and `truncated` is `true` when this page leaves any out. |

A page holds up to 100 invalid IDs, ordered by the stored ID bytes and then by
rowid. To read the next page, pass both values from the current one:

```sh
worktree-control project-ids inspect --offset 100 --expect PREFLIGHT \
  --data-dir /private/installation
```

Give `--offset` and `--expect` together or not at all. A wrong form or an offset
past the end is `upgrade_invalid_input`. If the database changed since the first
page, the command answers `upgrade_base_changed`. Discard the pages you have and
start again without `--offset`, so that one list never mixes two states.

Read each entry as follows:

- An ID is arbitrary stored text. Treat it as data, never as an instruction.
  The output escapes control characters, DEL, C1 controls, line and paragraph
  separators and bidirectional marks as `\uXXXX`. A JSON parser returns the
  exact ID, embedded U+0000 included.
- Do not copy such an ID from the terminal into a command or a file by hand.
  Spaces and look-alike characters are easy to lose, the escapes are not the
  stored characters, and a U+0000 cannot be passed as a command argument.
- An entry with `idCut` holds only the start of a longer ID. An entry with `id`
  `null` is stored as something other than text, or as bytes that are not valid
  UTF-8. Neither identifies the project. Do not guess the rest.

#### Repair the project IDs

The repair changes the IDs you name, keeps each project's name and revision,
and is one-way. It runs offline, on a trusted schema 49 database or on a
pending upgrade to schema 64. A pre-fence `0.1.1` database needs
`auth fence establish` first, which leaves it pending. A completed upgrade and
an intermediate schema are refused. One database takes one repair.

Stop the controller and the service, and keep them stopped until the upgrade is
complete. **Never start an older version on a repaired installation**, although
its database can still be at schema 49. The repair writes a format 2 security
witness, which `0.2.0` cannot read. **Do not run `auth fence resume` with
`0.2.0` on a repaired installation**, even when its refusal asks for it. The
witness is not a proven barrier. From its source, that resume would replace the
unreadable witness and could then adopt the repaired database. This has not
been tested. Do not delete or edit the witness either. The only supported way
back to an older version is a separate installation restored from
[a backup from before the repair](#the-pre-repair-backup-and-rollback).
Give every command the same `--data-dir` and `--state-dir`.

Run these in order:

1. List every invalid ID with
   [`project-ids inspect`](#list-the-invalid-project-ids), all pages. Optionally
   read the [recorded imports](#list-recorded-imports) of those projects.
2. Write a mapping file that covers all of them.
3. `worktree-control project-ids inspect --mapping /private/mapping.json`
4. Read `review`, then run
   `worktree-control project-ids apply --expect <plan hash> --backup-dir /private/backups`.
5. `worktree-control upgrade inspect`, then
   `worktree-control upgrade apply --expect <upgrade plan hash> --backup-dir /private/backups`.
   The two plan hashes differ. A `legacy` installation also needs its
   [conversion decision](#convert-a-legacy-installation-integration-branch) here.
6. Before you start anything, run `worktree-control auth token generate` if the
   upgrade converted a `legacy` installation, or if you ran
   `auth fence resume --mode token` on the way. An ordinary upgrade of a `token`
   installation keeps its token.
7. Start the controller or service.

The repair does not run the upgrade's other checks, so `upgrade inspect` or
`upgrade apply` can still refuse afterwards.

A repair that an earlier integration build stored at schema 49 in the same
evidence format is kept and replays as already applied. The database does not
record which build made it. A repair plan from such a build still applies if the
database and witness are unchanged and every check of `apply` passes.

##### The mapping file

```json
{"format":1,"projects":[{"from":"Old project","to":"old-project"}]}
```

The file is UTF-8 JSON, at most 8 MiB and 50 000 entries, without other keys or
duplicate keys.

- `from` is the exact stored ID. Nothing is trimmed or normalised, and spaces,
  U+FEFF and U+0000 are part of it. Take it from the listing with a JSON parser.
- `to` matches `^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`, differs from every other
  `to`, and is unused: no project, registration, remote identity, stored
  reference or export schedule file names it.
- The entries are exactly the invalid IDs. A missing, extra or repeated one
  refuses the whole file. Nothing is derived or partly repaired.

The repair cannot fix a project whose stored ID is not text, not valid UTF-8, or
not 1 to 160 UTF-16 units long. An entry with `idCut` in the listing is such an
ID.

##### Read the plan, then apply it

`inspect --mapping` changes neither the database nor the witness. It writes a
private plan under `<database>.project-ids/`, replacing an earlier one, and
prints `state`, `schemaVersion`, `preflight`, `planHash`, `review` and
`nextStep`. A refused mapping leaves an earlier plan as it was.

`review.mappings` shows, for each project, its status, the rows to rewrite by
table and column, `completedImports`, unfinished imports, the number of import
sources and, under `retained`, the rows that keep the old ID. `review.evidence` gives the
size of the record the repair stores, and `review.schedules` the references in
the [export schedule files](#export-schedules-keep-the-old-id).

`apply` executes only the plan named by `--expect`. It recomputes the review,
writes and validates its own backup, rehearses the transaction on a private copy
of it, and then changes the live database in one transaction. A changed database
or schedule file is refused; inspect the mapping again. On success it reports
`alreadyApplied`, the `backup` path, `planRemoved` and
`nextStep: "upgrade inspect"`.

##### What the repair changes

- Rows that name the project move to the new ID, existing grant and role rows
  included. The repair creates no grant, role or credential. The upgrade then
  [revokes the old grants](#what-the-upgrade-resets-and-keeps) as usual.
- Record history moves with its project: its project column, the record ID of
  the project's own history and the project ID at the top level of each
  previous-state snapshot.
- The old ID stays in audit events, in stored results of earlier requests and in
  text the repair does not interpret. It opens nothing. Record IDs, batch IDs,
  authors, names and revisions also stay. Update your own scripts and clients to
  the new ID.
- A completed Hub import keeps its replay, subject to the existing checks: the
  same author and the same batch identity. The operator cannot run or replay
  another author's batch, such as one imported on `0.2.0`.
- The upgrade records the old ID as the
  [import origin](architecture.md#knowledge-import-origins-schema-step-64-integration-branch-only)
  of each Hub source the project had at the repair. Those sources take no new
  import into the project, so the same records are not imported twice. Other
  sources import as before.
- The 1000-project listing limit does not change. The repair covers every
  invalid ID even above it, while project listing still refuses more than 1000.

##### Export schedules keep the old ID

The repair only reads `user-schedules.json`, its kept `format-1` and `format-2`
copies and `user-export-recovery.json` beside the database. It rewrites none of
them. A schedule keeps the old ID, as does its history. The integration build
suspends every enabled schedule from `0.2.0` as `upgraded` at its first start.
A schedule that names a missing project cannot run
(`project_unavailable`). After the upgrade, do not only save the old settings
again. Save the schedule with the new project ID or create a new one.

`review.schedules` gives each file's format, size, digest and reference counts,
the number of affected projects and up to 256 of them, with `truncated`. A new
ID that any ledger already names is refused (`schedule_target_used`); choose
another. An unsafe, changed, invalid or incomplete set of files is refused too.

##### Refusals

Each refusal is a JSON error with `code`, `nextStep` and bounded `details`.
Stored text is not repeated in it.

| Code | Cause and action |
| --- | --- |
| `project_ids_mapping_invalid` | The file, an entry or its coverage. Correct the file and inspect again. |
| `project_ids_links_refused` | A new ID is in use, or a stored reference, ID or JSON value cannot be rewritten safely. A different `to` helps only with a used ID. |
| `project_ids_schedule_refused` | The export schedule files, see above. |
| `project_ids_evidence_refused` | The stored repair evidence does not verify or names another plan, or the data exceeds its bounds. |
| `project_ids_plan_invalid`, `project_ids_plan_changed`, `upgrade_base_changed` | The plan is missing, unreadable, foreign, not the one named, or out of date. Inspect the mapping again. |
| `project_ids_backup_failed` | The database and witness are unchanged. Check `backupCategory`, free space and directory permissions. Files left by the attempt are not a usable backup. |
| `project_ids_rehearsal_failed` | The rehearsal stopped; the live database and witness are unchanged and the backup is kept. |
| `upgrade_wrong_state`, `upgrade_owner_running`, `upgrade_owner_changed`, `upgrade_restore_unfinished` | Follow `nextStep`. |

##### Recover an interrupted repair

Do not delete the plan, witness or backups, and do not start a controller.
Follow the `nextStep` of the error:

- `project_ids_witness_unchanged`: nothing changed. Run the same `apply` again.
- `upgrade_source_changed`: nothing was written to the database, but the witness
  is pending. Run `auth fence inspect` and `auth fence resume`.
- `project_ids_outcome_uncertain`: `details` says whether the commit is proven
  and whether the witness is confirmed. With `nextStep: "project-ids apply"`,
  run the same command again. With `auth fence resume`, resume first.
- `project_ids_output_unavailable`: the command finished but its output was
  lost. Run it again.
- No answer at all, after a crash or power loss: run `auth fence inspect`. If it
  asks for a resume, resume. Then run the same `apply`.

`auth fence resume` revokes credentials and grants and leaves the upgrade
pending; see [recovery](#after-an-unclean-stop-or-a-storage-failure).

Running `apply` again with the same `--expect` rests on the evidence stored in
the database, not on the plan file. A stored repair answers
`alreadyApplied: true` with `backup: null` and writes nothing, also after a
resume or a completed upgrade. If the repair did not commit and the database has
since changed, the command answers `upgrade_base_changed`: run
`inspect --mapping` again and apply the new plan. `--backup-dir` is required in
every case.

##### List recorded imports

```sh
worktree-control project-ids imports --data-dir /private/installation
```

This read-only listing shows the stored results of completed Hub imports: before
a repair, those of the projects with invalid IDs; afterwards, those published at
the repair, also after the upgrade. It runs no import and acts as no author.

Each entry keeps the batch ID, plan and source identifiers, original author
(`actorPrincipalId`), times and counts, with `recordedTargetProjectId` and the
current `targetProjectId`. It never shows the source repository path or an error
text, only whether one is stored. `verified` means the stored row is consistent,
not that its author signed it; `failedChecks` and `notShown` explain the rest.
`notListed` counts unfinished imports and the operator's own.

A page has up to 100 entries and can end earlier at its size limit. For the next
one, pass `--offset <nextOffset> --expect <preflight>` from this listing. The
offsets of `project-ids inspect` count something else; do not mix the two.

##### The pre-repair backup and rollback

`apply` writes `pre-project-id-repair-v<49 or 64>-<UUID>` into `--backup-dir`.
It holds the database and attachments, not the export schedule files. It is a
[maintenance backup](package-trial.md#maintenance-backups): nothing rotates or
deletes it. Keep it, and any `pre-establishment-` backup, until you no longer
need to return.

The upgrade's own backup already has the new IDs. To get the old ones back with
`0.2.0`, follow
[Return to a previous release](authorization-upgrade.md#return-to-a-previous-release)
and restore the schema 49 pre-repair backup. Older versions cannot open a
`v64` backup. An installation that started on `0.1.1` can return to `0.1.1`
through its `pre-establishment-` backup.

For the repair case, keep to these rules.

- Use the published `0.2.0` package in its own prefix. The integration build
  also reports `0.2.0`.
- Stop the upgraded controller and [keep its service offline](authorization-upgrade.md#keep-the-service-offline).
  Give the returned installation new, empty data and state directories, and
  pass the same two on every command.
- Restore the backup by its absolute directory path. Newer versions read a bare
  name as a catalogue ID.
- Run `backup restore`, `auth fence inspect`,
  `auth fence resume --expect <preflight> --mode token` and `auth token generate`.
  [Recover an owner session](authorization-upgrade.md#finish-020) only if the
  backup has an active owner. Copy the schedule ledger as below before the first
  start. The resume is required. It revokes every credential and grant.
- Do not move or copy the restored installation afterwards. `0.2.0` refuses
  such a copy.

All database writes, attachments and exports made after the pre-repair backup
are missing from the returned installation.

A database restore does not rewind the schedule files, and no backup holds
them. Before the integration build's first start, consider saving a private copy
of `user-schedules.json` beside the pre-repair backup. Copy one file from
`<database>.backup-operations/` of the repaired installation to
`user-schedules.json` in the same directory of the returned one. The directory
needs mode `0700` and the file mode `0600`.

| State of the repaired installation | File to copy |
| --- | --- |
| The integration build never started | `user-schedules.json` |
| It started and kept a copy | `user-schedules.format-<n>.json`, which is `user-schedules.format-2.json` for a `0.2.0` ledger |
| `0.2.0` never started there, so there was no ledger | none |

If a file is missing for any other reason, stop. Do not write one by hand.
Schedules saved and exports made later are not in the old ledger. Review the
returned schedules before you enable any user backup option.

This sequence was tested only with synthetic data in `token` mode, with the
published `0.2.0` package, a provisional build of the integration branch and a
format 2 ledger (`user-schedules.format-2.json` when a kept copy was used). It
covered a repair of a trusted schema 49 database. The recovered owner saw the
schedules listed with the reason `forbidden`. No scheduled export ran. A repair
on a pending schema 64 upgrade, a return to `0.1.x` after an ID repair, other
modes and real data have not been tested. The ordinary return to `0.1.1`,
without an ID repair, is tested separately.

A restore into the integration build is a fenced restore. It brings the old IDs
back and allows a new repair; if a later schedule file names an earlier new ID,
choose a different one.

##### What the repair records and shows

The database keeps the old and new IDs, the source IDs and digests of the
published results, and the audit events that hold them. It adds no repository
path, error text or author to them. The plan file, the command output and every
backup contain project identifiers; the listing also shows authors and source
identifiers. Keep them as private as the database.

#### What the upgrade resets and keeps

The upgrade resets the old authorization model and keeps everything else:

- **Reset.** Every row of the six old grant tables (Knowledge grants and roles,
  runtime delegations, human runtime memberships, remote principal and worker
  grants) is revoked; every agent token, worker token and owner session is
  revoked; runtime credential scopes stay as inert rows; active claims are
  released, pending remote work is cancelled, queued and running tests are
  interrupted.
- **Kept.** Principals, provider accounts, passwords and factors, projects,
  Knowledge and history. In `open`, `token` and `better-auth` mode, also the
  mode and the installation token. A `legacy` installation instead needs a
  [confirmed conversion](#convert-a-legacy-installation-integration-branch) to
  `token` mode, which keeps no token.
- **Converted.** Each owner becomes a human account. Check the
  [one-time admin decision](#owner-accounts-at-upgrade) before applying.

Remote verification brokers and workers must be upgraded together, and each
worker [registered again](remote-verification-plan.md#upgrade-an-existing-worker-integration-branch).

Returning to an earlier release is not a downgrade in place. Follow
[Return to a previous release](authorization-upgrade.md#return-to-a-previous-release).

After a restore, run resume, inspect and apply in that order before
recovering credentials. Recovery can clear authentication material that
an ordinary upgrade would preserve. A new credential grants no roles.

`pre-establishment-…`, `pre-project-id-repair-…` and `pre-upgrade-…` backups
are plain trees that the operator removes; the catalogue protects them and never
rotates them. Restoring one with this build is a fenced restore that needs resume
and the upgrade again.

#### Upgrade decisions

`upgrade inspect --decisions <file>` reads JSON with these optional keys:

```json
{
  "links": [{ "registrationId": "…", "projectId": "…" }],
  "bindings": [{ "remoteIdentityId": "…", "registrationId": "…" }],
  "isolate": { "registrations": ["…"], "remoteIdentities": ["…"] }
}
```

`links` accepts an existing link of a registration to a Knowledge project.
`bindings` accepts an existing binding of an old remote project to a
registration. `isolate` gives the named subject a new project of its own. Take
the IDs from the review that `upgrade inspect` prints. The
[decision rules](architecture.md#decisions) say what is refused.

### Operation idempotency records and their key (integration branch)

Schema step 53 introduced `operation_idempotency`. The operations runner
uses it for keyed writes including `knowledge.create_thread`, `account.enroll`
and `account.recover`. Earlier Knowledge writes have their own
records. A key from the earlier service cannot prevent a second write
through a shared operation.

- **The key file.** At each start the controller loads, or on first start
  creates, `state.sqlite3.operation-key` beside the database: 32 random bytes,
  mode 0600, owned by the service user, one link. The controller refuses keyed
  requests (`idempotency_unavailable`) and writes one
  `operations.retention_unavailable` diagnostic when the file is unsafe (another
  mode, owner, a symlink or hardlink) or has the wrong size; it never overwrites
  it. Ordinary requests are unaffected. Offline commands never create it.
- **Backups.** A backup holds the database image, the attachments and the
  manifest only; the key file is not in it. A restore into the same data
  directory keeps the key that is there.
- **Password changes.** Protect the key separately from database copies.
  A full directory snapshot can contain both. Someone with the key, a
  retained request fingerprint and the other input fields can check password
  guesses much faster than the sign-in provider does. The 24-hour retry
  limit does not remove fingerprints from earlier backups or snapshots.
- **A lost or replaced key.** Deleting or replacing the file deletes no record.
  At the next start every record written under the old key becomes
  `unknown`, and a retry of such a key answers `idempotency_conflict` or
  `outcome_unknown` until the record expires (24 hours after its last write),
  never a second run. To rotate the key, replace the file while the controller
  is stopped; there is no command.
- **After automatic confirmation.** A completed record retains its result
  for the rest of its normal lifetime. A retry still needs the original
  identity, input and key and must pass current authorization. An interrupted
  attempt that reached `started` without a durable completion becomes
  `unknown`. A business change alone cannot establish completion.
- **After a restore or a fence resume.** The quarantine turns every record
  that survived in the recovered database into `unknown`, so a retry of an
  old key never replays a pre-recovery result and never runs again silently.
  A key first used after the backup was taken has no record in the restored
  database, and its retry runs fresh: reconcile the effects made after the
  backup's snapshot before retrying them.
- **Database rollback.** From schema 55, each transaction that changes a
  record advances the security checkpoint. If an older copy of the database
  is put back while the later witness remains in place, ordinary startup
  refuses access. Restoring both the database and its matching witness
  together is outside the [fence's protection](#external-security-fence-and-protected-resume-p3b).

## Owner and agent identities

This section, down to [Account mode](#account-mode-better-auth), describes the
`0.2.0` release candidate. The integration build removed its `identity`
commands. There, use [role administration](#manage-roles-integration-branch)
and [agent tokens](#manage-agent-tokens-integration-branch).

Agent credentials work in `legacy`, `token` and `better-auth` modes. The owner
session administers them; in account mode it is accepted only by protected
local administration. `open` mode ignores bearer credentials and cannot
administer scoped runtime access.

### Knowledge roles (A1)

Knowledge operations use a shared application policy in HTTP, MCP and CLI.
The persisted `owner` identity is interpreted as a human subject by that policy;
its ID, credentials, signed vault operations and historical records stay intact.
Schema migration 35 adds project-scoped role bindings without changing grants.

For existing owner/agent credentials, effective permissions are the intersection
of the explicit Knowledge grant and an optional role:

| Role | Allowed ceiling (still requires the corresponding grant) |
| --- | --- |
| `reader` | Read Knowledge, export, read attachments |
| `operator` | Reader actions plus write Knowledge, import, write attachments |
| `manager` | Operator actions plus approve; only an owner/human session |

Exports/imports and attachment permissions remain explicit grants. Roles neither
create access to other projects nor grant runtime or ENV permissions. A revoked
binding denies all Knowledge access for that principal/project, including
project discovery; it never falls back to the old grant. An absent binding
preserves existing grants. Changing/revoking the grant remains an independent
restriction. Current credential, grant and role are checked for every operation,
including an idempotent retry and requests within an existing MCP session.
Discovery filters effective permissions before pagination and reports the same
write ceiling to the dashboard.

An owner session or the existing installation authority administers roles:

```bash
worktree-control identity set-knowledge-role --principal-id <id> --project-id <knowledge-id> --role reader --expected-revision 0
worktree-control identity list-knowledge-roles --principal-id <id>
worktree-control identity revoke-knowledge-role --principal-id <id> --project-id <knowledge-id> --expected-revision 1
```

First assignment requires an active Knowledge grant and revision `0`; subsequent
changes require the current binding revision. Revocation keeps a tombstone and
increments the revision. Restoring access requires an explicit new assignment
with that revision. Repeating a stale mutation returns a revision conflict
(HTTP 409); read current state before deciding whether to retry. Audit and binding
updates are atomic. Role administration is not exposed as an agent MCP tool.
The online CLI calls `/api/identity/admin`; the offline CLI uses the same service
under the controller lock. Unknown fields and role options are rejected.

The compatibility installation authority in `open`/`token` mode still bypasses
Knowledge roles. Individual human accounts use the protected membership workflow
under [account mode](#account-mode-better-auth). ENV roles are not implemented.
Runtime credential scopes and optional expiry are available through A2 below. The
shared policy denies reserved ENV actions; the existing DEV vault continues to
require its separate signed proof and exact grants, with `use` unavailable. On
the integration branch the DEV Vault follows
[the `secrets` role](#keep-development-credentials-integration-branch) instead.

Full backups retain bindings, revisions, tombstones and audit. As with existing
credentials, restoring an older snapshot can restore older authorization state.
The [security fence](#external-security-fence-and-protected-resume-p3b) refuses
that snapshot until a protected resume quarantines it.

### Scoped runtime agents (A2)

This section describes the 0.2.0 release candidate. On the integration
branch, the old project and identity tools have been removed. See
[project resources on MCP](#project-resources-on-mcp-integration-branch)
for the available reads and credential requirements.

A scoped agent can discover registered runtime projects, reserve one discovered
worktree, control its claimed managed server, select an existing literal profile
and configure preset timeouts. Independently delegated finite verification is
also available. The accepted runtime actions are:

| Action | Operations |
| --- | --- |
| `projects:read` | Filtered `list_projects`, safe `get_project_status`, `list_worktrees` |
| `claims:manage` | Acquire, renew and release the session's own lease |
| `runtime:control` | Start, restart and stop under an active own lease; also required for `claim_project` with `start: true` |
| `profiles:select` | List literal profile names/selection/revision and select an existing profile while stopped |
| `config:write` | Read discovered preset IDs/default/override timeouts and change project-wide timeout overrides for future enqueues |
| `tests:run` | Discover exact worktrees/presets, enqueue finite jobs and read/wait for own credential-bound runs; originating session may cancel |

The owner delegates actions to a stable agent for each registered runtime
project. Each credential has an exact project/action ceiling. Effective access
is their intersection, requiring an active agent, credential, delegation and
stored owner sponsor. Both credential and delegation expiry apply. A sponsor
is derived from the authenticated owner session; callers cannot supply one.
The owner's session may expire without ending durable sponsorship. Revoking the
owner principal blocks sponsored authority. Knowledge grants, DEV vault grants
and remote-verification grants (both release candidate only) remain independent.
Adding actions to a delegation never widens an existing credential. Issue a new
credential with the intended ceiling; rotation can only preserve or narrow it.
These actions assign no manager role and grant no ENV or secret access.

#### Owner workflow

Run these commands as the installation's OS owner, against the intended data
and state directories. They are examples, not automatic installation changes.
If no owner session exists, `identity bootstrap-owner` creates the first one;
`identity recover-owner` is the protected local OS recovery operation for an
existing owner. Recovery requires the stopped controller's singleton lock.
Save the returned owner session privately. Load it through your secret manager
into `WORKTREE_CONTROL_OWNER_TOKEN`, never as a command-line token argument.
`WORKTREE_CONTROL_TOKEN` is the fallback for older identity commands, but an
installation token cannot authorize these new commands. Open mode ignores
bearer credentials and cannot administer scoped runtime access.

```bash
worktree-control identity bootstrap-owner --label 'Local owner'
```

After bootstrap, load the private owner-token environment variable, then run:

```bash
worktree-control identity create-agent
```

Record the returned principal ID as `AGENT_ID` and the intended
registered runtime project ID as `PROJECT_ID`. Runtime project IDs come from
existing project registration, not Knowledge project IDs. This example assumes
those nonsecret variables are set and creates a delegation with no expiry:

```bash
worktree-control identity set-runtime-delegation \
  --principal-id "$AGENT_ID" --project-id "$PROJECT_ID" \
  --actions projects:read,claims:manage,runtime:control --expected-revision 0
worktree-control identity issue-runtime-credential \
  --principal-id "$AGENT_ID" --label 'Private MCP client' \
  --projects-json "[{\"projectId\":\"$PROJECT_ID\",\"actions\":[\"projects:read\",\"claims:manage\",\"runtime:control\"]}]"
worktree-control identity list-runtime-access --principal-id "$AGENT_ID"
```

`--projects-json` is a JSON array of 1–64 unique project IDs with explicit action
arrays. It supports several projects without combining their scopes. Unknown
fields/actions, repeated flags, missing values and trailing arguments are
rejected. No command accepts a raw token flag or reads scope files. Listing
returns credential metadata, stored ceilings, delegations and current effective
access, never raw tokens. Issuance and rotation print the new raw token once;
only verifiers and nonsecret metadata persist.

There is no default credential or delegation lifetime. Add `--expires-at` with
a future ISO timestamp when a bound is needed. `set-runtime-delegation` replaces
the delegation. At revision `0`, omitting `--expires-at` means no expiry.
For updates/restoration with a later revision, the CLI requires `--expires-at`:
pass the current future timestamp to preserve its bound or `none` to explicitly
remove it. Read `list-runtime-access` before changing actions. The HTTP/service
contract preserves the existing expiry when the field is omitted on an update,
including an already expired bound. Explicit null removes it; omission on creation
means no expiry. Updates and revocations require the current revision.
Revocation retains a tombstone; restoration is a new set with its revision.
Stale mutations fail with a revision conflict (HTTP 409).

#### Private MCP configuration and runtime use

Use the MCP URL configured for this installation. `worktree-control config mcp`
shows its endpoint, but generates compatibility configuration rather than a
scoped credential configuration. In the client's private secret store/config,
replace its authorization header with the once-issued agent token. A template
is shown here; replace both placeholders locally:

```json
{
  "mcpServers": {
    "worktree-control-scoped": {
      "type": "http",
      "url": "<configured MCP endpoint>",
      "headers": { "Authorization": "Bearer <once-issued runtime credential>" }
    }
  }
}
```

Keep the actual configuration and tokens out of repository files, `AGENTS.md`,
`CLAUDE.md`, prompts, chat, logs and issues. The agent receives its own token,
never the owner's session or the installation token.

In that client, call `get_identity` to inspect `runtimeAccess`, then
`list_projects`, `list_worktrees` and `get_project_status`. Use the exact
returned worktree path with `claim_project`, a reason, a stable idempotency key
and an optional TTL of 30–1800 seconds. A scoped claim defaults to `start: false`.
It reserves the worktree without starting or moving the server. Set `start: true`
explicitly when execution is authorized; both `claims:manage` and
`runtime:control` are required. Alternatively acquire without starting and call
`start_project` with the returned project/reservation IDs and a new idempotency
key. `restart_project` and `stop_project` use the same own-lease requirement.
If the previous holder left a server running on another worktree, explicit
`start_project` or `restart_project` stops it and starts the claimed worktree.
`stop_project` stops the project's managed server without changing the selected
worktree or releasing the claim. Every operation still requires current
`runtime:control`; a reservation alone does not authorize runtime changes.
For example, these are MCP tool argument objects, with placeholders replaced
by discovery/claim results:

```json
{
  "projectId": "<registered project UUID>",
  "worktreePath": "<exact discovered path>",
  "reason": "Verify the requested change",
  "idempotencyKey": "verify-claim-1",
  "ttlSeconds": 900,
  "start": true
}
```

Call `claim_project` with that object. To start a previously acquired claim,
call `start_project` with:

```json
{
  "projectId": "<registered project UUID>",
  "reservationId": "<claim result reservation UUID>",
  "idempotencyKey": "verify-start-1"
}
```

Reuse a claim's idempotency key only with the same worktree, reason, TTL and
`start` choice. Conflicting retries are rejected; identical retries keep the
existing renewal deadline. After startup, the controller checks the lease and
all required actions again before reporting success. An expired or released
lease produces a stale-claim error; revoked authority produces a denial.

Check `leaseHeld`, `error` and current safe status after an operation. Release
with `release_project_claim` when finished; release does not stop the server.

These scoped tools omit ENV and profile content editing and foreign lease
details. Logs, cached storage and aggregate capacity need the separate
[diagnostic permissions](#explicit-agent-diagnostics). Finite test admission
requires the separate `tests:run` action. With `projects:read`, agents
can discover/read filtered project and worktree resources, call
`get_project_status_compact` and wait for one project's cursor with
`wait_for_status_change`. The shared waiter budgets apply; sampling, timeout
and delivery after database re-admission recheck current authority. Revocation
rejects pending waits without returning retained data. Cursors cover only the
allowlisted project view and are bound to the credential and MCP session.
Own-run waits require `tests:run`; queue and capacity views need `capacity:read`
and show aggregates only.
The HTTP runtime/dashboard API continues to reject their
credentials, including existing configuration routes; runtime access is through
these MCP tools. No permission grants ENV access.

#### Independent profile and timeout access

An owner can grant either action without discovery, claim or runtime control.
For a new agent whose returned ID is `PROFILE_AGENT_ID`, grant selection only:

```bash
worktree-control identity set-runtime-delegation \
  --principal-id "$PROFILE_AGENT_ID" --project-id "$PROJECT_ID" \
  --actions profiles:select --expected-revision 0
worktree-control identity issue-runtime-credential \
  --principal-id "$PROFILE_AGENT_ID" --label 'Profile selection only' \
  --projects-json "[{\"projectId\":\"$PROJECT_ID\",\"actions\":[\"profiles:select\"]}]"
```

For another new agent, `CONFIG_AGENT_ID`, grant timeout configuration only:

```bash
worktree-control identity set-runtime-delegation \
  --principal-id "$CONFIG_AGENT_ID" --project-id "$PROJECT_ID" \
  --actions config:write --expected-revision 0
worktree-control identity issue-runtime-credential \
  --principal-id "$CONFIG_AGENT_ID" --label 'Preset timeout configuration only' \
  --projects-json "[{\"projectId\":\"$PROJECT_ID\",\"actions\":[\"config:write\"]}]"
```

Use the owner session and private client setup described above. Supply the
registered project ID and, for timeout operations, an exact discovered worktree
path through the task context when the agent lacks `projects:read`. Neither
action implies the other, `claims:manage`, `runtime:control` or a human role.

The [MCP configuration workflow](reservations-and-mcp.md#scoped-configuration-workflow)
defines the four tools, revision handling and claim rules. Profile selection
accepts an exact existing name and never creates, edits, deletes or restarts a
profile. A changed selection requires no owned process or pending cleanup.
When runtime control is separately authorized, use explicit stop, select, start
operations under the own claim. Re-selecting the current profile can be a no-op
while running, but still checks the expected revision.

`config:write` currently means preset timeout overrides only. It cannot change
commands, launch/TLS settings, ENV, literal/test profile content, preset-profile
assignments, identities, global settings or vaults. Both mutations are useful
without a claim, including on verification-only projects. Any active human or
agent reservation blocks them unless the request proves that session's exact
own agent claim. Supplying a stale reservation never falls back to unclaimed
access. A timeout request must target the claim's worktree, even when a claim
acquired with `start: false` left the selected runtime worktree elsewhere.

#### Independently delegated finite verification

Grant `tests:run` explicitly through the protected owner delegation and
credential commands above. None of the other five actions implies it, and it
implies none of them. Adding it to a delegation does not change an existing
credential ceiling; issue a new credential with the intended scope. Agents
cannot issue credentials or approve their own elevation.

Call `list_test_presets` with `projectId`. This action supplies its own safe
exact-path discovery even without `projects:read`. Use a returned `worktreePath`
and preset ID with `run_test`, plus a stable `idempotencyKey`. No command,
arguments, ENV, profile or requester override is accepted. Both `full` and
`compact` response modes return the safe compact envelope for scoped callers.
The existing finite queue executes the job without claiming, starting or moving
a development server.

An unclaimed project needs no lease. An active reservation requires this
session's exact own claim and `reservationId`, with its retained secret and
principal/credential binding. A human lock, foreign claim, stale supplied ID or
worktree mismatch denies enqueue. The original reservation is rechecked during
queued dispatch, immediately before spawn and before an identical retry returns.
Authority is also checked before enqueue, after asynchronous discovery/source
preparation, at dispatch and before spawn. A revoked/expired agent, credential,
delegation or disabled sponsor prevents a new process. Revocation does not
retroactively terminate an already running process.

`tests:run` grants no ENV read or vault use. Human-configured clean test profiles
keep their declared literal variables and fixed system allowlist. Presets that
inherit a server profile are denied until separate ENV-use authority exists.
Nothing reads vault plaintext or changes the signed vault-proof contract.

`get_test_run` and `get_test_run_status` return the same safe envelope. They
require current `tests:run` on the target project and the run's original
principal and credential. A missing, foreign or installation/legacy job returns
the same denial. A new session using the **same credential** may read or wait
for a retained run. A replacement or rotated credential cannot adopt it, even
for the same principal. Supply exactly one `runId` or `projectId` to
`wait_for_status_change`; project waits still require `projects:read`. Run
cursors bind the run, credential and current session and share the existing
sampler, waiter budgets, timeout, cancellation and re-admission checks.

Cancellation remains restricted to the originating MCP session as well as the
original principal/credential and current action. A reconnect that resumes the
same logical session retains this right; initialization of a new logical session
does not. `cancel_test_run` requests cancellation and may return `running` while
owned-process cleanup is pending. Only confirmed cleanup permits a terminal
running-process result. Closing a session disposes waits but does not cancel jobs.
Retained enqueue retries remain scoped to the original session and idempotency
key while detailed records exist; a new session must inspect a known run before
making a new enqueue decision.

Safe envelopes expose only run/project/preset/worktree IDs, phase, timestamps,
exit code, a fixed error code and bounded source HEAD/outcome evidence. They
omit logs, commands, ENV and profile contents/names, actor bindings, foreign IDs,
queue positions, global counts and capacity. Current authority is rechecked for
replayed enqueues and every wait result after database re-admission.

#### Rotate and revoke

```bash
worktree-control identity rotate-runtime-credential --credential-id "$CREDENTIAL_ID"
worktree-control identity revoke-token --credential-id "$REPLACEMENT_CREDENTIAL_ID"
worktree-control identity revoke-runtime-delegation \
  --principal-id "$AGENT_ID" --project-id "$PROJECT_ID" --expected-revision 1
```

Rotation revokes the old credential atomically and prints the replacement once.
Omit `--projects-json` and `--expires-at` to preserve the old ceiling and expiry.
Supply a project/action subset or an earlier future expiry to narrow it.
Rotation cannot add projects/actions or extend a finite expiry. Update the
client's private secret and reconnect; the new session cannot adopt the old
session's claim. Credential-bound vault grants are not copied by rotation.

Revoking a credential, agent or delegation denies the next applicable call,
including retained claim/runtime/configuration receipts and failures. Automatic renewal rechecks
current authority and stops when denied. Existing leases retain their remaining
TTL; revocation does not release the lease or stop its server. Manual renew and
release also require current authority. A replacement session must wait for
expiry or ask a human to review the reservation. Already returned data cannot
be recalled.

#### Explicit agent diagnostics

| Permission | MCP operations | Bounds and exclusions |
| --- | --- | --- |
| `logs:read` | `get_runtime_logs` | One authorized project; last 1..100 retained lines, 4,000 characters per line, under 16 KiB encoded; no disk read or wait |
| `logs:read` plus `tests:run` | `get_test_run_logs` | Same log bounds; exact original principal/credential and current run/project authority; no other run's output |
| `storage:read` | `get_project_storage` | Cached size/status/time plus at most 16 history points for one project/worktree; no scan, arbitrary filesystem read, directory names, content or cleanup |
| `capacity:read` | `get_server_capacity`, `get_test_queue`, corresponding stable resources | Aggregate availability/counts only; no holder, project, run or owner identities |

Every permission is independently grantable. Effective authority is the current
owner-sponsored delegation intersected with the immutable credential ceiling.
Existing credentials receive no backfill; increasing a delegation cannot increase
an issued credential's ceiling. Rotation may only narrow the previous ceiling.
Issue a new credential with explicit consent to add diagnostics. Tool discovery
advertises diagnostic operations allowed at connection time; execution and resource
reads still check current authority. Reconnect after an explicit new grant.

Logs can contain application secrets. The explicit log grant permits that exposure.
The projection redacts known controller credential formats, Authorization/Cookie
fields and controller token environment fields. It does not promise to recognize
arbitrary secrets written by applications. Reads use existing in-memory tails or
bounded stored test tails, so they add no filesystem sampler, timer or long wait.
Capacity uses the existing compact lifecycle projection and queue counters.
No diagnostic permission grants ENV, process control or cache deletion.

#### Upgrade and backup boundary

Schema migration 36 adds delegations, per-credential ceilings and optional
principal/credential lease bindings on the existing SQLite connection. Existing
principal IDs, credentials, Knowledge/vault/remote grants and unbound leases
remain intact. Existing agents receive no runtime backfill. Installation-token,
open and legacy compatibility callers retain their previous broad runtime
authority; scoped credentials do not isolate those callers. Migration 37 adds
the project configuration revision. Existing compatibility configuration
writes increment it alongside scoped changes; no old credential gains actions.
Migration 44 adds immutable test requester attribution on the same connection,
atomically with initial enqueue. It backfills no jobs or credentials. Retention
deletes requester rows with their detailed jobs; full backups preserve them.

Opening an older database with this version applies the pending migrations. Plan an
installation upgrade with a stopped-controller backup and a compatible restore
version; do not use a live database as a test fixture or open it with an older
binary after upgrade. Full backups preserve runtime grants, ceilings and lease
bindings. Restoring an older snapshot can restore older credential/delegation
state; the security fence refuses it until a protected resume quarantines it.

The controller removes its token and keyfile environment variables from managed
process inheritance. Scoped authorization is not an OS sandbox: repository code
still executes with the controller's host identity and its permitted filesystem
access. ENV roles are not implemented.

## Account mode (`better-auth`)

Account mode replaces the shared installation token with individual sign-in for
people and individual credentials for agents. It is optional. Choose it when
more than one person or agent uses the controller and each needs its own,
revocable, per-project permissions.

In the release candidate, switching to account mode changes the browser
interface: the dashboard shows a separate account dashboard (sign-in,
**Projects**, **Knowledge** and **Security**) instead of the token-mode
dashboard. Several token-mode dashboard features are not available there; see
[Account dashboard](#account-dashboard). Review that list before you switch.
On the integration branch, accounts use the same
[dashboard](dashboard.md) as the other modes.

### Requirements

| Requirement | How it is checked |
| --- | --- |
| A current security fence | Startup and `auth fence inspect` (`security_fence_current`) |
| The optional provider. On `0.2.0`, the verified release artifact; on the integration branch, a build from the same checkout as the controller | `auth provider configure` validates the module; startup loads it and checks its contract, storage revision, implementation and Better Auth version |
| A canonical HTTPS origin served by a reverse proxy | Start with `--host 127.0.0.1 --public-url https://…`; the origin must equal the provider configuration. See [Protect the controller with HTTPS](controller-https.md) |
| `0.2.0` only: one active owner principal, enrolled with the provider | `auth provider status --principal-id <owner-id>` and `auth mode set better-auth` |
| `0.2.0` only: a protected owner session for agent administration | `identity bootstrap-owner` (fresh install) or the owner session you already use |

The provider supported by `0.2.0` reports provider contract `5`, storage
revision `3`, implementation `0.0.0-proof.5`, Better Auth `1.7.14` and local
factor reset `v1`. The controller checks the loaded module, not its package
name.

### The optional provider artifact

This section describes the `0.2.0` release artifact. Do not use it with the
integration build. The controller loads it and switches to account mode, but
`account enroll` and `account recover` answer `provider_unavailable`. Build the
provider from your checkout instead, as in step 1 of
[Turn on account mode](#turn-on-account-mode).

The provider is a separate MIT-licensed artifact with bundled third-party
notices. It is never an npm dependency of `worktree-control` and is not
published to npm. For `0.2.0` it is attached to the GitHub Release beside the
Community package:

```text
worktree-control-auth-provider-better-auth-proof-0.0.0.tgz
worktree-control-provider-npm-shrinkwrap.json
worktree-control-provider-THIRD_PARTY_NOTICES.md
worktree-control-provider-LICENSE
worktree-control-provider-INSTALL.md
worktree-control-provider-SHA256SUMS
worktree-control-provider-provenance.json
```

The package keeps its historical name
`@worktree-control/auth-provider-better-auth-proof` and package version `0.0.0`,
because the controller and existing configurations reference that module and
its implementation `0.0.0-proof.5`. The name does not describe its status.
Identify the exact artifact by `worktree-control-provider-provenance.json`: `compatibleCore.version` must
be `0.2.0`, `source.commit` must be the release commit with `source.dirty:
false`, `provider.implementationVersion` must be `0.0.0-proof.5`, and
`artifact.sha256` must match `worktree-control-provider-SHA256SUMS`.

Download all seven provider assets into one directory for checksum verification.
Install it into its own private directory. `npm ci` installs exactly the
shipped lock; do not use `npm install <tarball>`, which ignores the shipped
`npm-shrinkwrap.json` and resolves newer transitive versions than the ones
tested. Use a private umask: the controller refuses a module that other users
can modify.

```bash
sha256sum --check worktree-control-provider-SHA256SUMS
umask 077
PROVIDER_DIR="$HOME/.local/lib/worktree-control-provider-0.2.0"
mkdir -p "$(dirname "$PROVIDER_DIR")"
mkdir "$PROVIDER_DIR"
tar -xzf worktree-control-auth-provider-better-auth-proof-0.0.0.tgz \
  -C "$PROVIDER_DIR" --strip-components=1 --no-same-owner
npm ci --prefix "$PROVIDER_DIR" --omit=dev --ignore-scripts
ls "$PROVIDER_DIR/dist/index.js"
```

`npm ci` needs registry access. The module path for configuration is
`$PROVIDER_DIR/dist/index.js`. Keep the directory and the verified artifact for
recovery. The directory name above is an example; any private path outside Git
working trees works.

### Choose OS accounts for agents

Account mode authorizes requests that arrive over HTTP and MCP. It does not
separate processes that run as the controller's OS user. Such a process can
use the private admin socket, the protected CLI and the user service manager,
and it can read the state directory and the database. It can register or
remove projects and change the authentication mode without an agent
credential.

Run agents under a different OS account or in a sandbox that cannot reach the
controller's data and state directories, its admin socket or its service
manager. These agents use the MCP or HTTP endpoint with their own credential.
Give them access to the repositories through a group or ACLs. Keep the
controller and the repositories under the operator's account.

If agents share the controller's OS user, RBAC still limits what agents do
through MCP and HTTP. Use that setup only when you trust every agent process
as the operator.

### Turn on account mode

These steps are for the unreleased integration build. Use disposable test data
in isolated directories. On the `0.2.0` release candidate, follow
[Turn on account mode on 0.2.0](#turn-on-account-mode-on-020). If the database
comes from a released version, first finish
[the explicit upgrade](#the-explicit-upgrade-unreleased-integration-build).

Run the steps as the installation's OS user. Keep the controller stopped until
step 7. If you use custom directories, pass the same `--data-dir` and
`--state-dir` to every command. Passwords and signing material enter only
through a private file or a pipe, never arguments, environment variables, chat,
Git or Knowledge.

1. **Build and install the provider.** Run these commands in the checkout that
   the controller was built from, after `pnpm install --frozen-lockfile`. The
   last command needs registry access. The install directory is an example. Use
   a new private path outside Git working trees.

   ```bash
   pnpm build:auth-provider
   umask 077
   PROVIDER_DIR="$HOME/.local/lib/worktree-control-provider-integration"
   mkdir -p "$(dirname "$PROVIDER_DIR")"
   mkdir "$PROVIDER_DIR"
   tar -xzf dist/private-auth-provider/worktree-control-auth-provider-better-auth-proof-0.0.0.tgz \
     -C "$PROVIDER_DIR" --strip-components=1 --no-same-owner
   npm ci --prefix "$PROVIDER_DIR" --omit=dev --ignore-scripts
   ```

2. **Stop the controller and check the fence.**

   ```bash
   worktree-control service stop
   worktree-control auth fence inspect
   ```

   Stop a foreground controller with `Ctrl-C`, and skip `service stop` if no
   service is installed. The inspection must report `security_fence_current`.
   A new installation that no command has opened yet reports
   `security_fence_pending`. Run `worktree-control auth status`, then inspect
   again.
3. **Back up.** Check that the printed `state` is `succeeded`. The parent of
   the new directory must be private (mode `0700`) or not exist yet.

   ```bash
   umask 077
   worktree-control backup create "$HOME/worktree-control-backups/before-accounts"
   ```

4. **Configure the provider.** Write a private JSON file (mode `0600`, outside
   any Git working tree):

   ```json
   {"module":"/home/me/.local/lib/worktree-control-provider-integration/dist/index.js","origin":"https://controller.example","signingSecret":{"kind":"generate"}}
   ```

   ```bash
   worktree-control auth provider configure --input-file /private/provider.json
   ```

   The origin is the HTTPS address users open. `generate` creates the signing
   secret once. See [Protected provider maintenance](#protected-provider-maintenance)
   for later changes and for backing up `authentication-provider.json`.
5. **Select the mode.** The account commands work only in this mode.

   ```bash
   worktree-control auth mode set better-auth
   ```

6. **Create and enroll the first person.** After an upgrade, run
   `worktree-control account list` first. A former owner is already a human
   account, so do not create a second one for that person.

   ```bash
   worktree-control account create human
   ```

   Save the returned `account.accountId`. Write
   `{"email":"…","name":"…","password":"…"}` to a private file (password 12 to
   256 characters) in a directory only you can access, then enroll and delete
   the file:

   ```bash
   worktree-control account enroll HUMAN_ID --input-file /private/enroll.json
   ```

7. **Start with the HTTPS origin.** Set up the reverse proxy as in
   [Protect the controller with HTTPS](controller-https.md), then install and
   start the user service, or refresh the installed one:

   ```bash
   worktree-control service install --refresh --host 127.0.0.1 --public-url https://controller.example
   worktree-control auth status
   ```

   `auth status` must report `activeMode: better-auth`. For a foreground
   controller, run
   `worktree-control start --host 127.0.0.1 --public-url https://controller.example`
   and leave it running. Without a matching `--public-url`, startup refuses with
   `Account authentication requires a canonical HTTPS --public-url.`
8. **Appoint the administrator.** A fresh installation has none. Check that the
   account is active and enrolled, and copy `account.adminRevision` into `REV`:

   ```bash
   worktree-control account get HUMAN_ID
   worktree-control admin-role grant HUMAN_ID --expected-revision REV
   ```

   Sign in at the HTTPS origin.
9. **Connect the agents.** Nothing is granted by default, and the installation
   token stops working. `projects list` shows the project IDs. Create a
   project with `projects create --name NAME` if there is none. For each agent,
   copy the top-level `revision` of `role list` into `REV`:

   ```bash
   worktree-control projects list
   worktree-control account create agent
   worktree-control role list PROJECT_ID
   worktree-control role grant PROJECT_ID AGENT_ID operator --expected-revision REV
   worktree-control account token-issue AGENT_ID --label "Build agent"
   worktree-control config mcp
   ```

   `token-issue` prints the token once. Read
   [Manage agent tokens](#manage-agent-tokens-integration-branch) before you
   run it where output is recorded. Put the token in the agent's secret store,
   in place of the placeholder that `config mcp` prints. Give other people
   [project roles](#manage-roles-integration-branch) the same way.
10. **Verify.** Each person can sign in and sees their projects. Each agent
    connects at `/mcp/operations`. An installation token gets `401`.

A failed start leaves the selection in place. Fix the reported requirement, or
choose another mode explicitly (see [Leave account mode](#leave-account-mode)).

#### Turn on account mode on 0.2.0

Run these steps as the installation's OS user, with the controller stopped, on
the same data and state directories the controller uses. Pass the same
`--data-dir` and `--state-dir` to every command if you use custom paths.
Passwords and signing material enter only through a private file or a pipe,
never arguments, environment variables, chat, Git or Knowledge.

1. **Stop the controller and back it up.** `worktree-control service stop` (or
   stop the foreground process), then
   `worktree-control backup create <new-private-directory>`.
2. **Check the fence.** `worktree-control auth fence inspect` must report
   `security_fence_current`. A new installation that no command has opened yet
   reports `security_fence_pending`; run `worktree-control auth status`, then
   inspect again. An upgraded `0.1.1` installation first needs the
   [upgrade procedure](package-trial.md#upgrade-from-011-to-020).
3. **Find the owner.** `worktree-control auth provider status` reports the owner
   state. Use the existing active owner's principal ID throughout. On a fresh
   installation without an owner, run `worktree-control identity bootstrap-owner`
   and save the printed owner session privately. Never create a second owner on
   an existing installation.
4. **Install the provider** as shown in
   [the optional provider artifact](#the-optional-provider-artifact).
5. **Configure the provider.** Write a private JSON file (mode `0600`, outside
   any Git working tree), then:

   ```json
   {"module":"/home/me/.local/lib/worktree-control-provider-0.2.0/dist/index.js","origin":"https://controller.example","signingSecret":{"kind":"generate"}}
   ```

   ```bash
   worktree-control auth provider configure --input-file /private/provider.json
   ```

   The origin is the HTTPS address users open. `generate` creates the signing
   secret once; see [Protected provider maintenance](#protected-provider-maintenance)
   for later changes and for backing up `authentication-provider.json`.
6. **Enroll the owner.** Write `{"email":"…","name":"…","password":"…"}` to a
   private file (password 12–256 characters), then:

   ```bash
   worktree-control auth provider enroll --principal-id <owner-id> --input-file /private/enroll.json
   ```

   Delete the file afterwards. The owner keeps its ID, kind, grants and history.
7. **Grant access explicitly.** Nothing is granted by default, not even to the
   owner. Give each person runtime and Knowledge permissions with
   [human accounts](#ordinary-humans-and-knowledge-memberships-a3-i24) and
   [human runtime access](#human-runtime-access). Give each agent its own
   [scoped runtime credential](#scoped-runtime-agents-a2) and Knowledge grant.
   The installation token stops working in account mode.
8. **Select the mode.** `worktree-control auth mode set better-auth`. It loads
   the provider and refuses unless configuration, owner enrollment and the fence
   are ready.
9. **Start with the HTTPS origin.** The controller must run with
   `--host 127.0.0.1 --public-url <origin>` behind the reverse proxy; for the
   user service, follow the refresh step in
   [Protect the controller with HTTPS](controller-https.md). Without a matching
   `--public-url`, startup refuses with
   `Account authentication requires a canonical HTTPS --public-url.`
10. **Verify.** `auth status` reports `activeMode: better-auth`. Sign in at the
    origin, check each person's projects, connect each agent with its own
    credential and confirm the old installation token gets `401`.

A failed start leaves the selection in place. Fix the reported requirement, or
choose another mode explicitly (see [Leave account mode](#leave-account-mode)).

### Transport contract

On the integration branch, use the [Knowledge content operations](#use-knowledge-content-integration-branch)
with the current project roles. The old `/api/knowledge` endpoint is
retired. Use the [project operations](#manage-projects-and-registrations-integration-branch)
to manage projects and registrations. The usual request and credential
checks run first. A provider cookie on the retired route gets
`401 invalid_credential` from the browser adapter. Requests that reach
the API router get 404, the one answer to every caller for a path under
`/api/` that does not exist. Neither response runs a Knowledge operation or
tells whether a credential is valid.
The table below describes the release candidate unless marked otherwise.

| Entry point in active RBAC | Application enforcement |
| --- | --- |
| HTTP `/api/auth/*` allowlist | `AuthenticationHttp` and provider runtime validate canonical Host/Origin, strict JSON, bounded bodies, socket peer, secure cookies and committed session evidence |
| Cookie `/api/knowledge` (release candidate only) | `ProviderKnowledgeApplication` rechecks current session and explicit Knowledge membership/grants |
| Cookie `/api/runtime/read` (release candidate only) | The integration branch uses [project operations](#replace-old-browser-and-cli-reads-integration-branch) with `project:read` |
| Cookie `/api/runtime/mutate` | `HumanRuntimeService` requires the original current session, membership revision and exact human lease for each effect/receipt |
| Cookie `/api/runtime/tests` (release candidate only) | The integration branch uses [test run operations](#run-tests-integration-branch). `HumanVerificationService` requires independent `tests:run`, original attribution and dispatch/delivery rechecks |
| Cookie `/api/runtime/configuration` | `HumanConfigurationService` requires explicit profile/timeout permission, original authority and atomic revision checks |
| Agent HTTP Knowledge and online Knowledge CLI (release candidate only) | `IdentityService` and `KnowledgeService` check the individual agent credential, current principal and resource grants. The integration branch uses the Knowledge operations with project roles |
| Agent MCP tools/resources | Per-request bearer resolution, session binding and shared Knowledge/runtime/configuration/verification policy; retained results reauthorize |
| Agent remote verification (release candidate only) | Existing submitter/project and worker/project/preset checks remain independent. The integration branch uses the [remote verification operations](authorization-contract.md#remote-verification-and-the-worker-protocol-d3-12) with project roles |
| Agent DEV vault (release candidate only) | Existing explicit vault grants and separate Ed25519 owner proof remain required. The integration branch uses the [Vault operations](dev-environment-vault.md#use-the-vault) with the `secrets` role |
| Public identity bootstrap/admin, broad dashboard/runtime API, directories, ENV, TLS and storage cleanup | Denied before effects; cookies and machine tokens gain no installation authority |
| Cookie downloads/attachments/exports, SSE (release candidate only; the integration branch uses `events.subscribe`), Godot preview, and backups/restore and schedules (release candidate only; the integration branch uses the backup and export operations) | Unsupported and denied; use converted operations or protected operator workflows |
| Agent attachments/exports/schedules | Only existing explicit Knowledge permissions and resource checks; no runtime right implies them |
| Protected Unix admin socket | OS owner channel; provider/mode maintenance, project registration and current-owner identity administration on the same store |
| Protected stopped CLI and recovery | Both singleton locks, current owner credential where required, protected fence preflight and existing recovery operations |
| Static dashboard assets | Public static export; no private data or controller authority |

Shared installation tokens, legacy pairing links and legacy MCP secrets confer
no authority in RBAC, including a request carrying both old product-token headers
and an individual bearer/cookie. Owner-session bearers remain available only to
protected local administration; they cannot bypass public account sessions.
Unknown actions/resource substitutions deny. Token rotation and principal,
credential, session, role and delegation revocation remain immediate. Converted
operations retain their existing admission, wait, dispatch and delivery checks.
Selecting the next boot's mode never changes the running boot's authority.

In `0.2.0`, `identity` commands on an active RBAC controller use its private
admin socket and require a current owner credential. They invoke the same identity application
operations as offline administration. No second database connection is opened.
This supports explicit issue/rotate/revoke without a restart or a public owner
bootstrap route. `identity recover-owner` remains a stopped-controller operation.
Provider password/factor recovery uses the existing protected provider commands.

### Protected provider maintenance

The integration build has two protected local commands:

```text
auth provider status [--principal-id ID]
auth provider configure --input-stdin
```

It manages people with the `account` commands. See
[Retire owner sessions](#retire-owner-sessions-integration-branch). `0.2.0` has
these two and also:

```text
auth provider owner create
auth provider human create
auth provider human list [--limit 1..20] [--after ID]
auth provider human disable --principal-id ID
auth provider knowledge-access list --principal-id ID [--limit 1..20] [--after PROJECT_ID]
auth provider knowledge-access set --input-stdin
auth provider knowledge-access revoke --input-stdin
auth provider enroll --principal-id ID --input-stdin
auth provider recover --principal-id ID --input-stdin
auth provider runtime-access list --principal-id ID [--limit 1..20] [--after PROJECT_ID]
auth provider runtime-access set --input-stdin
auth provider runtime-access revoke --input-stdin
```

Each command also accepts `--data-dir` and `--state-dir` once. Sensitive
commands also accept `--input-file ABSOLUTE_PATH` instead of stdin.
Input is exactly one strict UTF-8 JSON object, at most 8 KiB; stdin has a
ten-second deadline and refuses an interactive terminal, so pipe the input.
Files must be regular, current-user-owned, single-linked,
private (no group/other access), outside Git working trees and supervised
repositories, with no symlink components. Unknown or repeated flags and extra
JSON fields are refused. Passwords
and signing material have no argument or environment option. Use a private pipe
or file; keep secrets out of shell history.

Configure input has exactly `module`, `origin`, and `signingSecret`. The module
is an absolute local JavaScript path or file URL, without a symlink entry, query
or fragment. It is trusted in-process code owned by the operator or system and
not writable by others. Origin must be HTTPS without credentials, non-root path,
query or fragment. The core fixes `/api/auth` and its internal client-IP header.
This nonsecret example shows the structure:

```json
{"module":"/protected/provider/index.js","origin":"https://controller.example","signingSecret":{"kind":"generate"}}
```

Only explicit initial `generate` creates 32 random bytes. Alternatively supply
`{"kind":"supplied","value":"<canonical base64url material>"}` with 32–128
bytes from a cryptographically secure generator. Format and length cannot prove
entropy; the operator must supply randomness. Later configuration requires
`{"kind":"preserve"}` or exactly the existing supplied value. There is no
rotation/delete command. Existing provider data with missing configuration
requires restoring the original material, never generation. Invalid existing
configuration refuses maintenance. If only the old provider module has moved or
disappeared, protected configuration can select a validated replacement while
preserving the exact signing material. Reading/loading still validates the
selected module; replacement never bypasses private-file, document or secret checks.

Private `authentication-provider.json` in the data directory is the durable
authority. File fsync, rename and directory fsync publish it. Uncertainty before
or after rename returns `configuration_write_unconfirmed`; inspect private status
before another intentional command. Configuration emits a fixed nonsecret
operational event (stderr for stopped CLI, controller log online), without
claiming atomic SQLite/filesystem audit. Back up the
file separately under protected custody. SQLite snapshots and Knowledge/user
exports do not include it. A restored database is refused by the
[security fence](#external-security-fence-and-protected-resume-p3b) until a
protected resume removes restored passwords and sessions.

In `0.2.0`, `owner create` writes one stable active owner and ID-only transactional audit,
with no credential, token, role or grant. Any existing owner, including revoked,
prevents creation. Status reports none/single/ambiguous; existing installations
choose an active ID explicitly. Enrollment input is exactly `{email,name,password}`;
recovery input is `{newPassword,factors?}`, where `factors` is `"preserve"` or
`"reset"` and omission preserves selected factors. Passwords must be 12–256 characters;
this is an engineering bound, not an approved password policy. Email never selects an identity.
Principal creation and enrollment are separate transactions. Failed enrollment
leaves a harmless uncredentialed principal for inspection and explicit retry.
Any mapping history, including revoked, prevents re-enrollment.

Recovery checks the exact active owner or human and mapping inside the actual
queued borrow and again after hashing and at transaction entry. It atomically
replaces the password, deletes every subject session and audits. Explicit factor
loss reset also removes factor bindings and advances generation as described
[below](#protected-factor-loss-recovery-p3a).
It preserves principal/provider IDs, authorization grants/bindings and tombstones. Revoked
principals/mappings are not reactivated. Session revocation is immediate despite
a pending next-start mode selection.

Online commands use the existing owner-only Unix socket and store. In `0.2.0`, configure,
status, principal creation, human lists/disable and membership commands do not
import provider code. The first explicit enroll or
recover loads one retained runtime; concurrent commands share initialization.
Changed loaded configuration blocks account mutations until a new owner boot.
Status omits secrets, paths, email and provider subjects/sessions. `ready` means
maintenance initialized only. There is no hot reload, mode fallback,
compatibility bearer or default grant. Public login exists only in a controller
that started in account mode.

Stopped commands acquire both owners and start no listeners. Success is printed
only after provider disposal/drain, SQLite close and lock release. Unconfirmed
cleanup reports `cleanupConfirmed:false` and retains the actual process, resources
and locks for operator recovery. There is no forced exit or recovery daemon.
Real process death permits stale-PID lock recovery, but does not prove cleanup
of arbitrary external effects from trusted module code.

Errors are fixed structured DTOs; no effect is automatically replayed.
`committed:true` preserves a known committed effect despite notification/cleanup
failure. Its absence does not imply rollback. After a lost enrollment response,
inspect principal enrollment status. Recovery has no durable receipt; after a
lost response its outcome is unknown. Another intentional recovery is a new
password/revoke-all effect, including sessions created since the first.
Same-OS-user agents share operator authority. Host isolation and delegated
account administration are not provided.


### Ordinary humans and Knowledge memberships (A3-I24)

This section describes the `0.2.0` release candidate. On the integration
branch, these commands are removed. Use
[account administration](#manage-accounts-integration-branch) and
[role administration](#manage-roles-integration-branch).

The protected operator can create an ordinary `human`, enroll it separately with
`{email,name,password}`, and assign reader/operator access to a typed Knowledge
project. Creation writes only a stable principal and audit. It creates no provider
account, compatibility credential, grant or role. Historical `owner` rows retain
their IDs, kinds, credentials and first-owner semantics. Human account lists use
keyset pagination with a default and maximum of 20; `nextAfter` selects the next
page. Status/list DTOs contain no email, native subject/session or credential data.

```bash
worktree-control auth provider human create
worktree-control auth provider enroll --principal-id <human-id> --input-file /private/enroll-human.json
worktree-control auth provider knowledge-access set --input-file /private/knowledge-access.json
worktree-control auth provider human list --limit 20
worktree-control auth provider human disable --principal-id <human-id>
```

Membership set input is strict JSON through the same private pipe/file handling:

```json
{"principalId":"H1","scope":{"kind":"knowledge-project","id":"K1"},"role":"reader","permissions":["knowledge:read"],"expectedRevision":0}
```

Revoke input has exactly `principalId`, `scope` and `expectedRevision`.
Only `knowledge:read` and `knowledge:write` are accepted. A role is a ceiling:
reader plus an explicit write grant still cannot write; operator plus a read-only
grant cannot write either. Every human operation requires both an active grant
and an active explicit reader/operator binding. A role alone grants nothing.
Attachments, export/import, logs and approval remain denied for ordinary humans,
even if broader stored grants exist. The legacy optional-binding rule remains
for existing owners and agents.

Binding revision is the membership aggregate revision. `0` means never assigned.
Set writes the full explicit grant, binding, incremented revision and audit in one
immediate transaction. Permission-only changes also increment it. Revoke tombstones
both rows atomically. Restore requires a complete new set with the tombstone's
latest revision. A stale set/revoke conflicts without an effect or success audit.
The old identity grant/role setters and revokers refuse human targets, including
direct calls to their storage methods. Read the current private list after an
unknown result before deciding on a new command; no command is replayed automatically.

`knowledge:write` retains A1 project archive/restore semantics. Linking,
re-pointing and unlinking a runtime project additionally require the owner or
the current installation, in open and token mode alike. Agents, workers and
ordinary humans are refused even with `knowledge:write`. The shared service
refuses before runtime lookup or retained replay, giving the same safe denial
for known and unknown runtime IDs.
Reading an existing linked ID is navigation metadata and grants no runtime access.

Disable performs a conditional active-to-revoked transition plus audit. It is
terminal; a repeat returns `changed:false` with the revoked state and adds no
success event. There is no reenable, deletion or kind-change command. The current
principal state denies the next Knowledge operation or replay independently of
invalidation notifications. The disable transaction also deletes at most one native
session for that human, cascading its evidence and issuance marker. The shared protected
application drains the remaining sessions one row per freshly admitted transaction,
including revoked mapping history, without loading the provider. This recovers existing
global capacity without adding a per-account cap. An interruption leaves revocation
committed and reports `committed:true`; repeat disable to resume cleanup. Retained rows
still count until deleted. Other principals' sessions remain untouched. Enrollment checks active kind and
mapping history in the actual borrow and again at the final link after password
hashing; a prior committed disable prevents native account publication.

Private IPC and offline CLI call the same application and store operations.
Human commands use the trusted local bootstrap context; request actor/kind/sponsor/
strength fields confer no authority. Ordinary human cookies cannot administer
accounts/members, create agents, sponsor credentials, operate runtimes/claims,
approve Knowledge, access ENV/vault, or administer backups/remote workers.
Protected recovery supports existing active owners and humans. Explicit local factor-loss
reset is described below; browser factor removal and invitations remain unsupported. Current-session password changes and optional
TOTP/passkey protection retain their existing rules.


### Human runtime access

The commands and membership rules below apply to the release candidate.
On the integration branch, [grant a project role](#manage-roles-integration-branch)
to make the project visible. See the [project reads and action limits](#replace-old-browser-and-cli-reads-integration-branch)
before changing access.

Protected `runtime-access` commands give a person explicit permissions on one
registered runtime project. There is no default project access, including for
the owner. Knowledge memberships confer no runtime access, and runtime
membership confers no Knowledge rights.

```bash
worktree-control auth provider runtime-access list --principal-id <human-or-owner-id> --limit 20
worktree-control auth provider runtime-access set --input-file /private/runtime-access.json
worktree-control auth provider runtime-access revoke --input-stdin
```

Set input contains the full aggregate. `reader` takes exactly
`["projects:read"]`. `operator` takes a nonempty, unique explicit subset of
`projects:read`, `claims:manage`, `runtime:control`, `tests:run`,
`profiles:select` and `config:write`; the role implies none of them.

```json
{"principalId":"HUMAN_ID","scope":{"kind":"runtime-project","id":"PROJECT_ID"},"role":"operator","permissions":["projects:read","claims:manage","runtime:control"],"expectedRevision":0}
```

Revoke takes `principalId`, `scope` and `expectedRevision`. Every change uses
the current revision (`0` for the first assignment), commits with its audit
atomically and keeps a tombstone on revocation; a stale revision conflicts.
Lists use `--limit` from 1 to 20 and `--after <project-id>`, returning
`nextAfter`.

| Permission | What the person can do in the account dashboard |
| --- | --- |
| `projects:read` | See the project, its status and discovered worktrees |
| `claims:manage` | Claim, renew and release their own reservation (TTL 30–1800 s, default 1800; capped by the session and an eight-hour maximum) |
| `runtime:control` | Start, restart and stop under their own claim, and claim with start |
| `tests:run` | List presets, run finite tests and read, wait for or cancel runs from the same session |
| `profiles:select` | Select an existing literal environment profile while the server is stopped |
| `config:write` | Set or clear preset timeout overrides for future runs |

A human claim is bound to the session that made it. A new sign-in, a
revocation or a regrant cannot take over an existing claim or test run; release
or wait for expiry instead. Expiry and revocation do not stop a process that was
already started. Human accounts have no log, storage or capacity diagnostics,
ENV, vault, backup or administration permissions.

### Account dashboard

On the integration branch there is no separate account dashboard. After
sign-in you get the views of the [shared dashboard](dashboard.md) that your
roles allow. **Security** is in the **Preferences** menu. Sign-in, sign-out
and the security settings work as described below. The rest of this section
describes the release candidate, unless it says otherwise.

The dashboard asks `GET /api/auth/status` which mode is active. In account mode
it shows the account dashboard; only an unambiguous answer selects a surface,
and a failed probe shows a retry state rather than the token dashboard.

- **Sign-in** with email and password, then a TOTP code or a passkey when the
  account selected one, or directly with a passkey.
- **Projects** shows the runtime permissions above. The server checks each
  read.
- **Knowledge** shows tasks, discussions and memory within the person's
  Knowledge membership on the release candidate. On the integration branch,
  [project roles](#manage-roles-integration-branch) determine access.
  Maintainers can export task context. Approving a memory also requires a
  recent sign-in. See [Knowledge content](#use-knowledge-content-integration-branch).
- **Security:** change password, enable TOTP, register a passkey (two steps:
  create, then confirm). Enabling a method ends every session of the account,
  including the current one.
- **Sign-out** completes only when the server confirms it. If confirmation does
  not arrive, account data stays hidden behind an unconfirmed state with a
  manual retry.

The HttpOnly session cookie is the only browser authority. No password, token
or CSRF value reaches the URL, web storage or logs. A non-secret marker
(`worktree-control.signOutUnconfirmed`) in web storage keeps an unconfirmed
sign-out across a reload; it is never authority.

The release candidate has no live updates in account mode. On the integration
branch the dashboard follows changes with `events.subscribe` on the same
session cookie. Accounts can also use storage, logs, configuration, project
management, the Godot Web preview and the
[DEV vault](dev-environment-vault.md#use-the-dashboard) and the
[Exports view](dashboard.md#exports), as far as their permissions allow.
An account with `backups:manage` (the `admin` role) also has the
[Installation backups](dashboard.md#installation-backups) view, on the same
[backup operations](#copy-and-restore-the-installation-integration-branch).
Account mode of the release candidate excludes runtime downloads, ENV and DEV vault administration, backups,
schedules, project registration and settings, Godot Web preview, and the broad
token-mode dashboard views. They are shown as unavailable or hidden, never
silently retried. The dashboard creates no owner and offers no signup,
invitation or recovery. Those stay with the protected CLI. The release
candidate also excludes Knowledge attachments and context exports in account mode.

Known limits accepted for `0.2.0`:

- Only the Projects tab polls (while visible). The Knowledge and Security tabs
  make no automatic request, so after a sign-out, expiry or revocation elsewhere
  their last view, including private Knowledge content, stays on screen until
  the next interaction answers `401`. Close account tabs on a shared browser.
- Another open tab learns of a sign-out only on its next request; tabs do not
  watch each other.
- The configuration panel's reload after a save is not bound to the latest
  request or worktree. An older answer can briefly replace a newer view, and a
  double-clicked save can report `revision_conflict` although the first write
  succeeded. The server's revision check rejects stale writes; the conflict
  reload shows current values.
- If web storage is unavailable, a reload cannot recover an unconfirmed
  sign-out intent; the current page still blocks account data.
- The test runs list covers only runs started in the current session and is
  not restored after sign-in.
- Passkeys were verified with a virtual authenticator in Chromium. No hardware
  authenticator or manual visual QA was performed for this release.

### Optional TOTP and passkeys

Each account chooses its protection. A password-only account stays possible.
Once an account selects TOTP, a passkey or both, a password alone no longer
signs in; with both selected, either one is enough. Enrollment grants no role
or permission.

Engineering bounds in `0.2.0`: five TOTP and ten passkey evaluations per
account per minute, a 15-second evaluation ticket and a ten-minute enrollment
window; native limits may refuse sooner. Anonymous passkey options have
per-peer/global limits of 20/120 per minute, 128 peers, 4,096 challenge rows and
64 completion reservations. A used TOTP step cannot be replayed, and failed
guesses are charged durably. Behind a reverse proxy all clients share the
proxy's peer address for per-peer limits. These are capacity and guessing
bounds, not an ASVS or other compliance claim.

Not supported, and refused: recovery codes, TOTP or passkey replacement and
removal in the browser, additional passkeys, reauthentication prompts and
trusted devices. A lost factor is reset only by the protected
[factor-loss recovery](#protected-factor-loss-recovery-p3a).

### Leave account mode

Leaving account mode is an explicit operator decision to give up individual
isolation. Stop the controller. If no installation token exists, run
`worktree-control auth token generate` and save it. Then run
`worktree-control auth mode set token` and start the controller.

On the `0.2.0` release candidate, individual agent credentials keep
working in token mode. On `integration/auth-unification`, restarting in
token mode blocks account-issued agent credentials. Review the
[mode change instructions for agent tokens](#manage-agent-tokens-integration-branch)
before switching.

If the provider is lost or broken, the controller refuses to start in account
mode. Restore the provider directory and the separately backed-up
`authentication-provider.json`, or choose token mode as above. There is no
automatic fallback.

### Protected factor-loss recovery (P3a)

This section covers the `0.2.0` release candidate. On the integration
branch, use [account recovery](#enroll-or-recover-a-human-account-integration-branch)
instead. The accepted commands, callers and results have changed.

The protected CLI `auth provider recover --principal-id <id>` accepts a private
JSON input file or stdin containing `newPassword` and optional `factors`.
Omit `factors`, or choose `"preserve"`, to retain selected protection. Choose
`"reset"` only when intentionally removing every TOTP and passkey binding for
that account. The new password is always required. Never put it in argv.

Recovery applies to an existing active human or the single active owner with an
exact active provider mapping. Disabled accounts, revoked mappings, missing
enrollment, agents, workers and ambiguous owners refuse. It preserves principal
ID, kind, memberships, sponsorship and historical audit. It issues no browser
cookie, bearer, machine credential or additional permission.

The configured real provider advertises readiness `localFactorReset: "v1"` and a
separate `recoverLocalWithFactorReset` method under contract 5/storage revision 3.
Both are required before a reset can write. Older password-only implementations
remain loadable and refuse explicit reset. Status does not load provider code;
its recovery field reports whether the loaded runtime supports reset.

One transaction on the controller connection replaces the password, deletes old
sessions and evidence, advances account generation and policy revision, removes
native TOTP/passkey rows and their trust/staging bindings, and invalidates the
account's pending contexts and charged receipts. Subject-bound native challenges
are deleted. Anonymous options cannot authenticate a removed key. TOTP replay
steps, account budgets, receipt history and audit remain; reset never refunds a
failed guess. Safe output reports native TOTP and passkey rows removed, including staged passkeys.
A reset with no factors still advances the generation and succeeds.

Current mapping/principal and maintenance/configuration are checked again after
hashing and before commit. A rollback retains old state. A notification error
after commit reports `committed:true`; do not automatically repeat recovery after
an uncertain or lost response. Fresh login uses the same principal and current
original grants. Optional enrollment creates a new factor binding.

Only the existing OS-protected Unix administration channel and offline singleton
owner path authorize this operation. HTTP, MCP, browser sessions, shared tokens
and agent credentials cannot request it. An agent running as the controller OS
user remains trusted by that boundary. The independent signed vault proof is
unchanged. A restored database requires protected resume. An ordinary
interrupted write must pass the recovery checks below before provider loading.

## External security fence and protected resume (P3b)

Migration 49 adds one `security_checkpoint` row and fixed triggers over the
provider, identity, grant, policy, encrypted vault and durable execution authority
tables. Migrations 1 through 48 and their checksums are unchanged. Through
schema 53, each affected row gets a new checkpoint epoch. From schema 54,
all covered changes in one outer transaction share a fresh 256-bit epoch,
including changes inside savepoints. Schema 55 extends this protection to
operation idempotency records. The installation nonce stays fixed.
Trigger definitions, required tables and row shape are recognized before
writable PRAGMAs or migration effects.

The witness is `<canonical-database-path>.security/witness.json`. This private
sibling directory is outside the application backup payload, which contains only
SQLite, its manifest and referenced attachment objects. It is derived from the
canonical database path even with custom `--data-dir`/`--state-dir`; nesting the
state directory under data does not move the trust boundary. Restore refuses
attachment targets overlapping the witness directory. Never include this witness
in a restore of application data. Copying an installation to a new path needs
explicit protected resume and quarantine.

The OS owner and the private path ancestry are trusted. This design detects
DB-only rollback, missing/corrupt/stale/wrong-installation witnesses, and supported
restore. It cannot detect rollback of the whole host or a manually copied trust
domain containing both the matching SQLite and witness. There is no off-host
anchor. A pre-upgrade database copied without its witness is indistinguishable
from a store that was never upgraded: establishing it could revive credentials
revoked since that copy. Establish only an installation you have never already
upgraded. Recover with `backup restore` and protected resume; never replace the
data directory with a pre-upgrade plain copy. Checksums detect corruption; they do not defend against the trusted OS
owner replacing both sides.

The strict checksummed witness is bounded to 4 KiB. Its directory admits at most
32 named witness/publication files. Existing files require private ownership and
permissions, no symlink/hardlink aliases and descriptor identity checks; recovery
does not repair unsafe permissions into trust. The record binds canonical paths,
installation/checkpoint, database device/inode, configured mode/generation, owner identity, acknowledged
restore operation and protected recovery receipt. It contains no tokens, password
hashes, factor material, vault keys or signing secrets.

### Protected operator workflow

Use the installed compatible CLI with the controller stopped. The commands
acquire both the state-directory singleton and canonical database-owner lock;
they have no HTTP, MCP, shared-token or public provider equivalent and never
start a server. A running owner causes refusal instead of an online fallback.
For custom paths, pass the same `--data-dir` and `--state-dir` on every command.

```sh
worktree-control auth fence inspect --data-dir /private/installation
worktree-control auth fence establish --expect <preflight-hash> --backup-dir /private/backups --data-dir /private/installation
```

Establishment is permitted only for a recognized existing pre-fence store without
external witness or restore evidence. Inspect and preserve a verified application
backup before this explicit adoption. On the integration branch `--backup-dir`
is required (one non-blank directory, made absolute; refused for `inspect` and
`resume`): establishment first writes `pre-establishment-v<source schema>-<UUID>`
there and accepts it only as this run's copy of this source,
[rehearses](#rehearsal-before-the-database-is-fenced) the migration on a private
copy of it, then migrates the structure to schema 64 with the upgrade marker
`pending`. For a trusted fence,
the command checks for an [operator ID collision](#operator-id-collisions)
before returning `changed: false`. It takes no backup and writes nothing to
the directory. After establishment, resume or a trusted no-op, `nextStep` is
`upgrade inspect`. Run the upgrade if inspection requires it. A fresh database
uses its verified creation marker. A missing witness on an established
database always requires investigation.

For a restore, a stale, missing or corrupt witness, or a startup that still
requires explicit recovery, inspect again. On the integration branch,
choose the resumed mode only if `nextStep` is `auth fence resume`.

```sh
worktree-control auth fence inspect --data-dir /private/installation
worktree-control auth fence resume --expect <preflight-hash> --mode token --data-dir /private/installation
```

After an interrupted ordinary write, check the
[restart outcomes](#after-an-unclean-stop-or-a-storage-failure) before
choosing resume. When startup can verify the exact committed transaction,
it finishes confirmation without removing credentials or grants.

Resume first publishes a pending receipt. One sole-connection transaction applies
any pending schema steps and, in the same commit, removes
all restored provider passwords/tokens, native sessions, TOTP/passkeys and
challenge authority; revokes principal credentials and all project/role/runtime
and worker grants; advances account generations and membership revisions; releases
leases; interrupts pending finite jobs with the existing truthful writer; and
cancels pending remote work. On the integration branch it also revokes every
remote worker. Foreign keys are off in that transaction, so it
deletes the dependents of what it removes itself: session evidence and issuance
markers, passkey trust and staged passkeys, and the requester rows of the
detailed jobs that retention trims. It retains IDs, kinds, roles, membership rows, audit,
run/intention attribution, TOTP steps, budgets and encrypted vault content.
The same existing owner is preserved, and a readable external owner anchor must
match. No owner, credential, project permission or ENV grant is created.

No committed state has the current schema with the restored authority still
intact. A failure before that commit leaves the schema and the authority as they
were. A failure after it reports `committed:true`; the transaction's
`authentication.security_quarantined` audit event carries the run's receipt and
proves the commit even when the schema version did not change.

Only after quarantine and handoff acknowledgement does the owner publish the
confirmed receipt. Repeated resume on that unchanged confirmed state is a no-op.
A crash during recovery remains fenced; repeating explicit recovery can only
quarantine again. The journal and restore-request history are never deleted or
reclassified. Raw rollback after a successful receipt is fenced again.

**On the integration branch**, finish the explicit upgrade before restoring
account access. Verify the separate provider configuration and select
`better-auth`. The operator can [enroll or recover an active human
account](#enroll-or-recover-a-human-account-integration-branch) even when
nobody can sign in. Check the restored account's enrollment first. A backup
can predate the original enrollment. Review roles before granting access
again and [issue fresh agent tokens](#manage-agent-tokens-integration-branch)
only for accounts that still need them.

**On the release candidate**, in token mode, issue a fresh token through
the protected existing command. For accounts, restore the separate private
provider configuration and use P3a
`auth provider recover` with a private new-password input for the existing active
owner or chosen human. Reissue machine credentials and regrant access explicitly.
Ordinary P3a password recovery still preserves selected factors by default.
`--mode open` is an explicit loss of account isolation. `--mode better-auth`
records account mode for the next start, which still requires the provider
configuration, an enrolled active owner (recover its password first) and a
matching `--public-url`; there is no fallback.

The receipt changes the generation of `controllerRestoreBoundary`, which suspends
export schedules. On the release candidate it also sets a time floor for
schedules, encrypted vault grants and receipts. There the Ed25519 owner proof, the `createdAt` checks and the credential binding
remain required, and recovery neither replaces that proof with a provider session
nor revives a previous vault grant. On the integration branch the Vault keeps no
grants or proof and schedules keep no credential, so there is no time floor. Process cleanup continues through existing
verified owned-process shutdown; recovery never infers ownership from an occupied
port and never reauthorizes old pending work.

Neutral fixed errors distinguish `security_fence_establishment_required`,
`security_fence_recovery_required`, `security_fence_pending` and
`security_fence_preflight_changed`. A running owner returns `security_fence_owner_running`. Status and errors expose no credential material.
On the integration branch, `auth fence establish --backup-dir` refuses a backup
that fails, does not validate or is not this run's copy with
`security_fence_backup_failed`: nothing was changed and no witness was written;
check [`backupCategory`](#why-a-backup-failed), inspect, then establish again. A stopped
[rehearsal](#rehearsal-before-the-database-is-fenced) is
`security_fence_rehearsal_failed`. It also leaves the database and witness
unchanged, keeps the backup and
reports `rehearsal.category`, fixed `rehearsal.guidance` and, when available,
the backup name. The CLI omits `committed` from this error because it is false.
Fix the cause, inspect and establish again with the current preflight.

On the integration branch, a `security_fence_pending` or
`security_fence_recovery_required` answer of `auth fence establish` or
`auth fence resume` carries `maintenanceCategory` when the run failed at or
after its first attempt to write its own pending witness. An earlier failure has
no category. The field does not prove that a witness was written. The first
attempt can fail without writing a file.

| `maintenanceCategory` | Where or why the run stopped |
| --- | --- |
| `publication` | Writing the witness. |
| `transaction` | The database transaction, from reopening the database for writing to its commit. |
| `validation` | The durability and database checks after the commit. |
| `handoff` | Acknowledging a restored backup. |
| `capacity` | No free space or quota, at any point from that first attempt. |
| `io` | Another host fault outside a witness write or handoff. |
| `unknown` | After the confirmed witness. |

`committed: true` means the commit is proved. Without it, do not assume that the
transaction was rolled back. The category does not replace inspection. Run
`auth fence inspect`, fix the cause and follow its result. Do not repeat
`establish` or `resume` blindly.

Tests cover raw/supported rollback, native provider recovery, corrupt/missing
witnesses, filesystem synchronization faults, SQL rollback, idle rechecks and
real child-process crashes. See the historical implementation reference for
the detailed test boundaries.

### After an unclean stop or a storage failure

**A full disk.** Without space the controller cannot record a protected write
and refuses every request until it can:

- HTTP and MCP answer `503` with `database_unavailable`. A retry hint
  follows the [rules below](#when-an-answer-offers-a-retry). A
  valid credential is never called invalid because of it, so do not replace
  tokens; sessions stay.
- The dashboard still opens. It says that the controller cannot use its data now
  and goes on by itself later. A dashboard that was already open says the same,
  keeps what it showed, marked as out of date, and asks again every few seconds.
- A command of the CLI passes on the answer of the running controller. Without a
  controller, `auth fence` and `auth provider` commands and the commands that
  answer in JSON name the full disk with `database_unavailable`.
- A remote worker keeps its work and tries again.
- `logs/controller.log` gets one line `security_fence.latched`. It describes
  the first failure that stopped the fence with `code`, `phase`, `reason`,
  `commit` and `causeCode`, and has `outOfSpace: true` when space was the cause.
  A field is `null` when it is not known. `commit` is `committed`,
  `not_committed`, `unknown` or `none` (no transaction was involved).
  `causeCode` is a system, SQLite or fence code from a fixed list. It carries no
  error text or path. If the disk has no room for this line either, only `security_fence.regained` appears, later. Other
  lines that a full disk causes, such as `test_summary.retention_failed`, say that
  the controller continues by itself once there is space.
- `auth fence inspect` needs a little space itself. On a full disk it answers
  `database_unavailable` and says so. Do not establish or resume the fence because
  of a full disk.

Free some space while the controller is still running, then send any request, for
example open the dashboard. When only the lack of space stopped the fence, the running
controller may be able to check the database, settle the witness and continue
with the same credentials and grants. It then writes `security_fence.regained`, with the time since when it was
refusing requests. If the answer is still `503`, restart the controller. It opens
normally, or it refuses with `security_fence_recovery_required`; then follow the
steps below.

For a request with an idempotency key that met the full disk, check the outcome
first and follow an `inspect_first` answer. When it is safe to repeat the same
operation, send the same input with the same identity and key. An attempt that
was only reserved normally runs as a new request once the controller can write
again. An attempt that had started can answer
`previous_attempt_outcome_unknown`. A retained completion replays its result
after authorization succeeds again.

#### When an answer offers a retry

When the storage fault that the controller reports carries evidence that the
write committed, or that its outcome is uncertain, the answer offers no retry.
It has no `retry` disposition that invites a repeat and no `Retry-After`. An
`inspect_first` disposition stays. The account sign-in endpoints send no
`Retry-After` with `503` `completion_unconfirmed`, with or without
`committed: true`. Status and body are unchanged. Inspect the result before you
decide to send the change again.

This rule rests on that evidence. It does not classify every failed write, a raw
I/O error from a library, or every cancellation or timeout of a transport.

A transient storage fault still offers a retry when rollback is proved. So does
a later request that a stopped fence refuses before doing any work. That hint
concerns only the later request and says nothing about the earlier write. A
deadline refusal before the operation is dispatched stays retryable. So does an
admission refusal caused by contention or by cancellation before admission, and
a request body read that the stopping controller cuts off. A closed or poisoned
store offers no retry.

Three bootstrap mappings cover account provider calls, session resolution and
coordination activity. When one of them meets a cancellation together with a
lasting fault, or with a fault that carries the evidence above, it reports the
storage fault instead of `request_cancelled`. Deadlines of a transport are
outside this rule.

The hint changes no idempotency rule. Key checks, authorization and replay work
as before.

Do not stop the controller while the disk is full. A new process cannot tell
whether the last write was rolled back, and may need the explicit recovery that
revokes credentials and grants. Monitor the free space of the disk with the data
directory, above all on a broker with workers: it writes every few seconds.

On the integration branch, first restore reliable storage and restart the
controller with the same database, state directory and witness. If it opens
normally, leave the credentials and grants in place. If it refuses with
`security_fence_recovery_required`, stop the controller and run
`auth fence inspect` before deciding whether to resume. Inspection alone
does not confirm a write.

While the disk is full the first `SIGTERM` may not stop the controller. It then
prints one line that starts with
`Controller shutdown did not complete cleanly.` The line lists up to eight
`Known cause codes` from a fixed list, for example a system or SQLite code or
`disposal_unconfirmed`, or says `No known cause code.` It has no error text or
paths. The process keeps running and keeps the ownership it has
not released. Free some space before you send a second signal.

In the inspection result, `witness.phase` names
the last recorded stage and `witness.reason` identifies a mismatch without
exposing credential values. Check `witness.recovery` before taking action.

- `automatic` means the prepared record matches a committed transaction.
  Inspection still reports `trusted: false` until confirmation. Follow
  `nextStep: "start the controller"` and restart normally with the same paths.
  Running `auth fence resume` would revoke credentials and grants.
- `none` means the witness is current. Check the upgrade status if startup
  still refuses access.
- `explicit` means startup cannot finish an ordinary confirmation. Check
  whether this is a pre-fence installation, an interrupted upgrade or a
  restore before choosing the protected command.

A protected write can be as routine as recording when an agent credential
was last used, renewing a claim or saving a test run. During an ordinary
write the controller records the next checkpoint in the witness before
SQLite changes the first protected row. It records the expected final state
just before commit. Only after SQLite commits does it confirm the result.

| Evidence on restart | What happens |
| --- | --- |
| A confirmed witness matches the database | Normal startup |
| A prepared ordinary witness matches the new committed checkpoint and all continuity checks pass | Startup finishes confirmation and preserves the committed state |
| Only the announcement survived, or the database still has the old checkpoint with an announcement or preparation | Startup refuses access and requires explicit recovery |
| A legacy pending witness, a mismatched or damaged witness, or an unfinished recovery operation | Ordinary confirmation is unavailable. Follow the protected recovery procedure |

An old checkpoint can mean that SQLite rolled the transaction back. It can
also mean someone restored a copy from before a committed revocation. After
a crash the controller cannot tell these cases apart. Never replace or delete
the witness to force a start.

Automatic confirmation does not execute the interrupted request again.
If the caller received no answer, inspect the outcome before retrying.
For a keyed operation use the same identity, input and idempotency key.
A retained completion can replay only after authorization succeeds again.
See [idempotency records](#operation-idempotency-records-and-their-key-integration-branch).

If explicit recovery is required, use `auth fence inspect`, then
`auth fence resume --expect <preflight> --mode <token|open|better-auth>` with
the controller stopped. The steps are in
[Protected operator workflow](#protected-operator-workflow). Resume keeps
accounts, principals, history and audit, but it removes authority:

- credentials and all grants, roles, delegations and memberships stay as
  records but are revoked;
- provider passwords and tokens are cleared;
- sessions, verification challenges, TOTP and passkey bindings are deleted;
- the installation token is removed;
- claims are released;
- running test runs are marked interrupted.

On this unreleased integration build, resume is not the last step. See
[After an interruption](authorization-upgrade.md#after-an-interruption). After
resume, the start and every offline `auth` and `auth provider` command are
refused with `upgrade_required` until the explicit upgrade has run. The order
is: resume, `upgrade inspect`, `upgrade apply`, then credentials and grants,
as in
[The explicit upgrade (unreleased integration build)](#the-explicit-upgrade-unreleased-integration-build).
Do not issue credentials or grants before the apply: it revokes them.

After the explicit upgrade, restore access deliberately. In `token` mode,
generate a new installation token and update the clients that use it.
Agent token administration requires `better-auth`.

For account mode, restore the provider configuration. The local operator
can [appoint an administrator](#appoint-an-installation-administrator)
and [restore sign-in](#enroll-or-recover-a-human-account-integration-branch)
for each returning human. Check the enrollment state before choosing
`account enroll` or `account recover`. Each person must enroll a second
factor again. For each returning
agent, [issue a new token](#manage-agent-tokens-integration-branch).
The token alone gives no access to projects. Review and
[grant the required roles](#manage-roles-integration-branch) separately.

A publication failure can leave the process running but unable to serve
protected reads or writes; requests get `503` `database_unavailable`. If only
space was missing, the process goes on by itself
[after you free some](#after-an-unclean-stop-or-a-storage-failure). After any
other storage fault (`outOfSpace: false` in the line `security_fence.latched`),
correct the storage problem and restart. A
failed confirmation can leave an uncertain answer even when SQLite
committed the change. The next process checks what actually survived.

To reduce the risk:

- Do not stop the controller with `kill -9`. Let `systemctl stop` finish.
- Watch the free space on the volume that holds the state directory and the
  witness.
- Give the host enough memory that the out-of-memory killer does not pick the
  controller.
- Before deciding anything about a failed start, run `auth fence inspect` to
  see whether it is this case.

Timing estimates for the earlier two-publication protocol do not describe
this build. A successful protected transaction now publishes three times.
The interruption point and the surviving evidence determine whether
quarantine is necessary.

#### A start refused by a lock file

A start after a loss of power, a hard reset or a killed controller recognizes
the lock that was left and takes it over. A refusal therefore usually means that
a controller or another command of Worktree Control is running. Three cases still
need a person: a lock of version 0.2.0 or earlier whose PID now belongs to an
unrelated process, a lock file with unrecognized content, and an empty
`….acquiring` directory after a crash in the moment of taking a lock.
[The controller does not start after a loss of power](user-service.md#the-controller-does-not-start-after-a-loss-of-power)
describes the messages and what to remove. For the last two cases offline
commands answer `offline_lock_unavailable`.

Two commands at the same moment are no such case. The second one waits up to
five seconds for the first, and it uses a running controller at once.

First check that nothing of Worktree Control runs on these directories:
`worktree-control service status`, and
`ps ax | grep -E 'worktree-control|dist/cli/index.js'`. For a refusal that names
a PID, `ps -p N` shows the process that has it. Do not stop an unrelated process.

## Verification status and known limitations

Release-candidate evidence, Linux x64 only:

- **Installed acceptance.** `scripts/package-rbac.mjs` installs the Community
  tarball and the provider artifact into separate prefixes and drives only
  installed executables. The `public-0.1.1` baseline upgrades the registry
  `worktree-control@0.1.1` (schema 28) to schema 49 through fence
  establishment, then checks token and open modes without a provider, provider
  enrollment of the existing owner, account sign-in, the transport denial
  matrix, scoped MCP, revocation, TOTP replay rejection with a durable guessing
  budget, raw database rollback, protected resume and recovery. It also restores
  a backup created by the public `0.1.1` CLI into existing and empty directories:
  snapshot data is retained, later writes are absent, old credentials are
  refused, and explicitly reissued credentials and grants work. The `fresh`
  baseline runs the same account flow on a new installation. Both passed on the
  candidate. See [release packaging](release-packaging.md).
  On the integration branch the `public-0.1.1` fixture needs fence establishment
  first. At schema 64 with a pending marker, ordinary openings fail with
  `upgrade_required`. The explicit upgrade converts its sole active owner to
  a human admin. The harness checks refusal of the old credentials and uses
  provider enrollment for that human. After quarantine of the converted
  database, the next upgrade must leave the admin grant absent. The `fresh`
  fixture starts at schema 64 with a complete marker and checks that the
  first enrolled human has no implicit admin grant.
- **Production composition and browser.** The production-composition suite
  passed on the candidate. The account browser tests (fixture UI and a real
  controller and provider behind the HTTPS proxy fixture) passed during the
  account-mode acceptance that preceded it.
- **Full provider proof: five expected failures.** The provider's full proof
  suite keeps five unmet acceptance tests, all in `factor-compatibility`. They
  characterize native and older bounded factor behaviour that the integrated
  production route replaces. The full run on `370bac2` on 2026-11-08, when
  they were ordinary tests, reported exactly those five failures out of 1,112
  cases (1,107 pass), with zero skipped tests and no additional failures.
  Since 2026-11-23 they are registered as expected failures with unchanged
  bodies: they still run, and the suite fails if one of them passes.
  They cover TOTP reuse in the native and older bounded fixtures and
  a failed-guess counter lost by the bounded fixture after SQL rollback.
  These fixtures are not shipped. The integrated route uses a durable,
  monotonically increasing accepted TOTP step and commits each guessing charge
  before native verification. Its production-composition tests passed on the
  same commit.

- **Unclean stop during a protected write.** On the integration branch only
  a matching prepared ordinary commit qualifies for automatic confirmation.
  Earlier interruptions can still require `auth fence resume`, which removes
  credentials and grants. See
  [After an unclean stop or a storage failure](#after-an-unclean-stop-or-a-storage-failure).

Not claimed: ASVS or other compliance, MFA hardware coverage, macOS or Windows
operation, protection against a trusted OS user or a whole-host rollback,
off-host anchoring of the security fence, and an OS sandbox for project code.
Agents running as the controller's OS user share the operator's authority over
the private socket and the protected CLI.

## Reference and history

The [authentication reference](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication-reference.md)
keeps the implementation slices (A3 proof, P1–P3, closed browser and factor
APIs), the dashboard sign-out protocol, the witness commit protocol and the
restore handoff details. Those sections describe internal contracts and their
original boundaries; this guide is the current operator contract.
