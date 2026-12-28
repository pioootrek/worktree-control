---
audience: "product owner and contributors discussing agent coordination"
last_reviewed: "2026-12-27"
source_of_truth: "implemented reservation and local MCP integration design"
status: "active"
---

# Reservations and MCP integration

Decision state: the reservation model and local MCP integration are implemented.

The addresses, tool lists and session limits below describe the release
candidate. The **authorization integration branch** serves MCP only at
`/mcp/operations`. See
[Move MCP clients from `/mcp`](authentication.md#move-mcp-clients-from-mcp-integration-branch)
before pointing a client at it. There, use:

- [project reads and resources](authentication.md#project-resources-on-mcp-integration-branch)
  and [project_wait](authentication.md#wait-for-a-project-change-integration-branch);
- [claims and server control](authentication.md#reserve-and-operate-a-server-integration-branch),
  on the same session;
- [registration operations](authentication.md#configure-a-registration-integration-branch)
  for configuration and presets;
- [test run operations](authentication.md#run-tests-integration-branch);
- [system operations](authentication.md#storage-capacity-logs-and-godot-web-integration-branch)
  for capacity, logs, storage and Godot Web.

An upgrade releases old reservations. Acquire a new claim on the chosen
registration if you need exclusive access.

## Use an exclusive reservation, not a semaphore

Each project has one managed server slot, so the user-facing primitive is a
binary exclusive reservation. A counting semaphore would suggest several
simultaneous holders, which is not the intended behavior.

Three mechanisms remain separate:

1. An internal operation mutex serializes short start, stop, and switch state
   transitions.
2. A human hard lock pins the project to a worktree until explicit release.
3. An agent lease reserves the project temporarily and must be renewed.

The reservation overlays runtime state. A project may therefore be
`running + reserved`, `stopped + reserved`, or `failed + reserved`; reservation
does not falsely claim that the process is healthy.

## Reservation record

```ts
type Reservation = {
  id: string
  projectId: string
  worktreeId: string
  kind: "human-lock" | "agent-lease"
  owner: {
    kind: "human" | "agent"
    id: string
    displayName: string
  }
  reason: string
  createdAt: string
  expiresAt: string | null
  tokenHash: string | null
}
```

The service returns the raw lease token once and stores only its hash. The token
is required to renew or release an agent lease. Repeating an acquire request
with the same idempotency key returns the existing lease instead of creating a
second one.

Human locks may be indefinite. Agent leases default to 30 minutes and have an
8-hour maximum lifetime. The server renews a lease automatically every 10
minutes (one third of a shorter TTL, at least every ten seconds), but only while
the owning MCP session showed qualifying client activity within the claim
renewal idle limit (15 minutes by default). After that, renewal stops and the
lease expires with its remaining TTL. See
[session liveness, cleanup and admission](#session-liveness-cleanup-and-admission).
A claim that finishes acquisition after its session began closing never starts
automatic renewal or retains its lease secret in that session. The accepted
runtime operation is not replayed or undone; its persisted lease keeps its
remaining TTL. Session closure never releases a lease early.
Agents can renew or release only leases for which they hold the token. A human
can force-release any reservation through an explicit UI or CLI action; that
action is audited and is not exposed as a normal LLM tool.

A reservation is pinned to one worktree. Its owner may restart that worktree;
other actors cannot switch, stop, or restart the reserved project. Stopping the
server does not release the reservation. An owner that needs another worktree
uses one atomic move operation so ownership is never briefly dropped.

## Conflict behavior

Acquisition is an atomic compare-and-set operation. A compatibility caller
receives the current owner, reason, pinned worktree and expiry on conflict.
Scoped agents receive a safe conflict code without foreign lease details.
The existing holder is never silently displaced.

The controller implements acquisition as one SQLite write transaction that
expires stale leases, checks the current claim, records the new claim, and
appends its audit event. UI, CLI, and MCP never open the database directly.

The compatibility claim operation atomically reserves and switches the server.
Scoped claims reserve only unless the caller explicitly requests `start: true`
and holds `runtime:control`. A later explicit `start_project` or `restart_project`
under that lease can move a server left running on another worktree;
`stop_project` can stop it without changing the selection or releasing the lease.
These operations hold the shared project lock and revalidate the exact lease and
current runtime authority before effects, including after stopping and before
spawning. The reservation-only claim itself never moves or stops a server.
If switching fails, the result reports both the failed runtime transition and
whether the lease remains held so recovery is unambiguous.

Reservation guarantees apply only to Worktree Control operations. They cannot
prevent a human from killing a process or changing files outside the tool, so
status reconciliation must continue to report external changes.

## MCP shape

MCP is an adapter over the same application services used by UI and CLI. It
does not receive direct filesystem, Git, process, or persistence access.

The primary local transport is MCP Streamable HTTP on a dedicated loopback-only
listener. Released versions serve it at:

```text
http://127.0.0.1:47832/mcp
```

On the integration branch the address is
`http://127.0.0.1:47832/mcp/operations`. It serves
[Knowledge content](authentication.md#use-knowledge-content-integration-branch),
attachments, project discovery and management, registration changes, claims and
server control, test runs and remote verification. If a write loses its
response, check its outcome before sending it again.

It runs inside the existing controller, so connecting an agent does not create
another persistent Node.js process. The MCP SDK is loaded lazily on first use.
In `token` mode the endpoint accepts the installation token or an active
owner/agent/worker bearer credential;
`0.2.0` installations in `legacy` mode use a persistent token stored in an
owner-only file, and `open` mode requires none. The integration branch has
[no `legacy` mode](authentication.md#convert-a-legacy-installation-integration-branch)
and takes only the installation token in `token` mode. `worktree-control config mcp` prints the client
configuration on explicit request. See [authentication modes](authentication.md). A future stdio command may act as a compatibility proxy for clients
without Streamable HTTP support.

### Scoped agent runtime tools (A2)

The [owner workflow](authentication.md#scoped-runtime-agents-a2) grants
registered runtime projects and issues private credentials. Scoped agent MCP
sessions expose only these runtime tools alongside independently authorized
Knowledge, vault and remote-verification tools:

| Tool | Required runtime action and behavior |
| --- | --- |
| `list_projects`, `get_project_status`, `list_worktrees` | `projects:read`; filtered DTOs omit ENV, command/profile/TLS configuration, logs, detailed errors, capacity and foreign lease identity |
| `claim_project` | `claims:manage`; defaults to `start: false`; explicit `start: true` also requires `runtime:control` |
| `renew_project_claim`, `release_project_claim` | `claims:manage`; exact active lease owned by this session, principal and credential |
| `start_project`, `restart_project`, `stop_project` | `runtime:control`; exact active lease owned by this session, principal and credential |
| `list_environment_profiles`, `select_environment_profile` | `profiles:select`; names/selection/revision only; changed selection requires no owned process or cleanup |
| `get_project_configuration`, `set_test_preset_timeout` | `config:write`; exact discovered worktree and preset; project-wide timeout overrides only |

A claim without `start: true` leaves the runtime in its current placement and
phase. Explicit start uses the discovered claimed worktree. Claims with only
`claims:manage` return no project status unless the credential also has
`projects:read`. A safe status reports claim relation `none`, `own` or `other`;
only `own` includes the reservation handle and expiry. Unauthorized and missing
projects return the same denial before Git discovery.

With `projects:read`, scoped sessions discover only their project status and
worktree resource URIs, plus `worktree-switcher://projects` with a filtered list.
Resource reads use the same application policy and allowlists as their tools;
worktree discovery rechecks authority after Git returns.

On the release candidate, `get_project_status_compact` wraps the safe scoped status in a versioned envelope
with `epoch`, `cursor`, `observedAt` and `retryAfterMs`. It reads no Git, logs,
global capacity or test queue. Its cursor binds project, principal, credential
and MCP session, and changes only with the visible projection. A cursor grants
no authority and cannot be used to read another project.

On the integration branch, use [`project_wait`](authentication.md#wait-for-a-project-change-integration-branch)
for the project and `test_run_wait` for a run.

On the release candidate, scoped `wait_for_status_change` accepts exactly one of `projectId` or `runId`,
plus `cursor` and optional `timeoutMs` (default 10 seconds, maximum 20). A run
target needs `tests:run` and the run's original principal and credential.
It shares the existing 128-global/four-per-session/64-target waiter limits and
one sampler. Each waiter rechecks credential, delegation, expiry and sponsor at
registration, sampling, timeout and after database re-admission before delivery.
Revocation rejects the wait on the next admitted check, even when status has
not changed. Logical session close, cancellation and shutdown release waiters.

Scoped runtime sessions reach logs, cached storage and aggregate capacity only
through the separate `logs:read`, `storage:read` and `capacity:read` grants, and
finite tests only through `tests:run`; see
[explicit agent diagnostics](authentication.md#explicit-agent-diagnostics). They
have no profile editing or ENV administration. New identity administration
and credential minting are owner-session CLI/HTTP operations, never MCP tools.
The HTTP runtime API does not accept a scoped credential.

Every operation and cached retry rechecks current authority. A cached runtime
outcome also requires the original active claim with the same session, secret
and principal/credential binding; a released or expired claim cannot replay it.
Renewal stops on
credential/delegation expiry or revocation, or loss of the active stored owner
sponsor. Owner-session expiry alone leaves sponsorship intact. Denied leases
retain their remaining TTL without early release or server termination. A
replacement credential/session cannot adopt the lease. Runtime DTOs contain
only allowlisted fields and fixed failure codes/messages; compatibility
resources and receipt capacity projections below do not apply to them.

### Scoped configuration workflow

All four tools below require an agent session and their exact action under the
current credential ceiling and owner-sponsored delegation. Tool registration
grants no access. Configuration metadata does not require `projects:read`, and
`projects:read` does not permit configuration metadata or mutations.

For `profiles:select`, call `list_environment_profiles` with
`{ "projectId": "<registered project UUID>" }`. Its response has this shape:

```json
{
  "schemaVersion": 1,
  "projectId": "<registered project UUID>",
  "configurationRevision": 7,
  "selectedProfile": "default",
  "profiles": [{ "name": "default" }, { "name": "staging" }]
}
```

Only existing literal profile names are returned, with no ENV names, counts or
values. Call `select_environment_profile` using that revision and exact name:

```json
{
  "projectId": "<registered project UUID>",
  "name": "staging",
  "expectedRevision": 7,
  "idempotencyKey": "select-staging-1"
}
```

A changed selection requires a stopped runtime with no owned process or cleanup,
including leftovers in a failed state. It applies to future starts and never
restarts the server. `restart`, ENV and profile editing fields are rejected.
If runtime control is separately granted and the task authorizes it, explicitly
claim, stop, read the revision, select, then start using separate operation keys.
Include the active own `reservationId` in the selection. Re-selecting the
current profile is a no-op, but still validates `expectedRevision`.

For `config:write`, call `get_project_configuration` with:

```json
{
  "projectId": "<registered project UUID>",
  "worktreePath": "<exact discovered worktree path>"
}
```

The response is `{schemaVersion, projectId, configurationRevision, presets}`.
Each preset is `{id, timeoutMs, overrideTimeoutMs}`: `timeoutMs` is the discovered
default, and the effective timeout for a future enqueue is
`overrideTimeoutMs ?? timeoutMs`. Metadata has at most 256 entries and contains
no commands, ENV, profiles or secret values. Use a currently returned preset ID
with `set_test_preset_timeout`:

```json
{
  "projectId": "<registered project UUID>",
  "worktreePath": "<exact discovered worktree path>",
  "presetId": "node:test",
  "timeoutMs": 60000,
  "expectedRevision": 7,
  "idempotencyKey": "timeout-test-1"
}
```

Use an integer from 1 through 86400000 milliseconds or `null` to remove the
override. The override is project-wide for that preset across worktrees; the
controller validates the exact supplied worktree and its current discovery.
At most 256 overrides may exist. Changes affect future enqueues only; queued
and running jobs keep their admitted timeout. This permission cannot run or
cancel jobs, edit test profiles or assign a profile to a preset.

Both mutations allow an unclaimed project, including a verification-only
project. When any reservation is active, include its `reservationId` and prove
the exact active agent claim through the same session, principal, credential
and retained lease secret. A copied ID, another session using the same token,
a rotated credential, a human lock or a stale claim cannot write. Timeout
requests must use the claim's worktree. `start: false` does not change the
runtime's selected worktree, so that selection is not the ownership reference.
A supplied stale claim never falls back to unclaimed access.

Successful mutation receipts contain `schemaVersion`, `operationId`, `projectId`,
`operation`, `configurationRevision`, `outcome` (`completed` or `noop`),
`replayed` and `observedAt`. Selection adds `selectedProfile`; timeout changes
add `presetId` and `timeoutMs`. A completed change atomically increments the
revision and writes audit attribution to the principal, credential and operation.
No-op and refused changes write no configuration audit. Audit contains no ENV
names/values, lease secrets, session handles or bearer tokens.

Read the current revision immediately before each new mutation. Compatibility
ENV/profile/test-profile/assignment/timeout/launch/TLS changes also invalidate
it. On `revision_conflict`, reread the appropriate metadata, reconsider the
change and submit with the new revision and a **new idempotency key**.
Reusing the failed key cannot turn its retained failure into a new operation.

Reuse a key only for an identical retry after transport uncertainty. The bounded
ledger is shared with runtime operations (64 entries per session, 512 globally).
Changed operation, arguments, revision or reservation context conflict. Identical
retries return a historical receipt with `replayed: true` and one state/audit
effect. Current authority and the original exact claim are checked before
returning cached success or failure. The guarantee ends when a session/ledger
entry is lost or the controller restarts; it is not cross-session persistence.

All inputs reject unknown fields. `config:write` assigns no manager role and
cannot mutate ENV, profiles, commands, launch/TLS/global settings, identities or
vaults. Scoped finite verification requires independently delegated `tests:run`
under `415205f2-4583-4b13-a508-49a9b618a19e`. Scoped resources, compact status and
bounded project wait are described above (`e0bfe2b5-d1cf-4f1e-ae67-13ab3a542f21`).

### Scoped finite verification workflow

The independent `tests:run` action exposes `list_test_presets`, `run_test`,
`get_test_run`, `get_test_run_status` and `cancel_test_run`. The shared
`wait_for_status_change` also accepts a run target. No other action grants
finite execution. Owner administration uses the existing strict delegation and
credential commands; there is no MCP token-minting tool.

Discover with `{ "projectId": "<UUID>" }`. Results contain only exact
`worktreePath` and preset `{id, timeoutMs}` entries. Discovery is bounded to
64 worktrees, 256 presets total and 64 KiB. Pass a returned path and preset:

```json
{
  "projectId": "<registered project UUID>",
  "worktreePath": "<exact discovered worktree path>",
  "presetId": "node:test",
  "idempotencyKey": "verify-change-1"
}
```

If the project has a reservation, also pass the originating session's own
`reservationId`. The controller proves the retained lease secret and original
principal/credential binding. A stale claim never falls back to unclaimed
access. Dispatch and spawn recheck the original reservation and current
credential, principal, delegation, sponsor and expiry. Clean test profiles keep
the existing declared policy; inheriting a server profile requires separate
ENV authority and is denied in this slice. No vault grant is inferred.

Both response modes return the same safe compact envelope. `get_test_run` and
`get_test_run_status` accept `{runId, projectId?}` and have identical scoped
output. `cancel_test_run` accepts the same fields but also requires the original
logical MCP session. Missing, foreign and unbound historical runs are equivalent
denials. Reconnecting with the same credential in a new logical session permits
reads/waits, but not cancellation or adoption of the old session's idempotency
key. Replacing the credential permits neither. See the
[complete ownership and cancellation contract](authentication.md#independently-delegated-finite-verification).

Wait with `{runId, cursor, timeoutMs?}` or `{projectId, cursor, timeoutMs?}`;
exactly one target is required. Run results omit queue position, logs, command,
ENV/profile details, requester bindings and global metadata. Cursors bind the
visible target, credential and session. Every sampler read and result after
SQLite re-admission rechecks current authority using the shared StatusService
budgets. Cancellation of an active process may return `running` until owned
cleanup is confirmed. Session closure cancels waits, not accepted jobs.

### Compatibility tools and resources

The lists and detailed projections in this section describe installation/open/legacy
compatibility sessions. Scoped agent sessions use the smaller API above.

Read-only MCP resources:

```text
worktree-switcher://projects
worktree-switcher://capacity
worktree-switcher://tests/queue
worktree-switcher://projects/{projectId}/status
worktree-switcher://projects/{projectId}/worktrees
```

These URIs, like the tool names, are a stable client contract. They keep the
`worktree-switcher://` scheme from before the 2026-10-05 product rename.

Initial MCP tools:

```text
list_projects
get_server_capacity
get_test_queue
get_project_status
get_project_status_compact
get_runtime_logs
get_project_storage
list_worktrees
list_test_presets
run_test
get_test_run
list_test_runs
get_test_run_summary
get_test_metrics
compare_test_runs
get_test_run_status
wait_for_status_change
cancel_test_run
set_project_environment
list_environment_profiles
save_environment_profile
select_environment_profile
delete_environment_profile
list_test_environment_profiles
save_test_environment_profile
delete_test_environment_profile
assign_test_preset_profile
set_test_preset_timeout
configure_godot_web
get_web_export_status
rebuild_web_export
claim_project
start_project
restart_project
stop_project
renew_project_claim
release_project_claim
```

Environment-profile tools apply to every managed runtime, including Django.
They expose named literal values but never inherited host values or a hidden
lease token. Profile mutations remain audited, reject controller- and
runtime-loader-owned variables (including `PORT`, `NODE_ENV`, `PATH`,
`NODE_OPTIONS`, loader paths, and Python import paths), and require the managed server to be stopped; the browser may
instead request an explicit stop-and-restart transaction.

`claim_project` accepts a project, discovered worktree path, reason,
requested TTL, and idempotency key. It atomically acquires an agent lease and,
when needed, switches the server. Its result contains an explicit lease handle
but never exposes the raw lease token. The MCP session retains that secret and
uses it for explicit and automatic renewals and release operations.

`start_project`, `restart_project`, and `stop_project` require the exact active
agent reservation held by the current MCP session. They accept no command, port,
environment, or worktree override. Start is a no-op for an already-running
claimed placement; restart performs one serialized stop/start while preserving
its capacity slot; stop keeps the reservation and releases capacity only after
owned-process cleanup is confirmed. Each request requires a session-scoped
idempotency key. Same-key retries replay the timestamped receipt, while a new
deliberate operation uses a new key. Receipts contain an allowlisted runtime,
claim, failure-code, and capacity projection without lease tokens, session IDs,
commands, environment values, or logs.

`claim_project` and `run_test` optionally accept `responseMode: compact`; their
default full response remains compatible. Projection happens after the same
single idempotent mutation, and a failed start still returns its reservation
handle and `leaseHeld` state.

`get_project_status_compact` returns an allowlisted, versioned projection with
an opaque controller-epoch cursor: project and placement IDs, runtime phase and
failure code, a non-identifying owner label/relation, and server/test capacity
counts. It performs no Git or preset discovery and omits logs, storage, history,
environment values, free-form reasons, and raw MCP session owners.

`get_test_run_status` reads projected SQLite columns without decoding retained
logs. It reports queued, preflight, and finish HEAD observations together with
the source attribution, comparisons, reason codes, and process outcome. Only an
`observed_match` result supports a verified-source claim. `get_runtime_logs` is an
explicit in-memory tail read, defaulting to 40 and allowing at most 100 lines
within 16 KiB.

The release candidate's `wait_for_status_change` accepts exactly one project or run and a previous
cursor. It samples compact state only while waiters exist, every second, with a
10-second default and 20-second maximum. Limits are 128 global waiters, four per
MCP session, and 64 targets. Timeout returns no repeated snapshot and includes
retry advice; cancellation, logical session closure, and shutdown dispose the waiter
without mutating claims, runtimes, or tests.

If controller-wide server capacity is exhausted, a new claim remains held but
reports the startup error explicitly. Agents can call `get_server_capacity`
([`capacity_read`](authentication.md#storage-capacity-logs-and-godot-web-integration-branch) on the integration branch)
before claiming to read the configured limit, current usage, available slots,
and projects holding them.

`list_projects` and `get_project_status` also return the read-only resource
snapshot for each managed server: aggregate current and peak RSS, CPU,
process count, sample time, bounded RAM history, and availability state. MCP
reads the same in-memory snapshot as the dashboard and never starts its own
sampler.

`get_project_storage` returns the latest persisted disk breakdown and bounded
history for each discovered worktree. It does not start a filesystem scan;
missing or stale measurements are scheduled by the dashboard or refreshed by
an explicit authenticated browser action. The integration branch measures only
on request, with `storage_refresh`.

Listing and status remain available without acquiring a lease. Mutations that
would violate an existing reservation return a typed conflict. Arbitrary shell
commands, arbitrary paths, force release, and indefinite agent locks are never
exposed as MCP tools.

Test tools select a preset discovered by a typed adapter for an exact current
worktree. `run_test` requires an idempotency key so transport retries cannot
queue duplicate processes. A run respects an existing project reservation but
does not claim or switch the development server. Only its originating MCP
session or a local dashboard user may cancel it.

Test presets default to 15 minutes. `set_test_preset_timeout` accepts
`projectId`, `presetId`, and `timeoutMs`: an integer from 1 to 86,400,000
milliseconds (24 hours), or explicit `null` to remove the override. The HTTP
counterpart is `POST /api/projects/:id/test-preset-timeouts` with
`{ "presetId": "godot:check", "timeoutMs": 1800000 }`. Both use the same
validated, reservation-aware application operation. This configuration does
not require starting a development server.

Overrides belong to a project and preset ID, apply to all its discovered
worktrees, and persist in SQLite. `list_test_presets` reports the effective
`timeoutMs`; project snapshots expose `testPresetTimeouts`. Setting an override
does not create a preset or authorize a command: enqueue still resolves only
a supported command in an exact discovered worktree. An override can be
removed even when that preset is no longer present.

On the integration branch, `test_preset.list` reports the timeouts. Pass an
exact `worktreePath` to read one worktree when the registration has many. An
unknown path is refused with `worktree_unavailable`. If Git could not list the
worktrees, the reason is `worktree_discovery_failed` and you can retry.

Each new enqueue captures the effective timeout. Updating or removing an
override leaves already queued/running jobs unchanged, including idempotent
replays. Timing starts when the controller launches the process, so waiting
inside a project runner counts against it; residence in the controller queue
does not. Controller restarts interrupt jobs rather than resume their timers.
Timeout overrides do not change resource limits, environment profiles, host
runner policies, the queue limit, or per-worktree serialization. A short timeout
does make a run eligible for the [short-run slot](#short-run-slot).

Test environments are separate from development-server profiles. A test
process starts from a fixed allowlist of system variables and receives only
what its test profile declares, plus controller-owned metadata such as the
managed server URL and port. Neither the controller's own environment nor the
profile selected for the development server reaches a test run. Inheriting a
server profile is possible but requires naming that profile explicitly, so a
result never depends on which profile happens to be selected. `NODE_ENV` comes
from the profile: detected unit scripts default to `test`, while build, lint,
and typecheck presets run without a runtime mode. Test-profile tools return
variable names without values, and `get_test_run` reports the policy that was
applied to a finished run.

Every locally executed run also gets its own private temporary directory.
`TMPDIR`, `TMP` and `TEMP` point to it, overriding any profile value. The
controller removes it, with everything the test left there, when the run
ends: on success, failure, cancellation, timeout or administrative stop. A run
whose directory could not be removed keeps its result and reports
`run_directory_cleanup_failed`. A later controller start removes it after
confirming, through a random token in the root's marker file, that the
directory is one this controller created, and that the run's process group is
gone. Each removal attempt is bounded in time. Remote-worker
attempts keep their existing per-attempt directories. See
[architecture](architecture.md#process-ownership-and-shutdown) for ownership
and deletion safety.

#### Short-run slot

A queue limit of 1 makes a two-second lint wait for every long suite ahead of
it. The test-queue dialog, or `test_queue.set` with
`{ "limit": 1, "shortRunSlot": true }`, turns on one extra slot. It is off by
default, and omitting `shortRunSlot` keeps the stored value.

While every regular slot is taken, the extra slot starts the oldest queued run
whose effective timeout is 2 minutes or less and whose worktree is free. The
timeout stops the run, so a heavy preset cannot hold the slot for longer. Presets
default to 15 minutes, so none qualifies until its project gives it a shorter
timeout, for example `node:lint` with `timeoutMs: 60000`. Do this only for
presets that stay small in memory: the slot runs beside a heavy job.

Runs prepared for a remote worker or a Web export never use the slot. A short
run can start before older queued runs, so `queuePosition` is queue order, not
start order. `test_queue.read` counts the short run in `running` and reports it as
`shortRunning`. `available` counts regular slots only.

## Session liveness, cleanup and admission

This section describes released versions. For the integration branch, read
[Sessions on `/mcp/operations`](#sessions-on-mcpoperations-integration-branch).

Three things are separate and end independently:

1. **TCP/SSE disconnect.** A socket or the standalone SSE stream closes, for
   example on a network blip or proxy exit. This alone does not close the
   logical session; the client may reconnect with the same session ID.
2. **Logical session closure.** The controller forgets the session ID, its
   claim handles and its lease secrets. A later request with that ID gets
   `404 MCP session not found` and the client must initialize a new session.
3. **Claim expiry.** The persisted reservation ends at its recorded
   `expiresAt` or on explicit release. Session closure never releases it early,
   and a new session never inherits it.

**Qualifying activity** is an authenticated tool call (`tools/call`) or
resource read (`resources/read`) handled by the session, stamped when it starts
and when it settles. Initialize, `tools/list` and other listing, ping, SSE
(re)connects, server output and server-generated renewals do not count.
A call is evidence of authorized use, not proof that an agent is alive.

| Limit | Default | Option for `start` and `service install` |
| --- | --- | --- |
| Claim renewal idle limit | 15 min | `--mcp-claim-renewal-idle-minutes` |
| Interrupted-transport session idle limit | 15 min | `--mcp-session-idle-minutes` |
| Open-transport session idle limit | 60 min | `--mcp-open-session-idle-minutes` |
| Reconnect grace after an interruption | 60 s | `--mcp-reconnect-grace-seconds` |
| Cooperative drain on policy close | 120 s | `--mcp-drain-seconds` |
| Logical sessions, global | 64 | `--mcp-max-sessions` |
| Logical sessions per credential | 32 | `--mcp-max-sessions-per-credential` |
| Absolute session lifetime | 8 h | fixed |

**Renewal.** A renewal tick extends the lease only if the last qualifying
activity is younger than the claim renewal idle limit. Otherwise the session
keeps the claim handle but stops renewing (`stopped-idle` in diagnostics); a
later qualifying call resumes renewal immediately if the lease has not expired.
`renew_project_claim` is itself qualifying activity. Without a further call,
the worst case from the last real call to availability for other agents is the
renewal idle limit plus the remaining TTL: **15 + 30 = 45 minutes** with the
defaults, instead of up to the 8-hour lease maximum. Session closure does not
change this bound; neither does draining, the proxy's existence or another
session's traffic.

**Cleanup.** A session's transport is *interrupted* when it once had an SSE
stream and now has no open response; it is *open* while any session-bound
response is open; it is *request-only* if it never opened an SSE stream.

- Interrupted and never active: closed one 60-second reconnect grace after the
  first interruption (`abandoned-transport`). The grace is anchored to the first
  interruption since the last qualifying activity, so repeated reconnects do
  not extend it.
- Interrupted with activity: closed once the last qualifying activity is older
  than 15 minutes, and not before the grace has passed (`abandoned-transport`).
- Open or request-only: closed after 60 minutes without qualifying activity
  (`idle-expired`). The longer budget reflects measured idle gaps of up to
  62 minutes while a stream stayed open.
- Every session still closes at its absolute 8-hour lifetime.

A policy close stops admission of new work at once (new requests get `404`,
calls already queued in the protocol get an error), stops renewal and disposes
claim handles, then drains accepted calls for up to 120 seconds. A call that
completes inside the drain returns its real result. A call still pending after
the drain gets `503` with outcome `unknown`; the operation itself keeps running,
stays counted, and is never replayed. Inspect status before retrying it.
Explicit DELETE, authentication-policy changes and controller shutdown close
immediately as before. Closing a session never stops a managed server, never
cancels an accepted test job and never terminates a client or proxy process.

**Admission on `/mcp`.** At most 64 logical sessions globally and 32 per credential
(including the shared installation credential) are admitted, counting sessions
that are still initializing and closed sessions whose accepted work has not
settled. An excess initialize request gets `503` with a `Retry-After` header and
error data `{ reason: "admission-refused", scope: "global" | "credential" }`;
established sessions keep working. Capacity returns as sessions are cleaned up.
With cleanup active, a replay of 43 hours of production samples peaks at about
20 retained sessions against 21 physical connections, below both bounds.
See [MCP diagnostics and measurement](mcp-diagnostics.md).

**Agents.** Long work without MCP calls (editing, local builds) must make a
qualifying call, for example `renew_project_claim` or
`get_project_status_compact`, at least every 30 minutes. Some renewal tick
always falls within 10 minutes of the last call, so the lease runs for at least
30 minutes after it, and a later call resumes renewal immediately. A call every
15 minutes keeps automatic renewal running without a pause. Without any call the
claim lapses after at most 45 minutes and another agent may take the project.
If the MCP transport also stays disconnected for more than 15 minutes, the
session itself closes; a client then starts a new session and must claim again.

### Sessions on `/mcp/operations` (integration branch)

Sessions share 64 places, with a limit of 32 per account or installation. An
initialization needs a place and an available attempt in both rate limits. An
owner starts with eight attempts and recovers one every ten seconds. The whole
installation starts with sixteen and recovers one every five seconds. An
attempt that passes the rate check still counts if startup later fails. Some
proxies initialize twice per connection. Stagger launches if several clients
start together. None of these limits has an option.

On a 503, wait for `Retry-After` before trying another initialize. Keep
using an established session while it is valid. Check
[shared MCP capacity](mcp-diagnostics.md#shared-mcp-capacity) for the
reason for refusals. Use a new session within two minutes by
calling a tool or reading a resource. A ping or a listing alone leaves
the initial deadline unchanged. If a session expires, establish a new
one explicitly. Check the outcome of an interrupted write before sending
it again.

The controller renews a session's claim for up to 15 minutes after the last
qualifying tool call or resource read. See
[reserve and operate a server](authentication.md#reserve-and-operate-a-server-integration-branch).

## Security and audit

- The MCP endpoint binds only to `127.0.0.1`, validates `Origin`, and requires
  the active mode's bearer token (none in `open` mode). The token never travels
  in command-line arguments.
- Every mutation records actor, MCP client identity, project, worktree, reason,
  timestamp, outcome, and lease ID without recording the raw token.
- SQLite persists reservations and append-only audit events; the controller is
  the only database owner and all adapters use the same transactional service.
- Tool inputs use strict schemas and project/worktree identifiers are resolved
  against controller-owned discovery results.
- UI and CLI clearly show owner, reason, age, expiry, and whether the process
  still matches the reserved worktree.
- Remote and multi-user MCP access remains a separate security design.

## Deferred MCP work

- Optional stdio compatibility proxy.
- Client-specific configuration helpers beyond the generic JSON output.
- Remote authorization and user accounts.

## Retained verification analysis

`list_test_runs`, `get_test_run_summary`, `get_test_metrics` and
`compare_test_runs` read compact summaries without log tails, arguments or
profile values. The existing `get_test_run` still requires retained detail.
These tools share the verification runtime authority boundary; a project-scoped
Knowledge credential cannot list or call them.

History and metrics require a project and inclusive enqueue-time `from`/`to`
interval of at most 31 days. History returns up to 50 summaries and scans at
most 1,000 candidates per page. Follow `nextCursor` even if filters produced an
empty page. Metrics analyze at most the newest 5,000 candidates before filters,
reporting truncation and project retention coverage. Missing durations remain
null and censored outcomes have separate populations. Comparison reports
identity differences and duration deltas without inferring duplicate tests,
flakiness or equivalent environments. CPU/RSS and runner lock waiting remain
unavailable. The [API contract](verification-history-api.md) defines the exact
filters, statistical method, HTTP equivalents and cursor consistency.
