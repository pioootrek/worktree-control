---
audience: "operators and contributors measuring MCP resources"
last_reviewed: "2026-12-20"
source_of_truth: "implemented diagnostic read, session policy observations and measurements"
status: "active"
---

# MCP observations and repeatable measurement

The diagnostic read observes the controller. Session admission, idle cleanup and
claim renewal policy are implemented in the `mcp-sessions` application module and
described in [session liveness, cleanup and admission](reservations-and-mcp.md#session-liveness-cleanup-and-admission);
this read reports their outcomes and never decides them.

On the authorization integration branch, `/mcp` and `/mcp/operations`
share [logical session limits](auth-phase-p-sessions-plan.md#capacity-proposal).
Read [shared capacity](#shared-mcp-capacity) to find out why a new connection
might be refused. The session list and the older `admission` counts cover
only the legacy `/mcp` governor. The renewal and claim counters in
that view do not measure holders on `/mcp/operations`. On this branch
read [project status](authentication.md#reserve-and-operate-a-server-integration-branch)
on the operations session to check a claim. A client receiving `Retry-After` should
wait for that interval before attempting a new initialize.

## Local administrative read

On the **authorization integration branch** use the operation `diagnostics.mcp`
with the installation permission `diagnostics:read`. On the controller host,
run `printf '{}' | worktree-control system diagnostics.mcp --input-stdin`.
The [operator guide](authentication.md#storage-capacity-logs-and-godot-web-integration-branch)
lists the other surfaces. The observations below are unchanged. The rest of
this section describes released versions.

Run `worktree-control mcp diagnostics` against a running controller. For an
isolated instance, supply `--data-dir PATH --state-dir PATH`, or use the existing
path environment variables. The CLI sends the exact `mcp-diagnostics` command
to the existing owner-only Unix socket (0700 directory, 0600 socket). It never
opens SQLite or starts an absent controller. Timeout is five seconds and the
CLI bounds the response to 64 KiB. The dashboard administration read below uses
the same bounded snapshot and global status-wait observations. No extra MCP tool
or scoped-credential permission is added.

The transport's public snapshot and the application's status-wait diagnostics
are the read operations. Input validation is shared by the local socket
handler. The read has no lifecycle effects, including during maintenance.

| Observation | Meaning and limits |
| --- | --- |
| `connections` | Physical open sockets on the dedicated MCP listener, including idle keep-alive and unauthenticated connections. Neither agent count nor logical session count. |
| `logicalSessions`, `initializingSessions`, `drainingSessions` | Initialized registry entries, not-yet-initialized observations, and closed entries whose accepted handlers/responses have not settled. |
| `openResponses`, `sseResponses` | Authenticated session-bound HTTP responses still open; SSE is counted when the transport emits successful GET response headers. HTTP POST with JSON response also consumes a response. |
| `operations` | Executing registered protocol handlers (tools, resource reads/lists, etc.), excluding SDK bootstrap initialize/ping handlers. Count remains until `finally`, including a handler ignoring cancellation after close. |
| `runtimeRetryEntries` | Existing global retry-ledger occupancy, including completed receipts. Its existing bounds are 64/session and 512/global; it is not a running-call counter. |
| `claims`, `renewalTimers`, `lifetimeTimers`, `drainTimers` | Session-held claim/renewal handles and actual controller-owned timers. `lifetimeTimers` is each open session's single deadline timer (absolute lifetime and idle policy); `drainTimers` exist only while a policy close drains accepted calls. Persisted reservations can outlive these handles and must be inspected through existing project status. |
| `statusWaits` | Per-session entries contain only owned waiters and waiter timers, using an owner-key lookup. Targets and the single shared sampling timer appear only in the global administrative `statusWaits` object. Closed/draining session attribution can be unknown; global counts remain available. |
| `resourceSubscriptions` | Zero: this adapter registers no resource subscription handlers. SDK internal stream maps/keep-alive timers have no public inspection API and are explicitly `unknown`. |
| `lastClientMessageAt` | Last validated JSON-RPC message delivered by the transport after authentication and session binding; includes protocol housekeeping. |
| `lastClientRequestAt` | Last application-shaped tool/resource/prompt request delivered by the transport, including listing; it can still fail application validation. An observation only. |
| `lastQualifyingActivityAt` | Last authenticated `tools/call` or `resources/read` started or settled by the session. The only input to the idle and renewal policy. |
| `state`, `transportPhase`, `closeDueAt`, `closeDueReason` | Per session: `open`, `draining` or `closed`; transport `open`, `interrupted` (an SSE stream existed, no response is open), `request-only` (never streamed) or `closed`; and the deadline at which the policy would close it if nothing changes. |
| `renewalPolicyState`, `renewalsSkippedByPolicy` | Per session `none` (no claim), `renewing` or `stopped-idle`; the global and per-session counts of renewal ticks skipped because the client was idle. A skipped renewal never releases the lease. |
| `admission`, `policy` | Admitted sessions (including initializing and draining ones), number of distinct credentials and the largest per-credential count, the configured bounds and limits in seconds. No credential identifiers. |
| `lastAutomaticRenewalAt`, renewal success/failure totals | Server-generated renewal, recorded separately; never advances client activity. |
| `agentState`, client/proxy process fields | `unknown`: an HTTP server cannot prove an agent/process is alive behind a proxy. `no-open-response` is an observed transport state, not an inactive-agent classification. |
| Close reasons | Client DELETE, absolute lifetime, authentication policy, controller shutdown, failed initialization, `idle-expired`, `abandoned-transport`, `admission-refused` (a refused initialize; no session is created) and otherwise transport close. Cancellation is not recorded as successful termination. |

No credential IDs, raw MCP session IDs, lease tokens, client names, request
bodies or arbitrary error labels enter the snapshot. Session labels are local
sequence numbers with no authority. Every event changes fixed counters in O(1).
Reads return at most 32 session details, ordered with claim holders and
renewal timers first, then sessions with open responses or running operations,
then the most recent activity; `truncated` (also `omittedSessions`) counts the rest. Retained
observations are bounded by session admission. Recent closures keep at most 64
entries for 15 minutes, pruned on reads. Aggregate counts remain exact. Closed
observations are released when their tracked work settles.

There is no new background sampler or production histogram. Process CPU/RAM is
sampled on demand at most once per five seconds, with a timestamp and age. The
first CPU sample is unknown; subsequent percentages are elapsed CPU time as a
percentage of one logical core. The process sample is the controller alone,
not descendants, managed servers or proxies.

## Shared MCP capacity

On the integration branch, inspect `mcp.coordination` in the CLI or HTTP
reply. The field is absent when the controller has no shared budget read.
A value of `null` means the read was unavailable, for example during
maintenance or if the controller received unexpected fields or inconsistent
totals from the budget. Treat both cases as unknown. An empty legacy session list
can coexist with live operations sessions after a controller restart.

At `coordination.observedAt`, `slots` is the sum of four counts.

| Field | What occupies a place |
| --- | --- |
| `legacy` | All shared places held by `/mcp`, including initialization and unfinished work after closure. |
| `pending` | Accepted `/mcp/operations` initializations awaiting a stored session. |
| `live` | Unexpired, open MCP bindings for the current installation and policy. |
| `draining` | Operations sessions that have closed, expired or been invalidated while accepted work is still finishing. |

On `/mcp`, a client that disconnects before the controller dispatches
an admitted initialize can produce a `transport-close` entry. If the
session closes during initialization, its place stays in `legacy` until
the SDK work returns and the response finishes or closes. This can
leave a place occupied after the session disappears from the list.

Several concurrent requests on one binding occupy one place. A pending
initialization becomes live when the controller creates the row. Each
count already includes the work it represents. Do not add the older
`logicalSessions` or `drainingSessions` totals. The controller samples
those separately. Browser and CLI sessions use a different pool.

Compare `slots` with `limit` (64), and `largestOwnerSlots` with
`ownerLimit` (32). In account mode the controller counts an account across
its credentials. In open and token modes the installation shares one
allowance. The busiest owner's count is anonymous. Even below both limits,
credential limits, retained close receipts or the initialize rate can
prevent a new session. The read never rechecks revocations, deletes rows
or charges an attempt. A revoked credential can still occupy a place
until an admission checks it.

`unused` is the subset of `live` awaiting its first tool call or resource
read. Compare `oldestUnusedSeconds` (whole seconds, null when none) with
`firstUseSeconds` (120). Discovery and ping leave this deadline unchanged.
An expired row drops out of the live count even before physical cleanup.

Use the change in `attempts` between two readings to distinguish rate
refusals (`rateRefused`) from a full owner allowance (`ownerRefused`) or
pool (`globalRefused`). `admitted` counts successful initial budget checks.
The SDK, storage or delivery can still fail afterwards. Only completed
budget decisions on the two paths increment these counters. They saturate
at the largest safe integer and reset with the controller.

`limiter` reports the owner and global burst sizes and the milliseconds
needed to regain one attempt. A full owner bucket allows eight attempts
and regains one every ten seconds. The global bucket allows sixteen and
regains one every five seconds. `trackedOwners` counts retained account
buckets, including idle ones, up to `maxOwners` (256). The installation
bucket is separate. Neither the bucket count nor the number of sessions
identifies how many agents are running.

## Dashboard Sessions

On the integration branch, open **System** and find **MCP sessions**. It is
there also when no project is registered, and for an account with
`diagnostics:read`. The session list comes first and covers the legacy
endpoint alone. Expand **Shared MCP capacity** for the places on both
endpoints, with **Place breakdown** and **Decisions since controller start**
inside it. **Refresh sessions** reads everything again.

In released versions, open **Resources → Sessions** in the installation
dashboard, including when
no runtime project is registered. **Shared MCP capacity** shows how many
places both endpoints occupy, how many belong to the busiest owner and
how many operations sessions await first use. Expand **Place breakdown**
to see which sessions still occupy places. Expand **Admission decisions
and rate limit** to check why starts were refused. The session list below
these readings covers the legacy endpoint alone.

On the integration branch the view reads `POST /api/operations/diagnostics.mcp`,
which decides on `diagnostics:read` in every mode and again before it answers.
In released versions
`GET /api/mcp/diagnostics` reads the same snapshot as the local operator
CLI. In token mode it requires the current installation token. Legacy
mode accepts the dashboard pairing header. Retired owner sessions and
browser login cookies do not grant access. In account mode use the
local operator CLI. In credential-enforcing modes, callers authenticated
as agents or workers receive 403. Missing, expired, revoked or invalid
credentials receive 401. The route checks Origin, accepts only GET and
returns `Cache-Control: no-store`.

The controller checks installation access again after the asynchronous
read. If the token changed while the request was waiting, the old token
receives 401 without any snapshot. If maintenance began, the HTTP read
returns 503. A successful response with `coordination: null` still has
the other observations.

Explicit open mode retains its existing trust semantics: every caller resolves
as anonymous installation authority and bearer credentials are ignored. It does
not isolate this view from agents or other callers in that mode.

The read-only view shows session counts, qualifying idle age, transport and
renewal policy, the effective close deadline and remaining absolute lifetime.
A null activity timestamp means no qualifying activity has been observed; it
never proves an agent is dead. Local labels do not identify clients, credentials
or projects, and the snapshot has no per-session claim project, worktree or
lease expiry. The **Claims** column counts the project claims a session holds;
the line below the table says so. Recent closures show time, reason and operations at close; they
have no session labels. Omitted details remain explicit beside aggregate counts.

Controller RSS/CPU has its own scope and sample age, separate from the existing
managed-server resources. Unknown first CPU samples remain unknown. Effective
policy values are positive; zero does not disable a limit.

The dashboard's existing resource polling owner reads diagnostics approximately
every five seconds while the view with the sessions is open and the browser document is visible.
Reads do not overlap and have a ten-second timeout. Leaving the view or changing
credentials cancels the pending read. Manual refresh uses the same poll. Local
one-second display ticks advance age and remaining-time labels without extra
HTTP reads. Failed refreshes retain a visibly stale snapshot; loss of authority
clears it and pauses automatic diagnostics polling until a manual retry. No
session-close action, new collector, background sampler, history storage or
server lifecycle operation is introduced.

## Coordination transport trial

On Linux, point `node_modules/.wtc-coordination-proxy` at a local
`mcp-remote` 0.8.2 package directory with its dependencies installed.
The [trial](../scripts/coordination-proxy.mjs) checks the hashes of the
proxy entry and its bundled code, and requires MCP SDK 1.30.0. Use the
verification queue to run `node:build` followed by
`node:test:coordination-proxy` on the same clean worktree. Allow six
minutes for the run, including cleanup. The trial uses an isolated
controller and a temporary Knowledge project.

Read `test-results/coordination-proxy.json` for the HTTP attempts and
the number of threads created in each scenario. The positive control and
the write whose successful reply was discarded should each create one
thread. A write after the two-minute first-use deadline should create
none. Check for a single attempt in each case. The direct SDK client
then starts a separate session and closes it with DELETE. Check the
cleanup and secret scan results before sharing evidence. These checks
apply to the pinned proxy with `--silent` and debug logging disabled.

The D1c-3 trial starts four proxies together on one installation token.
The relays hold the first initialize from each proxy until all four have
arrived. Each proxy makes two initializations, including its connection
test. All eight should fit within one ten-second refill interval. The
ninth attempt, from a direct SDK client, should receive HTTP 503 with
a bounded `Retry-After`. The clients already connected must
still be able to list tools and make a call. After the first-use deadline,
compare an unused binding with a used one. The used client should keep
its session. Start a fresh proxy to replace the expired binding and
confirm it can call a tool without replaying the refused write.

On the expired binding, check that a cancellation notification reaches
the relay once and receives HTTP 409. Look for any subsequent attempt to
discover an OAuth server, register a client, repeat the notification or
initialize a replacement. The proxy should do none of these. An invalid
credential still receives HTTP 401.

In report version 2, compare `diagnostics.checkpoints` with the relay
observations at the same stage. Check the per-scenario `observed_match`
values as well as the final result. For memory, use the matching
`memory.checkpoints` entries. They report the controller, all proxy
processes and the test process hosting the SDK clients separately, in
KiB. RSS includes shared pages in each process. PSS apportions them
when the kernel exposes it. These samples cover the isolated trial
only. They cannot establish production peaks or a per-session memory
cost.

On 2026-12-20 the D1c-3 trial passed all nine scenarios on `a25abb91`
with MCP SDK 1.30.0 and `mcp-remote` 0.8.2. The four proxies sent eight
initializations in 241 ms. The direct SDK client's ninth attempt received
HTTP 503 with `Retry-After: 10`. Established clients could still list
tools and make calls. The five readings matched the relay observations.
At startup the controller used 206,144 KiB RSS and 152,971 KiB PSS.
The four proxies together used 482,560 KiB RSS and 271,899 KiB PSS.

The control write and the write with a lost reply each created one
thread. The expired session's write created none. Its cancellation
notification received one HTTP 409 with no further discovery or resend.
A fresh proxy could call a tool. A used session still worked on its
original handle after 129 seconds of inactivity.

Keep the current rate limits for this workload. Four simultaneous
starts on an otherwise idle installation consume the entire owner burst.
Stagger additional starts and allow two attempts per proxy. At the
current refill rate, an empty owner bucket needs 20 seconds to regain
both attempts. Other clients on either endpoint can spend them first.

On 2026-12-20 the D1c-2 trial passed on `b6376463` with Node 24.19.0, MCP SDK
1.30.0 and `mcp-remote` 0.8.2. Each of the three writes produced one HTTP
attempt. The control created one thread. When the relay discarded the
successful reply, the client reported an error and the controller still
held exactly one thread for that write. The proxy kept the same session.
After 123 seconds without first use, the server returned a JSON-RPC
refusal over HTTP 200 and created no thread. The proxy neither resent
the write nor initialized a replacement session in either failure case.
The direct SDK client opened an independent session and closed it with
DELETE. A subsequent call using that handle failed.

Record the result before running the browser suite, which clears
`test-results`. Other clients and proxy versions may retry differently.

## Reproduction

Build the source through its verification queue. On the integration branch,
use the `node:test:mcp-resources` preset for a single run. It invokes
`pnpm test:mcp-resources` with the proxy fixture under
`node_modules/.wtc-coordination-proxy`. The three-run command is
`pnpm bench:mcp-resources test-results/mcp-resources.json 3 /path/to/mcp-remote/dist/proxy.js`.
The benchmark requires an already available `mcp-remote` 0.8.2 fixture and
records the proxy entry's SHA-256. It adds no proxy to the production package.
Use worktree discovery, `list_test_presets`, `run_test` and terminal polling
for queued verification.
On the integration branch, version 3 of the report records the probes in
`probes`. After reconnecting, the client calls `get_server_capacity`.
A separate SDK client opens a session on `/mcp/operations` and calls
`project_wait` with the fixture's parent project ID and an unissued cursor.
It reuses the returned cursor in the same session for a 20-second wait.
The benchmark checks for a timeout with the same cursor and no status,
checks that the waiter and sampler have stopped, then deletes that session.
During this wait, expect one waiter and one target in `statusWaits` and
zero legacy waiter timers. The extra session counts toward
`mcp.coordination.live`. The `operations-session-deleted` observation
records how long cleanup took. Children run with a private home and
temporary directories and an explicit set of environment variables.
Version 2 used the former project target of `wait_for_status_change`.
After the original client exits and the lease expires, a new client
checks the fixture's capacity
slot for the `running` phase. Earlier measurements used compact project
status. Compare runs only when they use the same probes.
Each run uses its own isolated controller,
three small connect/DELETE cycles, owned SDK clients and the pinned
`mcp-remote` fixture. There is no production endpoint argument.
Private tokens/session IDs stay in temporary state, private IPC or child
process environments; reports contain only bounded observations.

The script creates a temporary database/state directory and tiny Git fixture,
uses ephemeral loopback ports, and owns every measured controller/client.
It captures Linux `/proc` CPU/RSS with process start identity, one-second
sampling and short three/five-second windows. Controller event-loop delay uses
a measurement-only preload with one 100 ms histogram. It launches no process
supervisor and selects no foreign processes for termination. Source hash,
platform, CPU, proxy version, snapshots and cleanup are saved to
`test-results/mcp-resources.json`. Short CPU windows are quantized by CLK_TCK;
this is not a host-capacity or saturation benchmark.

The direct client's transport is closed/reconnected with the same session,
a 20-second status wait is observed in flight, and a 30-second claim is followed
by forced loss of the owned client without DELETE. Reads after its original TTL
check continued renewal. Only that fixture session is subsequently deleted;
remaining lease availability is measured. Its server and accepted five-second
verification must survive caller loss. Proxy CPU/RSS and confirmed proxy exit
are measured separately. No result establishes orphan-process behavior in
Codex, Claude, T3 or another proxy version.

The report also compares the same controller's idle CPU/RSS with one diagnostic
read per second and microbenchmarks 10,000 observation updates plus 1,000
32-session reads/serializations. These measure marginal update/read cost;
short-window RSS differences alone are not a causal memory-leak result.

## Recorded measurements — 2026-10-05

These measurements used the legacy project wait. Its call and timer
counts differ from those of the version 3 probe described above.

The [raw resource report](measurements/mcp-diagnostics-20261005-resources.json)
and [queued verification evidence](measurements/mcp-diagnostics-20261005-verification.json)
refer to clean code/driver commit `866a049a29dfe507da054643d2946b351fe02f1d`.
All three sequential runs passed and confirmed owned controller/client exit
and temporary-state cleanup. Node v24.19.0, Linux 7.0.0-34-generic,
Intel i5-10600T (six logical CPUs), CLK_TCK 100; this describes the measurement
host, not a portable resource requirement. The pinned proxy was `mcp-remote`
0.8.2. Its entry hash and source/build/CLI/driver hashes are in the raw report.

Ranges below combine all three runs. CPU is percent of **one logical core**
in the scenario's three-second window; it excludes earlier initialization
bursts. RSS is `/proc` resident memory, in MiB (1,048,576 bytes). Client/proxy
RSS is measured separately from the controller. This was a small sequential
workload on a shared host, with no production traffic or saturation test.

| Scenario | Observation | Recovered / remaining resources and timing | Controller RSS / CPU |
| --- | --- | --- | --- |
| Baseline | Zero sessions, sockets, calls, waiters and session timers. | Controller alone; first diagnostic CPU sample is unknown. | 108.27–108.44 MiB / 0% |
| Three connect / DELETE cycles | Each connect: one logical session, one SSE, one lifetime timer; up to three sockets. | DELETE observed session/SSE/timer counts return to zero in 2.84–9.33 ms request-to-read latency; two idle keep-alive sockets can remain. This is counter recovery, not proof of GC. | First connect 123.11–123.89 MiB / 0%; after third DELETE 136.57–138.52 MiB / 0% |
| Transport interruption / same-session reconnect | Sockets and open responses 1 → 0; logical session and lifetime timer remain one. Reconnect still has one session. | Transport resources recover at the next read; no logical cleanup is expected. Reconnected SDK fixture uses POST without reopening SSE. | 137.07–139.14 MiB / 0–0.33% |
| 20-second operation | One call, waiter, waiter timer, target and shared sampler while waiting. | All five counters return to zero after 20.007–20.008 s; logical session/lifetime timer remain. | 138.36–139.64 MiB / 0–0.33% |
| Owned client disappears without DELETE | Confirmed child exit; sockets zero, but session, claim handle, renewal timer and lifetime timer remain one. After 12 s one renewal; after 35.08 s three renewals and reservation still held beyond its original 30 s TTL. | Client RSS zero; no session/renewal recovery in the observed interval. Last client request timestamp does not advance with renewal. | At 35 s: 164.73–169.50 MiB / 3.66%; renewal/work during the window is included. |
| Explicit DELETE after abandonment | Session/claim/timer counters zero; persisted lease retains its remaining TTL. | Reservation available 28.899–28.918 s after DELETE. Fixture server stays running and its accepted five-second test passes in every run. | 171.87–172.59 MiB / 0–0.33% |
| Pinned proxy connect / exit | One owned proxy process creates **two** logical sessions/SSE streams in this fixture. Its confirmed exit closes all sockets/responses. | Proxy RSS zero after exit; two sessions and two lifetime timers remain until fixture controller shutdown. The cause of the two sessions is not established here. | 171.90–172.59 MiB / 0–1.33% across connect/exit windows |

The owned SDK client consumed 103.09–106.66 MiB and 1.00–1.33% CPU in
its connected window. The separate proxy consumed 115.20–116.26 MiB and
0–0.33% CPU. These values are not part of controller RSS/CPU. Ending a logical
session is not evidence that a proxy process released its memory.

At the end of the workload, controller RSS did not return to the cold baseline.
The sequence also loaded the SDK, runtime/test workflows and retained proxy
sessions. Without a matched warmed baseline and GC/allocator analysis, the
RSS change cannot be attributed to a leak or to diagnostic storage. The report
preserves individual samples and process start identities for follow-up.

### Diagnostic overhead and verification

10,000 client-message/start/finish observation sequences took 8.67 ms wall time and 9.97 ms CPU
(about 0.87 microseconds wall time/sequence). 1,000 snapshot plus serialization
reads with 32 session details took 37.36 ms (about 37.36 microseconds/read);
the sampled response was 14,321 bytes. This response size is not a proven
worst case. Detail/history caps and the CLI's 64 KiB limit remain authoritative.
The administrative socket read has no background polling; process samples
are cached for five seconds.

One read per second in five-second windows produced controller CPU pairs
idle → polled of 0.599 → 0.798%, 0.999 → 0.599%, and 0.599 → 0.798%.
RSS stayed equal within each pair (171.90–172.59 MiB across runs).
Differences of −0.400 to +0.199 percentage points are at the short-window
CLK_TCK resolution and are not evidence of zero cost or a causal CPU saving.
The measurement-only histogram used 100 ms resolution; its roughly 100 ms
samples include that interval and must not be reported as 100 ms controller lag.

Supported queue checks on the same clean code passed: focused MCP/status tests
(23), `pnpm check` (1,006 Vitest tests plus 18 script tests), build, and the built
local administrative CLI integration (one test). The saved evidence records
run IDs, timestamps and matching enqueue/preflight/finish source observations.
A preliminary fixture setup failed before controller startup; an intermediate
SSE regression/check failed. Both were corrected; neither is passing evidence.
The final report supersedes preliminary resource reports. Dashboard code/flows
were not changed; the actual CLI and MCP transport were exercised instead.

These small measurements do not calibrate 64-session capacity, and a 20-second
wait does not validate multi-minute calls or full-body memory pressure. Expiry
races, lost-write responses, eight-hour expiry and admission were covered later
by the acceptance tests listed under the implemented session contract below.

Review follow-up corrected per-session attribution: the preserved historical
raw report's nested `targets` and `samplerTimers` mirror global counts and must
not be interpreted or summed as session-owned resources. The current read
omits those nested fields; global measurements above are unaffected. Focused
transport regressions additionally cover acquisition/explicit renewal/release
settling after session closure and rejected initialization cleanup. A claim
acquisition completing after closure does not retain its secret or start an
automatic timer; the persisted lease keeps its remaining TTL. This is cleanup
of an already closed session, not a new inactivity or admission policy.

Follow-up [queued verification evidence](measurements/mcp-diagnostics-review-20261005-verification.json)
records a clean `263bd8a` full check (1,011 Vitest and 21 script tests), build
and built CLI integration. The script regressions include actual owned-child
early exit: controller/state teardown still runs while failure is preserved;
state is retained if controller termination is unconfirmed. Historical resource
measurements above were not repeated or relabeled as this newer revision.

## Implemented session contract — 2026-10-07

Production sampling of `mcp diagnostics` every two minutes for 43 hours
(2026-10-05 11:15 to 2026-10-07 06:34 UTC, 1,301 samples) showed:

- logical sessions peaked at 208 while physical connections peaked at 21;
- 539 sessions closed, every one by the 8-hour absolute lifetime and none by
  client DELETE or transport close;
- 51 % of the sessions visible in detail never sent a request: `mcp-remote`
  opens an unused twin session per proxy process;
- one agent session held a WinPath claim for 376 minutes, with 37 automatic
  renewals after its last client request and its transport long gone;
- inter-request gaps in active sessions were p50 2.5, p95 12.6 and max
  61.9 minutes; in the claim-holding session p95 6.5 and max 10 minutes.

The defaults follow from these numbers: renewal stops 15 minutes after the last
qualifying call (above the claim-holding p95 and max), interrupted sessions
close after 15 minutes, sessions with an open stream keep 60 minutes because a
62-minute gap was observed, and never-used twins whose stream ended close after
one minute. Replaying all samples through these rules (open streams counted
exactly from the global gauge, other retained sessions extrapolated from the
visible details) gives a retained-session peak of about 20 (p95 16), below the
64-session global and 32-per-credential bounds even if every agent shares the
installation credential. The bounds were therefore kept.

Acceptance tests use owned SDK clients, an in-process loopback listener and a
manual clock (`src/server/transports/mcp/mcp-session-policy.test.ts`,
`mcp-session-lease.test.ts` and `src/server/modules/mcp-sessions`). The lease
test uses the real application service and SQLite reservations: after abrupt
loss the lease expired 40 minutes after the last call, another session was
refused until then and then acquired its own reservation, and the fake managed
server kept running. A 24-cycle connect/claim/DELETE-or-crash run returned all
session, timer, claim, operation and admission counters to zero.

A bounded check with the pinned `mcp-remote` 0.8.2 fixture against an isolated
listener confirmed the twin: two sessions, one never active. When the twin
reached its 60-minute open budget it closed as `idle-expired`; the proxy
process stayed alive and its next tool call succeeded. This was a one-off
scratch run, not a committed test or a change to `bench:mcp-resources`, and it
does not establish the behavior of other proxy versions, Codex, Claude Code or
T3 clients. The production effect of the new limits on idle gaps longer than
15 minutes with an interrupted transport is still to be measured after
deployment.
