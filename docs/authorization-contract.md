---
audience: "owner, implementers and reviewers of the authentication and authorization unification"
last_reviewed: "2026-12-28"
source_of_truth: "shared operations and authorization for the unreleased breaking auth unification, Knowledge task 040062b4"
status: "active"
---

# Authorization contract

**Unreleased breaking change.** The registry contains 151 operations.
The original four reads now run alongside [thread creation](#knowledge-thread-write-d2b-2),
26 other [Knowledge content operations](#knowledge-content-and-approvals-d3-2a),
five [attachment operations](#knowledge-attachments-d3-2c),
six [project and registration writes](#project-and-registration-writes-d3-3),
one [project wait](#waits),
four [account operations](#account-administration-d3-1a), five
[role operations](#role-administration-d3-1b), two
[agent token operations](#agent-tokens-d3-1c), two operations for
[human enrollment and recovery](#human-enrollment-and-recovery-d3-1d),
three [coordination operations](#coordination-authority-d1c-1),
[four claim and six runtime operations](#claims-and-runtime-d3-4-and-d3-5)
[19 configuration and preset operations](#configuration-and-presets-d3-6),
[14 test run and queue operations](#local-test-runs-and-the-queue-d3-7),
[12 system operations](#storage-capacity-logs-diagnostics-and-godot-web-d3-8),
six [DEV Vault operations](#dev-vault-d3-9),
seven [export schedule operations](#user-schedules-and-exports-d3-10),
ten [installation backup operations](#installation-backups-and-restore-d3-11),
eight [remote verification and worker operations](#remote-verification-and-the-worker-protocol-d3-12),
two [worker recovery operations](#worker-recovery-d3-12), which only the
offline CLI serves,
three [project transfers](#project-transfer-d3-10b), which only the unix socket
and the offline CLI serve, and
one [event stream](#event-stream-d3-8b), which only the API listener serves.
The coordination operations serve the API, the online unix socket and MCP protocol
messages. The MCP catalogue contains 137 tool descriptors for a full-authority caller.
Only `session.describe` and the two
[worker protocol operations](#remote-verification-and-the-worker-protocol-d3-12)
reach the worker listener. `session.describe`
is served through `POST /api/operations/session.describe` on the API listener,
private unix socket and configured HTTPS worker listener, through the MCP
operations namespace, and through lock-first `session describe` on the CLI. The
[project reads](#project-reads-d2a) `project.list`, `project.status` and
`project.worktrees` are served on the same surfaces except the worker listener, and
through the CLI as `projects list|status|worktrees`. The [project wait](#waits)
adds `projects wait` on the online socket. Only the exact raw operation path can succeed. Aliases entering
`/api/operations` or `/mcp/operations` through dot segments, encoded path syntax,
backslashes or duplicate slashes receive the new not-found envelope on all three
listeners through normal request dispatch, for every method. On unix and worker the fixed
cookie refusal precedes operation dispatch. Worker peer and Origin checks precede it. No listener registers CONNECT or Upgrade handlers. Node
closes every CONNECT connection without a response or dispatch, including targets
inside the namespace. Upgrade headers keep normal HTTP request dispatch.
Other routes and tools retain their existing authentication.
Provider cookies are mounted on the API listener in account mode. Unix and worker keep
the fixed `unauthenticated` / `provider_cookie_not_supported` refusal before
body reads or capacity admission. Unsupported modes keep that preflight refusal.
For supported API modes the acceptance table decides: open refuses a cookie as
`credential_in_open_mode`, token as `credential_not_accepted_here`, and account
mode accepts only a current provider session. Mixed credentials always remain
mixed, including when cookie resolution returns null.
The import guard permits only the explicit composition and transport consumers
(see [Unmounted guard](#unmounted-guard)). Current operator behaviour is in
[authentication](authentication.md).

Evidence: Knowledge task `040062b4`, discussion `8a2683b8`. The owner-accepted
target is in replies `5583b882` and `1367c632`. Proposal v0 is `efa8c8e5`, the
independent review with eleven required changes is `575a4fe8`, and contract v1
(binding) is `032aa386`. The review of the first implementation and the
parent decisions A to L are in reply `ad5ac74a`. Decisions M and N are in
`9d5ae2f7`; the second review, decisions O to V and the acceptance rule are in
`6b95f3db`; the third review and decisions W and X are in `9403b43c`; the
fourth review and decisions Y and Z are in `e33c6ace`. The contract
extensions of slice 4 (described under
[Contract extensions of slice 4](#contract-extensions-of-slice-4)) implement
the planned deltas of `29cf8fa5`, which answer review `ce8aa214` (F1, F2, F3,
F7, F8, F10). Owner decisions `42019833` (a claim is protection, not
permission) and `fb1567d5` (only a human breaks a claim, never on MCP) and
lead decision `46672ea8` apply.

Code: `src/shared/contracts/operations.ts` (browser-safe vocabulary) and
`src/server/modules/operations/` (public API in `index.ts`).

This page states what the code enforces, including the
[contract extensions of slice 4](#contract-extensions-of-slice-4). Everything else is listed under
[Obligations of later slices](#obligations-of-later-slices) and
[Not implemented](#not-implemented).

## D1a closure and release decisions

The [gate evidence](authorization-gate-evidence.md) maps every executable gate
clause to a verbatim test title, file and managed preset, and records the installed
matrix and earlier named deferrals. [Runnable requests](authentication.md#describe-authority-through-each-listener-integration-branch)
cover each mount. This evidence does not close release decisions.

What a caller without a valid credential can learn on the new namespace:

| Listener | open | token | better-auth |
| --- | --- | --- | --- |
| API bearer | Anonymous installation DTO, permissions and bounded project IDs; supplied credentials refuse | Public boundary errors and credential classification, no successful DTO | Public boundary errors and credential classification, no successful DTO |
| API cookie | `credential_in_open_mode`, no cookie DTO | `credential_not_accepted_here`, no cookie DTO | Invalid cookie: `invalid_credential`; provider ineligibility: `provider_session_unavailable`; no DTO |
| Unix | OS access supplies operator authority without a token | Same operator DTO | Same operator DTO |
| HTTPS worker | Anonymous installation DTO including bounded project IDs | Public transport/credential refusals only | Public transport/credential refusals only |
| MCP | Initialize/list/call and installation DTO including bounded project IDs | Public boundary/protocol refusals only; no successful initialize/list/call | Public boundary/protocol refusals only; no successful initialize/list/call |
| CLI socket/offline | Local operator DTO through OS ownership | Same operator DTO | Same operator DTO |

Unix still requires access to the private socket; offline requires the exclusive
lock and ordinary store admission. The retired `legacy` mode is not served. The
controller does not start over it, and offline openings require the
[explicit conversion](authentication.md#convert-a-legacy-installation-integration-branch).
Besides the browser's sign-in routes no other API path accepts a credential: `/api/auth/status` answers everybody, and an unknown path is
`not_found`, except where a fixed refusal comes first
("Retired callers" under [project reads](#project-reads-d2a)).

Recorded release blockers, with owners:

- Knowledge project ID grammar: the owner owns the recorded hand migration;
  the Knowledge create/Hub import implementation owns prevention and the agreed
  repair procedure. Release remains blocked on conforming IDs, prevention and
  that procedure, as recorded under [Not implemented](#not-implemented). The
  integration branch now has the unreleased
  [offline repair](authentication.md#repair-the-project-ids).

Deliberately unchanged limits collected for this slice:

- MCP refuses both legacy secret header names. The API bearer path and worker
  operations listener accept recognized tokens in those names; the unix listener
  refuses all credentials (`credential_on_local_listener`). Worker coverage is
  `worker %s recognized tokens in legacy header names retain bearer semantics`; see [MCP](#mounted-mcp-boundary-d1a-7b).
- The admin-socket client performs no socket ownership, permission or peer check;
  server-side 0700/0600 protection is unchanged. Client verification remains a
  separate hardening/interface decision.
- Stale-lock acquisition uses PID liveness in the caller's PID namespace. It
  does not establish cross-namespace liveness (`controller-lock.ts`).
- `held()` is an accidental-loss check with the same-UID and unobserved rewrite,
  timestamp-resolution and post-check non-goals stated in
  [Offline ownership](#offline-ownership-d1a-8a).
- A rejected MCP SDK `close()` is contained, called once and not retried;
  never-settling disposal retains capacity and drain ownership.
- There is no principal-incarnation detection for identical same-ID recreation;
  a new workflow allowing that requires durable incarnation and retained-context
  review. Credential-ID existence can be observable through lookup timing.
- The import guard cannot see passed-around require functions, worker/process
  entrypoints, vm evaluation or string-built code; its inventory is unchanged.

## Threat model

Decision O bounds what this module defends against:

- **Untrusted:** everything that arrives through a transport. That includes
  inputs, credentials, headers, idempotency keys and resource references.
- **Trusted but fallible:** code inside the process. That includes operation
  definitions, adapters (verifier, grants snapshot, resolver, idempotency
  store, admission) and effect handlers.

For trusted code, the module makes accidental corruption of authority
impossible. Decisions, relations, requirements and the exported vocabularies
are frozen and never shared between decisions. A permission set is frozen and
belongs to one admitted phase: a replay's historical decision reuses the set
of the phase that admitted it (decision Y). Resource slot names are restricted, so no reserved property name can reach a prototype.
A value that trusted code throws or returns malformed never escapes
unsanitized. The runner always calls the release of a lease it owns, gives
back the reservation of an attempt that never crossed its commit point, and
disposes a stream source it opened. Two cases can still leave something held,
and both are reported rather than hidden:

- A lease or stream source whose release or disposal fails may stay held. A
  failure means it throws, rejects, times out, or returns a promise where a
  synchronous answer is required. The runner calls it once and does not
  retry. After an effect that began, the caller gets `cleanup_unconfirmed`. A
  failed disposal goes to the disposal observer. A failed lease release before
  any effect began is not reported.
- A reservation whose own removal fails stays `reserved`. A record whose
  final write and its repair both fail stays `started`, and later requests
  see `request_in_progress` until the store adapter clears it. When the
  storage was unusable at that moment, the runner settles the record itself at
  the next use of the key (see [Idempotency](#idempotency)). If a
  `completed` write landed before the store reported its failure, the record
  stays `completed` (see [Idempotency](#idempotency) and
  [Obligations of later slices](#obligations-of-later-slices)).

The module does not try to resist deliberately hostile in-process code beyond
that.

### Synchronous callbacks

Decision W. A callback whose contract is synchronous is checked at run time,
because an `async` function satisfies a `void` return type. If it returns a
promise or another thenable, whether that would reject or fulfil, the runner
marks its rejection as handled and treats the call as failed. It never counts
such a step as done. Asynchronous work belongs in the effect, not in these
callbacks. The checked call sites and their answers:

| Call | A thenable means |
| --- | --- |
| `finalize`, `Lease.release` | a failed step: the record is `unknown`, the caller gets `cleanup_unconfirmed`, a retry gets `outcome_unknown` |
| `IdempotencyStore` `get`, `put`, `release` | a failed store call, handled as if it had thrown (see [Idempotency](#idempotency)) |
| `parse`, `resources`, `project`, `projectEvent` | `internal` with reason `parse_not_synchronous`, `resources_not_synchronous` or `projection_not_synchronous` |
| an `admitted` effect, `read` | as described under [Operations and the runner](#operations-and-the-runner) |
| `open` of a stream, or an iterator that is itself a thenable | `internal`/`invalid_stream` |
| `OperationRuntime.now`, `OperationRuntime.grants`, `GrantsSnapshot` methods | `internal` with reason `runtime_not_synchronous` or `grants_not_synchronous` |
| `ResourceResolver.resolve` | a failed lookup (see [Requirements and decisions](#requirements-and-decisions)) |
| `ResourceResolver.listProjects` in `session.describe` and for `any_project` | `internal`/`resolver_not_synchronous` |
| `plan` of a query, `timeoutMs` of a wait, `receipt` of a secret-bearing operation | `internal` with reason `plan_not_synchronous` or `wait_not_synchronous`; a receipt is a failed completion step (`cleanup_unconfirmed`) |
| `CredentialVerifier` `verify`, `current` | no credential: `unauthenticated` |
| a listener's `open()`, the offline `lockHeld()` | closed: only a synchronous `true` keeps a listener open or the lock held |
| `OperationObserver.streamDisposalFailed` | ignored, as any observer result |

The iterator methods `next()` and `return()` are asynchronous by contract and
are handled under [Streams](#streams).

## Actors and authentication

There are four actor kinds: `installation`, `operator`, `human` and `agent`.
`installation` and `operator` hold full authority. A remote worker is the
installation in open and token mode, or an agent holding `executor` in
better-auth mode.

Only a listener boundary (`createListenerBoundary`) or an offline invocation
holding the exclusive lock (`mintOfflineContext`) can mint an
`AuthenticationContext`. Each minted context is registered in a registry
private to the module. The runner obtains authority only through that
registry. It never calls the `revalidate` method of the object it was given.
An object of the same shape, a copy, an object inheriting from a minted context
or a proxy of one is `unauthenticated` with reason `unrecognized_context`.
Test fixtures mint through the same boundaries. The context is frozen and its
`toJSON` throws, so the strict release serializer rejects it.

### Offline ownership (D1a-8a)

`buildOfflineOperationsRuntime` binds the real
`ControllerLock.held()` to offline mint and retained-context revalidation.
It checks before mint admission, inside mint, and inside execution and final
read-release admission. Loss refuses `unauthenticated` / `offline_lock_not_held`
without returning a DTO. D1a-8b mounts `session describe` through this boundary.

The record identity is its PID and random token plus filesystem device/inode.
`held()` synchronously refuses missing, malformed, foreign-owned, aliased,
non-regular, permission-changed (not exactly 0600, including special bits),
replaced or released records. Before one read of at most 512 bytes, it checks
the opened descriptor's type, identity, ownership, mode, link count and size;
afterward it re-verifies the descriptor and path, including size, mtime and
ctime against the pre-read descriptor. UID comparison is skipped when
`process.getuid` is unavailable, as in the existing private-storage checks.
It never throws, repairs, writes or releases; observed loss stays false for the
lock object's lifetime, even if the original bytes or inode return. Any error,
including transient open/read errors or a failed close, fails closed and is
sticky. Changes after the final check, unobserved byte-identical rewrites on
the same inode, a same-size rewrite during the check that the filesystem's
timestamp granularity or the millisecond comparison cannot tell apart, and a
hostile same-UID process remain outside this accidental-loss check.

Offline callers dispose producers, then drain and close their store before
releasing the controller lock. `closeOfflineStore` extracts the existing auth
CLI sequence; its callers retain ownership if cleanup is unconfirmed. The offline
composition has exactly one approved production importer: `src/cli/session-describe.ts`.

### Mounted CLI boundary (D1a-8b)

`worktree-control session describe [--data-dir PATH] [--state-dir PATH]`
returns the released DTO as two-space JSON and one trailing newline on stdout.
Exit status is 0 on success and 1 on refusal. The command accepts no credential,
`--offline` or `--socket` selection. It calls `acquireControllerLock` first;
only `ControllerAlreadyRunningError` selects the private unix socket. A taken
lock may belong to a controller or another offline command. In either case
there is exactly one socket attempt and no fallback or later lock retry.

With the lock acquired, `assertBackupHandoffCompleted` runs before constructing
one ordinary `SqliteStateStore`. This preserves ordinary fence and upgrade
admission; there is no additional pre-open database check. The mode is read
admitted from this store. `mintOffline` binds the real `held()` and
`readRelease` commits the JSON write in its final admitted phase. A read has
no earlier buffered response. Cleanup drains and closes that store through
`closeOfflineStore` before releasing the lock. Unconfirmed disposal retains
the store, lock and a referenced owner timer and reports the existing
`disposal_unconfirmed` failure. A successful DTO may already have been written
when cleanup fails; exit status still reports failure, with no second DTO.

With the lock taken, the existing `requestAdminSocket` client sends `{}` to
`POST /api/operations/session.describe`. Its optional route/decoder parameter
preserves all existing `/auth` callers. This invocation uses the existing
15-second inactivity and total deadlines and a 262144-byte response ceiling.
Strict UTF-8 and duplicate-key JSON parsing plus operator/unix DTO validation rejects additional fields without echoing
them. The unix listener still owns authentication, admission and release.
The client does not use a legacy authenticator or update credential usage.

This command installs stdout/stderr error listeners before writing and keeps
them until process termination. Offline output is committed to the process's
stdout stream inside the admitted phase, then drains asynchronously; socket
output is committed after reply validation. Failed synchronous writes fail the
admitted commit; late stream errors set exit status 1 without interrupting store
drain, close or lock release. See the output error mapping below for delivery
failures and slow-reader behaviour.

Observed source distinction: the existing client has no socket-path ownership,
permission or peer verification. The server publishes a 0600 socket in a 0700
directory. This step reuses that implementation without claiming a new peer
check. Adding client-side checks is a separate hardening/interface decision.

The schema-entry guard classifies this one `SqliteStateStore(paths.databasePath)`
opening as ordinary, retaining its single-argument/default-admission checks and
negative controls. The focused `test:session-describe` preset includes that
inventory as well as the operations importer guard.

The mode matrix follows the shared acceptance table, without CLI mode branches:

| Path | open | token | better-auth |
| --- | --- | --- | --- |
| Lock acquired | operator, offline | operator, offline | operator, offline |
| Lock taken, controller available | operator, unix | operator, unix | operator, unix |

A database stored in the retired `legacy` mode reaches neither path. It needs
the [explicit conversion](authentication.md#convert-a-legacy-installation-integration-branch).

Operator descriptions are full authority with freshLogin `exempt` and null
accountId. API installation descriptions agree except for actor and listener;
API account descriptions also reflect the caller's grants and freshness.
No session row ID, credential ID, secret or diagnostic record is projected.

All operations errors print the closed `{error:{category,status,reason,retry,effect}}`
envelope on stderr, with machine fields untranslated, like existing JSON CLI
families. Local connection failures below use category `unavailable`, status
503, retry `none`, effect null. There is no automatic retry in this command.

| Source | Public reason or existing diagnostic | Exit |
| --- | --- | --- |
| Missing socket, ENOENT | admin_socket_missing | 1 |
| Stale socket or refused connect, ECONNREFUSED | admin_socket_refused | 1 |
| Reset, denied access, other socket I/O | admin_socket_failed | 1 |
| Inactivity or total deadline | admin_timeout | 1 |
| Response above ceiling | admin_response_limit | 1 |
| Invalid JSON/UTF-8, wrong shape/status, extra fields | admin_invalid_response | 1 |
| Valid operations error, including maintenance/release refusal | Exact public category, reason and retry retained | 1 |
| No space for the lock or the database, and no controller to ask | database_unavailable, with retry `retry` | 1 |
| Other acquisition refusal | offline_lock_unavailable | 1 |
| Stdout unavailable before commit, or stream error during asynchronous drain | output_unavailable; silent if stderr is also closed | 1 |
| Unexpected offline initialization/read failure | offline_unavailable; details suppressed | 1 |
| Pending restore handoff | Existing `Start the controller to complete restore authentication recovery before offline administration.` | 1 |
| Unreadable/malformed restore handoff | restore_handoff_unreadable; record contents suppressed | 1 |
| Ordinary upgrade refusal | Existing upgrade JSON body | 1 |
| Ordinary fence refusal | Existing security-fence diagnostic | 1 |
| Ownership lost | unauthenticated / offline_lock_not_held / reauthenticate | 1 |
| Unconfirmed cleanup | Existing provider disposal_unconfirmed body, cleanupConfirmed false | 1, owner retained |
| Unsupported args | Usage text | 1 |

The CLI commits bytes to Node's stdout stream, not delivery to the reader: a
successful write return followed by an asynchronous error is a committed release
with failed delivery, reported as `output_unavailable` on usable stderr and exit 1,
possibly with truncated stdout. Slow or late readers have no stdout drain deadline
and receive complete JSON with exit 0. Pending writes keep the process alive;
handlers set `process.exitCode` and never call `process.exit()` (see
[Node process I/O](https://nodejs.org/download/release/v24.19.0/docs/api/process.html#a-note-on-process-io)
and [graceful exit](https://nodejs.org/download/release/v24.19.0/docs/api/process.html#processexitcode)).
Offline cleanup drains and closes the store, then releases the lock in `finally`,
without waiting for stdout. A destroyed, ended or non-writable stdout, or a thrown
write, fails the admitted commit. Stderr uses one small synchronous descriptor
write without retries; if stderr is also unavailable, failure exits 1 silently.

The unreadable-handoff wrapper deliberately differs from neighbours that may
print a raw parser error: preserving its refusal and pre-open position while
suppressing file contents takes precedence over verbatim unsafe diagnostics.

#### CLI neighbour checklist

Paths below are relative to the repository; line references identify the
neighbour implementation. Assertions are in `src/cli/session-describe.test.ts`
unless a different file is named. Every row has executable evidence or an
explicit deferral; these are source references, not claims of completed runs.

| Neighbour check / rule | Preservation / difference | Named assertion or deferral |
| --- | --- | --- |
| `src/cli/auth-management.ts:43` parse before ownership | Only `describe`, no path selector | rejects path-selection switches before ownership |
| `projects wait` online operator | Parse before ownership. Release an acquired lock immediately. A live controller gets one request with a 35 s socket deadline. | `src/cli/project-wait.test.ts` covers the offline refusal, lock release, saved session and both reply shapes. |
| `src/cli/index.ts:172` handoff before ordinary opening | Check after lock, before constructor | pending/unreadable restore handoff stops before store construction |
| `src/cli/auth-management.ts:47` atomic acquire, typed live-owner refusal | Same primitive, no socket probe | lock taken: missing/stale/reset/timeout fails exactly; another offline owner |
| `src/cli/auth-management.ts:65` ordinary store fence/upgrade admission | Same constructor, one store | ordinary store opening keeps its fence refusal; `upgrade-required offline command preserves the diagnostic, never enables writes, and releases both locks` (D1a-10-upgrade-CLI closed) |
| `src/cli/auth-management.ts:59` JSON style / output | Same two-space JSON plus newline; commit to the process stream inside admission, then asynchronous drain; slow readers receive complete output; scoped late-error handling | destroyed stdout is a failed admitted commit; session describe output suite; package-rbac.mjs closedSessionOutput on both paths |
| `src/cli/auth-management.ts:74` producer disposal then store close/release | No provider producer; closeOfflineStore unchanged | offline writes then closes before release; offline-ownership.test.ts: drains real accepted work |
| `src/cli/auth-management.ts:75` retain on close failure | Same retain helper and disposal error | close failure retains owner and reports disposal_unconfirmed |
| `src/cli/auth-management.ts:98` opening failure releases lock | finally calls closeOfflineStore(null, lock) | pending/unreadable restore handoff stops before construction |
| `src/cli/auth-management.ts:80` bounded provider stdin before lock | Not applicable: command has no stdin payload | rejects path-selection switches before ownership |
| `src/cli/auth-management.ts:110` provider disposal | Not applicable: no provider constructed offline | no legacy authenticator assertions; runtime provider null |
| `src/server/admin-socket.ts:147` shared client | Optional exact route/decoder; existing callers unchanged | unix modes equals offline/API; existing admin-socket.test.ts |
| `src/server/admin-socket.ts:154` fixed POST JSON and length | Empty JSON object, no cookies/bearers | unix modes through real listenAdminSocket |
| `src/server/admin-socket.ts:159` response/connection errors | Sanitized deterministic codes; no fallback | lock taken: reset/missing/stale fails exactly |
| `src/server/admin-socket.ts:162` bounded response | 256 KiB ceiling, same accumulator | lock taken: oversize fails exactly |
| `src/server/admin-socket.ts:171` parse and HTTP envelope | Strict UTF-8 and operator DTO; public error status checked | lock taken: garbage/extra-field/maintenance/release_not_eligible fails exactly |
| `src/server/admin-socket.ts:183` timeout and request destruction | Same total/inactivity timeout, timer cleared on close | lock taken: timeout fails exactly (explicit 30s test timeout) |
| `src/server/admin-socket.ts:29` server OS boundary | Existing 0700 directory/0600 socket; no client peer check exists | existing admin-socket.test.ts; deferral: new client peer verification |
| `src/server/admin-socket.ts:40` 32 accepted-work slots, synchronous stop/drain | Existing unix handler owns these; no new listener | http-boundary-conformance.test.ts unix capacity/shutdown assertions |
| `src/cli/index.ts` failure exit | Operations JSON or existing typed refusal, exit 1 | installed operationSocket unavailable-socket probe |
| `src/server/modules/operations/runner.ts:635` admitted release | Direct write in readRelease commit | offline writes released DTO admitted; replaced real record before-release |
| `src/server/controller-lock.ts:74` held revalidation | Real lock at mint and read release | replaced real record before-mint/after-mint/before-release |

Negative controls assert both the exact forbidden observation and the exact
assertion failure: unexpected store opens (expected 0, observed 1) after a
socket refusal or omitted handoff check; unadmitted stdout (expected true,
observed false); released-before-close (expected held true, observed false).
The previous offline ownership suite also exercises a lost final lock guard
and actual drain before close. Installed scripts exercise both paths in all
three supported modes; the RBAC script hides/restores the controller's synthetic
socket to prove an installed failure without touching host state.

### Coordination authority (D1c-1)

The [admission and delivery map](auth-phase-p-sessions-plan.md#d1c-1-admission-and-delivery-map)
applies to three mutations. The [D1c-2 transport rules](auth-phase-p-sessions-plan.md#d1c-2-wire-and-admission-decisions)
define the HTTP headers, browser and CLI lifecycle and MCP protocol mapping.
Each operation takes exactly `{}`. The listener
authenticates the request as usual. A session presentation is additional
evidence. The request cannot name an owner in its payload. The worker and
offline listeners are excluded. CLI coordination uses the running controller's
private unix socket, including when a lock-held offline command would otherwise
be available.

A `CoordinationSessionRef` contains an ID, a session generation and a binding.
The session generation starts at one and stays fixed for that identity.
Zero is invalid for a session generation. Both credential and policy
generations can start at zero. Renewal changes a deadline. Each new session
has its own random version-4 UUID in lowercase. The public timestamps
`expiresAt` and `closedAt` are UTC instants in `YYYY-MM-DDTHH:mm:ss.sssZ`
format.

- A credential binding contains the accepted path, credential ID and
  credential generation. The original actor must still match. Anonymous
  access uses the anonymous installation verifier.
- A local operator binding contains the checkpoint installation ID, actor
  `operator`, `via: unix`, active mode and policy generation. Each admission
  requires a live unix boundary. The operator's credential stays null.

At every presentation the listener must also match the issuing listener.
The checks cover the stored actor, installation, active mode, policy
generation, expiry and secret verifier. An invalid presentation fails the
request even when the operation accepts a caller without a session.
The session carries no grants. Claim holders, run origins, worker assignments
and ownership projections compare the complete reference. Worker assignments
also require the recorded account. Original-intent lookup still needs the
original credential.

Only the initial execution of `coordination.open` can attempt to deliver
`{sessionId, secret, expiresAt}`. A failed or partial write consumes that
attempt. A completed keyed replay supplies only `{sessionId}`. The key stays in
the ordinary principal namespace. The fingerprint also covers the verified
actor, original binding, issuing listener, installation, active mode and
policy generation. A different binding using the same key in that namespace
gets an idempotency conflict. A caller that lost the first answer
can open an independent session with a new key. The first session expires
under its own deadlines and keeps any ownership it already acquired.

`coordination.renew` requires a live session and returns
`{sessionId, expiresAt}`. Retrying later can extend the deadline again.
Neither `coordination.renew` nor discovery counts as qualifying activity.
An explicit `claim.renew` request is application use of the bound session
on API, unix and MCP. It extends only the named claim. It does not keep
the automatic renewal window open for the session's claims. The MCP
scheduler calls the runner directly and records no session activity.
`coordination.close` returns `{sessionId, closedAt}` and can authenticate the
original presentation during the bounded retention of its close receipt.
Only that operation can use the receipt, and it can only return the original
terminal result. Fresh authorization and the delivery policy apply again
after any staging, even for a repeat close. A concurrent revocation can
prevent delivery after the close has committed.

After checking the live listener and current authority, the controller
deletes the exact matching row if it has observed the session or its close
receipt at or past its deadline. This cleanup can accompany a refusal.
For example, a renewal refused before its commit point reports
`effect: not_started` even when cleanup removed the expired session.
Once the deletion commits, moving the clock back cannot revive that row.
If cleanup fails, the request still fails. A failed final confirmation
withholds the result with `coordination_release_unconfirmed`.

### Credential revalidation

At mint, the boundary copies and deep-freezes the credential identity, actor,
provider evidence and any session reference returned by the
`CredentialVerifier`. The production verifiers return a null reference.
With a separate coordination presentation, the boundary rejects a verifier
answer that already contains a session. It reads the stored binding and
verifies the presentation against the authenticated actor. It rechecks the
live policy and session at every phase. For credential-backed requests the
boundary also copies the verifier's current answer and compares it with the
mint baseline. A successful revalidation returns a new, deeply frozen
`CurrentAuthority`. Mutating a returned authority, or the
objects a verifier returned or keeps, cannot change the baseline. Revalidation
fails with `unauthenticated` when the listener has closed, the credential is
revoked or rotated, the actor differs or the coordination session changed. It
never falls back to another credential and never substitutes another actor.

A verifier that throws gives no answer. That covers a throw from `verify` or
`current` and a throw from a getter on the object they return. The boundary
handles it exactly as a `null` answer: `unauthenticated` with reason
`invalid_credential` at mint and `credential_no_longer_valid` at revalidation.
The thrown value is not attached to the error and is not passed on.

`acceptanceTable` lists every accepted mode × listener × credential
combination. `resolveAcceptance` rejects everything else:

| Mode | `api` | `mcp` | `worker` | `unix` | `offline` |
| --- | --- | --- | --- | --- | --- |
| `open` | no credential → installation | no credential → installation | no credential → installation | no credential → operator | lock held → operator |
| `token` | installation token | installation token | installation token | no credential → operator | lock held → operator |
| `better-auth` | provider session → human; agent token → agent | agent token | agent token | no credential → operator | lock held → operator |

These are always rejected: mixed credentials, legacy owner and worker tokens,
legacy pairing secrets, an installation token in better-auth mode, any
credential in open mode, any credential on `unix` or `offline`, and browser
headers on `unix`. The former `legacy` mode is not a contract mode. Pre-login,
MFA ceremonies, public status and static assets are not operations and are
never registered, so they produce no actor. Nothing in this slice routes them.

Classification by wire format selects a verifier, never authority.
`classifyBearer` recognises the full `wsi_` installation-token and `wts_`
machine-token formats; everything else is unrecognised. The abstract
`legacy_owner_token` and `legacy_worker_token` classes remain in the acceptance
matrix and its tests, but are unreachable from the wire. Owner and worker
tokens have the `wts_` format and reach the agent verifier. In account mode
(`better-auth`) their committed kinds fail verification, so they answer
`unauthenticated` / `invalid_credential`. There is no fallback or promotion
from a token's format to an actor.

`InstallationVerifier` implements the installation-token and anonymous paths.
`AgentTokenVerifier` implements the agent-token path. Both read synchronous
ports on the store owner's admitted connection and open no connection.
`CompositeCredentialVerifier` dispatches each accepted path to its configured
verifier, including the existing provider-session verifier, without fallback.
Installation and agent paths are mounted on API and worker; unix uses operator authority.
They write no usage time or other state, including `last_used_at`. The
[D3-1 decision](auth-phase-p-delivery-plan.md#d3-1-addendum-on-credential-usage)
keeps that rule for credential rechecks and replay. A stale or absent usage
timestamp cannot establish that a credential is unused.

The agent verifier compares SHA-256 of the entire presented token with the
stored verifier hash in constant time, using an equal-length dummy for a
missing or malformed hash. It does this before copying and validating the
remaining row facts. Credential-ID existence may still be observable through
lookup timing; the verifier does not defend against that. Only an active `agent_token` credential belonging to an active
`agent` principal can authorize. A revoked credential, a revocation timestamp
or an expiry at or before the verifier's clock refuses.

The agent identity is the credential ID and a versioned 48-bit fingerprint.
Its ordered field list is credential `id`, `principal_id`, `kind`,
`verifier_hash`, `status`, `expires_at`, `created_at`, `revoked_at`, then
principal `id`, `kind`, `status`. Its encoding is UTF-8 `JSON.stringify` of an
array starting with `"wtc-agent-token-credential-v1"` and followed by those
fields in order, preserving nulls and adding no whitespace. SHA-256 of that
encoding supplies the first six bytes, interpreted as an unsigned big-endian
integer. Usage time, label and token prefix are excluded.

The installation identity is the token ID, or the fixed
`anonymous-installation` ID, and a fingerprint with the same encoding and
48-bit digest rule. The verifier requires the listener's active mode at
construction, the same mode passed to `createListenerBoundary`. Only active
`token` mode accepts the installation token; only active `open` mode accepts
anonymous requests without a secret. Active `better-auth` mode accepts neither
path. The stored mode is the next-start selection, validated as part of the
policy's shape but ignored for eligibility and identity until restart.
Selecting a mode preserves the authentication generation and existing contexts.
The token fingerprint's ordered array is
`["wtc-installation-credential-v2", active_mode, authentication_generation, token.id, token.prefix, token.verifier_hash, token.created_at]`.
For the anonymous path it is only
`["wtc-installation-credential-v2", active_mode, authentication_generation]`.
Token facts and the authentication generation are re-read on every `verify`
and `current`. Token rotation or removal, a changed creation time or a same-ID
verifier-hash replacement ends token contexts immediately. An authentication
generation change ends both token and anonymous contexts. `current` returns
the recomputed identity; the boundary compares it with the mint baseline and
refuses a change.

Disabling a credential or principal invalidates its context while disabled.
Re-enabling with every fingerprinted fact unchanged may validate that same
request-scoped context again. There is no principal-incarnation detection:
same-ID deletion and recreation with the same facts is not detected. D1a
adds neither principal recreation nor
credential-ID reuse. A durable incarnation must exist before supporting
same-ID principal recreation, and retained contexts need a separate review.

### Provider sessions

`ProviderSessionVerifier`
(`src/server/modules/operations/adapters/provider-session-verifier.ts`) is the
existing `CredentialVerifier` for the `provider_session` path. It answers
`null` for every other path. `CompositeCredentialVerifier` can dispatch that
path to it alongside the installation and agent verifiers. Bootstrap constructs it when a provider is present. The operations cookie
transport is mounted on the API listener for `session.describe`. It reads committed authority and writes no usage
state.

**Handoff.** The provider verifies its cookie asynchronously and outside this
module, so `verify` cannot do that itself (decision W). A transport passes the
`VerifiedProviderSession` that the provider resolved to `stage`. `stage`
copies the session ID, subject, creation time and claimed method, and returns
a random 256-bit handle. The transport presents that handle as the provider
session secret. `verify` accepts a handle once, and only before `stagedTtlMs`
has passed. A cookie, a session ID or any other string is not a handle and
verifies nothing. The registry holds at most `stagedCapacity` handles. When it
is full, `stage` refuses a new handle; it never evicts an unexpired one. Both
limits are required options with no default.

The adapter does not and cannot establish that the provider resolved the
session it is given for this request. `stage` checks only the claim's shape
and provider ID, and `verify` checks the claim against committed state. It is the
caller's obligation that only the provider's own resolution result for the
current request reaches `stage`.

**Eligibility.** A required option `eligible: () => boolean` has no default;
the constructor rejects options without it. `stage`, `verify` and `current`
call it on every invocation, and continue only when it returns the literal
`true`. A throw, a thenable (whose rejection is absorbed) and any other value,
a truthy one included, refuse: `stage` and `current` answer `null`, and
`verify` consumes the handle and answers `null`. The answer is never cached
or latched. When the check answers `true` again, `current` answers from
committed state as before. A context minted before the withdrawal then
revalidates again, as long as its session still authorizes with the same
generation. This matches the runtime's own check, which is also a predicate
evaluated at one point in time. A handle consumed while the provider was not
eligible stays consumed.

**Committed state only.** The staged claim never authorizes anything. `verify`
and `current` read the session again through an injected
`ProviderSessionReader`. Its `currentSession(providerId, sessionId)` has the
shape of the provider storage method of the same name. The adapter opens no
connection and imports no SQLite code. It decides through
`evaluateSessionAuthority`, the provider's single rule, at the adapter's own
clock. Of the runtime's checks before it issues a provider actor and when it
revalidates one (`isCurrentProviderSession`), the adapter makes these:

- the provider is eligible, through the injected check above;
- the session is read for the adapter's own provider ID;
- the principal kind is `human`;
- the principal ID is present and the mapping's link time is canonical;
- the evidence belongs to this session and subject, and its authentication
  time parses;
- the subject, principal and its kind, the mapping's link time, the session's
  creation time and every evidence field are unchanged since the credential
  was verified. The adapter compares them through the generation, described
  below.

`verify` also refuses when the staged subject, creation time or method
disagrees with committed state, as the runtime's own resolution does.

The adapter also refuses a session ID longer than 512 characters before any
read. Actor issue and `isCurrentProviderSession` have no such limit. The
adapter is stricter here.

One runtime check differs. The runtime refuses an actor once the session
expiry it captured at issue has passed. The adapter keeps no expiry. It reads
the native expiry again on every call, and the expiry from when the context
was minted is not retained. A refresh inside the immutable original deadline
therefore keeps an already minted context valid. A refresh extends neither
login freshness, which comes only from the evidence's authentication time,
nor the original deadline.

**Answer.** A valid session yields:

- the actor `{ kind: "human", accountId }` of the committed human principal.
  A former owner must first pass through the explicit schema 57 conversion.
  The continuity record alone grants no access;
- `ProviderEvidence.authenticatedAt`, which is `Date.parse` of the committed
  evidence's `authenticatedAt` and nothing else. A refresh or a session
  exchange does not change it. For `password_totp` it is the time of the
  password stage, so a TOTP code entered late can already be stale;
- `coordinationSession: null`.

The identity is `{ path: "provider_session", credentialId: <session ID>,
generation }`. The generation is the first 48 bits of a SHA-256 over every
committed fact the session's authority depends on: the provider, session,
subject, principal and its kind, the mapping's link time, the session's
creation time, every evidence field, the account generation and policy
revision, and the current factor binding. A refresh changes none of these.

`current(identity)` reads the identity's session again. It answers only when
that session still authorizes and its generation is unchanged. Otherwise it
answers `null`. That covers a session that was removed, expired or relinked,
one past its original deadline, and one whose account generation, policy
revision, factor binding or account consistency changed. The boundary then
fails with `unauthenticated`/`credential_no_longer_valid` at admission, before
an effect or at release. A change that the provider rule does not see, such
as a relinked mapping, still changes the generation. That is a defence only:
the SQLite queries insert a subject mapping once and only revoke it, and a
partial unique index allows one active mapping per principal, so no workflow
relinks a mapping today. A new login is another session and so another
credential: it never upgrades a context minted earlier.

**Failures.** `verify` and `current` never throw. An eligibility check or a
reader that throws or returns a promise, a malformed state, a malformed claim
and a clock that is not a finite number all answer `null`. A thrown value is
not passed on.

The contract's fresh-login rule is unchanged. It runs on the runner's clock;
the provider rule runs on the adapter's clock. With one shared clock that
never moves backwards, or with identical timestamps, the provider rule already
refuses evidence from the future, so the caller gets `unauthenticated` rather
than `login_stale`. The adapter and the runner read the clock separately, so
their two reads can straddle a backward step. The provider rule can then
accept evidence that the fresh-login rule, at a time before the
authentication, refuses as from the future, and the caller gets
`login_stale`. Both outcomes refuse.

The gate tests in `provider-session-verifier.test.ts` cover all three login
methods, refresh, inheritance on password change, re-login, the 600000 ms
boundary, every change above and the eligibility check. They mint through `createListenerBoundary`
(`better-auth`, `api`) and run through the runner. Sessions and evidence come
from the real `AccountProtection` and `SessionIssuance`. The fixture writes
the rows below them by hand: an in-memory double of the SQLite row adapter,
native users, sessions, TOTP secrets, passkey rows, challenges, refresh,
revocation and the changes listed above.

### Mounted API cookie boundary

The raw operations parser claims the namespace before browser dispatch. The API adapter then checks the operation and POST method,
controller eligibility, and the browser's shared canonical Host, singleton
headers, Fetch Metadata and cookie-size checks. It parses managed cookies with
the same alias and duplicate checks and requires the canonical Origin. It
rebuilds provider headers through the browser's allowlist using the socket peer,
forwarding only the session cookie. Forwarding and internal-IP headers, bearer
secrets, unrelated cookies and ceremony cookies do not reach the provider.

It acquires one initiating slot from administration's aggregate 16-slot budget
before reading the body or starting provider work. Twelve slots are available
to initiating requests; browser completions retain four. Before body reads it
also checks the composition's current provider eligibility, as the browser checks
its pinned-configuration guard. Busy remains contention; an evaluated refusal
is passed to mint with the raw credentials so the acceptance table keeps its
mode-specific or mixed-credential answer. If mint returns `invalid_credential`
or succeeds after that pre-body refusal, the adapter answers retryable
`unavailable` / `provider_session_unavailable`: it resolved no session and cannot
judge the cookie. Without a configured public origin, the server accepts no
sessions at all; that branch retains its acceptance refusals, including
`unauthenticated` / `invalid_credential` in account mode. Saturation answers
`busy` / `listener_capacity` with `Retry-After: 1`. Operations also retain the
API's 32-request owner. It checks JSON content type, reads at most 65536 bytes,
and parses strict JSON with depth 8 and 128 fields. The body must be an object;
`session.describe` itself rejects unknown actor or session fields. This read's
body limit deliberately differs from the browser password and Knowledge limits.

The adapter calls `resolveSession` outside admission with the request abort
signal, then passes the resolved session and the original raw presented
credentials to `mint`. Stage, verification and mint share one admitted phase.
`runner.readRelease` performs the fresh admitted read and Node write. It checks
current authority, grants, directory, clock, deadline, connection and controller
eligibility. If the provider becomes ineligible between mint and the final read,
revalidation keeps its existing `unauthenticated` / `credential_no_longer_valid`
refusal. No successful DTO or usage timestamp is written outside that phase.

All refusals use the operations five-field error envelope. Browser authority
failures map to `invalid_request` / `invalid_authority` (400); origin and fetch
failures to `forbidden` / `origin_forbidden` (403). Cookie syntax and singleton
failures use `invalid_request` (400), body excess `payload_too_large` (413).
A cookie examined and refused by an eligible provider or verifier (unknown,
expired, revoked, signed out or a disabled account) is `unauthenticated` /
`invalid_credential`. An ineligible provider at mint (not loaded, failed to load,
changed pinned configuration or disposed) is retryable `unavailable` /
`provider_session_unavailable` (503, `Retry-After: 1`). This also applies when
resolution returns null after eligibility is lost in flight. Controller
maintenance and stopping retain their earlier refusal. A mixed request is
`unauthenticated` / `mixed_credentials`.
Contention remains `busy` / `admission_refused`; cancellation remains
`unavailable` / `request_cancelled`, both retryable. Stopping during an unfinished
body read also returns retryable `unavailable` / `request_cancelled` (503,
`Retry-After: 1`); examined input refusals keep their reasons. A session resolution
that the provider itself rejects (a failed plugin, an unavailable or disposed
provider) is retryable `unavailable` / `provider_session_unavailable`, never
`internal`. Storage faults retain `unavailable` / `database_unavailable`. They are not retryable
when only a recovery or a repair of the installation ends them, or when the reported fault carries
evidence that the write committed or that its outcome is uncertain. The bootstrap mappings for
account provider calls, session resolution and coordination activity keep such a fault over a
coincident cancellation. This claim does not cover transport deadlines. Authentication
`completion_unconfirmed` (503) sends no `Retry-After`. The rule does not classify every failed
write, raw library I/O errors or independent transport cancellations and timeouts. A transient fault
with a proved rollback, and a later request refused by a latched fence before any work, keep their
retry. A deadline refusal before dispatch stays retryable. So do an admission refusal from contention
or from cancellation before admission, and a stopped body read. A closed or poisoned store offers no
retry. Idempotency key checks and replay
are unchanged. The default ten-second deadline
aborts provider resolution and admission and answers retryable
`unavailable` / `request_timed_out` when that timer causes a caught refusal.
A runner clock deadline refusal is `release_timed_out`.

The slot receives `responseFinished` on finish or close, including a response
already closed before acquisition, and exactly one `settle` joining all started
provider settlement. Cancellation never stands in for real settlement. Listener
close fences and aborts synchronously, then drains accepted work. Administration
stops the shared budget before listener drain and disposes the provider before
SQLite and its owner lock can be released. Provider readiness is checked on each
request; no boundary rebuild is needed after a late successful provider load.
Pinned configuration changes, disposal, maintenance and stopping refuse.

The shared listener conformance suite is
`src/server/modules/operations/http-boundary-conformance.test.ts`, with exact
negative-control assertion identities in `http-boundary-driver.ts`.
`packages/auth-provider-better-auth-proof/test/cli-provider-lifecycle-operations-cookie.test.ts` runs
real Better Auth through production bootstrap under `node:test:auth-provider-cli`.
Installed API bearer and unix operator checks run under `node:test:package`;
`node:test:rbac-artifact` extends these to open, token and account modes and
account cookies. `node:test:package:provider` builds the separate optional
provider artifact; it does not run listener checks itself.

### Mounted worker boundary

D1a-6 mounts the same `createOperationsHttp` adapter with `listener=worker`
when the remote-verification configuration includes a listener. Without that
configuration there is no worker server and no mount. The composition receives
the listener's current listening state for mint and every revalidation. Since
D3-12 the listener serves operations and nothing else: `session.describe`,
`worker.poll` and `worker.report`. Every other operation is
`operation_not_found`, and every other path answers 404.

TLS, when configured, precedes HTTP dispatch. The listener then applies its
transport refusals: the explicit plaintext fixture must have a loopback peer
(`loopback_fixture_only`), and a nonempty Origin is forbidden
(`origin_forbidden`). Both use the five-field envelope. In TLS mode the listener
has no additional peer restriction or client-certificate requirement. Fetch
Metadata alone and unrelated cookies remain permitted. Host has no
canonical-origin requirement on worker; duplicate singleton headers are refused
by the operations adapter. Browser cookie-size, alias, managed-cookie duplicate
and completion-reserve checks do not apply: a recognized provider cookie
receives `unauthenticated` / `provider_cookie_not_supported` before body reads,
slots, admission or provider work, in every mode, including mixed requests. The
peer and Origin checks still precede that refusal.

| Mode | Accepted on worker | Refused credentials |
| --- | --- | --- |
| `open` | No credential, installation actor | Credential-shaped bearer: `credential_in_open_mode` |
| `token` | Installation token, installation actor | Agent token, a worker token of an earlier release included: `credential_not_accepted_here`; none: `credential_required` |
| `better-auth` | Current agent token, its own account | Unknown, revoked or replaced token, a worker token of an earlier release included: `invalid_credential`; installation: `installation_token_in_account_mode`; none: `credential_required` |

These credential refusals are 401 / `unauthenticated`, retry `reauthenticate`.
Unrecognized bearer syntax is `unrecognized_credential`; legacy pairing/MCP
secret headers are `legacy_credential`; duplicate or mixed bearer credentials
are `mixed_credentials`. Unsupported modes answer `unknown_mode`. The acceptance
table is the only credential policy. Workers have no credential type of their
own.

`session.describe` tells a caller of the worker port its authority. Open mode
gives a reachable anonymous caller the actor kind, mode, listener,
`fullAuthority: true`, installation permissions, up to 500 project IDs with
permissions (fewer when the 248 KiB serialized-DTO budget is reached),
`projectsTruncated` and `freshLogin`. Token mode gives the same fields to the
installation token. Account mode accepts any current agent token and returns
that account's installation permissions and projects where it has a role. No
names, paths, secrets or history are included. The mount is accepted on
synthetic fixtures; acceptance is not approval to expose a live host.

The server has a 32-connection limit, a 15000 ms request timeout and a 10000 ms
header timeout. Operations use the adapter's single 32-request owner, retaining
capacity through response completion and all started work. Its body ceiling is
65536 bytes, and 516 KiB for `worker.report`; the response ceiling is 262144
bytes and the default deadline 10000 ms. Controller maintenance and shutdown
refusal, strict JSON, cancellation, no-store, retry headers and admitted fresh
Node writes are the same as on API. Provider configuration refusal applies only
to provider sessions; bearer authority survives a provider configuration change.

Shutdown stops operations synchronously with provider administration, before any
drain. Remote-runtime close also stops them before awaiting its worker loop.
The server closes connections and joins operations settlement before its close
promise completes. The controller's existing shutdown order releases SQLite and
the singleton lock only after confirmed listener cleanup.

`http-boundary-conformance.test.ts` extends the shared driver to real TLS,
stored credentials, common peer/Origin policy, connection saturation, request
limits, namespace aliases, maintenance, admission contention, disconnect,
deadline, release changes and shutdown ownership. Exact `ConformanceFailure`
negative controls cover Origin omission, early capacity release and premature
success. The peer fixture controls the socket address because the test binds only
loopback. Pending provider work and completion reserve are inapplicable here
because cookies are refused before work; their executable API proofs remain in
the same suite. Production timeout settings and real slow-header/request expiry are asserted by
`%s production timeouts remain documented; real slow headers and request expiry refuse before mint`
with bounded fixture overrides (see the [gate evidence](authorization-gate-evidence.md)).
Installed TLS worker checks run under `node:test:rbac-artifact` in all three
modes. They start a fixture listener only, without a remote execution worker
loop. `node:check` runs the conformance suite.

**Owner decision 4(b), 2026-12-26.** In `open` mode the controller refuses a
worker listener on a non-loopback address, at start and before anything
listens. The operator can allow it with `"acknowledgeOpenModeExposure": true`
in the `listener` of the remote verification configuration. Only literal
loopback addresses (`127.0.0.0/8`, `::1`) count: a hostname, `localhost`
included, and a wildcard address do not. `token` and `better-auth` mode are
unaffected.

What the acknowledgement accepts: an anonymous caller that reaches the worker
port and completes TLS receives the installation DTO: actor kind
`installation`, mode, `listener: "worker"`, `fullAuthority: true`, the
installation permissions, the bounded project-ID prefix with each project's
permissions (at most 500 entries and the serialized-DTO byte budget),
`projectsTruncated` and `freshLogin`. No project names, paths, secrets,
history, credential or session identifiers. In `open` mode such a caller also
is the installation for `worker.poll` and `worker.report`: naming a registered
worker, it can take that worker's queued work and report results for it.

### Mounted MCP boundary (D1a-7b)

`createOperationsMcp` handles the exact raw `/mcp/operations` target through
`operations-path.ts`. The separate loopback MCP listener serves no other
operation address. `/mcp` and `/mcp/`, with or without a query, answer 410 with
a JSON-RPC error that names `/mcp/operations`; every other path answers 404.
Neither refusal authenticates, reads the body or takes a session place. API,
unix and worker reserve `/mcp/operations` as
terminal `operation_not_found` for every method. The MCP port likewise refuses
`/api/operations/...`. The `session_describe` tool returns the current
authority. The adapter also uses this read internally for protocol metadata.
A session on `/mcp/operations` owns its claims.
Use the same operations session for discovery, reservation and runtime
control. An acquire receipt starts tracking that session's claim. Replaying
the receipt leaves the existing renewal timer in place. A qualifying call
or resource read records activity at admission and settlement. Neither
discovery, ping nor a renewal keeps the automatic renewal window open.

Each POST owns a fresh SDK `Server` and
`WebStandardStreamableHTTPServerTransport`, with `sessionIdGenerator: undefined`
and `enableJsonResponse: true`. Its context is an immutable request closure.
Initialize, notifications, tool requests and resource requests each use
the composition's admitted `mint("mcp", ...)`. Open accepts no credential, token accepts the
installation token, and better-auth accepts an agent token. Classification only
selects the verifier. The application handles `Mcp-Session-Id` before SDK
dispatch. A successful initialize opens a durable session and delivers
its secret in that response header. The SDK sees neither the secret nor
any resumption headers. A client may still make an unbound request where
the operation allows one. A supplied handle must pass verification.

A bound ping renews the session. Tool calls and resource reads record
qualifying use at accepted dispatch and again when work settles. Discovery,
notifications and ping cannot extend the initial two-minute first-use window.
Cancellation targets one outstanding request in the verified session and
generation. The numeric ID `7` and the string ID `"7"` identify different
requests. A duplicate outstanding ID within that session is refused.

The listener first applies its shared legacy Origin function to claimed targets.
The fixed provider-cookie refusal then precedes path, method, capacity, body and
admission checks, matching the HTTP adapter's preflight. Other requests check
the exact path and method, current eligibility, Origin and raw singleton
headers. POST requires a JSON content type and strict bounded JSON before
mint. DELETE requires an empty body and a handle for the close operation.
Only an absent Origin or the canonical HTTP
loopback origin at the socket's local port is allowed. An omitted HTTP port
means 80. Host is not used to approve an Origin. Duplicate credentials remain visible to acceptance; duplicate
transport singleton fields, including Accept and MCP protocol version, fail.
Batches fail before SDK dispatch. GET returns 405 with `Allow: POST, DELETE`.

The adapter declares 122 tool descriptors. Three additional operations
in the MCP registry serve protocol messages. Initialize calls
`coordination.open`, a bound ping calls `coordination.renew`, and DELETE
calls `coordination.close`. They have no tool descriptors.
Agents in account mode see 107 tools. These cover session description, three
project reads, one project wait, six project and registration writes,
31 Knowledge operations, three claim operations, five runtime operations,
19 configuration and preset operations, 14 test run and queue operations,
12 system operations, five Vault operations and seven export schedule
operations.
The six writes require permissions held by humans or full authority under
the current role table. Seeing a tool grants no permission. Calling a hidden account or role
tool or `knowledge_approve_memory` gives the same answer as calling an unknown
tool. Each operation parses its own arguments and checks the caller's access.
For `session_describe`, an initial `readRelease` captures the current public
DTO before SDK dispatch. The same DTO is an authorization witness for
tool listing, static resource templates and notifications. A
refusal can end the request before SDK dispatch.
After SDK JSON construction, the adapter buffers the response, then invokes
`readRelease` again with that witness's canonical value. It recomputes authority,
grants, directory and clock and refuses a changed projection. Successful SDK
output is written only by the final synchronous commit to the real Node response. This can
conservatively refuse metadata responses when grants change too. Admission spans
neither SDK work nor response drain.

Initialize buffers the SDK negotiation before creating a session. Its
successful response contains no personalized project list or grants.
The final admitted release of `coordination.open` confirms the new live
row and credential, then writes the SDK response and `Mcp-Session-Id`
together. A client that loses the response must initialize again. The
unused session still counts until expiry.

`session.describe` lists a deterministic prefix of at most 500 visible projects,
within a 248 KiB UTF-8 `JSON.stringify` budget for the whole DTO, including its
fixed fields. `projectsTruncated` is true when either bound omits a visible
project. The operation owns this budget independently of transports, leaving
8 KiB below their default ceiling. Selection uses the exact serialized size of
the widest declared listener for all transports, reserving at most four bytes
on shorter listeners so their project prefixes agree.

MCP shares HTTP's default 256 KiB serialized result bound. At the initial
witness commit an oversized result receives the same pre-dispatch HTTP 413
`payload_too_large` / `response_too_large` refusal. The SDK envelope ceiling is
`3 * responseBytes + 65,664`: at most 1x for the structured DTO, 2x for its
escaped text copy, plus 64 KiB for the echoed request ID and 128 bytes for fixed
JSON-RPC/tool-result framing. Both copies are retained. Other limits remain
64 KiB request, 32 concurrent requests and a default ten-second deadline, with
strict JSON depth 8 and 128 fields by default. Requests above 64 KiB require
a strictly classified Knowledge content write, attachment upload,
attachment batch check, `project.create` or `registration.attach`.
See [Project writes](#project-and-registration-writes-d3-3) for repository
settings, [Knowledge thread write](#knowledge-thread-write-d2b-2)
for classification, [Knowledge content](#knowledge-content-and-approvals-d3-2a)
for task state inputs and [Knowledge attachments](#knowledge-attachments-d3-2c)
for the outer body bound and larger responses.
Messages routed through SDK `transport.send` are byte-checked before Response
allocation. SDK-generated negotiation and protocol errors construct Responses
directly and are bounded only while buffering. Every actual Response body is
checked while buffering. Fixed refusal envelopes remain finite and independent
of a fixture's smaller response ceiling. Disconnect, deadline
and `stop()` abort the request, including an unfinished SDK connection. Capacity
remains owned through awaited admitted work, SDK disposal and Node finish/close;
`drain()` joins those owners. Disposal rejections are deliberately discarded:
they cannot replace the committed response or reject the handler promise. Node
completion and timer, listener and cancellation cleanup still run before the
slot is released. Disposal that never settles retains its slot and keeps
`drain()` pending. Repeated stop and drain are harmless. All reads are awaited;
no detached provider work exists because cookies are refused.

The adapter rejects duplicate, empty, oversized and cross-surface session
headers before reading the body. An initialize with a handle also fails
before mint. For an ordinary POST with a single visible-ASCII handle
within the size limit, a missing or invalid credential keeps its HTTP 401
even if the handle fails the session secret grammar. Once the credential
is valid, a malformed or stale handle still prevents dispatch.

Public refusals preserve the operations category, reason, retry and effect
except for the notification conflict below. A session can expire between
mint and the initial `session.describe` read. Both checks use the same
wire response for a binding refusal.

| Stage or cause | Wire representation | Reason for mapping |
| --- | --- | --- |
| Authenticated request with a valid RPC ID and a binding refused at mint or the initial witness check | HTTP 200 JSON-RPC error `-32000` with the public refusal in `error.data` | A proxy may retry the original message on HTTP 404 or start reauthorization on HTTP 401. |
| Authenticated POST notification with a supplied handle refused for its session binding at mint or final release | HTTP 409 operations `{error}` envelope with category `conflict` and the session refusal reason | A notification has no response ID. The conflict tells the client that delivery failed without triggering reauthorization or replay. |
| Other refusals before SDK dispatch, or other notification refusal | HTTP operations `{error}` envelope at its public status, method refusal uses 405 with `invalid_request` / `method_not_allowed` | No JSON-RPC exchange exists, or a notification has no response ID. |
| Tool lookup or read/query argument refusal | HTTP 200 tool result with `isError: true` and `{error}` in structuredContent and JSON text | A tool call completed with an application refusal, preserving the public error. |
| Refused `project_wait` after dispatch | HTTP 200 JSON-RPC error `-32000` with the original ID and public error in `error.data` | The runner writes the refusal directly in the admitted phase that decided it. |
| Project resource refusal | HTTP 200 JSON-RPC error `-32000`, message = reason, data = public operations error | A denied read supplies no resource contents. |
| Adapter refusal after SDK dispatch, including final release and response size | HTTP 200 JSON-RPC error `-32000`, message = reason, data = public operations error | Replaces a buffered success without sending stale content; the original ID is retained. |
| SDK protocol or negotiation refusal | SDK finite JSON-RPC error and HTTP status, subject to the same buffer and admitted witness check | The SDK owns protocol validation, not authentication. |

An initialize refusal from the shared budget sets `Retry-After` in whole
seconds. Other retryable public failures set `Retry-After: 1`. A read or
query that detects listener closure at final revalidation keeps
`listener_closed`. If maintenance starts after the SDK buffers a successful
initialize but before `coordination.open` runs, the mutation release policy
returns `release_not_eligible` with effect `not_started`. The controller
creates no session and sends no handle. Adapter stop aborts admission
with `request_cancelled`. Stopping during an unfinished body read returns the
pre-dispatch HTTP envelope `unavailable` / `request_cancelled` (503, retry `retry`,
`Retry-After: 1`); examined input refusals keep their reasons. Credential revocation
keeps `credential_no_longer_valid`;
a changed projection keeps `release_payload_changed`; admitted deadline checks
keep `release_timed_out`; an aborted admission keeps `request_cancelled` and
contention keeps `admission_refused`. A total timer observed by the outer error
handler uses `request_timed_out`, as HTTP does. Provider-only configuration
changes leave agent authority eligible, matching the shared policy.

SDK choice was checked against installed `@modelcontextprotocol/sdk` 1.30.0:
`dist/esm/server/streamableHttp.js` is a Hono wrapper that writes directly to
Node, so it cannot provide this final release boundary. In
`dist/esm/server/webStandardStreamableHttp.js`, lines 172-175 reject transport
reuse in stateless mode, 578-595 construct the finite JSON response promise,
726-729 disable session validation, and 919-933 serialize a full response without
a byte ceiling. Lines 771-788 make close idempotent and clear stream/response
maps, but do not resolve an abandoned JSON promise. Lines 902-917 reject sending
a JSON response after its stream was removed. This transport has no real Node
connection to observe; disconnect is therefore enforced by the adapter's signal
and final `connected` predicate. SDK `dist/esm/shared/protocol.js`, lines 258-262,
aborts incoming handler controllers on close. These facts require independent
abort races and adapter-owned limits; SDK send is never treated as release.

The in-process suite uses real HTTP, SDK clients, composition and synthetic
SQLite fixtures. It covers the mode/method matrix, concurrent identical IDs,
forged headers, aliases, strict bodies, limits, post-buffer release changes,
admission refusal, disconnect/deadline ownership and exact negative controls.
The import guard permits exactly `src/server/mcp-http-server.ts` to import the
adapter in production: it owns the mount, shared Origin policy and close/drain.
It follows indirect production imports, retains computed-import checks and
rejects unapproved or stale importer entries.

The MCP boundary uses the same credential matrix as the worker boundary above,
with `listener=mcp`: open accepts only no credential; token only an installation
token; better-auth only a current agent token. Stored owner/worker tokens are
refused as `credential_in_open_mode`, `credential_not_accepted_here` and
`invalid_credential`, respectively. Missing credentials in token/account mode
are `credential_required`; installation tokens in account mode are
`installation_token_in_account_mode`. Both legacy secret header names are always classified as `legacy_credential`,
even when carrying a valid installation or agent token; only Authorization
bearers supply token authority here. Unlike the HTTP/worker classifier's default,
MCP selects its strict legacy-header policy. Raw mixed/duplicate carriers remain
visible to the same acceptance table. Unrecognized bearers `unrecognized_credential`, mixed/duplicate bearers
`mixed_credentials`. A provider cookie is always `provider_cookie_not_supported`
after the shared Origin check, without body, budget, provider or database work.
The retired `legacy` mode cannot be a controller's mode. Session IDs alone never
authenticate.

The listener and the adapter each check the Origin. Neither imposes Host or peer
validation, DNS-rebinding checks or a canonical Host requirement; production
bootstrap binds the MCP listener to 127.0.0.1. The adapter additionally requires
an absent Origin or the canonical HTTP loopback Origin at the actual socket
port. The listener's parser accepts a URL with a path, userinfo, query or fragment,
an empty Origin, uppercase or normalized host spellings and other URL parser
normalizations; the adapter requires exact equality with `URL.origin` and
refuses these noncanonical representations. Both require HTTP and a loopback
hostname and reject foreign origins or ports. At port 80 the adapter accepts an
omitted port as effective 80, whereas the listener's parser requires an explicit
nonempty parsed port (URL normalizes explicit :80 away); the conjunction refuses.
Duplicate singleton headers are additionally rejected by operations. A duplicate
Origin is joined by Node and refused first by the shared guard as
`origin_forbidden` (403); other duplicate transport fields use `invalid_request`
(400).
The listener's Origin check precedes credential handling and returns a
structured public refusal.

The listener has no configured connection or accepted-request limit. Node
owns its unchanged defaults: 300000 ms request timeout, 60000 ms headers timeout,
zero maxRequestsPerSocket (unlimited) and no maxConnections. Sessions share a
limit of 64, with up to 32 per account or installation. An initialization
reservation becomes a counted session on creation. A session that loses
authority still occupies one slot until its last request settles. An
independent limit of 32 concurrent requests applies to the operations adapter,
including unbound calls. This endpoint opens no SSE streams. Saturation tests
retain 32 pending operations across disconnect and deadline and refuse request
33. Cookie completion reserve and pending provider work are inapplicable on
MCP; the same conformance suite retains their API proofs.

`stopOperations` fences/aborts synchronously at startup failure, admin-socket
failure and normal shutdown. `close()` stops admission, closes the Node
listener and drains the request owner, and reports a failure only after every
part has settled. Repeated calls share one shutdown attempt and result, joining
request work, SDK disposal and Node completion. Policy close replaces its
stopped owner only after that owner's drain. A failed drain reaches the caller
and clears the policy attempt for retry. During policy drain requests receive
`listener_capacity`; shutdown prevents replacement. SQLite and its lock remain
owned until listener cleanup succeeds. A never-settling request retains
ownership rather than declaring success.

Anonymous callers in open mode can now obtain the operation description and
`session_describe` tool, including installation authority, mode, listener,
permissions and the bounded project-ID prefix described above. Legacy open mode
already exposed broader controller data; the additional DTO is new. In token
and account modes an unauthenticated or wrongly authenticated caller receives
only public boundary/protocol refusals, including credential classification,
mode-specific reasons and pre-authentication Origin/path/method/content-type
refusals. It receives no successful initialize/list/call payload or project data.
A valid agent with no roles can describe its own empty authority. These observations do not authorize live
exposure.

#### MCP neighbour checklist

The table records the comparison made when D1a-7b mounted the adapter beside
the `/mcp` endpoint. Slice E removed that endpoint, its session governor and
the runtime the line references point at, together with the assertions that
compared the two.

Paths below are relative to `src/server/`; line references identify the legacy
policy or shared owner. Test names identify executable assertions in
`modules/operations/http-boundary-conformance.test.ts` unless qualified.

| Legacy check, limit or owner (source:line) | Operations treatment | Named assertion or deferral |
| --- | --- | --- |
| Exact route, terminal methods (`mcp-http-server.ts:146`, `:164`) | Raw shared parser claims first, API namespace refused, POST and DELETE only, batches refused | `raw aliases, reserved HTTP namespace, methods and batches are terminal` |
| Legacy mode/secret, token and identity resolver (`mcp-http-server.ts:38`, `:148`) | Acceptance table only; no other authenticator and no usage writer | `stored matrix in %s on every method`; `MCP %s legacy secret headers never promote stored tokens on any method` |
| Provider cookie (`mcp-http-server.ts:152`) | Fixed refusal before work; no provider/budget/reserve needed | `%s mixed and duplicate raw credentials, cookie preflight and no provider/budget work`; API reserve proof remains `cookie capacity until settlement` scenarios |
| Origin (`mcp-http-server.ts:58`, `:163`) | Shared function before adapter; additional canonical rule; differences above | `shared Origin guard and independent canonical rule; Host grants no authority`; `negative control: omitted shared Origin guard fails exactly 404 versus 403` |
| Host/DNS/peer (no legacy guard; bootstrap `../cli/index.ts:465`) | Same listener bound to loopback; no added Host authority | `shared Origin guard and independent canonical rule; Host grants no authority` |
| Admission, retry-safe failures (`mcp-http-server.ts:154`, `:171`, `:178`) | Same store gate, mint and final release; no duplicate gate | `real admission contention and aborted admission preserve exact reasons` |
| Body (`mcp-http-server.ts:80`, `:169`) | Legacy 1 MiB/Knowledge exceptions unchanged; operations 64 KiB strict object, depth 8/128 fields | `MCP body/DTO ceilings and Node completion retain the production owner`; adapter `rejects batches, methods, aliases, bad Origin and strict-body/header violations` |
| Maintenance/configuration (CLI auth closure `../cli/index.ts:405`) | Shared runtime eligibility; provider-only config does not disable bearers | `maintenance and pinned configuration reuse shared refusal and bearer eligibility`; `post-SDK-buffer release rechecks %s` |
| No-store/JSON/nosniff (`mcp-http-server.ts:73`, `:136`) | Shared operations serializer adds CSP and finite errors | `stored matrix in %s on every method`; `MCP security headers, raw singleton refusals and Node protocol ownership` |
| Reauthentication/session binding (`transports/mcp/mcp-runtime.ts:179`, `:192`) | Fresh mint for each request and fresh authority at final Node write | Verify the credential and the presented handle together, including after a credential change |
| Connections/request timers (`mcp-http-server.ts:134`, `:187`) | One Node owner with unchanged defaults; no legacy request counter to share | `legacy session capacity is independent; Node connection/request defaults cover both surfaces`; `%s production timeouts remain documented; real slow headers and request expiry refuse before mint` (D1a-10 timing obligation closed) |
| Logical sessions (`transports/mcp/mcp-runtime.ts:141`, `modules/mcp-sessions/session-limits.ts:28`) | The legacy governor and the operations adapter share a logical session budget | Count a pending initialize and a draining session each once across both routes |
| Session idle/absolute/reconnect/renewal (`modules/mcp-sessions/session-limits.ts:28`) | The binding and the renewal window have separate deadlines. See [claims and session closure](auth-phase-p-sessions-plan.md#claims-and-session-closure) | `MCP deadline retains capacity until real work settles; legacy requests retain independent admission`; unchanged `transports/mcp/mcp-session-policy.test.ts` |
| Tool/resource work and cleanup (`transports/mcp/mcp-runtime.ts:201`, `:205`) | Adapter owns work through SDK disposal and Node finish/close | `disconnect retains all 32 slots and cookies bypass saturation without work`; `MCP body/DTO ceilings and Node completion retain the production owner`; `negative control: early release admits request 33 while work remains pending` |
| Response size (no legacy transport ceiling) | 256 KiB DTO and bounded SDK envelope before Node commit | `MCP body/DTO ceilings and Node completion retain the production owner`; adapter `bounds SDK Responses that bypass send while buffering, including across chunks` |
| Release after async work (legacy reauth at `mcp-http-server.ts:170`) | Full witness recomputed after SDK buffering; no stale success | `post-SDK-buffer release rechecks %s`; `MCP full witness gates post-buffer release for $method`; `negative control: premature SDK success fails exactly with stale result true versus false` |
| Policy close (`mcp-http-server.ts:201`) | Replaces only after owner drain, even on legacy failure; failure propagates and permits retry; stopping prevents replacement | `policy close recovers after drain independently of legacy failure and retries`; `policy close joins drain when legacy fails first before allowing a retry`; `legacy %s failure propagates without closing the listener; policy remains retryable`; `%s during policy close prevents owner replacement` |
| Listener close/keepalive drain (`mcp-http-server.ts:223`; `http-server-lifecycle.ts:4`) | Stops synchronously; closes legacy before Node listener; shares one shutdown result and joins work; legacy failure leaves listener open | `shutdown closes legacy runtime before listener and shares one completion`; `legacy %s failure propagates without closing the listener; policy remains retryable`; `%s close joins pending owners before SQLite/lock release; repeated cleanup` (`shutdown`, `policy then shutdown`); `listener absent refuses mint and no namespace is mounted; late mounting is forbidden` |
| SQLite/lock (`bootstrap/controller-shutdown.ts:58`) | Existing owner releases only after confirmed listeners | `%s close joins pending owners before SQLite/lock release; repeated cleanup` (`shutdown`, `policy then shutdown`) |
| Installed listener/bootstrap | SDK from installed package, synthetic paths only, all supported modes | `scripts/package-rbac.mjs` `operationMcp` via `operationApi`; `scripts/package-smoke.mjs` `operations-installed-mcp-token` |

D1a-10 records real
slow-header/request expiry and final transport coverage in the
[gate evidence](authorization-gate-evidence.md). No schema or usage writer changes.

## Permissions and roles

The permission list is closed. Project permissions: `project:read`,
`project:manage`, `logs:read`, `storage:read`, `storage:manage`, `config:read`,
`config:write`, `profiles:select`, `claims:manage`, `runtime:control`,
`runtime:administer`, `tests:run`, `tests:read`, `knowledge:read`,
`knowledge:write`, `knowledge:approve`, `knowledge:export`, `knowledge:import`,
`attachments:read`, `attachments:write`, `secrets:read`, `secrets:write`,
`roles:manage` and `worker:execute`. Installation permissions:
`accounts:manage`, `projects:create`, `capacity:read`, `capacity:write`,
`settings:write`, `backups:manage`, `workers:manage`, `diagnostics:read` and
`vault:recover`. `projects:remove` was dropped (`29cf8fa5` delta 9, OPEN-3):
there is no hard delete of a project, and a requirement naming it is rejected
at registration.

| Role | Scope | Recipient | Permissions |
| --- | --- | --- | --- |
| `reader` | project | any | `project:read`, `logs:read`, `storage:read`, `config:read`, `tests:read`, `knowledge:read`, `attachments:read` |
| `operator` | project | any | reader plus `claims:manage`, `runtime:control`, `tests:run`, `profiles:select`, `knowledge:write`, `attachments:write` |
| `maintainer` | project | human | operator plus `config:write`, `storage:manage`, `roles:manage`, `knowledge:approve`, `knowledge:export`, `knowledge:import`, `project:manage`, `runtime:administer` |
| `secrets` | project | any | `secrets:read`, `secrets:write` |
| `executor` | project | agent | `worker:execute` |
| `admin` | installation | human | maintainer on every project plus every installation permission; never `secrets` |

`grantAllowed` validates role, recipient kind and scope when a role is granted.
`effectivePermissions` validates them again for every stored grant, using the
account kind stored on the server. A project grant never yields an
installation permission. Every call returns new frozen values. A permission
set is an immutable set with no mutating methods, and `project()` returns a new
one on each call. The exported permission, role, error, retry and effect lists
are frozen.

**Visibility (decision M).** A project is visible to an account that holds at
least one valid, active role on it (any of the five project roles), to an
account holding `admin`, and to full authority. A grant that fails
re-validation gives no visibility. Visibility grants no permission:
permission checks are independent. An agent holding only `executor` sees the
project, may execute assignments there, and gets `forbidden` when it tries to
read. An account holding only `secrets` sees the project and holds only
`secrets:read` and `secrets:write` there.

A resource without a project (parentless, see
[Parentless resources](#parentless-resources)) is visible to full authority
only. No account sees it, whatever it holds: an installation-scope grant such
as `admin`, which makes every project visible, does not reach it.

Grants do not expire; revocation is removal. The `GrantsSnapshot` port
contains active grants only. Returning nothing else is the snapshot adapter's
obligation; the SQLite adapter below meets it and its tests check it. Stored
grants have no expiry field, and the module never filters grants by time.
Grants on an archived project keep counting: nothing filters a grant by the
status of its project (owner decision of 2026-11-17).

### SQLite adapters

Slice 3 (C4) adds two read adapters under
`src/server/modules/operations/adapters/`. Neither imports SQLite: each takes a
structural read port. The store exposes the SQLite query modules
(`AccountGrantsQueries`, `ProjectDirectoryQueries`) on its owned core
connection. The controller composition now wires these adapters for the
API, worker and unix session description.

- `sqliteGrants` builds the runtime's `grants()`. Each call is one snapshot
  that reads each account at most once, together with its grants, in one
  statement. Only active `human` and `agent` accounts can hold effective grants.
  Legacy owners, workers, the installation principal, the reserved operator
  author, revoked accounts and unknown IDs
  are `null` and hold no grant, even when their rows remain. Every stored row
  is returned, because revocation deletes the row; `effectivePermissions`
  still re-validates the recipient. A stored value outside the schema's
  domain, a reader fault, more than 5001 grants for one account or more than
  64 accounts in one snapshot is `internal`.
- `SqliteResourceResolver` resolves `registration`, `project` and
  `knowledge_record`. Other kinds give `internal`/`resource_kind_unsupported`. A
  registration resolves to its parent project, or to `null` when it has none.
  Its version is its `mapping_version`, which the mapping clock advances on
  every parent change and on re-creation. An unstamped row is `internal`. A
  project resolves to itself with the constant version 1. This relies on no
  production path deleting or recreating a `knowledge_projects` row, and a
  test pins that. The one rename of such a row is the offline
  [project ID repair](authentication.md#repair-the-project-ids), before
  admission. Archived projects resolve and are listed, because archiving
  changes no mapping. `listProjects` refuses more than 1000 projects. It
  leaves out a project whose stored Knowledge ID the contract grammar cannot
  carry. A direct lookup of such a project gives `internal` for that project
  alone.
- With the user backup ports, `SqliteResourceResolver` also resolves
  `schedule` (see [User schedules and exports](#user-schedules-and-exports-d3-10)).
- With the remote ports, it also resolves `remote_request`, with its stored
  submitter, and `worker_attempt`, with its executor at the worker's generation
  (see [Remote verification](#remote-verification-and-the-worker-protocol-d3-12)).
- A Knowledge record reference encodes the project ID, kind and record ID as
  a canonical JSON array in the reference's ID field. This keeps all three
  values in the retained resource snapshot. The resolver selects a fixed
  table for each of thread, reply, task, memory, attachment, relation and
  project. It checks both IDs. A project's own history requires the record
  ID to equal the project ID. A missing row, a foreign ID and a different
  record kind all give the same missing-resource result for every caller.
  The service checks revisions separately so that editing content does not
  invalidate its own authorization at release or its retained result.
  The mapping version is 1 except for relations. Hub import can delete a
  relation and recreate it under the same ID. The resolver therefore reads
  the owning project's revision in the same query as the relation. Hub
  publication advances that revision in the transaction that replaces the
  relations. Other project changes, including archival, can also invalidate
  a pending relation history read.
- D3-4a lets `SqliteResourceResolver` take an optional claim reader and
  clock (`ClaimSlotResolution`), the read side of the step-60 claim slot
  store. With it the resolver also resolves `project_claim` and `claim` as
  described under
  [Claims and multi-step effects](#claims-and-multi-step-effects). The
  resolver reads the registration first. An unknown registration does not
  resolve, and a stored registration the contract cannot carry is
  `internal`/`invalid_stored_registration`. Both lookups use the runner's
  phase time. First observation of expiry advances the stored clock bound
  without deleting the slot. A failing clock is `internal` (`claim_clock_failed` or
  `invalid_claim_clock`), and a reader that throws is
  `internal`/`claim_slot_read_failed` or `internal`/`claim_read_failed`. A
  slot answer that is malformed, belongs to another registration or reports
  an elapsed claim as live is `internal`/`invalid_stored_claim_slot`, never
  an empty slot. An instance lookup whose claim has elapsed, or belongs to
  another registration, does not resolve. A claim that a reader returns but
  that is malformed or that the claim contract cannot express (a
  registration ID outside its grammar, a worktree path the contract refuses
  or an expiry past `CLAIM_INSTANT_MAX_MS`) is
  `internal`/`invalid_stored_claim`, so no receipt that could not be decoded
  is ever produced. The controller composition constructs the resolver
  with the store’s claim reader.

D1b adds the idempotency store adapter, `SqliteIdempotencyStore`, over the
step-53 table. Unlike the two read adapters it writes, and only the controller
composes it, once per database-owner lifetime. Its contract is under
[SQLite idempotency store](#sqlite-idempotency-store-d1b).

A version is never reused for the same reference within one linear history of
the database. Versions are not unique across references: every project has
version 1, and a registration may share a value with another. A restore
rewinds the mapping clock, and the quarantine is the recovery boundary for
anything that retains versions.

## Requirements and decisions

An operation declares an `OperationRequirement`. Its `require` field takes one
of these forms:

- `authenticated`, with no permission;
- a project permission on a named resource;
- an installation permission;
- `allOf`, a conjunction over one or several resources;
- `collection`, filtered per item at release (several are allowed; an item
  needs all of them);
- `any_project(permission)`, for aggregates (see
  [Aggregates](#aggregates));
- `same_project(slots)`: every named slot is present and all resolve to one
  value, the same project or all no project (parentless); a missing slot,
  different projects and parentless and project slots mixed do not satisfy
  it;
- a named predicate: `claim_holder`, `run_originating_session`,
  `worker_assignment`, `claim_holder_if_claimed`, `schedule_owner`,
  `request_submitter` or `intent_origin`.

The `agents: false`, `freshLogin` and `liveSession` flags complete the
requirement. The runner, not `decideWith`, decides `liveSession` (see
[Live-session requirement](#live-session-requirement-d3-4a)).

`decide` computes the effective permissions from a grants snapshot and then
runs `decideWith`. `decideWith` takes permissions computed beforehand, calls no
adapter and runs in this order:

1. **Masking.** Every slot the requirement names must be resolved, and every
   resource the operation references must be visible to the caller. This
   step only sees resources that `resolveAll` returned. The answer is
   independent of the references' order and of hidden resources because
   `resolveAll` first applies the three passes of decision X, described
   below. Masking
   iterates every own slot of the resources record. A malformed record (a
   prototype other than `Object.prototype` or `null`, a symbol key, an invalid
   slot name) fails closed. Otherwise the decision is `not_found` with reason
   `resource_not_found`. The answer is the same for a missing and an invisible
   resource. It does not depend on the flags or on the order of conjunction
   branches. Ownership masking follows: a schedule of another owner
   (`schedule_owner`), an intent of another principal or credential
   (`intent_origin`) and slots bound by `same_project` that do not all resolve
   to one value are `not_found` too, decided before every other part of the
   requirement.
2. The human-only flag: `forbidden`/`human_only` for an agent.
3. The requirement: `forbidden`/`permission_denied`, or a predicate's own
   denial. Predicates are evaluated only on visible resources.
4. Fresh login: `login_stale`/`fresh_login_required`, or
   `forbidden`/`fresh_login_unavailable` for an agent. A stored principal
   decided through `decideForPrincipal` never passes it (see
   [Remote requests and stored principals](#remote-requests-and-stored-principals)).

Visibility follows decision M above. Every decision is a new frozen value.
A live full-authority caller passes permissions, `any_project`, the human-only
flag and fresh login, and manages every schedule. It is still subject to resource
resolution and to the predicates that protect foreign claims (including
`claim_holder_if_claimed`), runs, assignments, submitted requests and
intents.

Fresh login holds when `0 <= now - authenticatedAt < 600000`. The value comes
only from current provider evidence; missing or malformed evidence is stale.

The `ResourceResolver` port maps registrations, claims, test runs, profiles,
Vault entries, Knowledge records, worker attempts, project claim slots
(`project_claim`), schedules, remote requests (`remote_request`) and saved
test-run intents (`test_intent`) each to exactly one project, to no project
(`projectId: null`, see [Parentless resources](#parentless-resources)) or to
not-found. It never searches another namespace. `resolveAll`
returns a frozen record with a `null` prototype that holds deep, frozen copies.
It treats a malformed or mismatched answer as not-found. A `projectId` that is
neither a non-empty string nor `null` (absent, empty, another type) is
malformed.

### Parentless resources

A resolved resource may state explicitly that it has no project:
`projectId: null`, for example a registration without a parent project. It is
a resolved fact, not a missing resource. A resolver never invents a project ID
for it and never puts another ID in its place.

- Full authority (a live `installation` or `operator`, and a stored principal
  holding full authority) sees it. Project-permission and collection
  requirements on it hold as they do for full authority on any project.
- Every account, a human holding `admin` and an agent included, gets
  `not_found`/`resource_not_found`, the answer for a missing resource. Masking
  checks every own slot, so a parentless slot masks the whole call whatever
  the other slots are and whichever slot the requirement names. Ownership and
  relation predicates never run for an account on it.
- `same_project` holds for slots that are all parentless, as for slots that
  are all in one project; only full authority reaches it, because an account
  is masked by the parentless slots first. A mix of parentless and project
  slots never satisfies it.
- A saved test-run intent on a parentless resource has the origin project
  `null`. `intent_origin` compares the origin's project with the resolved
  project strictly: `null` matches only `null`, a project only the same
  project. The intent's own full-authority origin (an installation caller
  under the credential it was saved with) can look it up; an account is
  masked by visibility, and an operator or a stored principal, which has no
  credential, never adopts it.
- `copyResolution`, retained idempotency records, transition results
  (`changed` with `projectId: null`) and `sameResolution` keep the state
  exactly. A change from no project to a project, or back, is a mapping
  change: it carries a new version and is caught by every recheck, replay and
  transition comparison as `conflict`/`resource_changed`.
- `ReleaseContext.visible(null)` and `can(permission, null)` hold for full
  authority only; `filter` and `page` keep an item whose `projectOf` is `null`
  for full authority only. `any_project` counts only real projects from
  `listProjects`, and `session.describe` lists only those, skipping any
  entry that is not a project ID even for full authority, so a parentless
  resource is never listed among projects.

Decision X. `resolveAll` handles the references in three passes, so that no
answer depends on the order of the references or on whether a resource the
caller cannot see exists:

1. **Syntax.** Every reference is checked before any lookup. Any malformed
   reference is `invalid_request`, whatever exists. With several malformed
   references, the reason is the first of `invalid_resource_reference`,
   `unknown_resource_kind` and `invalid_resource_id` that any of them has.
2. **Lookup.** The resolver is called for every reference, without stopping
   at a miss or a failure.
3. **One answer.** A failed lookup wins over a miss: the resolver threw, or
   returned a thenable (`internal`/`resolver_not_synchronous`). The failure of
   the first failing slot in code-unit order is released after sanitization,
   whatever the other references are. Otherwise any missing reference is
   `not_found`/`resource_not_found`. Every resolved resource then goes
   through masking in `decideWith`, which gives the same `not_found` for an
   invisible one.

Decision Y. In every admitted phase that decides, the runner first does
everything that can fail independently of the referenced resources:
authority revalidation and the listener exclusion, the clock
(`OperationRuntime.now`), the release policy, the account-mode gate
(OPEN-19), the [live-session requirement](#live-session-requirement-d3-4a),
the grants snapshot (`OperationRuntime.grants`), the
effective permissions, which make every `GrantsSnapshot` call, and, only for a
requirement with an `any_project` part, the current project list
(`ResourceResolver.listProjects`). Only then does `resolveAll` run its three
passes.
A fault before resolution therefore gives the same answer whatever exists, and
the resolver is not called. After resolution only `decideWith` runs before the
answer. It reads the frozen authority, the frozen requirement, the frozen
resolution copies and the closures of the permission set, so a denial is one
of its own answers. Anything after an allowed decision runs only when every
referenced resource exists and is visible. A malformed reference is therefore
`invalid_request` only when every earlier step succeeded.

With that order, a missing and an existing invisible resource get the same
category, status, reason, retry and effect, provided the resolver itself
answers a missing reference with `null`. A resolver whose own failure depends
on whether the failing reference exists can still reveal that. Resolvers
return `null` for a missing reference and throw only on a fault.

Every decision point resolves through this path: admission, the recheck
before an effect and before an idle commit point, `recheck()` inside an idle
effect, the release, a replay, a stream open, each stream event and both
admitted phases of a query. A replay is decided after its phase's
admission allowed the current resolution, reusing that phase's permissions.
`session.describe` references no resource; it lists projects only after an
allowed decision.

Resource slot names must match `^[A-Za-z][A-Za-z0-9_]{0,63}$` (decision Q).
`OperationRegistry.register` checks the slot names of the requirement.
`resolveAll` checks every key of `resources(input)` and rejects a non-plain
record, such as one where a `__proto__` literal became the prototype, with
`internal`/`invalid_resource_slot`. `sameResolution` compares every own slot of
both records. Each resolution carries a version. The version changes whenever the
mapping or relation changes and is never reused for the same reference,
including after delete and recreate. That is an obligation of every resolver
adapter.

### Live-session requirement (D3-4a)

D3-4 lead decision L5. The flag exists on the integration branch. Only the
three holder operations of [claims](#claims-and-runtime-d3-4-and-d3-5) carry
it. A forced release is independent of the holder session.

- `OperationRequirement.liveSession` is sealed: it is either absent or
  `true`, and `frozenOperationRequirement` throws `TypeError` for any other
  value; an explicit `undefined` counts as absent. The registry refuses with `TypeError` an operation that carries the
  flag and can still be reached on the `worker` or `offline` listener,
  because neither has coordination sessions.
- The runner's `prepare` refuses a request whose revalidated authority
  carries no coordination session with
  `unauthenticated`/`coordination_session_required`. Every decision point
  that prepares checks it: first admission, the phase after `acquire`,
  `recheck()`, the idle and provider commit and recheck, the transition
  recheck, the release, a buffered release and a direct or buffered replay.
  In each phase it follows authority revalidation, the listener exclusion,
  the clock, the release policy and the account-mode gate. It precedes the
  grants snapshot, any resolution and any idempotency record lookup. Input
  and key refusals found before the first admission keep their precedence.
  A presented session that is invalid, closed, expired or changed keeps the
  revalidation's own refusal, for example `coordination_session_not_live`
  or `coordination_session_changed`. The runner treats any value other than
  an absent flag (omitted or `undefined`) as requiring a session, so an
  unsealed definition fails closed.
- `decideForPrincipal` refuses the flag for every stored principal, which
  never holds a session: after every other denial and after fresh login, the
  answer is `forbidden`/`coordination_session_unavailable`.
- A keyed request of such an operation binds its fingerprint to the session
  (see [Idempotency](#idempotency)).

## Operations and the runner

An operation is `Operation<Input, InternalResult, PublicResult>`. It is a
`read`, a `query` or a `mutation`. `StreamOperation` covers streams, including
bounded one-event waits. There is no `wait` kind. The
`OperationRegistry` rejects duplicate and malformed IDs. It also rejects
requirements with unknown permissions, predicates or slot names, empty
conjunctions, invalid public keys, malformed effects, transition lists,
secret hooks, wait bounds and listener exclusions. It registers a frozen copy
whose requirement, allowlist, effect, transition list, wait bounds and
exclusions are frozen. The registry also validates `requiresAccounts`.
The only allowed value when present is `true`. This flag makes the runner
check the current mode for each admitted phase of
[account administration](#account-administration-d3-1a).

`OperationRunner` runs a mutation as these admitted phases, built on
`src/server/database-admission.ts`:

1. Revalidate, resolve and decide. With an idempotency key, record the
   reservation or answer from an existing one (see
   [Idempotency](#idempotency)).
2. Run the optional SQL-free wait, such as a lock, outside admission. The
   runner owns the lease from the moment `acquire` resolves, inside the wait.
   It releases the lease exactly once on every path, including a refused
   re-admission after the wait.
3. Revalidate, re-resolve and decide again. Refuse a changed resource mapping
   (`conflict`/`resource_changed`) and an aborted request. Then run exactly one
   effect with its commit point (see [Commit point](#commit-point)).
4. Complete an effect that began under reserved admission, without an
   authority check, in this order (decision R): finalize, release the lease,
   then write the idempotency record. A step counts as done only when its
   synchronous callback returned normally (decision W). A finalization or
   lease release that throws or returns a promise or other thenable writes
   `unknown`, never `completed`. The caller gets `cleanup_unconfirmed`, and a
   retry gets `outcome_unknown`. A record write that throws or returns a
   thenable triggers one immediate attempt to write `unknown` in the same
   admitted callback (decision Z). If the fence refuses that attempt, the
   [durable record and witness](#sqlite-idempotency-store-d1b) determine
   what the next controller can recover.
5. Revalidate, re-resolve and decide, then release through the projector.
   `mutationRelease` writes this answer, and every refusal of the earlier
   phases, inside the admitted phase that established it.

Finalization, audit and owned cleanup of an effect that began complete even
after revocation. The result is then withheld.

A synchronous (`admitted`) effect that returns a promise or thenable is a
programming error. Its continuation may still act, so the runner marks the
rejection as handled and reports `outcome_unknown` with reason
`admitted_effect_not_synchronous`, whatever the commit point. A read that
returns a promise is `internal`/`read_not_synchronous`. Neither leaves an
unhandled rejection.

### Release inside admission

Transports must use `OperationRunner.readRelease` for every successful read
response. `run()` still returns a value without committing a response. A
mutation's success and refusals are released through
`OperationRunner.mutationRelease` (see [Mutation release](#mutation-release-d2b-1)).
`ReadOperation` is unchanged. The new entry point accepts reads only; another
kind is `internal`/`invalid_operation`.

The runner takes core admission. One synchronous callback revalidates the
context and listener, reads the clock, checks eligibility, deadline and
connection, reads fresh grants, resolves references, decides, reruns `read`,
projects and applies `releaseValue`. After any canonical comparison, it reads
the clock and checks the deadline again immediately before calling `commit`,
before leaving admission. No await separates those steps. Bootstrap must supply
the same current eligibility policy used by the other runtime stages.

The runner captures `eligible`, `connected` and `commit` once, before waiting
for admission, and calls them with the options object as receiver. Reassigning
these methods while waiting does not replace the captured callbacks.

`eligible` and `connected` are required predicates with no defaults. Only a
synchronous `true` allows release. A throw, thenable or any other answer
refuses; thenable rejections are absorbed (decision W). `deadline` is required,
finite and absolute in the runtime clock's milliseconds; equality is expired.
The deadline is checked on entering the phase and again immediately before
commit. A thenable or non-finite clock answer at the second check refuses as
`release_timed_out` without calling `commit`.
An aborted `signal` also refuses. The public refusals are
`unavailable`/`release_not_eligible`, `unavailable`/`release_timed_out`, and
`unavailable`/`request_cancelled` for a caller that is gone. The last two have
retry disposition `retry`; the first has `none`. Read errors have effect
`null`. Existing read refusals use the same path as `run()`.

There are two commit shapes:

- Direct: `commit(value)` receives the fresh released value. HTTP serializes
  and writes it synchronously there.
- Validated payload: `expectedCanonical` supplies `canonicalJson` of an earlier
  `run()` public value for the same operation and input. The transport has
  already built and bounded its buffered response from that value. Inside
  admission the runner compares it with `canonicalJson` of the fresh released
  value. This helper applies strict serialization and sorts object keys by
  code unit. Key order alone does not change equality; changed or added fields
  do. The supplied string must itself be canonical. A mismatch is
  `conflict`/`release_payload_changed`, retry `none`, with no commit call.
  MCP can then write its validated buffer synchronously in `commit`.

The result is `committed`, `refused` with a public error before commit, or
`commit_failed` with `internal`/`release_commit_failed`, retry `none`. A commit
that throws or returns a thenable is failed and is never retried. A synchronous
void callback may return an ordinary value; it is ignored. Commit runs at most
once per call. Failed commit confirms no successful release, though it may
have written some bytes. Admission never spans asynchronous SDK work or
network drain. Committing bytes to Node promises neither client receipt nor
revocation of bytes already committed. API, worker and unix session descriptions use the direct commit shape.

`OperationRunner.queryRelease` gives a query the same release. It applies the
same eligibility, connection, deadline and signal checks at step 1 and step 3,
and calls `commit` synchronously inside the admitted phase of step 3, after the
fresh decision on an unchanged resolution. `expectedCanonical` is refused there.
Its `stage` option is the buffered shape: see [Project reads](#project-reads-d2a).
A read passed to `queryRelease`, or a query passed to `readRelease`, is
`internal`/`invalid_operation`.

`OperationRunner.waitRelease` delivers one [bounded wait](#waits). It
checks the release policy when opening the stream, on every observation
and in the final admitted phase. It holds the runner slot through delivery,
including any SDK staging. The source opens only once. The caller can
provide `stage` for the successful answer and a synchronous `refuse` for
an application refusal. Supplying `expectedCanonical` or a buffered
`refusal` is an input error. The runner computes the canonical comparison
itself. If the answer changes during staging, it discards the buffer and
returns `conflict`/`release_payload_changed` while the caller still has
access. Loss of access takes precedence over that comparison.

Both `readRelease` and `queryRelease` take an optional `refusal` delivery
(`stage`, `commit`) for a buffered refusal. When neither delivery callback
is present the caller receives the refusal as a return value. With buffered
delivery the operation's own refusal is staged outside admission and
committed only inside a fresh admitted phase of the same operation and input
that reproduces the identical public error. The fresh phase repeats the step
that refused: the read, the plan of step 1, the decision on the same resolution
after a failed or timed-out work, or step 3. For an input refusal, the fresh
phase revalidates the credential and listener and checks eligibility, time,
connection and cancellation. It preserves the input error without consulting
the account mode, grants, project directory or retained records. Before
committing any matching refusal the runner checks the release policy again,
including when credential revalidation itself produced the refusal.
If the fresh decision changes, the runner discards the staged refusal.
The new refusal keeps its own reason. A fresh success becomes
`conflict`/`release_payload_changed`. The release
policy's own refusals (`release_not_eligible`, `release_timed_out`,
`request_cancelled`) are never staged, a query never stages a refusal after it
staged a value, and the work never runs again. A buffered refusal combined with
`expectedCanonical`, or without both functions, is `invalid_request`/`invalid_input`.

**Direct refusal delivery (D3-1e).** HTTP on the API and private socket
supplies a synchronous `refuse` callback. The runner writes an operation
refusal under admission after checking the release policy. An error found
before admission, such as a malformed input, passes a fresh authority,
listener and release check before delivery. A direct read that fails
inside admission can deliver the error in that same phase. MCP can also
supply this callback alongside a buffered refusal. If the fresh decision
differs from the staged result, only the fresh error can be sent. A changed
decision never justifies a second discovery or a second SDK dispatch.
An operation can use the same public reason as a policy failure. The runner
tracks which check raised the error so that equal reason strings cannot
change the delivery path.

A delivered refusal counts as `committed`. A failed attempt to write a
response is terminal, even when the writer threw before sending headers.
The transport closes the connection without attempting a replacement.
An in-memory capture of a DTO has not started a network write. A refused
database admission, a release-policy failure, invalid delivery options or
a failure to stage the envelope can leave a refusal for the adapter to
report if the connection is still usable.

With refusal delivery enabled, cancellation before the runner can verify
an operation refusal leaves the adapter with `request_cancelled`. If final
authority revalidation finds that the listener closed and the release
policy also finds the caller ineligible, the adapter receives
`listener_closed`. This precedence applies only to a closure reported by
the listener boundary itself. Both cases leave the delivery callback unused.

#### Mutation release (D2b-1)

`OperationRunner.mutationRelease` releases a mutation inside admission. The HTTP
adapter (API and unix) calls it with the direct shape and the MCP adapter with
the buffered shape. Mounted mutations cover
[Knowledge content](#knowledge-content-and-approvals-d3-2a), accounts,
roles, agent tokens and provider credentials. `run()` still returns a mutation's
value or error without writing anything; it reads `signal` and
`idempotencyKey` once, before planning, and uses that one snapshot throughout. An error can disclose project state
(`not_found` against `forbidden`, `project_archived`, `request_in_progress`) or
tell a client whether to repeat a write. A transport therefore writes the
success and every refusal of a mutation only through this entry point.

**Scope.** It accepts a mutation with an `admitted` effect and no `acquire`,
with or without `transitions` and `secret`. It also accepts the declared
[`provider` effect](#human-enrollment-and-recovery-d3-1d) without `acquire`.
The [project mutations](#project-and-registration-writes-d3-3) introduce
one exception for preparation. Only `project.create`, `registration.attach`,
`registration.move` and `registration.detach`, and later the operations that
`ACQUIRING_MUTATIONS` in the runner names (the
[project transfers](#project-transfer-d3-10b) among them), may use `acquire`, and only
with an admitted effect and a declared commit point. Any other use of
`acquire` and every `idle` effect give `internal`/`invalid_operation` before
any reservation, parse or handler call.
A read or query passed to `mutationRelease` is `internal`/`invalid_operation`,
as is a mutation passed to `readRelease` or `queryRelease`. The listener
exclusion is checked before the input is parsed, as in `run()`.

**Options.** `eligible`, `connected`, `deadline` and `commit(value)` as for
`readRelease`, a required `refuse(error)`, an optional `stage(value)`, and
`signal` and `idempotencyKey`. The runner captures the callbacks once, before
the first admission, and calls them with the options object as receiver.
`expectedCanonical` and a buffered `refusal` are `invalid_request`/`invalid_input`:
a mutation's release always takes a fresh decision, and its refusal is always
written by `refuse`. Invalid options are returned locally when `eligible`,
`connected`, `refuse` or a finite `deadline` is missing, because nothing can be
written through a callback that was never supplied. Otherwise they are refused
like any other refusal found before admission.

**Every refusal is written inside admission.** `refuse(error)` runs
synchronously inside the admitted phase that establishes the refusal:

- Phase 1: the decision, the reservation, an answer from an existing record
  (conflict, in progress, previous outcome unknown) and a capacity refusal.
  Before an existing record answers, phase 1 decides on the resources stored
  with it, as described under [Idempotency](#idempotency); its denial is the
  answer, and the record is left alone.
- Phase 3: the final check, a changed resolution and a typed refusal of the
  handler before its commit point.
- Refusals found before any admission (malformed input, a malformed key, a key
  on an operation that cannot take one, a missing store or fingerprint key, an
  invalid definition or option): the runner enters one admitted phase,
  revalidates the context and the listener and applies the release policy,
  then writes the refusal. A caller whose context no longer validates receives
  that answer instead.
- Outcomes after the effect (`outcome_unknown`, `cleanup_unconfirmed`, an
  unconfirmed transition, a withheld result): step 5 writes them in its own
  admitted callback after its fresh revalidation and decision. When that
  decision refuses the caller, only the fresh refusal is written, classified
  with the observed effect state.

No phase is entered a second time to reproduce a refusal, no handler runs
again, no key is reserved again, and a resource-specific refusal is never
carried across an admission gap for later delivery. The runner records, per
admitted phase, whether the release policy passed, and recognizes a policy
refusal by its origin (the policy check that threw it), not by its reason.
When revalidation throws before the phase reached its policy check, the policy
is checked before the revalidation's denial is written.

**Release policy.** Phase 1 and phase 3 check eligibility, the deadline, the
connection and the signal on entry, after revalidation; a refusal there has
effect `not_started`, and an owned reservation is given back. Completion
(step 4) never checks the policy and does not depend on caller cancellation:
finalization and the record write complete even when the caller is gone.
Step 5 checks the policy after revalidation. The deadline is checked again
immediately before **every** write: a direct replay, a success and a refusal.
Wherever the release policy reads the clock (the check at the entry of each
admitted phase, the policy check before an early refusal, the policy check
that a phase repeats when revalidation threw before it, and the check before
each write), a clock answer that is not a finite number, a clock that throws
and a clock that returns a thenable are an expired deadline: the policy's own
`release_timed_out`, returned without a write and classified with this
invocation's effect. A thenable is absorbed, so its rejection is never
unhandled. Eligibility is still checked first, so an ineligible caller with a
broken clock receives `release_not_eligible`. A clock that throws or returns a
thenable when the phase first reads it, before its policy check, is an error
of the operation: the phase repeats its policy check, which writes that error
through `refuse` when the clock answers again and returns `release_timed_out`
when it is still broken. `readRelease`, `queryRelease` and `run()` keep their
own clock handling.

**One delivery attempt.** A successful `commit` or `refuse` returns
`committed`. The runner sets its delivery-attempt flag before it invokes either
callback. A throw or thenable returns `commit_failed` to the adapter for local
handling only. The adapter ends or destroys the response as necessary and
writes no further envelope, including from an outer catch. The failure may
have happened before any byte or after a partial write; both are terminal. The
failed callback neither releases nor rewrites a record.

**Returned, never written.** Only a `refused` result may take the adapter's
fallback write outside admission, and only these paths return one: an
admission refused or cancelled before its callback ran, the release-policy
refusals (`release_not_eligible`, `release_timed_out`, `request_cancelled`),
the fixed staging failure `internal`/`release_stage_failed`, and invalid
options without usable callbacks. Each carries this invocation's effect and
retry information. The adapter forwards exactly what the runner returned and
nothing it saved earlier.

**Reservation before answer.** For a fresh, owned attempt refused before its
commit point, the refusing admitted callback releases the reservation
synchronously and only then writes the refusal. A handler must unwind its own
transaction before it throws, and admission opens none, so the release runs
outside any SQL transaction; a handler that leaves a transaction open is a
broken definition. The callback records that it attempted the release, so
`finally` never repeats it. An immediate retry after a confirmed release runs
fresh. Further rules:

- If the refusing callback never ran (its admission was refused), the reserved
  completion path of `finally` releases the reservation, retrying admission
  only while its callback has never run.
- A release that throws or returns a thenable is unconfirmed (decision W). The
  original refusal is still written, and no immediate retry is promised: a
  release can land and then throw with the row already absent, a failed
  `started` write can land and survive as `started` until the next start, and
  a latched fence refuses every later store call.
- A release the store refuses because a transaction is still open (the SQLite
  adapter's `idempotency_in_transaction`) is such an attempted, unconfirmed
  release: the refusal is still written, `finally` does not repeat the release,
  and the record is left to the store's repair at the next start. The runner
  does not fall back to the completion path for it: it cannot tell this refusal
  from any other without trusting a reason supplied by adapter code, and the
  store interface has no transaction predicate.
- Decision Z is unchanged: once the completion callback attempts the final
  write and its repair, it alone owns the record.
- Only an owned attempt is cleaned up. An answer from an existing record leaves
  that record alone.

**The five public fields.** The existing classifier gives every answer
(`defaultRetry`, `categoryFor`, the `OperationError` invariants,
`classifyBeforeCommit`); the status follows the normalized category. The
record column is the durable state the answer leaves.

| Situation | Category / status / reason / retry / effect | Record |
| --- | --- | --- |
| A fresh declared handler throws before its commit point | as `classifyBeforeCommit` gives it, effect `not_started` | the owned reservation is released |
| Input error | as `run()` | none; there may be no reservation |
| Key conflict or request in progress | as `run()` | the existing record is left alone |
| A matching `unknown` record | `outcome_unknown` / 409 / `previous_attempt_outcome_unknown` / `inspect_first` / `unknown`, although this invocation performed no effect | left alone |
| Policy refusal before the effect | `unavailable` / 503 / the policy reason / `none` for `release_not_eligible`, `retry` for `release_timed_out` and `request_cancelled` / `not_started` | an owned reservation is released |
| Fresh denial or policy refusal after a confirmed success | the fresh reason classified with `committed`, retry `none`; `busy` becomes `unavailable` | no change (`completed` for a keyed attempt) |
| The same with an `unknown` effect | `outcome_unknown` / 409 / the classified reason / `inspect_first` / `unknown` | no change |
| The same with `cleanup_unconfirmed` | the fresh reason, retry `inspect_first`, effect `cleanup_unconfirmed` | no change |
| Cleanup unconfirmed | `unavailable` / 503 / `finalization_unconfirmed` / `inspect_first` / `cleanup_unconfirmed` | usually `unknown`; decision Z's failed repair can leave `started`, or a landed `completed` that replays after a reopen |
| Unknown effect | `outcome_unknown` / 409 / the classified reason / `inspect_first` / `unknown` | as the row above |
| Unconfirmed transition | `conflict` / 409 / `transition_unconfirmed` / `none` / `committed` | `unknown` |
| Failed delivery, effect `not_started` or `committed` | `internal` / 500 / `release_commit_failed` / `none` / that effect | neither released nor rewritten by the failure |
| Failed delivery with `cleanup_unconfirmed` | `internal` / 500 / `release_commit_failed` / `inspect_first` / `cleanup_unconfirmed` | unchanged |
| Failed delivery with `unknown` | `outcome_unknown` / 409 / `release_commit_failed` / `inspect_first` / `unknown` | unchanged |
| Replay of a `completed` record: an ordinary denial or a failed delivery | this invocation's `not_started` state | untouched |

Failed-delivery answers are local terminal results for the adapter and are
never written. A failed callback that was reporting a previous-unknown lookup
is a delivery failure of the current invocation. An attempt without a key has
no record, so the contract promises no replay for it.

**Two shapes.** Direct: `commit(value)` writes the released value inside step 5
for a first release, or inside phase 1 for a replay of a `completed` record.
Buffered (`stage`, for MCP):

- The runner captures the canonical DTO before it passes the value to `stage`.
  It keeps the first execution's projection input private: the normalized
  retained ordinary result when there is one, otherwise the actual
  first-release value (also for a secret-bearing operation and for a call
  without a key). For a replay it keeps the validated record evidence (the
  stored resources, result and transitions).
- If the caller's `signal` has already aborted when staging would begin,
  the runner skips `stage` and returns `request_cancelled` with the current
  effect. Otherwise it calls `stage(value)` once outside admission and waits
  until it settles or the signal aborts, whichever comes first. The callback
  may prepare bytes only. There is no restaging or retry of the effect.
- The final phase is a reserved admission without side effects and without
  any store lookup. It repeats the applicable release logic: for an ordinary
  first release the current decision and the comparison of the current
  resolution with the commit point; for an ordinary replay the current **and**
  the historical decision on the stored resources; for confirmed transitions
  `transitionRelease`, with its historical and resulting requirements. It then
  applies the same projector (the first-result projector or the receipt
  projector) and the public allowlist, compares the canonical DTOs, checks the
  deadline and writes synchronously with `commit`.
- A different value is `conflict`/`release_payload_changed`, classified with
  this invocation's effect. A final denial discards the buffer and is written
  by `refuse`, once.
- A rejected `stage` discards the bytes and returns
  `internal`/`release_stage_failed`, classified with this invocation's effect.
  A cancellation during staging returns `request_cancelled` with that effect.
  When the signal aborts while `stage` is pending, the runner returns
  without waiting for it, entering a final phase or writing a response.
  Late settlement causes no admission or write. A completed record remains
  available for an authorized replay.
- Transports call `mutationRelease` outside admission. A caller already
  inside an admitted operation keeps admission if staging is skipped and
  suspends it while staging runs. The SQLite gate checks cancellation before
  immediate re-admission and during a queued wait (D3-1a, C7). A cancelled
  waiter returns without acquiring admission, even while a provider still
  holds the connection. Other waiters sharing its ticket keep their place.
  The last cancellation withdraws the ticket. An abort after the gate grants
  admission does not withdraw that grant.
- The runtime clock is read inside admitted phases. The release deadline
  adds no timer to a pending `stage`, so the final phase applies the deadline
  after `stage` settles. A call without a signal waits for `stage` to settle.
- A replay answered in phase 1 with `stage` projects there; the final phase
  commits it. A record that expires or is replaced during staging cannot cause
  a second reservation or effect, because the final phase reads no record.

Over the fixture store, `runner.mutation-release.test.ts`,
`runner.mutation-release.paths.test.ts` and `runner.mutation-stage.test.ts`
assert the five public fields of each answer, the admitted phase that wrote it
(the fixture admission's flag at the moment of the write), the handler and
staging counts and the record. Over the real SQLite store, the
`mutationRelease` matrix of decision Z in
`src/server/bootstrap/operation-retention.faults.test.ts` and the decision-4
rows in `runner.mutation-release.sqlite.test.ts` assert the five public fields
of every first answer and every retry, the durable record before a reopen and
after its repair, and, at the moment of each write, the real gate's count of
admitted participants. The SQLite suite runs with strict admission and reads
the record through the gate from inside each callback, which shows the
reservation already released when a refusal is written.
`runner.mutation-release.test.ts` and both SQLite suites have a negative
control: a callback called after the runner returned observes no admission. Only SQLite has reopen and repair evidence; the fixture store
has none. The historical decision before a record's answer is covered over
the fixture store for `run()` (`runner.test.ts`) and for the direct and the
buffered shape: a keyed attempt on one project whose resource moved to another
that the caller keeps, for an `unknown`, `reserved` and `started` record, a
fingerprint mismatch against a `completed` record and a `completed` replay,
each with a caller who lost the first project and one who did not. Over the
real store that arrangement is covered for an `unknown` record only, before
and after a reopen. A broken
clock (`NaN`, `Infinity`, a non-number, a throw, a thenable, broken for good or
once) is covered at the entry of phase 1, phase 3, the early refusal, step 5
and the final staged phase, including an ineligible caller.
Two concurrent calls with one key run through the real gate over the fixture
store and over the SQLite store, in both interleavings (the second call meets
the reservation, or the completed record). The suites also cover a failed
delivery of a buffered replay, a secret-bearing staged release whose caller
loses access during staging, option accessors that throw or change their
answer, an `OperationError` whose fields were redefined as accessors, and the
deadline crossed immediately before a final staged refusal.
The C7 tests in `exclusive-connection.test.ts` and
`runner.real-admission.test.ts` use the real gate. They check cancellation
before staging, immediate and queued re-admission, independent cancellation
of shared waiters, and replay after a committed effect with no response.

### Project reads (D2a)

`project.list`, `project.status` and `project.worktrees` are the first product
reads (`src/server/modules/operations/project-reads.ts`). Bootstrap builds them
over three ports and registers them beside `session.describe`. The ports are the
store's project catalog (`projectCatalogReader()`), the process
manager's in-memory placement, and a bounded, coalescing worktree discovery over
the controller's Git reader. Offline, placement is always `stopped`, because no
controller runs managed servers, and the CLI command uses its own Git reader.
The catalog has one exception to write-free reads at the joint cutover.
It records a [first observation of claim expiry](architecture.md#claim-cutover-schema-step-61-integration-branch-only)
so a clock rollback after restart cannot revive an expired claim.

| Operation | Kind | Requirement | Surfaces |
| --- | --- | --- | --- |
| `project.list` | read | `collection(project:read)` | API, unix, MCP (`project_list`), CLI `projects list` |
| `project.status` | read | `project:read` on `project` | API, unix, MCP (`project_status`), CLI `projects status` |
| `project.worktrees` | query | `project:read` on `project`, or on the project of `registration` | API, unix, MCP (`project_worktrees`), CLI `projects worktrees` |
| [`project.wait`](#waits) (D3-3c) | bounded stream | `project:read` on `project` | API, unix, MCP (`project_wait`), online CLI `projects wait` |

The first three operations exclude the worker. The wait also excludes
offline execution. `H` in the dispositions is
the API on TCP and the unix socket, never the worker listener, so the worker path
parser refuses them as `not_found`/`operation_not_found` and the runner refuses
a worker context as `operation_not_registered`. In `legacy` or another unknown
mode no registry is built, so the project paths answer
`not_found`/`operation_not_found` on every listener and only
`session.describe` answers `unauthenticated`/`unknown_mode`; the CLI commands
refuse `unknown_mode`. No transport adds policy: each
one dispatches a registry operation by kind and passes the raw input to its
`parse`.

**Projects and registrations.** A project is a `knowledge_projects` row. Its
registrations are the `projects` rows whose parent it is, sorted by ID. A
project may have none or several. Archived projects are read like active ones
and release their `status`. A parentless registration is its own
`project.list` item with `projectId: null`. Because `projectOf` is `null`, it is
released to full authority only. No project-addressed read reaches it;
`project.worktrees` reaches it by its registration ID, again with full authority
only. A project or registration whose stored ID the contract grammar cannot
carry is left out, as the resolver's listing does, and so are the registrations
of such a project.

**Field allowlists (D5 for these operations).** Every holder of `project:read`
receives the project's `projectId`, `name` and `status`. Each registration has
`registrationId`, `mappingVersion`, `name`, `port`, `phase` and `worktreePath` (running, otherwise
selected, otherwise null), plus `claim`. `project.status` adds `revision`,
`writable` (`knowledge:write` on the project) and `compact`. Its detailed
registrations add `selectedWorktreePath`, `startedAt`, `managedServer` and
`failure`. `failure` is null unless the phase is `failed`. Its `code` names why
the server is not running; a failure the runtime did not classify is `unknown`.
Gated fields are absent, never null, when not released:

- `failure.details`: the short technical detail of the failed start (an exit
  code, a port or the spawn error), redacted and bounded like
  `runtime_logs.read`, only with `logs:read` on the project.
- `repositoryPath`: only with `config:read` on the project.
- `launch` (`executable`, `args`): only with `config:read` on the project.
- `claimHolder` (`kind`, `accountId`) requires `claims:manage` and an
  active claim. A missing account ID stays null. The
  [claim field allowlist](authorization-operation-dispositions.md#claim-fields-at-the-joint-d3-4-and-d3-5-cutover)
  also governs the worktree pin, the holder's own claim details and the
  target of a forced release. No client receives a coordination binding,
  credential, owner string, reason or another holder's expiry.

A parentless `project.list` item has no detail page, so its registration carries
the detail fields and gates itself, except `launch` and `claimHolder`.

The mapping version is a positive safe integer. An older registration
without a recorded version returns `null`. Clients cannot move or detach
it using a guessed version or the project's revision.

`compact: true` returns the summary registration entries. In either form,
`project.status` accepts an optional `afterRegistrationId`. It returns
the first 16 registrations whose IDs sort strictly after that ID in the
requested project. The boundary need not exist. When
`registrationsTruncated` is true, use the last ID returned as the next
boundary. Each page is a new authorized read. A concurrent change can
affect later pages. The boundary conveys no authority over a registration.

`project.worktrees` takes exactly one of `projectId`, for all registrations of a
project, and `registrationId`, for one registration. It
releases per registration `discovery` and the worktree allowlist `path`,
`branch`, `head`, `shortHead`, `detached`, `locked`, `prunable` and `dirty`.
`discovery` is `complete` when every released tree has its status, `partial`
when Git listed the trees but could not read the status of at least one, or
not within the call's status budget of 6 s (its `dirty` is null), and
`unavailable` when the listing failed or was malformed.
Nothing about a cause is released.

`insights: true` adds `insights` to every tree: `lastCommitAt`, `merged`,
`mergedInto` and `isDefaultBranch` of its branch, and `lastLaunchedAt`, the last
start of this registration that the controller recorded from the tree. Null means
unknown, never "no": a client that offers to clean up a tree treats it as in use.
A failed branch read leaves those facts null and the listing as it is.
A detached tree has no branch, so its branch facts are null too.

`afterWorktreePath`, with `registrationId` only, continues one listing after that
tree in Git's order. When `worktreesTruncated` is true, pass the path of the last
tree returned. A tree that Git no longer lists answers
`conflict`/`resource_changed`: start again without it.

**Claim relation.** The relation is `none` without an active claim.
Only the exact coordination session that holds the live claim sees
`own`. Every other reader sees `other`, including a second session of
the same account. Resolve the slot at the phase time and check ownership
again at release. The compact view of `project.wait` uses that same
relation for both its cursor and its reply.

**Bounds.** Page size 1 to 100, default 50; the cursor is the release context's
opaque key cursor (`p:<project>` or `r:<registration>`), at most 512 characters.
Each project releases at most 16 registrations (`registrationsTruncated`), and one
`project.worktrees` call at most 64 worktrees (`worktreesTruncated`). The catalog
refuses more than 1000 projects or 5000 registrations as `internal`, never
truncated. One call lists every repository of the project first, with no status
read. It then assigns its budget of 64 status reads in registration order, so
the first registration's trees come first, and runs `git status` only on the
assigned trees. Trees past the budget are never read and set
`worktreesTruncated`. With `insights` it also reads the branches of each
repository once, for all its trees, next to the listing. Discovery keeps at most
16 distinct listings, 16 distinct branch reads and 64
distinct status reads in flight; the Git reader bounds the output of a listing at
2 MiB. These reads wait behind operational Git commands, so a dashboard cannot
delay a server start. A call
that would exceed a bound starts nothing new and is refused as
`busy`/`discovery_capacity` with retry, as is a call whose Git command admission
is full; neither is reported as a failed discovery. The query bound is 8000 ms,
below the 10 s transport deadline, so slow Git answers
`unavailable`/`query_timed_out` with retry.

**Discovery and release.** Concurrent callers share the one Git listing of a
repository, its one branch read and the one status read of a worktree, while it
is in flight. Nothing is cached after it settles, so every call discovers. A caller's
cancellation detaches only that caller. When the last caller of a shared read
leaves before it settles, the read is aborted: Git command admission drops it
from its queue or stops its process. Release of `project.worktrees`
follows [Queries](#queries) through `OperationRunner.queryRelease`. The commit
runs inside the admitted phase of step 3, after a fresh decision on an unchanged
resolution, as `readRelease` does for reads. A `project` resolution keeps its
version when a registration moves, so the projection also re-reads the project's
registrations in that phase. A registration added, removed, moved (mapping
version) or repointed (repository path) since the plan answers
`conflict`/`resource_changed` and releases nothing. With `stage`, used by MCP,
step 3 decides twice: the first decision projects a value that the SDK buffers
outside admission, and the second re-projects the same work result, requires
the same canonical value and only then writes. Discovery runs once.

**MCP.** Descriptors are explicit, sorted by operation ID and checked against
`registry.idsOn("mcp")`. Their JSON Schemas only advertise input. The decision
deferred from the D1a plan is made: no machine-readable schema lives on the
operation, and its `parse` is the only validation. A project read or query
refusal is a tool result with `isError: true` and the public error. A project
tool's answer is released by that tool alone, never under the
`session.describe` witness, so a change of unrelated authority cannot replace
it, and neither `session.describe` nor the global project list is read for it.
A targeted `project_status` or `project_worktrees` call, and its hidden or
missing refusal, therefore still answers when the installation holds more
projects than the resolver lists.

The SDK decides the protocol first. The request's one SDK pair receives the
body before any project work. Only the SDK's dispatch of that tool's call, with
the arguments it parsed, starts the tool's release, and from then on a refusal
is a JSON-RPC error carrying the request ID. The handler waits for this
request's own answer and runs no application work; the adapter settles an
unanswered handler before SDK disposal. A body the SDK answers without
dispatching the tool, such as a negotiation, protocol-version or parameter
refusal or a notification, runs no project work and is written under the
`session.describe` witness like initialize.

A project read or query uses `refusal` delivery. The SDK envelope is built
outside admission and written inside a fresh phase of the same tool that
reproduces the same error. A successful read is written only after a fresh
`readRelease` of the same tool matches the buffered value
(`expectedCanonical`); a query re-projects it as described above. When that
final decision differs, the request answers a JSON-RPC error whose `data` is the
fresh public error, for example `resource_not_found` after a revocation.
Initialize, tool listing, notifications and `session_describe` remain written under
the `session.describe` witness, captured before SDK dispatch.

**Project resources (D3-1e, row 1.R).** The operations listener advertises
resources without subscriptions. A page of `resources/list` uses one
`project.list` page of up to 50 items, with the same cursor. The first page
includes `worktree-switcher://projects`. Each readable project contributes
status and worktree URIs. Archived projects participate. An unpaired
registration contributes no URI. At the end MCP omits `nextCursor`.
`resources/templates/list` describes the two fixed templates under the
session witness and discloses no project IDs.

Reading the root returns the default first page. Reading
`worktree-switcher://projects/{projectId}/status` or
`worktree-switcher://projects/{projectId}/worktrees` uses the corresponding
operation with the raw project ID. The adapter does not resolve a
registration ID to a project, normalize a URI or interpret a query string.
The SDK must dispatch the request before any project work starts. A targeted
read depends only on that project. The single `application/json` content
item carries the request URI and the operation DTO as JSON text. Listing
and reading repeat the same authorization and projection checks as their
tools, including the final check after SDK staging.

An operation refusal on a resource request goes directly through
`refuse` in the admitted phase. The JSON-RPC error has code `-32000`,
the public reason as its message and the public error as its data.
An unrecognized URI returns `resource_not_found` under the session witness.
For a matching view, the operation validates the raw project ID and can
return `invalid_project_id`. Neither case runs worktree discovery.

**CLI.** `projects list|status|worktrees` share `session describe`'s lock-first
selection: the private socket while a controller owns the lock, otherwise one
offline store under the lock. The CLI validates socket replies against strict
schemas of these DTOs.

**Retired callers (D3-1e, part 2).** The CLI rejects the singular
`project list` before opening the store or contacting the controller.
`/api/identity` and `/api/runtime/read` have no handlers or aliases.
Fixed refusals take precedence on an unknown path. They look at the
request's shape and check no credential:

- A provider cookie gets 401 `invalid_credential` in every mode. In
  `better-auth`, so does a credential of another mode.
- A path that begins with `/api/auth` and is no sign-in route, such as
  `/api/authx`, gets 401 `invalid_credential` in every mode.
- While browser sign-in is mounted, it answers every target that contains
  `auth`, such as `/api/unauthorized`. That is 401 `invalid_credential`, or
  before it a refusal of its own boundary: 400, 403 or 421 for the shape,
  origin or host of the request, and 503 while the database is not available.

Otherwise the API answers 404 `not_found`: the same body whatever the method
or caller, without checking a credential or reading the request body or the
database. An answer on an unknown path therefore says nothing about a
credential. Ask `session.describe` for that.
D3-3b also retires `/api/identity/admin` in favour of `project.create`.

The browser sends every operation through one
[operation client](../src/features/operations/operation-client.ts), which uses
one credential per request. It sends cookies only for a provider session, omits
cookies for bearer and open requests and refuses redirects. The
[project client](../src/features/projects/project-reads-client.ts) checks the actor, mode, listener and full authority in `session.describe`
against the credential. The description can contain only a prefix of visible
projects. The client obtains the catalogue from `project.list`, follows
its cursors and checks the order and uniqueness of projects and registrations.
If a page exceeds the HTTP response limit, the client can request a smaller
page at the same cursor. A targeted read must return the requested project ID.

### Project and registration writes (D3-3)

The API and private socket accept `POST /api/operations/<operation>`.
On `/mcp/operations` replace the dot in the operation ID with an underscore.
The worker listener is excluded. Each
operation accepts a key in transport metadata and retains only its result,
the runner's resource evidence and the usual key metadata. The
[input contract](../src/shared/contracts/project-mutations.ts) rejects a key
inside the input and any unrecognized field.

| Operation | Input | Authority and result |
| --- | --- | --- |
| `project.create` | `name`, optional `registration` | Installation permission `projects:create`. Return `project` and either its first `registration` or `null`. |
| `project.archive`, `project.restore` | `projectId`, `expectedRevision` | `project:manage` on that project. Return the updated `project`. |
| `registration.attach` | `projectId`, `name` and repository settings | `project:manage` on the existing project. Return the new `registration`. |
| `registration.move` | `registrationId`, `expectedMappingVersion`, `destinationProjectId` | `project:manage` on both the registration's source project and the destination. Return the `registration` under its new parent. |
| `registration.detach` | `registrationId`, `expectedMappingVersion` | `project:manage` on the registration. Return `registrationId`, the prior `projectId` (possibly null) and `detached: true`. |

A project summary contains `projectId`, `name`, `status` and `revision`.
A registration summary contains `registrationId`, `projectId`, `name`,
`port` and `mappingVersion`. Neither includes repository paths, worktree
paths, commands, environment settings or other registrations. The project
revision tracks edits to the project. The mapping version identifies the
registration's current association with a project. Neither value can stand
in for the other.

**Operator CLI.** The plural `projects` command prints a JSON result.
Use `projects list` to discover IDs and `projects status PROJECT_ID` for
the project revision and current registration mappings. To continue a
status page, pass `--after-registration-id ID` with or without `--compact`.

| Command | Effect |
| --- | --- |
| `projects create --name NAME [--repository PATH]` | Create a project. With a repository, create its first registration in the same transaction. |
| `projects attach PROJECT_ID --name NAME --repository PATH` | Register another repository on this machine. |
| `projects archive PROJECT_ID --expected-revision N` | Archive the project, keeping its registrations. |
| `projects restore PROJECT_ID --expected-revision N` | Restore the project. |
| `projects move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N` | Change the registration's parent. |
| `projects detach REGISTRATION_ID --expected-mapping-version N` | Remove the registration from this machine. |

With a repository, `create` and `attach` also accept `--port N`, `--preset PRESET`
and, for `godot-web`, `--godot-web-config FILE`. All six writes accept
`--idempotency-key KEY` while the controller owns the lock. The CLI
submits once through the private socket. A lost answer does not trigger
offline execution. With the exclusive lock, the offline CLI refuses a
key before writing. Inspect the result of an uncertain unkeyed write
before repeating it.

**Preparation and delivery.** A fresh attempt starts preparation only
after the runner has authorized it and, for a keyed request, reserved its
key. A replay skips preparation. While the handler waits for Git or a port,
it holds no database admission. The runner rechecks the release policy,
authority and mappings in the admitted phase before the effect. The same
checks precede the delivery of a preparation failure. A superseding refusal
wins and the handler cannot write. The runner releases a valid lease once
on every exit, including a failed admission. If cancellation ends the wait
early, a lease arriving later is released on arrival. A successful attempt
keeps the lease through finalization and transition confirmation.

**Creation.** The first registration shares the project's name. A trimmed
name can use up to 120 UTF-16 code units for a project alone and 80 for
a registration. Repository settings include an absolute `repositoryPath`,
an optional `port` from 1024 through 65535, a `launchPreset` defaulting
to `auto` and optional `godotWeb` settings for an explicit `godot-web`
preset. The operation discovers the canonical repository and selects its
worktree. With no port specified it tries 3000 through 3999 in order.
Managed servers require a free loopback port, including for an explicit
choice. The `none` preset can refer to an external server already listening.
Every preset requires a unique configured port. The probe reserves no port
for a later start. The writer checks path and port again before commitment
and inside the transaction. Creating both rows is atomic.

**Request size.** A Godot Web configuration can include paths, ignore
patterns and command arguments. Its UTF-8 representation can exceed 64 KiB
even when each field fits. The API and private socket accept up to 256 KiB
for `project.create` and `registration.attach`. A classified MCP call of
either tool has another 4 KiB for the JSON-RPC envelope. The other four
mutations keep the default limits. The CLI reads a configuration file
of up to 64 KiB before acquiring the lock. The wire limit applies to
the whole serialized request including the repository settings.

**Changes of parent.** Full authority is required for a registration without
a parent. The source project can be archived. A destination must be active
and different from the source. A move changes only the
`source` mapping and confirms its destination and fresh version. A detach
confirms removal of the `registration` mapping. The runner checks historical
and resulting authority on release and replay. Moving back assigns a new
version, so an earlier move receipt stays ineligible for replay.

**Detach receipts.** As specified under [Expected transitions](#expected-transitions),
the confirmed result of removal is `null`. While a registration with that
ID exists, a replay of the original detach returns `resource_changed` after
the historical permission check. If a later registration with the same ID
is itself detached, the ID is absent again. A caller still authorized for
the original project can replay the original receipt with its original key
and expected mapping version. The receipt describes only that first removal.
It carries no information about the later parent. A replay performs no
write and sends no new notification. Creation and attachment generate IDs
on the server.

**Registration data.** Moving a registration keeps its historical Vault
data with it, as agreed in `ce8aa214`. Its test history and storage samples
also follow the registration. An existing Vault prevents detachment.
Detachment preserves the project, its grants, Knowledge content and Knowledge
history. The existing registration removal cascades still apply to the
registration's own records, including its test runs.

**Lifecycle.** Moving and detaching take the existing lifecycle lock without
waiting. A live or still owned process, pending start, scan or maintenance
operation prevents the change. The caller must stop the server separately.
This keeps a failed change of parent from interrupting a running server.
The writer checks for active claims and pending tests inside admission and
again in the transaction. The controller also checks that test and Godot
Web jobs have finished their cleanup. A terminal test row can still have
an outstanding write. Detaching at that point could delete the row before
the write completes. An active legacy runtime grant or worker binding
must be retired before moving its registration. An old runtime link cannot
assign the new parent. The audit records the change and the upgrade journal
keeps its original entries.

**Remote verification.** The controller and offline CLI also check current
worker receipts before a move or detach. Even after local cleanup, the
worker may still need the local run to record its final report. Until the
receipt itself confirms cleanup or recovery, the registration stays in
place. This preserves the local result that detachment would delete.
If the run no longer identifies a registration, the uncertainty blocks
all moves and detachments. The existing recovery policy verifies audited
reconciliations under the controller lock, outside database admission.
That confirmation lasts for the controller session or offline command
while the assignment, local run ID and recovery evidence remain unchanged.
Collecting a report or acknowledging its delivery preserves the confirmation.
A change to the assignment, run ID, provenance or audit requires a new
assessment.

**Retained size.** A move can return an older registration name longer than
the current input limit. It must fit in 131072 UTF-16 code units and its
JSON string must fit in 224 KiB. That leaves 32 KiB of the 256 KiB budget
for the remaining summary, the two bounded resource slots and transition
evidence. The size check precedes the commit point. New names fit even if
every code unit needs a six-byte JSON escape.

### Knowledge thread write (D2b-2)

`knowledge.create_thread` is the first retained mutation of the new surface
(`src/server/modules/operations/knowledge-writes.ts`, dispositions section 3.8,
row 7.23). Bootstrap builds it over three ports: the store's thread writer
(`SqliteStateStore.knowledgeThreadWriter()`), a total change notification and
an ID generator (`randomUUID`). It imports nothing from the Knowledge module.
The thread and history tables retain old entries. The operation never reads
or writes `knowledge_idempotency`. Reconcile any uncertain legacy write
before switching clients.

| Field | Value |
| --- | --- |
| Kind | mutation, `retain: true`, effect `admitted` with `commitPoint: "declared"`, no `acquire` |
| Resources | `project` from `projectId` |
| Requirement | `allOf(knowledge:write on project, knowledge:read on project)` |
| Surfaces | API, unix, MCP (`knowledge_create_thread`), CLI `knowledge threads create`; `excludedListeners: ["worker"]` |
| Result | `{ thread }` with exactly `id`, `projectId`, `title`, `body`, `revision`, `createdBy`, `createdAt`, `updatedAt` |

**Input.** A strict object `{ projectId, title, body }`; any other field,
`idempotencyKey` included, is `invalid_request`/`unexpected_input`. `projectId`
follows the contract ID grammar (`invalid_project_id`). `title` and `body` are
trimmed and hold 1 to 200 and 1 to 65,536 UTF-8 bytes, as the legacy write does
(`invalid_title`, `invalid_body`). The body's JSON string form,
`Buffer.byteLength(JSON.stringify(body))`, holds at most 192 KiB
(`invalid_body`): an escaped character can take six bytes, and this bound keeps
the retained result below the store's 256 KiB record bound and the released DTO
below the 256 KiB response ceiling. Text with a lone surrogate is
`invalid_text`: it would not survive UTF-8 storage. The SQLite round-trip test
shows every other class unchanged, controls and NUL included.

**Size proof.** `knowledge-writes.test.ts` stores the largest accepted thread
(a body of exactly 192 KiB in JSON form, a title of maximum escaping, a
160-character project ID and author) and checks the stored record against an
upper bound computed from those parts, below 256 KiB, the released DTO against
the response ceiling and the MCP envelope (structured copy plus escaped text
copy) against its own bound.

**Effect.** One admitted phase on the owner's connection:

1. The project's stored status. An archived project is
   `conflict`/`project_archived` with effect `not_started`, before the commit
   point. This is the archived rule of the legacy write, not an authorization
   rule.
2. The author, from the phase's authority (never from input), and its principal
   row, which must exist, be active and have the kind expected for the actor;
   otherwise `internal`/`author_unverified`, effect `not_started`. Then the
   thread ID and the time from the phase clock.
3. `commit()`, outside any transaction: the durable `started` record is never
   written inside the thread transaction.
4. The thread row and its `created` history row in one store transaction. A
   failure of either insert rolls both back; the caller gets the runner's
   `outcome_unknown`, and a keyed retry answers
   `previous_attempt_outcome_unknown` and creates no duplicate.

`finalize` notifies only after a fresh success, with the project ID, through a
total port: bootstrap adapts the controller's scoped Knowledge publisher so that
a throw or a returned promise stays inside the adapter, and offline nothing is
published. A missed refresh never turns a durable thread into an `unknown`
record. A replay notifies nothing.

**Authorship.** `knowledge_threads.created_by` and
`knowledge_history.principal_id` reference `remote_principals(id)`.
[Step 56](auth-phase-p-operator-plan.md) reserves one author for local
operator writes. The shared operation derives the following values from
the current admitted authority.

| Actor | `created_by` / `principal_id` | `authentication_method` |
| --- | --- | --- |
| human | the account ID | `provider_session` |
| agent | the account ID | `agent_token` |
| installation, token mode | `installation` | `installation_token` |
| installation, open mode | `installation` | `none` |
| operator on the private unix socket, including the connected CLI | `operator` | `local_socket` |
| operator with the offline controller lock | `operator` | `local_lock` |

The first four rows retain their existing attribution. The operator's
idempotency namespace stays `operator`. A replay returns the original
author and creates no history event. The offline CLI still refuses keyed
writes. History readers expose the stored principal and method verbatim.
The upgrade's link-attribution query selects project link and unlink events
only, so a thread creation cannot change that attribution.

The runner supplies the admitted actor and listener to `trustedAuthor`.
The operator's `via` and the listener must agree on `unix` or `offline`.
An inconsistent boundary fails with `internal` / `author_unavailable`.
The writer checks the active principal and its kind before crossing the
commit point. A missing or mismatched row fails with `internal` /
`author_unverified`. The same refusal applies to a human or agent claiming
the reserved ID. Authorization still runs through release, including the
checks for socket closure or loss of the offline lock.

**Transports.** Each one releases the mutation through `mutationRelease` and
validates only its own framing:

- HTTP (API and unix): the direct shape. `commit` writes the 200 success (a
  first release and a replay alike; no `replayed` flag is released) and `refuse`
  writes the error envelope, both inside admission. A `refused` result is
  written exactly as returned. On `commit_failed` the adapter ends or destroys
  the response and writes nothing more, also from its outer catch. The key is
  the `Idempotency-Key` request header, a singleton like the other transport
  fields (a duplicate is `invalid_request`), passed to the runner for every
  kind, so a key on a read answers `idempotency_not_supported`. The body
  ceiling is chosen from the validated raw path before the body is read:
  262,144 bytes for Knowledge content writes on API and unix, with default
  ceilings of 65,536 on API and 16,384 on unix. The
  worker listener answers `operation_not_found`.
- MCP: the tool `knowledge_create_thread` with the reserved top-level argument
  `idempotencyKey`, advertised as an optional string. The adapter removes that
  own property before the remaining arguments reach `parse`; a value that is
  not a string is `invalid_request`/`invalid_idempotency_key`. The mutation
  starts only on the SDK's dispatch of that tool's call. A success uses the
  buffered shape: the SDK builds the tool result in `stage`, and the final
  admitted phase writes it. A refusal after dispatch is a JSON-RPC error with
  the request ID, `{"code":-32000,"message":<reason>,"data":<public error>}`,
  built by the adapter without the SDK and written synchronously in `refuse`.
  A mutation tool therefore answers refusals as JSON-RPC errors, unlike the
  read tools, whose refusals are tool results with `isError: true`. Protocol
  errors before dispatch keep their path. The adapter calls `mutationRelease`
  outside admission and passes the request's signal, which the deadline timer
  and the caller's departure abort.
- CLI: see [Mounted CLI boundary](#mounted-cli-boundary-d1a-8b) and below.

**MCP request ceiling.** Every tool shares one path, and the bounded read
precedes parsing, so the outer body ceiling cannot depend on the tool. It is
262,144 bytes plus 4,096 bytes of envelope, counted on the bytes actually
streamed, chunked bodies included. The larger class is decided on the parsed
message against the schemas the pinned MCP SDK uses before it dispatches a tool
call: its strict JSON-RPC request schema (`jsonrpc` `"2.0"`, a string or
integer ID, no other envelope field) and its call-tool request schema (method
`tools/call`, a string tool name, `arguments` an object or absent). A call
that carries task metadata (`params.task`, `{}` included) is not in it: both
schemas accept it, but this server advertises no task capability, so the SDK
refuses it before the tool's handler runs. Only such a call without task
metadata, of a tool whose operation declares a larger ceiling, is in it. Every
other message, a fractional ID, non-object `arguments`, task metadata and a
tool without a declared ceiling included, must still fit 65,536 bytes, else
`payload_too_large`/`request_too_large` before mint and before any SDK or
application dispatch. The classification checks the message's shape only; the
operation's `parse` stays the one validation of its input. The cost: up to 32
in-flight requests of about 260 KiB each before authentication, about 8 MiB
instead of 2 MiB. Existing messages keep the fixed 64 KiB allowance for an
echoed ID. A classified call budgets its own serialized ID, escaped strings
included, against its envelope at SDK send and while collecting.

**CLI.** `knowledge threads create --project ID --title TEXT (--body TEXT |
--body-file PATH|-) [--idempotency-key KEY]` is routed before the legacy
Knowledge parser and its pre-lock handoff check. Option values are opaque: each
flag takes the next argument verbatim. A body file or standard input is read up
to 256 KiB before the lock is taken (`payload_too_large`/`body_too_large`;
invalid UTF-8 is `invalid_body`), and the finite-command output handling is
installed. Selection is lock-first as for `projects`. On the socket the key is
the `Idempotency-Key` header, and an operation-specific decoder accepts boundary
errors (`effect: null`) and mutation errors with a valid effect state, checks
status and outcome invariants, and validates the strict DTO; the read decoder
keeps requiring `effect: null`. A missing or refused socket means nothing was
submitted. Once the request was submitted, a broken socket, a timeout or an
invalid reply is `outcome_unknown`/`admin_outcome_unknown` with retry
`inspect_first`, and the CLI never falls back to offline execution. Offline,
the CLI composes no store and no fingerprint key: a write without a key runs,
and a write with a key answers `unavailable`/`idempotency_unavailable` before
any effect. The operator holds exclusive ownership and every phase revalidates
the lock. An unkeyed write repeated after an ambiguous delivery can create a
second thread; the CLI help says so. A refusal is written to standard error
inside the admitted phase that established it.

The command writes the DTO to standard output only after its outcome is known,
so a failed standard output reports the committed effect, unlike the read
commands' `output_unavailable` with effect `null`. A write that fails
synchronously is, offline, the runner's failed delivery
(`internal`/`release_commit_failed`, effect `committed`); through the socket,
where the controller had answered 200, it is
`unavailable`/`output_unavailable` with effect `committed`. A stream error after
an accepted write is `unavailable`/`output_unavailable` with effect `committed`.
Each case writes one diagnostic to standard error and exits 1; retry is `none`,
since the thread exists. A stream error before any write only sets exit code 1;
the command's own answer is then the one diagnostic.

**Rollback limit.** Schema 55 fences the idempotency record. The thread and
history tables still have no fence triggers. A crash after `started` can leave
the thread absent or present. Startup repair turns a surviving `started`
record into `unknown`. Inspect the thread and history before repeating an
uncertain write. A latched fence refuses both keyed and unkeyed calls.

**Tests.** The runner's own suites cover the complete answer table of
`mutationRelease` with fixture operations. The suites of this operation assert
these rows over the real store and its content tables:

- `knowledge-writes.test.ts`: bounds, round trip and size proof; grants;
  authorship for each eligible actor and rejection of a legacy owner row; a
  stored principal ID outside the ID grammar, refused at the production mint
  for an agent token and a provider session; a success and its replay; invalid
  input and key; denial; an archived project;
  `idempotency_conflict`, `request_in_progress` and
  `previous_attempt_outcome_unknown`; a failed `commit` delivery and a failed
  `refuse` delivery; a fresh denial after a confirmed effect and after an
  unknown effect; an unconfirmed cleanup; replay after revocation and
  archiving; a changed resolution; a failure between the two inserts; reopen
  and replay; a crash after the commit point; notifications; coexistence with
  the legacy readers. The delivery, denial and cleanup rows check the thread
  and history rows and the record before and after a reopen of the store, and
  the answer to the same key after it. Failed reservation,
  `started`, completion and repair writes are covered by the runner's SQLite
  matrices only.
- `knowledge-writes-transports.test.ts`: API, unix, the externally owned admin
  socket and MCP, with the strict MCP request classification, task metadata
  included; cancellation of a pending SDK staging by the deadline and by the
  caller's departure, after which the held SDK send fulfils or rejects late
  with no admission, no write and no unhandled rejection; the MCP server's
  policy replacement and close; the adapters' `commit` and `refuse` writes
  observed inside the real admission gate, with a negative control; and an
  agent whose stored principal ID is outside the ID grammar, refused at the
  mint with and without a key before any reservation or write. The real owner
  shutdown is tested twice on API, unix and MCP. The first case holds the
  accepted request's `response.end`, so its open socket alone keeps the
  listener's close pending; it proves that the store and the controller lock
  outlast the response. The second case lets the response finish and the
  client read it, and the Node listener close; the accepted handler stays
  unsettled outside admission, because the fixture's release waits on a latch
  after its effect, record and delivery, before it returns to the adapter. The
  store stays open and the lock held until the latch opens, then each is
  released once. The negative control is the same shutdown whose listener
  closers only close their Node servers: it closes the store and releases the
  lock under the unsettled handler, so only the owners' explicit join of
  accepted handlers holds them. The cancellation cases exercise the interval
  between the content transaction and completion without stopping the owner.
- The [installed package tests](release-packaging.md) exercise owner shutdown
  in that interval. The test invokes the installed controller's signal handler
  after the thread and its history entry commit, while the keyed request is
  still `started`. The controller must drain and exit cleanly. After restart,
  the same request must replay the original result or report an unknown
  outcome. Neither answer may create a second thread or history entry.
- The cookie POST cases in `http-boundary-conformance.test.ts`, the request
  adapter's cases in `mcp-request-adapter.test.ts` and the CLI cases in
  `src/cli/session-describe.test.ts`.

### Knowledge content and approvals (D3-2a)

D3-2a prepared the content definitions in isolation. The D3-2b
[client switch](auth-phase-p-delivery-plan.md#d3-2-delivery-boundaries)
registers them alongside [thread creation](#knowledge-thread-write-d2b-2).
The [dispositions](authorization-operation-dispositions.md#38-knowledge)
specify the grants for each operation. The table lists the additional
suffixes under `knowledge.`.

| Group | Reads | Retained mutations |
| --- | --- | --- |
| Memory | `memories`, `memory` | `create_memory`, `update_memory`, `approve_memory`, `archive_memory`, `restore_memory`, `supersede_memory` |
| Search and context | `search`, `task_context`, `check_context_export`, `export_context` | None |
| Discussions | `threads`, `thread`, `replies`, `reply` | `create_reply` |
| Tasks | `tasks`, `task`, `task_state` | `create_task`, `task_from_thread`, `update_task`, `update_task_state` |
| Links and history | `relations`, `history` | None |

**Inputs.** Each operation accepts its own strict object. The project ID and
top-level record IDs pass through unchanged. A record ID can contain spaces
and other imported characters. It must contain a non-space character and
fit in 160 UTF-16 code units. Invalid Unicode, extra keys, caller-supplied
attribution and an idempotency key in the application input are refused.
The transport hands the optional mutation key to the runner separately.

| Value | Bound |
| --- | --- |
| Raw input to the content parser | 8 levels of containers, 4,096 values and 524,288 UTF-16 code units across keys and strings |
| Trimmed title, tag, body or description | 200, 80, 65,536 or 65,536 UTF-8 bytes respectively |
| Body or description as a JSON string | 192 KiB |
| Parsed mutation input as JSON | 224 KiB |
| Current task state, including server attribution when stored | 16 KiB, at most 60 distinct sources |
| Supersession history per context page | 8 levels, 50 predecessors and 32 KiB |
| Context or context export | 256 KiB for the whole result |

**Transport limits.** The 11 mutations above and `knowledge.create_thread`
accept up to 256 KiB of request bytes on API and unix. MCP gives these
calls another 4 KiB for framing under the [tool classification rule](#knowledge-thread-write-d2b-2).
The CLI accepts one object through `--json` or `--input-file` (use `-` for
standard input). It enforces the unix ceilings before opening a connection
or taking the lock, including the 16 KiB limit for read inputs. The API and
MCP read request limit stays at 64 KiB.

Among content writes, only `knowledge.update_task_state` needs a larger field allowance on API,
unix and MCP. A state update can cite 60 sources and exceed the usual 128
object fields. Its input admits up to 4,096 fields in eight levels of
containers. A memory write fits the usual limit even with 20 five-field
sources, nine input fields, the MCP key, the `arguments` field itself and
16 other envelope fields (127 in all).
When a message exceeds the default JSON limits, MCP checks
that it is a qualifying tool call and accounts for its arguments separately.
It allows two extra container levels for the envelope and up to 16 fields
outside the arguments. Unknown tools, task metadata and unrelated operations
retain the default limits. The content parser still checks the total value
count and input bytes. The serialized result limit remains 256 KiB.

**Record checks.** A request resolves its project and each primary record
before the service reads content. A replacement has a separate slot.
Both memory revisions must match at supersession. The service validates
citations against the same project and requires delivery evidence to belong
to the task. The read of a task state resolves reply parents and assesses
sources within that project. Reading an archived project is allowed.
Writing to one gives `conflict` / `project_archived`.

The new `knowledge.task_state` result carries `replyThreadIds` as a list
of `{ replyId, threadId }` pairs. Each cited reply with a known parent
appears once, up to 60 distinct sources. Imported reply IDs such as
`__proto__` and `toJSON` travel as string values. The dashboard uses
this list to navigate from a citation to its discussion.

On `knowledge.history`, `previousJson` is the original stored string or
`null`. JSON escaping of a legacy memory and its repository citations can
take a single snapshot past a million characters. The projection preserves
the string without parsing it. Page limits and the transport response
limit still apply, so a valid snapshot may be too large to send.

A memory or task at revision 9,007,199,254,740,991 can still be read or
cited. A mutation that would increment it returns `invalid_request` /
`invalid_input` before the commit point. A stale expected revision still
gives `revision_conflict`.

**Approval.** The caller needs both `knowledge:approve` and `knowledge:read`.
Agents cannot approve. A human must present a fresh provider login.
Installation and local operator authority have the usual exemption. The
approval and its history use the verified principal and the method of that
request. Writing a task state can cite a decision but cannot grant consent.
An approval recorded as `provider_session`, `none`, `local_socket` or
`local_lock` gives `approved_method_not_accepted` in the
[owner consent assessment](knowledge-current-state-design.md#owner-consent-tiers).

**Write and replay.** One synchronous admitted phase verifies the stored
author, validates revisions and prepares the complete result. Before the
declared commit point it checks the public projection and the 256 KiB
retention bound, including the resolved resources. This also applies when
the input is small but the stored record is large. The store writes content
and history in one transaction. A successful fresh write publishes a
project change. The new mutations return `{ value }`. A replay passes
through current authorization and projection without another transaction or
notification. The operations runner owns retention. A legacy
`knowledge_idempotency` entry cannot deduplicate a request on this surface.

For example, approving a legacy memory returns its entire body. Escaped
control characters can take that result over the retention limit even
when the stored text fits the old character limit. In that case the caller
gets `payload_too_large` / `result_too_large` before the write. No approval
or history event is stored. The key is available again. An editor can
replace the body with a smaller one and submit the new revision for
approval.

**Context time.** On MCP the two reads that stage and release one answer
share the display time in `generatedAt`. Each phase still checks access,
session deadlines and content again. A new request gets a new display time.
The context fingerprint excludes that time.

**Markdown context exports.** A displayed task or memory ID uses UTF-8
percent encoding for characters that could change the structure of the
document. Decode it once to recover the stored ID. The same rule covers
supersession history. Generated links encode parentheses in record IDs
so that a closing parenthesis cannot end a link early. A memory link
must identify the record displayed beside it, including in supersession
history. The JSON export keeps the original IDs.

### Knowledge attachments (D3-2c)

The [five attachment operations](authorization-operation-dispositions.md#38-knowledge)
use the installation's [capacity policy](knowledge-evidence.md). Listing and
policy reads require project read access to attachments. A download also
resolves the attachment in that project. An upload and a batch check resolve
the target thread, reply, task or memory under the same project and kind.
A caller with access to two projects gets the same refusal for a missing
target and a target in the other project.

**Upload.** The operation checks the active project, verified author, target,
canonical base64, decoded size, digest and logical quota before publishing
an object. The object can already exist because its name comes from its
SHA-256 digest. Every new attachment record still charges its full size.

After publication, the runner rechecks authority and target resolution and
the operation checks capacity again. Only then can it mark the attempt
started. This marker must survive a rollback of the subsequent metadata
transaction. The transaction repeats the access and capacity checks before
inserting the record. A refusal after publication can leave an unreferenced
object. Its presence proves neither a successful upload nor the right to
download it. A failure after the declared commit point can leave an unknown
outcome. A successful fresh write publishes one project change.

Archiving the project during upload preserves the reason
`project_archived`. Before the commit point the response is a conflict
with effect `not_started`. A refusal inside the metadata transaction
rolls it back. The runner records the attempt as `unknown` and reports
`outcome_unknown` with effect `unknown`.

**Manifest retries.** A batch check needs both attachment permissions.
It reserves no space and writes no retention records. A manifest entry
can name a previous upload key and media type. For each such key the
runner checks only this principal's `knowledge.create_attachment` result.
It checks access to the historical resources as well as the current
resources before using that result. The target must still resolve to the
same project and record. Only a completed upload with matching filename,
media type, digest and byte count can reduce the incoming total. A missing
key counts as new work. No check consults `knowledge_idempotency`.

A reserved or started upload gives `request_in_progress`. If a previous
upload has an unknown outcome, the batch check reports `conflict` /
`previous_attempt_outcome_unknown` with `retry: "inspect_first"` and
`effect: null`. The check itself is a read. Repeating the actual upload
under that key reports `outcome_unknown` with `effect: "unknown"`.
Inspect the saved attachments before deciding whether to send another
upload. A batch that includes retry keys needs the running controller's
retention store. Without it the check gives `idempotency_unavailable`.

The manifest contains no file bytes. A match in a preflight report cannot
replace a keyed upload's full input comparison. A repeated upload must
carry the same input, including the same choice of optional fields.
Retention stores the public attachment metadata and resolved resources.
Downloaded bytes never enter the retained result.

**Download failures.** A missing or foreign metadata row gives
`not_found` / `resource_not_found`. For an authorized download with a
metadata row, an unsafe storage path gives `unavailable` /
`attachment_storage_unsafe`. A missing object, invalid size or digest,
or a mismatch between the file and its metadata gives `internal` /
`attachment_integrity`. Both storage failures omit the path. See
[storage checks and recovery](knowledge-evidence.md#application-operations).

**Transport limits.** The table gives UTF-8 bytes for the input and the
serialized result before MCP framing. The ordinary input limit is 64 KiB
on the API and MCP and 16 KiB on the private socket. A 10 MiB file needs
13,981,016 base64 characters. The upload and download limits leave room
for metadata. A manifest can describe 10,000 files, and the reply can
contain a separate violation for each one.

| Operation | Input | Result |
| --- | --- | --- |
| `knowledge.attachments` | Ordinary | 2 MiB |
| `knowledge.attachment_policy` | Ordinary | 256 KiB |
| `knowledge.check_attachment_batch` | 4 MiB | 8 MiB |
| `knowledge.attachment` | Ordinary | 14,100,000 bytes |
| `knowledge.create_attachment` | 14,100,000 bytes | 256 KiB |

Only the batch input needs a higher field count. Its ceiling of 50,016
allows five fields per entry plus the target, file list and evidence.
Input depth stays at eight. MCP allows another 4 KiB for the request
envelope, so the listener reads at most 14,104,096 bytes before applying
the tool's own limit. Whitespace and JSON escapes count toward this raw
limit and the tool's input limit plus 4 KiB. For uploads and batch checks,
MCP also measures the parsed message serialized as compact JSON. The
arguments must fit the input limit and the rest of the message, including
the request ID, must fit 4 KiB. The SDK response budget accounts for both
the structured result and its escaped text copy.

The API, private socket and MCP listener share two places for large
requests per controller. The list, batch check, download and upload each
hold one until the work and response have both settled. A request that
cannot obtain a place receives `busy` / `listener_capacity`. For example,
two concurrent uploads can temporarily prevent a listing on the private
socket. Small policy reads remain available under the ordinary listener
limits.

Before taking a place, the API and MCP check the credential under the
listener's current authentication policy. The API first resolves a
browser session within its existing request budget. MCP applies this
check before buffering beyond 260 KiB or, for a smaller request, when it
identifies a list, batch check, download or upload. This check creates
no coordination session, records no activity and grants no access to the
operation. After parsing the body the listener checks current credentials
and any presented binding again through the ordinary request path.

The preliminary check needs immediate access to the database. If another
operation holds exclusive access or a waiter is already queued, the
listener can return `busy` / `admission_refused` before allocating a
place. This can happen even with a valid credential and both places
free. Both this refusal and `listener_capacity` return HTTP 503 with
`Retry-After: 1`. Neither starts the upload.

### Account administration (D3-1a)

The four operations in `src/server/modules/operations/accounts.ts` share the
rules in [section 3.11 of the dispositions](authorization-operation-dispositions.md#311-accounts-and-roles).
The runner revalidates the caller and listener and checks the request's
release policy. It then checks the live mode before reading grants,
looking up the target account, reserving a key or replaying a result.
In `open` and `token` it returns `unavailable` / `accounts_not_enabled`,
including for the local operator. Input and key validation keep their usual
precedence. A keyed offline mutation still fails with `idempotency_unavailable`.

In `better-auth`, a human needs installation permission `accounts:manage`.
Both mutations require a login less than ten minutes old. Reads have no
freshness requirement. Agents cannot administer accounts. A local operator
with a live socket or controller lock can act without a provider session.
The worker listener exposes none of these operations.

**HTTP and CLI.** The API and private unix socket accept a POST to the exact
`/api/operations/<operation ID>` path. The CLI uses the socket when a
controller holds the lock. Otherwise it runs under its own controller lock.
The CLI validates the socket reply against the released fields before
printing it. An invalid reply after submitting a mutation leaves its outcome
unknown. The CLI never repeats the request offline. See the
[account commands](authentication.md#manage-accounts-integration-branch).

**MCP.** The adapter exposes `account_create`, `account_disable`,
`account_get` and `account_list` only when the current `session.describe`
witness reports `fullAuthority`. It applies this rule to both listing and
direct calls. An agent's direct call returns the same
`not_found` / `operation_not_found` as an unknown tool, without parsing
account input or accessing a retained result. The installation can discover
the tools in `open` and `token`, where account administration is disabled.
MCP accepts only agent tokens in `better-auth`, so no current MCP caller can
administer accounts.

| Operation | Input | Result |
|---|---|---|
| `account.list` | Optional `limit` from 1 to 20, default 20, and optional `cursor` | `items` in ascending ID order after the cursor, with `nextCursor` or `null` |
| `account.get` | `accountId` | `account` with its summary, stored roles grouped by installation and project, and the account's `adminRevision` |
| `account.create` | `kind` of `human` or `agent` | `account` with a generated ID and active status, without grants, enrollment or credentials |
| `account.disable` | `accountId` | Disabled account ID, kind and status in `account`, plus `changed`, `revokedTokens`, `reclaimedSessions` and `sessionsRemaining` |

A summary exposes `accountId`, `kind`, `status`, `enrollment`, `tokens` and
`tokensTruncated`. Human enrollment reports the provider mapping as
`absent`, `active` or `revoked`. An active mapping can survive disablement.
Agent enrollment is `null`. Up to eight agent tokens appear, active first,
then newest first with descending ID as the tie-breaker. Each entry contains
only `tokenId`, `label`, `status`, `createdAt`, `expiresAt` and `revokedAt`.
Neither read updates usage. Detail includes grants retained on a disabled
account, which confer no authority. The store refuses a detail with more
than 5001 grants. Workers, installation and the reserved operator author
are absent from the list and cannot be selected as accounts.

Both mutations support retained results. In one admitted phase the handler
verifies the audit author and preconditions, records the declared commit
point, then opens an immediate transaction on the same connection. The
transaction rechecks the preconditions and writes the change and its audit
entry together. Both writes must finish synchronously. An asynchronous
store result or an exception after the declared commit point leaves the
outcome unknown. For example, a failed audit insert rolls back the account
transaction, including any token and session changes. The runner has already
recorded the attempt in a separate transaction. Once it records the outcome
as `unknown`, the same key returns `previous_attempt_outcome_unknown` and
cannot execute the write again. Inspect the account before deciding whether
to submit a new request.

A replay still requires current authorization. If a human disables their
own account, the release check can refuse the response after the change
has committed.

**Last administrator.** Disabling the last active human with the installation
`admin` grant fails with `conflict` / `last_admin`. The transaction repeats
the check before changing the status. Only a live local operator can override
it. A project role named `operator` gives no exception. See
[last-admin recovery](authorization-operation-dispositions.md#48-accounts-last-admin-and-lost-admin-recovery).

Disable revokes all active credentials and reclaims up to 4096 provider
sessions across all subjects ever mapped to the account, including revoked
mappings. It preserves grants, mappings and history. `changed` reports the
status transition alone. If `sessionsRemaining` is true, issue another
disable with a new key to continue cleanup. Reusing the first key replays
its original result. A repeat with nothing to clean up adds no audit entry.

### Role administration (D3-1b)

The five operations share the account mode and freshness rules above.
In `better-auth`, a human needs `roles:manage` on the named project for
the three project operations and installation `accounts:manage` for the
two admin operations. The permission to grant `maintainer` on a project
never permits granting installation `admin`. The API and private socket
use `POST /api/operations/<operation ID>`. MCP uses `role_list`,
`role_grant`, `role_revoke`, `admin_role_grant` and `admin_role_revoke`
with the same full-authority discovery and direct-call checks as accounts.
The worker listener exposes none. See the [local commands](authentication.md#manage-roles-integration-branch).

| Operation | Input | Result |
| --- | --- | --- |
| `role.list` | `projectId`, optional `cursor` and `limit` (1 to 20, default 20) | `projectId`, `revision`, `items` and `nextCursor` |
| `role.grant`, `role.revoke` | `projectId`, `accountId`, `role`, `expectedRevision` | `projectId`, `accountId`, `role`, `granted`, `changed` and `revision` |
| `admin_role.grant`, `admin_role.revoke` | `accountId`, `expectedRevision` | Same fields, with `projectId: null` and `role: "admin"` |

The list groups stored grants by account in ascending account ID order.
Each item carries `accountId`, `kind`, `status` and `roles` in contract order.
Disabled accounts retain stored grants without effective authority.
The cursor is the last returned account ID or `null` at the end.
An inherited permission from an installation grant creates no project row.

Pass the revision of the project from `role.list`, or the account's
`adminRevision` from `account.get` for an admin change. Revisions are opaque
strings, either `"0"` or 32 lowercase hexadecimal digits. A mismatch returns
`conflict` / `role_revision_conflict`. With a matching revision, a request
for the current state returns `changed: false` and leaves the revision
unchanged. The result describes the grant at the time of the operation.
An authorized replay can return that earlier result after a later change.

Granting requires an active recipient of the appropriate
[kind](#permissions-and-roles) and, for a project role, an active project.
These checks also apply when the recipient already holds that role.
At 5001 stored grants across all scopes, the next new grant fails with
`conflict` / `role_limit_reached`. A matching grant and a revocation
remain possible at the limit. Revocation can remove stored grants from
a disabled account or an archived project. Removing
the last active human administrator has the same atomic `last_admin`
protection and local operator exception as disabling that account.
Losing the permission to manage roles can prevent release of the response
after a successful self-revocation.

### Agent tokens (D3-1c)

In `better-auth`, the local operator or a freshly signed-in human with
installation `accounts:manage` can issue and revoke agent tokens. The API
and private socket use `POST /api/operations/<operation ID>`. The CLI
uses the [account commands](authentication.md#manage-agent-tokens-integration-branch).
The worker listener has neither operation. MCP tools `account_token_issue`
and `account_token_revoke` follow the same discovery and call rules as
`account_create`. Agents cannot call them. In `open` and `token`, valid
requests return `accounts_not_enabled`.

| Operation | Input | Result |
| --- | --- | --- |
| `account.token_issue` | `accountId`, optional `label` and `expiresAt` | `accountId`, `tokenId`, `expiresAt` and, on first delivery only, `token` |
| `account.token_revoke` | `accountId` and `tokenId` | `accountId`, `tokenId` and `changed` |

The label defaults to `Agent token`. A supplied label takes 1 to 120 UTF-16
code units after trimming and excludes control characters. Omitting
`expiresAt` or passing `null` selects no expiry. Otherwise supply a future
UTC instant in `YYYY-MM-DDTHH:mm:ss.sssZ` form. The token ID is a lowercase
UUID. Account summaries expose the ID and metadata, never the secret.

Issue requires an active agent. The transaction revokes all its active
agent tokens, stores the new verifier and records the audit event together.
Revocation targets one agent token by both IDs. A known revoked token
returns `changed: false` without another audit entry. Unknown tokens,
tokens of another account, worker tokens and owner sessions cannot be
revoked through this operation. Neither operation changes roles.

Keyed issue uses [secret-safe retention](authorization-operation-dispositions.md#43-secret-safe-retention-and-token-delivery).
Only the receipt survives in the retained result. An authorized replay
omits the `token` field, including after expiry, revocation or another issue.
The receipt says nothing about current validity. A caller that lost the
secret must request a new issue. Replacing or revoking a token invalidates
its existing authority as well as future authentication with that token.

### Human enrollment and recovery (D3-1d)

In `better-auth`, the local operator or a freshly signed-in human with
installation `accounts:manage` can enroll or recover an active human.
The [account commands](authentication.md#enroll-or-recover-a-human-account-integration-branch)
use the private socket or the offline controller lock. HTTP uses the shared
operations endpoint. The worker listener serves neither operation. The
MCP tools follow the same full-authority restriction as `account_create`.
Agents cannot discover or call them. In `open` and `token`, valid requests
return `accounts_not_enabled`.

| Operation | Input | Preconditions |
| --- | --- | --- |
| `account.enroll` | `accountId`, `email`, `name`, `password` | No provider mapping history, including revoked mappings |
| `account.recover` | `accountId`, `newPassword`, optional `factors` | The same active subject mapping throughout the change |

Email and name each take 1 to 1024 UTF-16 code units after trimming.
Email is lowercased. Passwords take 12 to 256 UTF-16 code units without
trimming. Recovery ends all sessions of the target and preserves factors
unless `factors` is explicitly `reset`. It cannot enable a disabled account.
Neither operation grants roles or issues a session. Password change and
factor ceremonies remain on the specialized provider routes.

The provider must advertise `localAdministration: "v1"` to handle either
operation. The controller checks that capability before borrowing the
connection for the change. Explicit factor reset also requires
`localFactorReset: "v1"`.

The runner suspends core admission while the provider borrows the same
connection exclusively. The provider hashes the password before opening a
transaction. The following steps keep credential changes and authorization
on that connection.

1. After hashing, check the target and configuration. Within the borrow,
   run the controller's synchronous decision again, including fresh login,
   current permissions, cancellation and release policy. At the declared
   commit point a keyed attempt becomes `started` **outside** the provider
   transaction. A refusal before this point releases the reservation
   before delivery under a fresh guard.
2. At transaction entry check authorization again before the first write.
   Commit the credential, mapping or session and factor changes and the
   audit together. Verify the resulting mapping and configuration before
   commit. A caller recovering their own account loses their session as
   part of the change.
3. Finish the attempt even if the caller disconnects. After the borrow,
   revalidate the caller before releasing the answer. Losing the session
   can produce a refusal with effect `committed`. A failure after the
   declared point without a confirmed result leaves an unknown outcome.

The response and retained receipt both contain exactly `accountId` and
`revision`. Each change gets a random 32-character lowercase hexadecimal
revision recorded in the audit with the trusted author and authentication
method. An authorized replay identifies the original change even if the
password has since changed. Neither the receipt nor the request fingerprint
stores the password, email, name or provider subject in plain text.

The fingerprint covers the whole request, including the password. Its
confidentiality depends on keeping the fingerprint key separate from
exported records. Anyone who obtains both the key and a record and knows
the other input fields can check password guesses without paying the cost
of the provider's password hash. Expiry ends replay eligibility. It cannot
erase records already copied into a snapshot.

### Claims and runtime (D3-4 and D3-5)

The online controller mounts four claims and six runtime operations
together. The API and online unix socket serve all ten. MCP serves the
eight ordinary operations. Neither the worker nor the offline CLI serves
any. The [surface rules](authorization-operation-dispositions.md#34-runtime)
apply to every mode. Schema step 61 retires the legacy issuers before
the controller can accept a new claim.

`createClaimOperations` and `createRuntimeOperations` use the same
registration lifecycle hold. Each fresh mutation holds it through
confirmation. A replay uses the retained result after a fresh decision.
The [runtime inputs](../src/shared/contracts/runtime-operations.ts) name a
registration and optionally its expected mapping version. Start and
switch also require a discovered worktree path. No caller supplies a
holder. Start, restart, stop and switch require `runtime:control` and an
empty slot or the caller's own claim. Force stop requires a human surface
and `runtime:administer`. It leaves the claim intact.

Each runtime mutation declares its commit point. Under the hold, the
adapter checks preconditions before committing and asks for a synchronous
decision immediately before each irreversible step. The slot check uses
that decision's time. A switch moves the claim and selection together
and reports the exact resulting revision before another decision.
A known failure returns a [receipt](../src/shared/contracts/runtime-results.ts)
with the observed process and capacity state. A caller with an uncertain
outcome inspects current state before trying another intent. The read
`runtime.metrics` pages samples under the caller's current project read
access.

A claim reserves the managed server of one registration for one
coordination session. It never starts, stops, moves or selects a server.
The holder is the phase's revalidated coordination session, passed by value
as its complete reference (ID, session generation and binding). No input
names a holder, an owner, a session or a token. The resources are `slot`,
the registration's `project_claim`, and `claim`, one live instance addressed
by registration ID and claim ID (see
[Claims and multi-step effects](#claims-and-multi-step-effects)).

| Operation | Requirement | Commit | Transitions | Excluded listeners |
| --- | --- | --- | --- | --- |
| `claim.acquire` | `allOf(claims:manage on registration, claim_holder_if_claimed on slot, same_project(registration, slot))`, `liveSession` | declared, after the `acquire` preparation | `slot` changed to the new holder | `worker`, `offline` |
| `claim.renew` | `allOf(claims:manage on claim, claim_holder on claim, same_project(slot, claim))`, `liveSession` | declared | none | `worker`, `offline` |
| `claim.release` | as `claim.renew` | entry | `claim` removed, `slot` changed to no holder | `worker`, `offline` |
| `claim.force_release` | `allOf(runtime:administer on claim, same_project(slot, claim))`, `agents: false` | entry | as `claim.release` | `mcp`, `worker`, `offline` |

All four declare `retain`. `claim.force_release` has no offline form in
D3-4: with the controller stopped nothing renews, so every claim ends
within its TTL.

The [shared input contract](../src/shared/contracts/claims.ts) is strict.
Acquire takes `registrationId`, `worktreePath` (an exact absolute path of 1
to 2048 UTF-16 code units without control characters), an optional `reason`
(trimmed, 1 to 240 code units without control characters), `ttlSeconds` (an
integer from 30 to 1800, default 1800) and an optional
`expectedMappingVersion` (a positive safe integer). Renew takes
`registrationId`, `claimId` (the lowercase version-4 UUID the acquisition
issued) and `ttlSeconds` with the same bounds and default. Both releases
take `registrationId` and `claimId`. Any other field, including the legacy
`owner`, `start`, `responseMode`, `force`, `token` and `reservationId`, and
any bound violation is `invalid_request`/`invalid_input`. Acquire and renew
return `{registrationId, claimId, worktreePath, expiresAt}` with `expiresAt`
as ISO 8601 text. Both releases return `{registrationId, claimId,
released: true}`. The holder, the reason and every session fact stay out of
receipts, and the [result decoder](../src/shared/contracts/claim-results.ts)
admits only these keys.

- **Acquire.** `ports.prepare` runs outside admission and returns a verdict
  with a lease that the runner holds through the effect and releases once
  on every path. The bootstrap adapter reads the registration's repository
  in its own admitted phase, lists its worktrees through Git outside
  admission, and accepts only the exact path of a listed worktree that Git
  does not report as prunable; no path is normalized on either side. A
  failed listing is `unavailable`/`worktree_discovery_failed` with `retry`,
  not `conflict`/`worktree_unavailable`, because membership was never
  determined. The verdict is
  answered only in the admitted phase, after the fresh decision. A live holder of another session is refused by the decision as
  `claim_held`/`claim_held_by_another_session`. Before the commit point the
  effect then refuses, in this order: a stale `expectedMappingVersion`
  (`conflict`/`mapping_version_conflict`, compared with the registration's
  current mapping version), an archived parent project
  (`conflict`/`project_archived`), a slot that the caller's session already
  holds (`conflict`/`claim_already_held`), an unreleased legacy reservation
  of the registration (`claim_held`/`claim_held_by_another_session`; every
  unreleased row counts, including one past its legacy expiry, deliberately
  until the cutover) and a
  worktree that the preparation reported unavailable
  (`conflict`/`worktree_unavailable`). Each
  of these refusals is `not_started`. Authorization always uses the
  registration's current parent.
- **Renew.** An archived parent project is `conflict`/`project_archived`. The
  effect reads the live claim again. A read that disagrees with the
  resolution is `internal`/`claim_read_inconsistent` before the commit
  point. The new expiry is `max(current expiry, now + ttl)`, so renewal
  never shortens a claim, and the slot version stays the same.
- **Release and force release.** Both commit at entry, so every refusal is
  the runner's decision. A claim ID that is released, expired, superseded,
  unknown or of another registration, a sibling under the same parent
  project included, does not resolve and is `not_found`/`resource_not_found`
  before any effect. `claim.release` refuses a claim of another session as
  `claim_held`/`claim_held_by_another_session`. On a listener that is
  not excluded, and after the visibility checks (an invisible resource is
  `not_found`), `claim.force_release` refuses an agent as
  `forbidden`/`human_only`; it checks no holder. An
  archived parent project does not block either release, and it does not
  stop expiry.
- **Store answer.** Past the commit point the store's answer must be exactly
  the success that the decision predicted: the requested registration and
  claim, the computed expiry and the slot version. Both releases must
  answer exactly the next version after the resolved one. An acquisition
  over an existing slot row must answer exactly the next version too; a
  registration's first claim may answer any positive version, because the
  store's floor decides it. Renew must answer the same version. An answer that
  contradicts the decision (a refusal such as `not_live`, `another_holder`
  or held by another, another registration, claim, expiry or version, or a
  thenable) is `outcome_unknown`/`claim_store_disagreed` with effect
  `unknown`. A failure that the bootstrap adapter throws instead keeps its
  own reason and is released as `outcome_unknown` with effect `unknown`:
  `claim_clock_reversal` when the write itself refuses a time below the
  slot's clock bound, `unexpected_claim_answer` for a malformed or unknown
  store answer, and `invalid_audit_actor` for an actor it cannot record. A
  plain exception from the store past the commit point is
  `outcome_unknown`/`effect_interrupted`. Before the commit point a failing
  read port is `internal` (`claim_read_failed`, `claim_slot_read_failed` or
  `project_read_failed`) with effect `not_started`. This includes a clock
  reversal caught while resolving the slot or the claim. In that case the
  write never starts. Storage that cannot be used is
  `unavailable`/`database_unavailable` instead. Acquire and renew build
  and decode their receipt before the commit point. A receipt that the
  decoder refuses is `internal`/`invalid_claim_receipt`. Renew refuses a stored claim the contract cannot express as
  `internal`/`invalid_stored_claim`. The SQLite store repeats
  the claim ID, liveness and, except for a forced release, the full holder
  comparison inside its own compare-and-set.
- **Time domain.** Every instant that the claim code reads or stores, the
  clock samples of reads, writes, collection and maintenance and every
  stored time of a slot, is an integer number of milliseconds from 0 to
  `CLAIM_INSTANT_MAX_MS` (9999-12-31T23:59:59.999Z), the last instant a
  receipt can state. Clock samples have no separate, lower ceiling. An
  acquisition or a renewal whose new expiry would pass that instant is
  `internal`/`invalid_clock` before the commit point, and the store refuses
  the same write. Such a refusal has no claim effect and leaves no retained
  result; a keyed call may already have written its idempotency reservation,
  which is given back before the refusal. A live claim therefore stays
  readable, releasable and collectable up to its expiry.
- **Replay.** A release receipt is replayed only while the slot still has
  the empty version that the release confirmed; then it returns the
  historical receipt. Any other slot state is `conflict`/`resource_changed`,
  including another empty version left by a successor that acquired and
  released in between. An acquisition receipt replayed after the claim
  changed hands is `conflict`/`resource_changed` too. Confirmation compares the
  store's returned revision with the resolved slot under the lifecycle
  hold. A successor's revision cannot confirm an earlier effect.

The [session rules](auth-phase-p-sessions-plan.md#claims-and-session-closure)
bound automatic renewal. Ending a session stops renewal and leaves both
the server and the claim alone. A claim stops resolving at expiry.
See [schema step 61](architecture.md#claim-cutover-schema-step-61-integration-branch-only)
for clock persistence, legacy retirement and audit retention.

### Configuration and presets (D3-6)

The online API, operator socket and MCP mount the first 18 operations
of [section 3.5](authorization-operation-dispositions.md#35-configuration)
and `test_preset.list`. The worker and offline CLI exclude all 19.
The [input schemas](../src/shared/contracts/configuration-operations.ts)
address a registration. The [result schemas](../src/shared/contracts/configuration-results.ts)
allow literals only on the three value reads. The
[operator guide](authentication.md#configure-a-registration-integration-branch)
maps tools to grants. On MCP replace the dot in the operation ID with
an underscore. The CLI takes `configuration OPERATION --input-stdin`
and an optional `--idempotency-key KEY` on writes.

All 12 writes take the registration lifecycle hold, resolve the registration
and its claim slot and require the current permission on the parent.
An occupied slot additionally requires the exact holding session and the
pinned worktree. Registration-wide edits use the pinned tree even if a
different tree is selected. A timeout targets its explicit worktree.
The caller cannot supply a reservation ID. An optional
`expectedMappingVersion` guards against a changed parent. After discovery
and before the first write, recheck authority and the slot. The store
validates preconditions before calling the runner's declared commit point,
then commits the revision-guarded update and audit together. Selecting the
current profile while stopped or repeating an unchanged timeout keeps the revision.
A profile operation never starts a process.

Structure writes preserve the literal of each retained variable. In the
stored profile map JSON `null` means declared but unset. Only strings,
including the empty string, reach launches and explicit value reads.
The three structure writes and `config.environment_values_set` accept
`expectedRevision`. Editors send the revision of the snapshot being edited.
The store refuses a mismatch with `revision_conflict` before replacing names
or patching the active profile. Write-only callers can omit the revision.
The value operations accept patches over declared names. They retain
a keyed input digest and a receipt of registration, profile, changed
names and revision. Replay checks current access. Vault metadata contains
only entry names and revisions. The registration's profile payloads stay
sealed during that metadata read.

The value writes and six configuration reads have a 5 MiB allowance on
their respective request or response and share the large-request budget.
Structure and TLS requests allow 64 KiB on all three online transports.
Preset discovery is a query bounded to 64 worktrees, 256 presets and
64 KiB in total. The last returned worktree may contain a partial list
if it reaches the preset limit. Later worktrees are omitted. An empty
list for a returned worktree means discovery found no presets there.
With an exact `worktreePath`, discovery reads only that worktree, wherever it
stands in the listing. An unknown path is `conflict`/`worktree_unavailable`. A
failed listing is `unavailable`/`worktree_discovery_failed` with `retry`, and an
unreadable manifest is `unavailable`/`preset_discovery_unavailable`. These
refusals follow a fresh decision, so a caller without `tests:read` gets
`not_found`/`resource_not_found` for every path.
Concurrent callers may share discovery. Each release
resolves the caller's eligibility and effective timeouts again. The
claim holder can enqueue on its own claimed worktree.
Only full authority may enqueue with a server profile. The
result excludes commands, arguments and environment values.

### Local test runs and the queue (D3-7)

The online API, operator socket and MCP mount the 12 `test_run.*`
operations of [section 3.6](authorization-operation-dispositions.md#36-test-runs)
together with `test_queue.read` and `test_queue.set`. The worker and
offline CLI exclude all 14. The
[input schemas](../src/shared/contracts/test-run-operations.ts) address a
registration or a run. The [result schemas](../src/shared/contracts/test-run-results.ts)
are closed. The [operator guide](authentication.md#run-tests-integration-branch)
maps tools to grants.

**Admission.** `test_run.enqueue` needs `tests:run`, a live coordination
session and, when the registration is claimed, the claim itself. It takes the
registration lifecycle hold, checks the discovered worktree and observes the
source. The declared commit point follows the checks of the claim, preset,
arguments, environment and queue capacity. A caller that holds the claim
passes its ID as `reservationId` and must target the claimed worktree. The run,
its summary and its origin are written in one transaction.

**Dispatch.** An accepted run no longer depends on the request that created
it. The job owner checks authority again before source preflight and
immediately before the spawn, inside its own admission.

| State at enqueue | Required at dispatch |
| --- | --- |
| Registration unclaimed | The same credential, listener and policy, current `tests:run`, the same parent mapping and still no live claim. The coordination session may have ended. |
| Claimed by the caller | All of the above, plus the same live session holding the same claim on the same worktree. Renewing the claim does not matter. |

A failed check ends the run without starting a process and records the source
reason `authorization_refused`. A controller restart
does not resume queued work. It records the run as interrupted.

**Cancellation and takeover.** `test_run.cancel` accepts only the session that
enqueued the run and refuses a finished run before its commit point. The
answer confirms the request. The run finishes after its cleanup. Anyone else
needs `test_run.admin_stop` with `runtime:administer`, as described in
[section 4.7](authorization-operation-dispositions.md#47-administrative-stop-and-inspect).
Both accept an idempotency key. For an administrative stop the key is also the
audit request ID, and the controller generates one when it is absent.

**Finding a run after a lost answer.** `test_run.lookup_intent` takes the
original registration, worktree, preset, arguments and key. It compares them
with the [saved origin](#original-intent) of the run. A new session of the same
credential can look up a run and still cannot cancel it. Changing the parent
mapping hides the intent. `releaseSafe` is true only when this one run has
confirmed cleanup and a durable final record. The outcomes `unavailable` and
`ambiguous` never prove that work has stopped.

**Reads.** `test_run.read` returns the same safe status to every caller with
`tests:read`. It has no command, arguments, directory, environment or output.
`test_run.logs` additionally needs `logs:read` and returns at most 15 KiB of
the newest 200 lines. `truncated` is true when output is missing or may be.
The error code of a run is always `test_error`. The reason codes in the full
status say more about source checks. `test_queue.read` returns counts and
`admissionAvailable`. When that is false, the queue admits no further run
even with free slots, and enqueue answers `unavailable`/`test_queue_blocked`.
`shortRunSlot` is the setting of the
[short-run slot](reservations-and-mcp.md#short-run-slot). `running` includes the
run in that slot, `shortRunning` counts it, and `available` counts regular slots
only. `test_queue.set` takes `limit` and an optional `shortRunSlot`; an omitted
`shortRunSlot` keeps the stored value.
`test_run.admin_inspect` leaves a field out when the caller lacks its permission. `test_run.history_list` may
return up to 1 MiB and shares the large-response budget.
`test_run.wait` delivers at most one event and shares the
[wait limits](#waits) with `project.wait`.

### Storage, capacity, logs, diagnostics and Godot Web (D3-8)

The online API, operator socket and MCP mount twelve operations of
[sections 3.5](authorization-operation-dispositions.md#35-configuration) and
[3.7](authorization-operation-dispositions.md#37-storage-capacity-logs-and-system-reads).
The worker and offline CLI exclude them. The
[input schemas](../src/shared/contracts/system-operations.ts) address a
registration. The [result schemas](../src/shared/contracts/system-results.ts)
are closed. The [operator guide](authentication.md#storage-capacity-logs-and-godot-web-integration-branch)
maps tools to grants.

**Reads.** `storage.read` answers from stored measurements. The controller never
opens a path taken from the request, and an unknown path is `unmeasured`.
`capacity.read` needs `project:read` on any project. Its `used` counts every
slot, while `holders` lists only projects in which the caller has
`claims:manage`. `capacity.detail_read` lists all holders and needs the
installation permission `capacity:read`. `runtime_logs.read` returns at most 400
redacted lines and 64 KiB, the newest first to be kept. `godot_web.status`
leaves out the failure text without `logs:read` and the configuration without
`config:read`.

**Queries.** `diagnostics.mcp` and `directory.browse` work outside admission
and are decided again before release. `runtime_logs.read` is a query as well: it
takes one snapshot of the output, so a server that prints between the decision
and the answer does not turn the answer into a conflict. Diagnostics contain counts, states, the
MCP endpoint and the listen address, never a token, session ID or grant.
Browsing stays below the configured root by real path, and a refusal does not
tell whether a path outside it exists.

**Background work.** `storage.refresh` and `godot_web.rebuild` accept a request
and start the work later. The runner keeps the immutable authority of the
requester. The owner of the work checks it in its own admission: a scan
immediately before it starts, a rebuild immediately before its export enters
the test queue. Until that check, a
revoked credential, a removed grant or a changed parent mapping cancels accepted
work. A queued export is not checked again. The end of the web session does so only when the session held the claim at the request;
for unclaimed work it does not. Archiving the parent project cancels nothing,
and an archived project can still be measured, cleaned and rebuilt; only
`godot_web.configure` refuses it. A refused
rebuild drops only that request. Exports that the running preview starts by
itself continue, because the start of the server authorized them.
Nothing measures storage without a request.

**Deleting a cache.** `storage.cache_delete` removes `.next` below a discovered
Next.js worktree and nothing else. It holds the registration and, once Git
lists the worktree for it, a maintenance permit for that worktree. It refuses while a server of that registration is starting,
running or stopping there, while a claim or reservation pins the worktree, the
caller's own included, while a measurement is pending, and while tests are
queued or running there. Another registration that lists the same worktree and
uses it at that moment refuses the deletion as `worktree_busy`. While the
deletion runs, a start, restart or switch of a server to that worktree, a new
test run, a measurement and a second deletion are refused with the same
reason, whichever registration asks. After these checks the commit point
takes a fresh decision. The directory is examined again and must be the inspected one, and
only then is it removed. A failure after the commit point is
`outcome_unknown`. The audit record names the caller.

**Settings.** `godot_web.configure` follows the rules of the
[configuration writes](#configuration-and-presets-d3-6) and needs a stopped
server. `capacity.set` writes an absolute value and keeps no receipt.
The other four writes accept an idempotency key.

### Event stream (D3-8b)

`POST /api/operations/events.subscribe` with `{}` answers a browser with
`text/event-stream`. Only the API listener serves it. MCP keeps the bounded
waits. Open mode, the installation token, an account cookie and an agent token
use the same route. The [event contract](../src/shared/contracts/event-operations.ts)
defines the frames `ready`, `changed`, `knowledge-changed` and `heartbeat`.
A frame says what to read again and carries no value. There is no revision
and no replay: after each `ready` the client reads everything again.

**Access.** Opening needs `project:read` on any project. The runner decides
that again for every frame, the heartbeat included, and writes the frame in
the admitted phase that decided it. After a revoked credential, an ended
session, a lost last grant, maintenance or shutdown nothing more is written
and the response ends. A frame names only registrations whose current project
the caller may read, and only projects in which it holds `knowledge:read` for
Knowledge changes. A change with nothing for the caller sends no frame.

**Names.** A publisher names the registrations that changed. Output of a
server is the kind `logs` alone, so a client that shows no log reads nothing
for it, and output of a test run is `tests` alone. A detached
registration no longer resolves, so its former project is named instead. A
move names both projects as well, so the side that lost the registration
reads again without seeing its ID. A named project becomes a frame with `all`
and the kind `topology`: the list of registrations changed, and nothing about
the worktrees of those that stay. Named registrations and changes without a
name of one window are separate frames, so an unnamed change never widens a
named one. A stored registration row the resolver refuses, such as an unstamped
one, is withheld from everybody and ends no stream; when registrations cannot
be read at all, the connection of the stream is cut.

**Accepted timing signals.** Two kinds of change reach every subscriber,
without a name:

- changes of the whole controller: the server limit, the test queue setting
  and the detachment of a registration that had no project;
- more than 128 changed registrations, or more than 128 changed projects,
  within one window of 250 ms. They become one frame with `all`: every
  pending kind of the registrations, or `topology` for the projects.

Such a frame can tell a reader that something changed, and of which kind, in a
project it cannot read. It never tells which project or registration. The cut
connection of a controller that cannot read its registrations tells the same.
Knowledge changes have no `all`: more than 128 projects in one window end the
stream.

**Admission.** One change wakes every open stream. The streams take their
decisions one after another, so together they hold at most one place in the
admission queue and cannot fill it for ordinary requests. A stream whose
decision is refused by the queue, for example after 5 seconds behind provider
work, ends. The client connects again and reads after `ready`. The first
decision, which opens a stream, is admitted like any other request.

**Limits.** At most 32 streams are open: 4 for one account, 24 for all accounts
together and 16 for the installation. An agent token shares the four of its
account. A stream above the limit is refused as `busy` /
`too_many_streams`. A stream ends normally after 30 minutes. A client that
does not take a frame at once is disconnected. A client that hears nothing for
more than three heartbeats of 20 seconds opens another stream. An open stream holds no request
slot, no browser slot and no request deadline. Shutdown ends every stream and
waits until each has released its source.

**Coordination.** A subscription is no activity of a coordination session. A
request that presents one is refused with `invalid_coordination_presentation`
before the credentials are resolved. An installation token rotation and the
start of maintenance end all streams.

### DEV Vault (D3-9)

The online API, operator socket and MCP mount the six operations of
[section 3.9](authorization-operation-dispositions.md#39-vault). The worker and
offline CLI exclude them. The
[input schemas](../src/shared/contracts/vault-operations.ts) and
[result schemas](../src/shared/contracts/vault-results.ts) are strict. The
[Vault guide](dev-environment-vault.md) describes keys, formats and errors.

The five project operations address a registration, and its current parent
project decides. The Vault holds no permission of its own. An entry is an
input, not a resource: an unknown one is answered with `vault_entry_not_found`
after authorization, so a refused caller cannot learn which entries exist. No
schema accepts a grant, a proof or an approval.

| Operation | Requirement | Releases |
| --- | --- | --- |
| `vault.list` | `secrets:read` | Entry IDs, names, revisions, times, variable names |
| `vault.read` | `secrets:read` | The same with values |
| `vault.import`, `vault.update` | `secrets:write` | Entry ID, name, revision |
| `vault.audit` | `roles:manage` | Time, operation, actor and entry ID of at most 128 changes |
| `vault.recover_key` | installation `vault:recover`, no agents, fresh login | Three counts |

Variable names in `vault.list` and entry names extend the original disposition.
They let a caller find the right entry without releasing every value.

The two value writes are [secret-bearing](#secret-bearing-operations): the
fingerprint of the input is keyed and the receipt holds the registration, entry
ID, name and revision. They take no claim, because no process reads the Vault.
An optional `expectedMappingVersion` guards against a changed parent. Every
check and every seal precedes the declared commit point. The store then replaces
the row only at the version that was read.

`vault.recover_key` moves every Vault from the previous key to the current one
in one transaction. An interruption leaves all of them under the key they had.
Repeating it is safe, because a Vault that the current key opens is skipped. A
Vault that neither key opens is counted and left unchanged. The operation
returns no plaintext.

`config.read` also lists entry names and revisions. When no key opens the
Vault it answers `vaultEntries: null` and the rest of the configuration stays
readable.

A state sealed by a released version still contains requests, grants and
receipts. The service reads only its entries and audit events, so those records
have no effect on access, also after a restore. The next write drops them. This
is why the Vault no longer consults the controller's restore boundary. Schedules
still do.

The authenticated data of both encryption layers is unchanged and contains the
registration ID, never the parent project's. Moving a registration therefore
needs no new encryption and moves access with it.

### User schedules and exports (D3-10)

The API, operator socket and MCP mount the seven operations of
[section 3.10](authorization-operation-dispositions.md#310-backups-and-exports).
The worker and offline CLI exclude them. The
[input schemas](../src/shared/contracts/user-backup-operations.ts) and
[result schemas](../src/shared/contracts/user-backup-results.ts) are strict.
No input names an owner, a credential or a path. The
[README](../README.md#optional-user-export-schedules) describes use.

| Operation | Requirement | Releases |
| --- | --- | --- |
| `user_backup.overview` | `knowledge:export` and `attachments:read` per item, `schedule_owner` filtering | Policy, allowed projects, target IDs, schedules with their last result |
| `user_backup.status` | As `user_backup.overview` | At most 100 results, newest first |
| `user_backup.save` | Both permissions on the new project and on the schedule's project, `schedule_owner` | Schedule ID, project, version |
| `user_backup.artifact` | Both permissions on the run's project, `schedule_owner` of the run | The project's threads and replies |
| `user_export.recovery_list`, `recovery_preview` | installation `backups:manage` | Execution IDs, states, sizes, times and the confirmation; no owner, project, path or content |
| `user_export.recovery_cleanup` | installation `backups:manage` | Execution ID and bytes |

**Addresses.** A `schedule` resource is a schedule at its version, one
execution, or the vacant place of a new schedule in an existing project. An
execution keeps the project and owner it was accepted with, so its file is
authorized against them whatever the schedule does later. The vacant place
resolves with owner `null`, as an empty claim slot has holder `null`:
`schedule_owner` does not mask it.

**Writes.** The server issues the schedule ID. A save without `scheduleId`
creates a schedule owned by the caller's durable principal. A save with it
needs `expectedVersion` and never changes the owner. `schedule` is a declared
transition: an update reports the new version and project, a create reports the
vacant place unchanged. Both writes are retained and declare their commit
point. Neither takes a claim or a coordination session.

**Stored owner.** The ledger keeps a stored principal and no credential,
session or grant. It is a file beside the database, so an SQLite restore never
rewinds it. At every dispatch and right before every publication, the
controller decides the stored owner on the current grants of that admitted
phase, for `knowledge:export` and `attachments:read` on an active project. A
refusal suspends the schedule with `owner_unavailable`, `permission_lost` or
`project_unavailable`. It never falls back to installation authority. A
suspension lasts until somebody who may save the schedule saves it again. A
save also checks the stored owner, unless it only switches the schedule off.

**Earlier ledgers and restore.** A format 1 or 2 schedule keeps its settings,
history and files and belongs to the account of the same ID. An enabled one is
suspended as `upgraded`; a disabled one stays off. Nothing it stored is
accepted as an authorization. A restore suspends every enabled schedule as
`restored`.

### Project transfer (D3-10b)

The operator socket and the offline CLI mount the three operations of
[section 4.5](authorization-operation-dispositions.md#45-project-transfer-and-import).
The API, MCP and worker listeners exclude them, because the input is an
absolute path on the controller's host. The
[schemas](../src/shared/contracts/project-transfer.ts) are strict. The path
and the bundle's content appear in no result, error, retained record, log or
audit row. [Authentication](authentication.md#move-a-project-between-installations-integration-branch)
lists the commands and the refusal reasons.

| Operation | Input | Requirement | Releases |
| --- | --- | --- | --- |
| `knowledge.project_export` | `projectId`, `directory` | `knowledge:export` and `attachments:read` on the project | Project ID, format, record counts, bytes |
| `knowledge.project_import` | `projectId`, `directory` | `knowledge:import` on the destination | The same, and what was added and already present |
| `project.create_from_import` | `directory` | installation `projects:create` | As the export |

All three are admitted mutations with a declared commit point and an
`acquire`. A bundle can hold 64 MiB of data and a gigabyte of attachments, so
its files are read, checked and written in `acquire`, outside admission.
Reads give the event loop a turn after about ten milliseconds, and the request's
abort ends them. Some steps cannot be split and hold the loop: reading or
parsing the whole project, and the last check with its transaction. Near the
64 MiB limit the longest one measured 0.3 seconds with large records and
3 seconds with 260,000 very small rows. The request's deadline is extended by
ten minutes for a transfer. The admitted effect repeats the checks on the
destination and calls `commit()`, which decides once more. The next step is the
rename of a finished export or the one transaction of an import. A grant
revoked during the copy therefore stops the transfer. An `idle` effect would
also have allowed the wait, but it cannot keep the decision and the
transaction in one admitted phase.

`knowledge.project_import` requires the bundle's own project ID to be the
destination, and an active destination. It adds records that are missing and
overwrites nothing. History comes only with added records. The project's
revision advances once if anything was added, with the caller as the author.
`project.create_from_import` requires that no project or registration has
that ID. It publishes the change of `project.create`, and an import that of a
Knowledge write.

A bundle can carry
[import origins](architecture.md#knowledge-import-origins-schema-step-64-integration-branch-only)
in format 2. They are checked with the bundle and again in the transaction,
grant nothing and are absent from the released counts. The operation inputs and
results are unchanged.

Imported history is attribution. A bundle carries no account, credential,
grant, registration, startup selection, schedule, session, claim or
idempotency record, so no import writes one from it. An imported approval is
[never the owner's consent here](architecture.md#knowledge-project-transfer-and-local-authorship).

| Interrupted | What is left | The same key | A new key |
| --- | --- | --- | --- |
| Export, before the commit point | Nothing. After a killed process, a hidden `.NAME.partial-*` directory beside the destination, which can be deleted | Runs again | Runs again |
| Export, after it and before the rename | As above | `outcome_unknown` | Runs again |
| Export, after the rename | The complete directory | `outcome_unknown` | `export_destination_exists` |
| Import or create, before the commit point | At most attachment objects that no record names | Runs again | Runs again |
| Import or create, after it and before the transaction ends | As above | `outcome_unknown` | Runs again |
| Import or create, after the transaction | The complete import | `outcome_unknown` | Import: everything is `present`. Create: `project_exists` |

The project's row is protected by the [security fence](authentication.md#after-an-unclean-stop-or-a-storage-failure),
as in every change of a project. An import writes it after the bundle's records and their
history. A process killed between that row and the end of COMMIT can leave an
installation that needs `auth fence resume`, which revokes credentials and grants, and
then the upgrade. This interval takes milliseconds, and less than a second for a bundle
near the size limit.

An export is refused in the data and state directories and among the attachment objects,
also through a symbolic link. If another process takes the export's name between the last
check and the rename, a file or a directory with content stays and the answer
is `outcome_unknown` with `transfer_failed`. An empty directory is replaced,
because Node has no rename that refuses to.

A stored result replays under its key in every row that completed. Attachment
objects are named by their content, so a later import reuses them.

### Installation backups and restore (D3-11)

The ten operations of
[section 3.10](authorization-operation-dispositions.md#310-backups-and-exports)
all need installation `backups:manage`. The
[input schemas](../src/shared/contracts/backup-operations.ts) and
[result schemas](../src/shared/contracts/backup-results.ts) are strict. No
result, error, retained record or log line carries a host path, a principal, a
key or the address of the remote repository. The
[README](../README.md#optional-installation-backups) describes use.

| Operation | API, MCP | Socket | Offline CLI | Releases |
| --- | --- | --- | --- | --- |
| `backup.overview`, `monitor`, `remote_status`, `status`, `preview` | yes | yes | no | Copies, requests, schedule, limits; transfers and repository digests in `remote_status` alone |
| `backup.create` | to the destination `default` | also to a path | to a path | The accepted request; offline its end |
| `backup.restore` | from a catalogued copy | the same | from a path | The accepted request; offline its end |
| `backup.remote_reupload`, `remote_retry` | yes | yes | no | Copy ID, state and `retryGeneration` |
| `backup.remote_rebind` | no | no | yes | The new repository's digest and the generation |

**Paths and policy.** `path` from anyone but the local operator is
`forbidden` / `backup_path_not_permitted`, the installation token included.
`--backup-ui-actions` is what the operator of the host allows over the network,
beside the permission: `create` covers `create`, `remote_reupload` and
`remote_retry`, `restore` covers `restore`. Without it the answer is
`conflict` / `backup_policy`. The local operator is not limited by it.

**Stored principal.** A copy and a restore run after their answer. They record
the durable principal (`installation`, `operator` or the account), never a
credential or a session. The principal is decided on again for
`backups:manage`, on current grants and mode, in the admitted phase that starts
the irreversible step. A refusal never falls back to installation authority.

**Restore.** The adapter has three steps, because a controller in maintenance
is no longer eligible to answer:

1. *Accept.* The copy is verified outside admission. The caller is decided on
   for the last time and the request and its handoff are written durably. The
   first of these writes is the commit point. The controller keeps serving, so
   the answer is delivered.
2. *Launch.* The transport reports the answer to `backup.restore` once its
   response has settled, delivered or not. Only the accepted request that was
   answered starts, and once. An answer that has not settled after a minute, or that was a refusal after the commit point, no longer holds it then. One admitted phase then decides on the stored principal, reads the
   authentication policy, which checks the
   [security fence](authentication.md#after-an-unclean-stop-or-a-storage-failure),
   records `maintenance` and closes admission. A refusal ends the request as
   `failed`, nothing stops, and the controller logs `backup.restore_refused`.
3. *Execute.* After the drain the recorded specification alone decides: the
   copy, its manifest hash, the principal and the operation ID. A session or a
   grant that ends during the drain does not stop half a restore. Deployment
   policy is not consulted again, so a replay after a crash can always finish.

| Controller killed | Live data | The next start |
| --- | --- | --- |
| Before the request is written | unchanged | Nothing to do |
| After it, up to the end of the drain | unchanged | The request is `interrupted`; a new key asks again (offline the same one) |
| In `executing`, nothing replaced yet and the copy no longer usable | unchanged | The request is `failed` and the controller starts |
| In `executing` otherwise | the old or the new installation, never a mix | Finishes the restore, then stops at the security fence |

After a restore the controller stays stopped until the operator of the host
runs `auth fence inspect` and `auth fence resume`. Every credential is
invalid, those of the copy included.

The handoff record has format 3. Formats 1 and 2 of released versions are read
and finished by their own rules and never written.

**Status.** Request records are files beside the database, so a restore does
not rewind them. `backup.status` finds a request by its operation ID, or by the
caller's own key for `create` or `restore`. Under a key, full authority is one
principal under its present and former names; an account finds only its own.

**Preview.** `backup.preview` checks every file of the copy in a bounded
process and persists nothing. One check runs at a time; another one, or a
restore, answers `busy` meanwhile. The check and a restore's acceptance may
take as long as `--backup-timeout-seconds` allows, at most an hour, and the
deadlines of the listeners are extended for them. The check ends when its
caller does.

**Offline.** The three offline operations use the same definitions and runner
over no store: the database may be damaged, older or fenced, so its accounts
decide nothing. Authority is the held controller lock, checked at each step up
to the commit point, and the principal is `operator`. A copy that was not
made is an error, never a receipt. A running controller
refuses `remote_rebind` with `conflict` / `backup_offline_required`, and nothing
falls back from the socket to offline.

### Remote verification and the worker protocol (D3-12)

The integration branch mounts the ten operations of
[section 3.12](authorization-operation-dispositions.md#312-remote-verification-and-workers):
the nine of D3-12 and `remote_verification.list`, added after slice E.
The [input](../src/shared/contracts/remote-operations.ts),
[protocol](../src/shared/contracts/remote-verification.ts) and
[result](../src/shared/contracts/remote-results.ts) schemas are strict. The
[operator guide](remote-verification-plan.md#connect-a-worker-integration-branch)
describes setup. The two recovery operations are
[described below](#worker-recovery-d3-12).

| Operation | Requirement | API, MCP | Socket | Worker | Offline CLI |
| --- | --- | --- | --- | --- | --- |
| `remote_verification.submit` | `tests:run` on the project | yes | yes | no | no |
| `remote_verification.list` | `tests:run` on the project | yes | yes | no | no |
| `remote_verification.get`, `get_logs` | `tests:run` on the request's project | yes | yes | no | no |
| `remote_verification.cancel` | `tests:run` on the request's project and `request_submitter` | yes | yes | no | no |
| `worker.register` | installation `workers:manage`, `agents: false`, fresh login | yes | yes | no | no |
| `worker.poll` | `authenticated`, then the two decisions below | no | no | yes | no |
| `worker.report` | `worker:execute` on the attempt's project and `worker_assignment` | no | no | yes | no |

The MCP tools are `remote_verification_submit`, `remote_verification_list`,
`remote_verification_get`, `remote_verification_get_logs`, `remote_verification_cancel` and
`worker_register`, the last one for full authority only. The CLI commands are
`remote-verification submit|list|status|logs|cancel` and `worker register`, on the
online socket. `submit`, `cancel` and `register` are retained under an
idempotency key. `poll` and `report` are not: the protocol's assignment
identity and report sequence serve that purpose.

**Requests.** `submit` takes `projectId`, `workerId`, a full 40 or 64 character
`commitSha` and `presetId`. It refuses `project_archived`,
`worker_unavailable` (unknown, withdrawn or registered for other projects) and
`preset_unavailable`. `get` releases the request, `own`,
`cancellationRequested`, `executionUncertain`, the worker's last contact, the
attempt and the latest report without its logs. `get_logs` releases at most
200 lines of 2,000 characters. No submitter, credential or host path is
released. `cancel` records the request for cancellation; only the worker's
report confirms it. An administrator and full authority may cancel another
principal's request, so an unfinished one can be ended after its submitter lost
the role or the account. A request that an old release stored
and no project took over has no project: full authority only, and `get`
answers `conflict` / `remote_request_unmapped`.

**Listing.** `list` returns the requests of one project that `get` would
release to the same caller: those of every submitter, including agents, old
requests mapped to the project and requests of withdrawn workers. A request
without a project is never listed. Archived projects can be listed too. Like
other reads, one synchronous phase makes a fresh decision, reads and projects
the page.

The input is `{projectId, mine?, workerId?, succeeded?, cursor?}`, strict.
`mine` keeps the current principal's requests; in `open` and `token` mode that
principal is the whole installation. Without `succeeded`, paging reaches every
matching request.

`succeeded: true` is a bounded search for evidence. It looks only at the next 200
requests after the cursor that match the project, `workerId` and `mine`, newest
first across the project's own and mapped old requests, and returns up to 20 of
those that are completed with a successful latest attempt under the current
generation of an active worker. `nextCursor` is set only when a 21st such
request is in the same window. An empty page or a null `nextCursor` says nothing
about older successes. A success is dated history and says nothing about the
worker's present configuration.

The answer is `{items, nextCursor}`, newest first by creation time and ID, with
at most 20 items and no total. Each item has the fields of `get` without
`report` and `workerLastContactAt`. It names no submitter, key, account or
generation. A stored result that does not pass validation fails the read.
`cursor` is the ID of the last request of the previous page. A cursor that
names no request of this project under the same filters is refused with
`invalid_request` / `invalid_cursor`, whether or not the request exists
elsewhere.

**After a lost or uncertain submission.** `submit` can answer 503
`finalization_unconfirmed` or 409 `outcome_unknown`, both with `inspect_first`,
and a later attempt with the same key can answer
`previous_attempt_outcome_unknown`. In these cases, or when no answer arrives,
list the project with `mine` and compare the time, the full commit SHA, the
preset and the worker. Read a candidate with `get`. The list does not tie a
request to an idempotency key, so identical submissions cannot be told apart.
An empty list while the call may still be running proves nothing: list again.
While the record is retained, the same key can keep answering
`previous_attempt_outcome_unknown`; no timeout settles it. Use a new key only
when you decide to submit a new request, never as a blind retry.

The `project.status` read lists a project's workers for `tests:run`: ID, name,
presets, last contact, `connected` (contact within 30 seconds), `ready` (the
executor may take work of the project now) and, with `workers:manage`, the
account.

#### Registration and generations

`register` takes `projectId`, `workerId`, `name`, `presetIds`, and optionally
`accountId` and `replaceExecutor`.

- The **executor** is who the worker acts as: an active agent account in
  `better-auth` (`accountId` is required), the installation in `open` and
  `token` mode (`accountId` is refused). One worker has one executor and one
  name for all its projects.
- `presetIds` states what this project may request. An empty list withdraws
  the project.
- The **generation** advances when the worker is not registered yet or its
  executor changes, which needs `replaceExecutor` (`worker_executor_differs`
  otherwise). A new name, project or preset keeps it. A new generation ends the
  unfinished attempts of earlier ones as `uncertain` and completes their
  requests.
- No operation revokes a worker. Removing its executor's role, disabling the
  account or revoking its token stops it through the decisions below. A fence
  quarantine revokes every worker and advances its generation. Registering a
  revoked worker keeps only the project it names; a replaced executor keeps all.
- A worker serves at most 16 projects with 16 presets each, a project has at
  most 16 workers and an installation at most 64 registered workers with a
  project; revoked and withdrawn ones do not count. A registration writes the
  audit event `remote.worker_registered`.

#### An assignment takes two decisions

`poll` takes `{version: 2, workerId}`. The registration must name the caller's
executor: the agent's account, or the installation for full authority. A human
never executes. Otherwise the answer is `forbidden` /
`worker_not_registered`.

For each candidate request the broker decides two stored facts separately, both
on current grants and mode:

1. the executor holds `worker:execute` on the request's project;
2. the request's stored submitter still holds `tests:run` there.

A candidate that fails either stays pending and the next one is examined. One
poll assigns at most one request. It examines a page of at most 100 candidates,
which rotates so that refused requests cannot block the others, and also
returns at most 100 cancellations. An assignment nobody has reported on stays
assigned and is delivered again, under the same checks: after a lost answer or
a controller restart.

When the installation token rotates or another mode is selected, the pending
requests that `installation` submitted are cancelled, and an assigned one that
the worker has not reported on yet gets a cancellation request. A reported run
goes on. A request submitted between the selection and the restart
stays and is decided under the new mode. Requests of accounts stay in every
mode and are decided at assignment, on the grants the account holds then. The local operator is a submitter of its own only in `better-auth`,
where its requests stay; in `open` and `token` mode it is the installation.

One installation serves a worker ID. The broker binds the ID to its executor, not
to a receipt journal: two controllers that run at the same time with the same ID
and credential can both start an assignment nobody has reported on. The broker
takes the reports of one of them and refuses the other.

#### The rules of a report

`report` takes `{version: 2, workerId, report}`, at most 512 KiB.

- The attempt must belong to the worker, and its generation must still be
  current with the caller as its executor; otherwise `forbidden` /
  `not_assigned`. A withdrawn project or preset does not stop a report; a lost
  `executor` role does.
- The sequence is exactly the next one, up to 8, else `stale_report`. An
  identical repeat of an accepted report is acknowledged; a different one is
  `report_conflict`.
- The local run ID, the executed SHA and the fingerprints never change
  (`invalid_evidence`).
- `running`, `succeeded` and an execution failure need both fingerprints and
  the requested SHA. `succeeded` also needs an `observed_match` source, that
  SHA at the finish and exit code 0.
- A terminal report of an attempt with an executed SHA needs confirmed cleanup
  (`cleanup_unconfirmed`). `cancelled` needs a requested cancellation
  (`cancellation_not_requested`).

At a controller start, an execution without a reported end becomes `uncertain`
until its worker reports again. An assignment without any report stays
assigned. One left by an earlier release becomes `uncertain`.

### Worker recovery (D3-12)

`worker.recovery_inspect` and `worker.recovery_reconcile`
([section 3.12](authorization-operation-dispositions.md#312-remote-verification-and-workers))
release a remote attempt whose cleanup a stopped worker could not confirm. Both
need installation `workers:manage` and exclude every listener, so
`remote-verification inspect` and `reconcile` of a stopped controller are the
only way in. [Offline recovery on Linux](remote-verification-plan.md#offline-recovery-on-linux)
describes use and evidence.

- **Authority** is the held controller lock. No credential is read. A running
  controller refuses with `conflict` / `worker_recovery_offline_required`, and
  the socket is not tried. Reconciling checks the lock again at its commit
  point, after the assessment and immediately before the audit is written.
- **No resource.** The attempt is in the worker's own journal, which the
  resolver does not know, so the input names it.
- **Opening.** Inspection opens the database read-only: no migration, repair
  or write. SQLite may leave an empty `-wal` and a `-shm` file beside it, which
  the next ordinary opening removes when it closes. Reconciling uses the
  ordinary opening. Both stop at the
  [security fence](authentication.md#after-an-unclean-stop-or-a-storage-failure),
  at an unfinished restore and at a schema that needs `upgrade`.
- **Audit.** Version 2 names `operator` / `local_lock`. Version 1, signed by an
  owner session of an earlier release, stays valid. The operator cannot
  repeat it: any operation ID on such an attempt is
  `conflict` / `recovery_operation_conflict`.
- **Release.** The [input](../src/shared/contracts/worker-recovery-operations.ts)
  and [result](../src/shared/contracts/worker-recovery-results.ts) schemas are
  strict. Inspection returns at most 100 attempts, those that can be reconciled
  first, and `truncated`. The operator is on the host, so the retained paths
  are included. Signatures, credential IDs and the digests of host,
  installation and assignment are not. Refusals are fixed codes.

### Commit point

Decision N. The operation definition fixes the commit point through
`effect.commitPoint`. The runner never infers it from what the handler does.

- `"entry"` (or absent): the handler is past its commit point when it is
  invoked. The record becomes `started` in the admitted phase that invokes it.
  Anything the handler throws is `outcome_unknown`, keeping the thrown
  reason.
- `"declared"`: only such a handler gets a `commit()` on its scope. Before it
  calls `commit()`, a typed error keeps its category and reason with effect
  `not_started`, an untyped error is `internal`/`unexpected_failure` with
  `not_started`, and the reservation is released. `commit()` is the only way to
  cross the point. It marks the record `started` and the effect state
  `unknown`. From then on, anything thrown is `outcome_unknown` unless the
  handler settled.
  - For an `admitted` effect, `commit()` is synchronous and runs in the same
    admitted phase as the effect's final decision.
  - For a `provider` effect, `commit()` is synchronous inside the active
    exclusive borrow. The transaction has to start after this decision.
  - For an `idle` effect, `commit()` always re-enters admission and takes a
    fresh decision: revalidated authority, current grants, unchanged
    resolution, request not aborted. Only then does it cross. On a denial it
    rejects with that denial, and the handler cannot cross.
  - A handler that settles without having crossed, including one that
    swallowed a refused `commit()`, is reported as `outcome_unknown` with
    reason `commit_point_not_declared`. A `commit()` after the handler settled
    rejects with `internal`/`effect_scope_closed`.

A malformed `commitPoint` is rejected at registration, and at run time before
anything happens, as `internal`/`invalid_operation`.

Every effect scope also has `transition(slot, result)` (see
[Expected transitions](#expected-transitions)), and the scope of an `idle`
effect has `recheck()` (see
[Claims and multi-step effects](#claims-and-multi-step-effects)).

### Streams

Streams open after an admitted decision. Each event is awaited outside
admission, then authorized, re-resolved and projected in its own admitted
phase. Decision T:

- A failure of construction or of `next()`, a malformed iterator result (not an
  object, a throwing `done` or `value`, a non-boolean `done`) and a projection
  or serialization failure are source failures. The source is disposed once,
  and the stream ends with one sanitized error item.
- A denial ends the stream with one error item and disposes the source.
- Abort of the request signal or the consumer's `return()` settles a pending
  read at once, ends the stream with `done` and disposes the source exactly
  once. `return()` always resolves `{ done: true }`. A read that settles or
  rejects later is ignored and never becomes an unhandled rejection.
- No event is projected or yielded after an abort, a `return()` or a denial.
- A source that finishes by itself is not disposed.
- A source created before a failure in the opening phase is disposed too.
- Disposal is awaited for at most `disposeTimeoutMs` (1 s by default).
  Every disposal failure or timeout is reported to
  `OperationRuntime.observer.streamDisposalFailed` with the operation ID and
  the kind, never the thrown value. A throwing observer changes nothing. A
  disposal failure never replaces or follows a denial and adds nothing after
  the consumer ended the stream. In every other case the stream already ends
  with its one error item.
- The runner provides no `throw()`.

## Idempotency

A mutation accepts an idempotency key only when it declares `retain`, the
runtime has an `IdempotencyStore` and a fingerprint key
(`OperationRuntime.fingerprintKey`, at least 32 bytes, copied at
construction). Without the key, a request with an idempotency key is
`unavailable`/`idempotency_unavailable`; the operation still runs without one.

An operation that declares `retain` accepts only JSON-domain input, with or
without a key (decision V). The raw input passes the strict release serializer
(see [Release and errors](#release-and-errors)). Anything else is
`invalid_request`/`invalid_input` before any admission. `parse` receives the
serializer's canonical copy. The canonical text of that copy is JSON with
object keys sorted by code unit, where `-0` is `0`. Key order therefore never
matters, and a `Date` is never equal to its string. The stored fingerprint is
a keyed digest of the operation ID and that text, `hmac-sha256:v1:<hex>`
(`29cf8fa5` delta 7). [Coordination open](#coordination-authority-d1c-1)
also binds this digest to the server's admission facts. An operation with
the [live-session requirement](#live-session-requirement-d3-4a) binds it to
the complete session reference (ID, session generation and binding) taken
from the phase's revalidated authority, never from client input (D3-4
decision L6). The key namespace does not change, so the record is shared,
but another session never receives the first session's result. The
requirement is decided before the record answers (see below), so the answer
that an authorized second session of the same principal gets for a reused
key depends on the operation:

- a completed `claim.acquire` key: its record's commit-point slot was empty,
  so the decision passes and the fingerprint differs:
  `conflict`/`idempotency_conflict`;
- a `claim.renew` key while the claim is live: the current holder check
  fails first, `claim_held`/`claim_held_by_another_session`; once the claim
  is released or expired the instance no longer resolves,
  `not_found`/`resource_not_found`;
- a `claim.release` key: the record's commit-point resolution still names
  the first session as holder, so the historical ownership check fails with
  `claim_held`/`claim_held_by_another_session`, even when the slot is empty
  by then.

D3-4 decision L6 states only the first answer; the other two follow from
this order and keep its rule that no other session gets the receipt. The
text itself is never stored, and the same input under another key never
matches.
A key on any operation without retention is
`invalid_request`/`idempotency_not_supported`. Without a store it is
`unavailable`/`idempotency_unavailable`. Reads and streams never take a key.

The store holds one record per operation ID, principal and key. The principal
is never caller-supplied:

- human or agent: `account:<accountId>`. Accounts never share keys, so one
  account cannot replay another account's result;
- every installation caller: `installation`. Every operator, on the unix
  socket or offline: `operator`. All callers of these actors share the actor
  and hold full authority over the same data. The same key from two such
  callers is deduplicated, or is a fingerprint conflict, instead of running
  twice.

The first mounted operation that declares `retain` is
[`knowledge.create_thread`](#knowledge-thread-write-d2b-2). The key is never part
of the input: HTTP (API and unix) carries it as the singleton `Idempotency-Key`
request header, MCP as the reserved top-level tool argument `idempotencyKey`,
which the adapter removes before `parse`, and the CLI as `--idempotency-key`,
sent as the header on the socket path. No transport generates a key for the
caller or releases a `replayed` flag: a first release and a replay are
equivalent. Offline, the CLI composes no store and no fingerprint key, so a
keyed write answers `unavailable`/`idempotency_unavailable` before any effect
and an unkeyed one runs; an unkeyed write repeated after an ambiguous delivery
can create a second thread.

The first admission phase writes a `reserved` record with the fingerprint and
the resolved resources. It does this in the same synchronous admitted phase as
the read, so concurrent requests cannot both reserve. The record becomes
`started` at the commit point, not before. It becomes `completed` with the
internal result, or `unknown`, in the completion phase, after the lease was
released. The runner validates and copies every record it reads back. A
malformed record is `internal`/`invalid_idempotency_record`.

A later request with the same key is answered in the first phase. For an
operation without expected transitions, the request is first decided on the
current authority and the current resolution, then the record is read, and
then the request is decided on the resources stored with the record (its
commit-point resolution once started) before the record answers. An operation
with expected transitions reads the record before anything is resolved and
decides on its resources the same way (see
[Expected transitions](#expected-transitions)). A caller who lost access to
what the attempt was authorized against receives that denial, for example
`not_found` when its project is no longer visible. The denial hides the
record's fingerprint, state and result: no conflict, no request in progress,
no unknown outcome and no replay. It does not hide that the key is taken: a
request of the same caller with a key that has no record runs fresh. Keys are
separate per principal and operation, so a caller can observe this only for
its own keys. The rule is in the first phase shared by `run()`
and `mutationRelease`. For `run()` it is a deliberate tightening: a caller who
could still see the current resolution but not the stored one used to receive
the record's answer. Otherwise the request gets:

| Existing record | Answer |
| --- | --- |
| different fingerprint | `conflict`/`idempotency_conflict` |
| `reserved` or `started` | `conflict`/`request_in_progress` |
| `unknown` (unknown effect or unconfirmed cleanup) | `outcome_unknown`/`previous_attempt_outcome_unknown` |
| `completed` | replay, as below |
| none | a fresh run |

A failed store call is any call that throws or returns a thenable (decision W).
The runner owns the reservation before it writes it. If an attempt fails
before its commit point, the runner tries to release the reservation even
when the `reserved` or `started` write threw after committing. A successful
release allows a fresh retry. A live reservation still visible to a healthy
store yields `request_in_progress`. A latched fence blocks access until
recovery.

A storage fault (a latched fence, a full disk) can refuse the last write of an
attempt's record. The runner then remembers in memory, after everything the
attempt does is over, that the attempt still owes this write. The next request
with the same key makes it up inside its own admitted phase, before it reads the
record, with the outcome of a restart: a `reserved` record is deleted and the
request runs fresh; a `started` one becomes `unknown` on its stored resources
and the effect never runs again. A `reserved` record becomes `unknown` too when
its handler may have written something after a refused commit point. If this
write fails as well, the request gets `unavailable`/`database_unavailable` and
reserves nothing. A record that landed as `completed` or `unknown` is left
alone. The runner remembers at most 1024 attempts; a record it no longer
remembers, and a record left by any other failure, wait for the next start.

Decision Z. The completion callback owns the final record of an attempt that
crossed its commit point. If its write throws or returns a thenable, the same
callback tries to write `unknown` at once, before it returns. No other admission runs
between the two writes, so no request can read a `completed` record that the
runner is about to replace. The caller gets `cleanup_unconfirmed` (or
`outcome_unknown` for an effect that failed). When the repair succeeds, an
authorized retry within the retention period gets `outcome_unknown`.
The `finally` block of the runner writes `unknown` only for
an attempt whose completion callback never ran, for example because its
admission was refused. It never writes after the callback ran. If the repair
also fails, the runner stops. A surviving `started` record blocks replay
and becomes `unknown` on restart. If `completed` committed before confirmation
failed, ordinary recovery can preserve it for an authorized replay even
though the original caller received `cleanup_unconfirmed`. If a store
returns a thenable and finishes the write later, that write can land after
the runner's `unknown`. Store adapters must therefore be synchronous and must
not report failure for a write that landed, with the one exception described
under [SQLite idempotency store](#sqlite-idempotency-store-d1b).

A replay is a release of historical data. It requires a fresh decision on the
current authority and current resolution. It is then decided again against
the resources stored with the result. If the original project is no longer
visible to the caller, the answer is `not_found`. If the current resolution
differs from the stored one (moved, deleted and recreated, or changed
relation), the answer is `conflict`/`resource_changed`. Only then is the
stored result projected and released. An operation with expected transitions
replays as described under [Expected transitions](#expected-transitions); a
secret-bearing operation replays its receipt (see
[Secret-bearing operations](#secret-bearing-operations)).

Retained values are JSON-domain: a retained internal result, a secret-bearing
operation's receipt, the resolved resources and the confirmed transitions must
pass the strict release serializer (see [Release and errors](#release-and-errors)):
plain objects and arrays, strings, finite numbers, booleans and `null`. An
operation whose internal result is outside that domain must not declare
`retain`, and every retained operation proves its result's domain and size in
its own tests. The runner normalizes an ordinary result once, when it retains
it, and projects that normalized copy on the first release as well as on every
replay, so the two are equivalent (`-0` releases as `0` both times). A
secret-bearing operation keeps its own first response (see
[Secret-bearing operations](#secret-bearing-operations)); the domain and size
check applies to its receipt. A result the store refuses retains nothing: the
record becomes `unknown` (decision Z).

### SQLite idempotency store (D1b)

The controller's store is `SqliteIdempotencyStore`
(`src/server/modules/operations/adapters/sqlite-idempotency.ts`) over the
step-53 table `operation_idempotency`
(`src/server/infrastructure/sqlite/operation-idempotency-queries.ts`). It runs
on the owner's core connection inside admitted phases, and every call is
synchronous.

- **Copies and decoding.** `put` serializes each value with the strict
  serializer and refuses anything else before any change. `get` bounds the
  stored bytes before it parses them, decodes fresh plain objects and checks
  them against the same domain. A stored value that cannot be decoded is
  `internal`/`invalid_idempotency_record` for that key, never a cache miss.
  Connection, ownership and fence failures pass unchanged.
- **Open transactions.** `put` and `release` refuse before any change while the
  shared connection holds an open transaction
  (`internal`/`idempotency_in_transaction`). Success is durable only at the
  enclosing transaction's commit, so a declared handler must call `commit()`
  outside a transaction of its own.
- **Writes.** A reservation is inserted when the key has no record, or replaces
  an expired one. Later writes are qualified by the owning attempt and the state
  they follow (`started` after `reserved`, `completed` after `started`,
  `unknown` after any state of the attempt) and check the changed row count in
  their transaction. A release deletes only a live attempt of its owner; a
  missing or foreign attempt is a no-op.
- **Retention.** One horizon: 24 hours after the last write of a `completed` or
  `unknown` record, on the runtime clock. `reserved` and `started` records never
  expire while the controller runs. From its expiry instant a record reads as
  absent. A reservation deletes at most 100 expired records; the restart repair
  deletes all of them.
- **Bounds, without early eviction.** At most 1,000 unexpired records per
  principal namespace, 10,000 in all, 16 MiB of stored JSON per principal
  namespace, 64 MiB in all and 256 KiB per record. One namespace therefore
  cannot fill the byte budget of all the others. Each live attempt is charged 256 KiB from its reservation until
  its final write, which replaces the charge with the record's actual size, so
  a completion is never refused for capacity. When a bound is full, a new
  reservation is refused before any change as `busy`/`idempotency_capacity`
  with retry `retry` and effect `not_started`; the handler is not called.
  Updates and owner releases always proceed.
- **The fingerprint key (D6).** 32 random bytes in `<database file>.operation-key`
  beside the database, bound to its canonical path, created through a private
  temporary, a no-replace link and a directory sync, and read through the
  private-storage validators (no-follow descriptor, private parent, owner, one
  link, mode 0600, exactly 32 bytes). Each record stores the key's generation
  (`key_id`, the first 32 hex digits of SHA-256 of `wtc-operation-key-id\0` and
  the key). The key is not in backups, not in the composition returned to
  transports and not in logs.
- **Restart repair.** Once per controller database-owner lifetime, after the
  ordinary admission accepted the store and before any listener starts, in
  one admitted transaction: expired records are deleted, never resurrected;
  unexpired records of another key generation become `unknown` without their
  result, keeping a finite expiry or getting one horizon (kept on later
  starts); then `reserved` records of this generation are deleted and `started`
  ones become `unknown`. An `unknown` record's expiry is never extended. A
  `reserved` record left by a failed release is therefore cleared at the
  next ordinary start with the same key generation. If explicit quarantine
  is needed first, even a surviving `reserved` record becomes `unknown`.
- **Failure classes.** A key failure, or a repair failure local to the records,
  disables only keyed requests (`unavailable`/`idempotency_unavailable`) with
  one bounded diagnostic that names the class and no key, path or message. A
  failed fence, a refused admission (lost ownership) or a file-level failure
  refuses the start as any such store failure does.
- **Offline and socket paths.** The offline CLI composes its runtime without a
  store and key, so it never creates a key or rewrites records; a keyed request
  there answers `idempotency_unavailable`. The unix-socket client composes no
  runtime: a mounted unix mutation runs on the controller's runtime.
- **Key replacement.** Losing or replacing the key file deletes nothing. At the
  next start the records of the old generation become `unknown`; a retry of
  such a key answers `idempotency_conflict` (the new key's digest of the same
  input differs, which signals the key change, not different input) or
  `outcome_unknown` until the record expires, never a fresh run. Rotation is
  replacing the file while the controller is stopped; there is no command.
- **Ordinary confirmation after a crash.** When startup verifies a prepared
  committed epoch, it confirms that transaction without quarantining the
  database. Normal repair and retention still apply. A live `completed`
  record may replay its stored result after authentication, authorization,
  fingerprint, resource and release checks. A surviving `started` record
  becomes `unknown`. Never reconstruct completion from the business effect.
  At schema 55, reservation, start and completion each advance the checkpoint.
  A retry that only reads the retained record leaves the checkpoint unchanged.
- **Explicit recovery.** The quarantine (`auth fence resume`, also after a restore, at a
  target of 53 or more) and `upgrade apply` at such a target turn every
  surviving record that is not `unknown` into `unknown` with one horizon and
  delete expired ones. After either operation a retry of a key that survived in the
  recovered database answers `outcome_unknown` (or `idempotency_conflict`) until
  it expires: never a replay of a pre-recovery result, never a fresh run. A key
  first used after the restored snapshot was taken has no record there and runs
  fresh; operators reconcile effects made after the snapshot before retrying.

A synchronous write can commit before the owner reports a failure in the
post-commit checks or the publication of the confirmed witness. The fence
then rejects further calls on that store, including the runner's attempt to
record `unknown`. In `operation-retention.fence.test.ts` the locked restart
confirms exactly the prepared epoch, the caller retrieves the same completed
result twice, and the effect runs once in total. Restoring an older image
with or without its WAL leaves the newer witness intact and fails with
`epoch`. The fault matrix in `src/server/bootstrap/operation-retention.faults.test.ts`
injects before commit, at an inner statement's image check (the transaction
rolls back) and at the outer transaction's post-commit check for every
transition, then reopens and compares the first caller's answer, the durable
record and the retry's answer.

## Release and errors

Every release point serializes before it checks. This covers success, replay,
each stream event and each error. The serializer accepts only plain objects
(prototype `Object.prototype` or `null`), dense arrays, strings, finite
numbers, booleans and `null`. It rejects a `toJSON` key (own or inherited,
enumerable or not, whatever its value), accessors (also on array indices),
non-enumerable and symbol keys, `__proto__` keys, functions, symbols,
`undefined`, bigints, proxies, typed arrays and every other prototype, cycles,
nesting deeper than 32 and more than 100000 values (decision V). Each property
is read once from its data descriptor. `-0` becomes `0`. The allowlist of
top-level public keys is then checked on the serialized value, so nothing can
change between the check and the release.

Errors are released in the closed five-field shape. `releaseError` also checks
the outcome rules below. A value that fails becomes a generic error that keeps
a known effect state, read only from an own data property.

In collections, `ReleaseContext.filter` and `page` keep an item only when its
project is visible and grants the requested permission and every collection
permission of the requirement. An item without a project is kept for full
authority only. Filtering happens before pagination. The cursor
encodes only the key of the last released item, and no total count is
returned.

Error categories and statuses:

| Category | Status | Category | Status |
| --- | --- | --- | --- |
| `unauthenticated` | 401 | `rate_limited` | 429 |
| `forbidden` | 403 | `busy` | 503 |
| `login_stale` | 403 | `unavailable` | 503 |
| `not_found` | 404 | `internal` | 500 |
| `invalid_request` | 400 | `payload_too_large` | 413 |
| `conflict` | 409 | `gone` | 410 |
| `claim_held` | 409 | `outcome_unknown` | 409 |

Every error carries a machine-readable reason and a retry disposition:
`retry`, `reauthenticate`, `inspect_first` or `none`. It also carries the
effect state: `not_started`, `committed`, `unknown`, `cleanup_unconfirmed`, or
`null` for reads and streams.

The effect state the runner observed always wins (`classify`, `publicError`):

- An effect state of `unknown` is always `outcome_unknown`. The
  `OperationError` constructor normalizes it, and `classify` normalizes it
  again from the fields it reads, so a typed error that already carries
  `unknown` is never released under its own category.
- A handler past its commit point that throws has an unknown outcome. The
  error is `outcome_unknown` whatever was thrown, and the thrown reason is kept.
  Before a declared commit point, `classifyBeforeCommit` applies (see
  [Commit point](#commit-point)).
- `busy` and a `retry` disposition are impossible once an effect began. A
  `busy` after a committed effect becomes `unavailable`.
- A typed error's own effect is used only when the runner observed none
  (`null` or `not_started`).
- An admission refused because the caller aborted is
  `unavailable`/`request_cancelled` with `retry`.
- Unexpected faults are released as `internal`/`unexpected_failure`, or as
  `outcome_unknown` for an unknown effect, without details.

Sanitization is total (decision S). `classify` never returns the thrown value
and never calls a method on it. It reads the fields of a typed error as own
data properties inside a guard and builds a new error. The admission check on
a thrown value is guarded too. Whatever a handler, projector, finalizer or
stream source throws, `run` resolves to a well-formed error, and so do a
replay and every stream error item. `run` never rejects.

## Contract extensions of slice 4

These implement the planned deltas of `29cf8fa5` and the two additions of the
same reply (`intent_origin`; coordination sessions are not part of this).
The mounted query is `project.worktrees` ([Project reads](#project-reads-d2a)).
The [project writes](#project-and-registration-writes-d3-3) use the
preparation and delivery rules above. The first stream is
[`project.wait`](#waits) (D3-3c).

### Queries

Kind `query` (delta 1, review F1). Discovery, hashing and filesystem reads
cannot run inside a synchronous `read`. A query runs in three steps:

1. In one admitted phase: decide, then `plan(input, scope)`, which captures
   synchronously what the work needs.
2. Outside admission: `work(plan, signal)`. A caller that already holds
   admission, which the first phase joined, is suspended through `idle` for
   the work, so other admissions and authentication-provider borrows proceed
   while it waits. The signal aborts on caller
   cancellation (`unavailable`/`request_cancelled`, `retry`) and at the
   deadline (`unavailable`/`query_timed_out`, `retry`). The deadline is
   `OperationRuntime.queryDeadlineMs` (default 30 s); an operation's own
   `timeoutMs` can only shorten it. A result or failure that settles after the
   abort is ignored and never becomes an unhandled rejection.
3. In a new admitted phase (after re-admission, for a suspended caller):
   decide again, require the resolution unchanged
   (`conflict`/`resource_changed`) and the request not aborted, then project
   and release. A failure of the work is released only after this decision,
   so a caller who lost access learns nothing from it.

A query takes no idempotency key. Nothing it does may be an effect.

### Waits

A wait is a `StreamOperation` with `wait: { maxWaiters, timeoutMs(input) }`.
It delivers at most one event, released under the same per-event decision as
every stream event:

- At most `maxWaiters` waits of one operation ID are open per runner. Another
  is `busy`/`too_many_waiters` with `retry`, before admission. A slot is
  released exactly once, however the wait ends, including a refused opening.
- `timeoutMs(input)` must be an integer from 1 to `MAX_WAIT_TIMEOUT_MS`
  (20000), otherwise `invalid_request`/`invalid_wait_timeout`. At the timeout
  the stream ends with `done` and no event.
- After its one event, the stream ends; the next read is `done`.
- On timeout and after the event, the source is disposed as when the consumer
  ends the stream (decision T).

**Delivery of a bounded wait (D3-3c).** A wait exposed through
`waitRelease` must also define a synchronous `wait.answer(input, scope)`.
A raw `stream()` consumer still observes `done` on timeout. A transport
needs a response even in that case. Before calling `answer`, the runner checks
current authority, the original project mapping, the listener, connection,
deadline and cancellation before returning any status or cursor. It
samples again inside the admitted phase, including on timeout. A change
that arrived since the last sample can therefore appear in the answer.
Cancellation ends the wait without a timeout response. MCP prepares the
SDK response outside admission. A fresh admitted decision must reproduce
the same canonical answer before the synchronous network write.

`project.wait` requires `project:read` on its `project` slot. It takes
`projectId`, an opaque `cursor` of 1–128 well-formed UTF-16 code units
without C0, DEL or C1 controls, and optional
`timeoutMs` (default 10000, range 1–20000). It takes no idempotency key.
The input parser rejects any malformed field, including an out-of-range
timeout, with `invalid_request`/`invalid_project_wait`. The runner's
`invalid_wait_timeout` check applies to the duration returned by the
operation after parsing.
The [client procedure](authentication.md#wait-for-a-project-change-integration-branch)
uses a never-issued cursor for the initial observation. Subsequent waits
observe the compact project state, including registrations beyond the
first page. A different project, a launch command or the identity of a
claim holder never contributes to that project's cursor.

The answer carries `projectId`, `epoch`, `cursor`, `retryAfterMs` and
`changed`. Only a change includes `status`, the first compact
`project.status` page. Waiting holds no database admission between
observations. The controller shares its budget of 128 waiters and 64
targets with run waits. A project wait uses the same binding for the
cursor and for the limit of four waits. That binding identifies the
coordination session and its generation when present. Without a session
it identifies the durable principal. The controller epoch changes on
restart, invalidating all previously issued project cursors. A further
limit of 16 simultaneous `project.wait` calls leaves capacity for other
requests on a listener with 32 slots.
The initial observation consumes a slot too. At capacity, even a request
with a new cursor can receive `busy`/`too_many_waiters`.

On API, unix and MCP, only a valid `project.wait` request adds its wait
duration to the usual ten-second request budget. The maximum total is
30 seconds. Time spent receiving the body and obtaining admission counts
toward that total. The body read still has its original deadline. A
normal wait timeout is a successful observation. Exhausting the request
budget is a transport or release failure.

### Expected transitions

Delta 2, review F2. A mutation may list in `transitions` the slots whose
resource its own effect changes or removes, for example the holder relation
of `claim.release` or the mapping of `registration.detach`. Without this, the
release decision on the current resolution would refuse the operation's own
receipt (`claim_not_held`, `not_found` or `resource_changed`).

- Past its commit point and before it settles, the handler reports each
  declared slot's result with `transition(slot, result)`: `unchanged`,
  `removed`, or `changed` with the resulting project (or `null` for no
  project) and relation. A call
  before the commit point is `internal`/`transition_before_commit`, for an
  undeclared slot `internal`/`undeclared_transition`, after settling
  `internal`/`effect_scope_closed`.
- In the completion phase, before the lease is released, the runner confirms
  each report with the resolver. `removed` needs the reference missing;
  `unchanged` needs the same version and project; `changed` needs a new
  version with the reported project and relation. An unreported slot, a
  mismatch or a resolver failure leaves the result unconfirmed: the record
  becomes `unknown` and the caller gets `conflict`/`transition_unconfirmed`
  with effect `committed`.
- The confirmed resolution of each declared slot is stored with a `completed`
  record (`IdempotencyRecord.transitions`, `null` for a removed slot).
- Release and replay resolve the current state, where only a declared slot may
  be missing. They then decide twice: on the resolution recorded at the commit
  point, with the full requirement (historical authority), and on the
  resulting resolution, without predicates on declared slots and without
  requirements on removed slots. Finally the current resolution must equal
  the resulting one: the confirmed result for every declared slot, the commit
  point for every other slot. Any other change, including an unrelated
  concurrent change of an undeclared slot, is `conflict`/`resource_changed`.
  Resolver version changes are never suppressed.
- For an operation with transitions, the idempotency record is read before
  the current resolution, because after the operation's own transition the
  current state legitimately differs from the commit point. Before anything
  about the record is reported (`idempotency_conflict`,
  `previous_attempt_outcome_unknown`, `request_in_progress` or a replay), the
  requirement is decided on the record's own resolution: the admission's,
  or the commit point's once the attempt started. A caller who lost access to
  it gets `not_found`, never a conflict or an unknown outcome.
- The projector receives the commit-point resolution only, so a receipt can
  carry nothing the caller could not see before the effect. Which fields the
  receipt holds stays the operation's choice.
- If the effect failed, the transition is unconfirmed or cleanup is
  unconfirmed, the runner still decides on the commit-point resolution before
  it releases the error.

### Claims and multi-step effects

Delta 3, owner decision `42019833`. The predicate `claim_holder_if_claimed`
holds when the slot's `claim` relation has no holder, or when its holder is
the caller's coordination session (identifier, generation and full binding).
Otherwise it is `claim_held`/`claim_held_by_another_session`. Full authority
is not exempt, and a caller without a coordination session only passes an
absent claim.

- Absence is a resolved fact, never a missing resource. Resource kind
  `project_claim` is the claim slot of one managed registration (D3-4
  decision L1); its identifier is the registration ID. It resolves while the
  registration exists, to the registration's current parent project, or to
  no project for a parentless registration, with a `claim` relation whose
  holder is `null` when no live claim exists.
- Resource kind `claim` is one claim instance, identified by the pair
  registration ID and claim ID. `claim-address.ts` defines the one canonical
  encoding of the pair in the reference ID; any other spelling is
  `internal`/`invalid_resource_reference`. It resolves only while that exact
  instance is live and belongs to that registration, to the registration's
  current parent project, with a `claim` relation that names the holder. A
  released, expired, superseded or unknown claim ID does not resolve, and
  neither does a claim ID presented with another registration, a sibling
  under the same parent project included. A claim is live while
  `now < expiresAt`; at its expiry instant it no longer is.
- The slot's positive versions are never reused for a registration ID;
  version 0 is the exception below. Acquisition, release, force release,
  expiry and a switch with a live claim change the version. Renewal keeps
  the version. The version identifies who holds which worktree, and renewal only
  moves the instant at which it changes to empty, so a background renewal
  cannot invalidate the holder's own operations in flight. While the
  registration continues and the clock does not run backward, a claim that
  appears or ends between phases therefore fails the unchanged-resolution
  rule. A registration without a slot row has version 0, in every
  incarnation of its ID, so version 0 can repeat. When a slot is removed
  with its registration, a floor keeps every later new slot above the
  removed slot's revisions, so the positive versions of a registration
  recreated with the same ID do not repeat them.
- Clock. At the joint cutover the resolver and the effect use the same
  sample within each admitted phase. A later phase samples again.
  The store refuses a time before its lower bound for the slot. The
  [step 61 clock rule](architecture.md#claim-cutover-schema-step-61-integration-branch-only)
  keeps an observed expiry effective across restart.
  A `claim` instance has the constant version 1 for its whole life.
- `same_project` binds the slots to one project: `registration` and `slot`
  for `claim.acquire`, `slot` and `claim` for the other three. A claim of
  another project is `not_found`, even when both are visible.
- The SQLite resolver reads both kinds through an optional claim reader and
  the runtime's clock. Without that reader both kinds stay
  `internal`/`resource_kind_unsupported`, a state reserved for compositions without the adapter.
- The scope of an `idle` effect has `recheck()`: it re-enters admission,
  revalidates authority, reads current grants, re-resolves every resource and
  requires the resolution of the commit point unchanged and the request not
  aborted. A handler calls it while holding the lifecycle coordination (its
  lease from `acquire`), immediately before each further effect, for example
  after the stop inside a restart. It rejects with the denial. A rejection
  that the handler rethrows unchanged past its commit point is released with
  its own category and reason and effect `committed`: the earlier steps
  happened and the refused one never began. The record becomes `unknown`, so a
  retry inspects first. A handler that swallows the rejection and continues
  acts against a denial, which the runner cannot prevent.
- For an operation with expected transitions, `recheck()` past the commit
  point applies the release rules of
  [Expected transitions](#expected-transitions) to the steps so far. It
  decides on the commit-point resolution with the full requirement, then on
  the resulting resolution so far without predicates on declared slots and
  without requirements on slots confirmed removed. A declared slot must be
  unchanged or match the result its handler already reported with
  `transition()`; every undeclared slot must be unchanged. Otherwise it is
  `conflict`/`resource_changed`. A handler therefore reports a step's
  transition before it calls `recheck()` for the next step.

### Aggregates

Delta 4, review F7. `any_project(permission)` holds for full authority,
also on an installation without projects, and for an account that holds the
permission on at least one current, visible project. A grant on a project that
no longer exists does not count, and visibility alone (`secrets` or
`executor` only) does not either. An `admin` passes only when a project
exists. It is decided at every decision point, not by a projector, and it is
independent of `collection`, which allows the call and filters items. A
decision without a project list fails closed with
`forbidden`/`project_list_unavailable`.

### Durable ownership

Delta 5, review F3, decisions `46672ea8` and `fb1567d5`. A stored principal
is an account, `installation` or `operator`. `durablePrincipal(authority)`
records the owner: the account of a human or agent, `operator` for the
operator in better-auth mode, and `installation` otherwise (in open and token
mode the operator and the installation are one principal).

- Resource kind `schedule` carries its owner (relation `schedule`). The vacant
  place of a new schedule carries `null`.
- `schedule_owner` lets an account act only on schedules it owns. Any other
  owner, including `installation` and `operator`, is masked as `not_found`
  before the rest of the requirement, so a foreign schedule looks exactly like
  a missing or invisible one. Full authority manages every schedule.
- `ReleaseContext.owns(owner)` filters listed items by owner before
  pagination: full authority owns every item, an account only its own.

### Remote requests and stored principals

The reserved author in `remote_principals` records who wrote a Knowledge
entry. A history row, an imported author, a local method or a project role
named `operator` cannot establish a trusted requester. Only an admitted
request can supply the authority from which to record that requester.
The two local history methods are ineligible for owner consent.

Delta 6, review F8. Resource kind `remote_request` carries its stored
submitter. `request_submitter` holds when the caller's durable principal is
the submitter, or when the caller holds installation `workers:manage` (a human
`admin`, full authority), otherwise `forbidden`/`not_submitter`. The exception
is the owner's decision of 2026-12-27; an agent cannot hold that permission.

The application authorization interface `decideForPrincipal` (also
`PhaseScope.authorizePrincipal`) decides a requirement for a stored principal
on its current grants, without replacing or changing the caller's context. An
account is evaluated as the kind the grants store records now; an unknown or
disabled account holds nothing and is never allowed. A resource it would need
is masked as `not_found`, and a requirement that needs no grant
(`authenticated`, also with `agents: false`) is
`forbidden`/`principal_unavailable`.

A stored `installation` or `operator` holds full authority only in a mode
whose acceptance table admits that actor kind (`modeAdmitsActor`, read from
`acceptanceTable`): the installation in open and token mode, the operator in
every mode. The mode is checked before any full-authority actor is built. A
stored `installation` in better-auth mode, left over from an earlier mode,
holds nothing and is decided exactly as an unknown account: `not_found` for a
resource it would need, `forbidden`/`principal_unavailable` where no grant is
needed.

A stored principal has no credential, coordination session or provider
evidence, so it never passes a session predicate, `intent_origin` or fresh
login. A requirement with `freshLogin` is never allowed for any stored
principal kind in any mode: masking and every other denial answer first,
then `principal_unavailable` for a principal that holds nothing, and otherwise
`forbidden`/`fresh_login_unavailable`. A requirement with `liveSession` is
never allowed either: after every other denial and after fresh login it is
`forbidden`/`coordination_session_unavailable`. A live full-authority caller stays
exempt from fresh login, and `session.describe` reports it as `exempt`. A
malformed principal is `forbidden`/`invalid_principal`.
`authorizePrincipal` works only while the admitted phase runs synchronously;
afterwards, and in an `idle` effect, it throws `internal`/`phase_closed`.

### Original intent

Delta for OPEN-21. Resource kind `test_intent` carries the saved origin:
principal, credential identifier and generation, project, worktree, preset,
key, the origin digest and its digest version. The runner reads the caller's
credential identity from the context registry; `CurrentAuthority` is
unchanged. `intent_origin` holds when:

- the origin's principal is the caller's durable principal, the credential
  identifier and generation are the caller's, and the origin's project is the
  resource's project: the same project ID, or `null` for both (an intent on a
  parentless resource). Otherwise the answer is `not_found`, masked like a
  missing intent. A new coordination session under the same credential
  passes; a rotated credential or another principal does not, and an operator,
  which has no credential, never adopts an intent;
- the digest version is supported (`INTENT_DIGEST_VERSIONS`, today only 1),
  otherwise `forbidden`/`intent_digest_unsupported`;
- the digest equals `intentOriginDigest(version, origin)`, otherwise
  `forbidden`/`intent_digest_mismatch`. Version 1 is SHA-256 of a JSON array
  binding the other fields. A parentless origin's project is the JSON `null`,
  which no project ID produces (the string `"null"` is encoded as a string),
  so the digest of an origin with a project is unchanged.

An origin states its project explicitly. A missing project, like any value
that is neither `null` nor a non-empty string, makes the relation malformed,
and `intentOriginDigest` refuses it with a `TypeError` rather than encode it
as `null`.

The version 1 digest is defined here, because no existing digest of task
`6d680061` was found in this repository. An adapter that stores intents must
use it, or add a version.

### Secret-bearing operations

Delta 7, review F10. A mutation with `secret: { receipt, projectReceipt }`
must declare `retain`.

- The first response is `project(result)`, which may deliver a secret once,
  for example a token.
- The store keeps only `receiptValue(receipt(result))`: a flat record of at
  most 32 keys whose values are `null`, booleans, safe integers,
  identifier-like strings (no spaces, quotes, slashes or `=`, at most 200
  characters) or arrays of at most 256 such strings or integers. Nothing else
  is retained, not the input and not the result. The fingerprint is a keyed
  digest as for every retained operation.
- A replay is reauthorized as before and returns `projectReceipt(receipt)`,
  checked against the same allowlist. It never returns the secret.
- A receipt that fails the check retains nothing: the record becomes
  `unknown`, the caller gets `cleanup_unconfirmed`, and a retry gets
  `outcome_unknown`.
- The check stops a whole result or nested data from being retained by
  accident. It cannot tell a secret that looks like an identifier from an
  identifier: the operation chooses the receipt's fields.

### Listener exclusion

Owner decision `fb1567d5`. An operation may declare `excludedListeners`. In
open and token mode the dashboard and MCP share the installation actor, so
`claim.force_release` and `runtime.force_stop` exclude `mcp` in every mode.
The claim and runtime definitions also exclude `worker` and `offline`:
`claim.acquire`, `claim.renew` and `claim.release` exclude exactly those
two, as their live-session requirement demands, and `claim.force_release`
excludes `mcp`, `worker` and `offline`, so it is online only.
`events.subscribe` excludes every listener but `api`. The three
[project transfers](#project-transfer-d3-10b) exclude `api`, `mcp` and `worker`.

The human-only rule for `claim.force_release` is enforced in two ways,
depending on the mode. This applies the existing decision `fb1567d5` and is
not a new decision. In better-auth mode it is enforced by identity:
`agents: false` together with `runtime:administer`. In open and token mode it
is enforced by surface only. The `api` and `unix` listeners are admitted;
`mcp`, `worker` and `offline` are excluded. The reason is that in those modes
every caller with installation authority on the API listener is the same
actor as the dashboard.

- `OperationRegistry.availableOn(id, listener)` and `idsOn(listener)` let a
  transport register only what it may serve. An unknown ID is not available.
- The runner refuses an excluded listener as
  `not_found`/`operation_not_registered` before it parses the input, using
  the listener recorded when the context was minted. Every admitted phase
  checks the revalidated listener again.

## Accepted deviations

The independent review in `ad5ac74a` assessed these choices of the first
implementation.

| Deviation | Status |
| --- | --- |
| Any credential in open mode is rejected | Accepted: stricter and safe. |
| Worker assignment binds session and account | Replaced by D3-12. An assignment binds the executor, an agent account or the installation, and the generation of the worker's registration, not a session. See [registration and generations](#registration-and-generations). |
| `conflict`/`resource_changed` when a resolution changes between phases | Accepted: stricter and safe. |
| A changed coordination session is `unauthenticated` | Accepted: stricter and safe. |
| `outcome_unknown` uses status 409 | Accepted with this note: generic clients must not retry it as a 503. |
| Visibility requires `project:read` | Replaced by decision M: any active role makes a project visible. |
| `worker_attempt` resource kind | Accepted with this note. |
| Cancellation before the effect | Accepted with this note: `unavailable`/`request_cancelled`, `retry`, effect `not_started`. |
| Failed finalization is `cleanup_unconfirmed` | Accepted with this note. |
| An agent on a fresh-login requirement is `forbidden` | Correct. |
| Agent tokens on the better-auth TCP API | Correct. |
| Run-origin comparison as a replacement for the I1 original-intent lookup | Wrong as stated; see below. |
| Retention rule as a complete idempotency contract | Wrong as stated; replaced by [Idempotency](#idempotency). |
| Idempotency records outside the security fence (D1b) | Applies only to schemas 53 and 54. [Step 55](architecture.md#idempotency-fence-schema-step-55-integration-branch-only) adds all three triggers. |
| Operator thread writes attributed as `installation` with method `none` (D2b-2) | Historical through schema 55. [Step 56](auth-phase-p-operator-plan.md) distinguishes new local writes. |

The `run_originating_session` predicate only compares the caller's
coordination session with the run's recorded origin session and full binding.
It is the rule for ordinary cancel from the originating session. It is **not**
the I1 original-intent lookup. That lookup is the `intent_origin` predicate
(see [Original intent](#original-intent)); the query operation that uses it is
not implemented.

Older `installation` / `none` history can describe either an anonymous
open-mode write or a local operator write. The upgrade preserves both
fields because those records cannot distinguish the two origins.

From schema 55, ordinary opening refuses a database rolled back past an
acknowledged completion while the later witness remains in place. Explicit
restore can recover only records present in the snapshot. The
[SQLite idempotency store](#sqlite-idempotency-store-d1b) describes how
quarantine and upgrade invalidate those records and when protection expires.

## Unmounted guard

`unmounted.test.ts` enforces decision U over a fixed inventory: every source
file under `src`, `packages`, `scripts` and `tests`, plus these root files:
`eslint.config.mjs`, `next-env.d.ts`, `next.config.ts`, `playwright.config.ts`,
`playwright.e2e.config.ts`, `postcss.config.mjs`,
`vitest.auth-provider-proof.config.ts`, `vitest.config.ts`,
`vitest.https.config.ts`, `vitest.integration.config.ts`,
`vitest.provider-administration.config.ts` and
`vitest.remote-recovery.config.ts`. Build and dependency trees (`node_modules`, `.git`, `.next`, `dist`,
`out`, `build`, `coverage`, `.turbo`, `test-results`, `playwright-report`) are
never scanned. The test also fails when a root-level source file is missing
from that list. Files of the module itself and the contract file are exempt.
`site/`, `skills/` and `design-reference/` are not part of the inventory.
A source file cannot hide an import behind a helper under `tests/`: that
helper is itself scanned. Negative controls cover direct module and contract
imports under `tests/`, and a `src/` importer of such a helper.

`APPROVED_IMPORTERS` in the [guard test](../src/server/modules/operations/unmounted.test.ts)
names each permitted importer of the module or shared contract and gives
its reason. Missing files and stale entries fail. For the entries in
`NARROW_IMPORTERS`, the guard also checks the exact files
that each direct import may reach. For example, the browser account and
project clients can import only the shared contract from this set. They cannot import Node
builtins or server or CLI code. The provider lifetime can use the operations
index and shared contract. The CLI credential input parser uses the index
for the operation ID type.

For D1c-2 the CLI session file and the admin socket use the mode values
from the shared contract. The online session command and the bootstrap
revocation checks use the operations public index and the shared contract.
The CLI command test uses the index. The bootstrap test also needs the
shared contract and the credential verifier fixture. The tab lifecycle
module has no imports. The project reads client supplies the wire requests.

Separate guards limit where the application can mount the runtime.

- Only the operations runtime composition can wire the project mutation
  ports and build the six definitions. The CLI and dashboard share the
  [result decoder](../src/shared/contracts/project-mutation-results.ts).
  They check both the allowed fields and whether the answer matches the
  submitted command. A malformed success leaves the outcome uncertain.
- Only `src/server/mcp-http-server.ts` may import the MCP request adapter
  in production. It owns the mount, shared Origin policy and shutdown drain.
  The adapter receives the built runtime.
- Controller startup and the offline composition import the shared
  composition. The CLI provider proof also builds it in
  `cli-provider-fixture.ts` for the private socket. Outside test files,
  only `runtime-reader-fixture.ts` may import that fixture. Only tests
  may import the latter. These fixture checks follow imports through
  test files reachable from production.
- Only `src/cli/session-describe.ts` may import the offline composition
  in production. The guard checks the operations module itself and
  rejects computed composition imports in allowlisted production files.

Within the inventory, the guard does three things:

- It resolves every literal specifier: static imports, re-exports, type
  imports, `import()`, `require()`, `require.resolve()`, `module.require()`,
  `import.meta.resolve()` and `import x = require()`. It resolves relative
  paths, the `@/` alias, absolute paths and `file:` URLs. A specifier fails when
  its path names the module or its contract file, or when a resolved file's
  real path lies inside them, unless its importer is explicitly approved.
  A symlink on the way cannot hide the target.
- It fails on every non-literal specifier unless the file is on `ALLOWLIST`
  with a reason. The result of `createRequire` may only be bound to `require`,
  called at once, or used as `createRequire(...).resolve("literal")`.
- It fails on any symbolic link inside the inventory.

Allowlisted files with non-literal specifiers, unchanged:

| File | Reason |
| --- | --- |
| `src/server/modules/authentication/provider-runtime.ts` | Loads the optional external authentication provider from its configured file URL. |
| `packages/auth-provider-better-auth-proof/test/better-auth-proof.test.ts` | Imports frozen fixture modules of the provider proof by computed file URL. |
| `scripts/auth-provider-session-restart.mjs` | Imports an emitted passkey authenticator from a build output path. |
| `scripts/https-caddy.mjs` | Reads the pinned Caddy manifest through `createRequire` from a computed path. |
| `scripts/package-install.mjs` | Loads `better-sqlite3` from the installed package directory under test. |
| `scripts/package-installed-fault.mjs` | Loads the installed package's CLI and `better-sqlite3` from a temporary install. |
| `scripts/package-rbac.mjs` | Loads the MCP SDK from the installed package directory under test. |
| `scripts/package-smoke.mjs` | Loads the MCP SDK from the packed package directory under test. |
| `scripts/package-smoke.test.mjs` | Imports a copy of `package-smoke.mjs` from a temporary directory. |

The guard does not see a `require` function passed around as a value, worker
or child-process entry points (`new Worker(path)`, `fork(path)`), `vm`
evaluation or string-built code. Those are not import specifiers. They are
outside decision U and listed as notes for slice 4.

## Obligations of later slices

These obligations remain for later families and mounts. The API, worker and unix
`session.describe` mounts already use strict bounded JSON, cancellation, the
shared composition and admitted read-release. The API cookie path also shares
the browser boundary and budget. MCP owns bounded per-request SDK lifetimes;
the CLI owns lock-first socket/offline selection and offline drain before release.

- **Transport handling of streams.** Met by the event stream (D3-8b), which
  releases through `streamRelease`. A transport must call `return()` when its
  consumer goes away or stops reading (abandonment). The runner provides no
  `throw()`. A transport that needs one must map it to `return()` and must not
  forward a consumer error into the source.
- **Store adapters.** Done for the idempotency store in D1b (see
  [SQLite idempotency store](#sqlite-idempotency-store-d1b)): it stores and
  returns copies, bounds retention, and at each controller start deletes
  `reserved` records, turns `started` records into `unknown` and clears
  reservations left behind by a failed release. Its calls are synchronous. It
  never reports failure for a write that landed, except a synchronous terminal
  acknowledgement failure at the owned boundary. If the post-commit checks
  or confirmation fail, the fence blocks further calls. The fault matrix
  covers retry after ordinary recovery and after explicit quarantine.
  Each further retained operation proves its own result's domain and size, as
  `knowledge.create_thread` does. Offline retention is closed by D2b-2: the
  offline CLI composes no store and refuses a keyed write as
  `unavailable`/`idempotency_unavailable` before any effect, and the contract
  and the CLI help state that an unkeyed repeat can create a second thread
  (see [Knowledge thread write](#knowledge-thread-write-d2b-2)). The grants
  snapshot returns active grants only.
  The resolver keeps versions that are never reused for one reference.
- **Coordination sessions and leases.** [D1c-1](#coordination-authority-d1c-1)
  covers the session store and operations. [D1c-2](auth-phase-p-sessions-plan.md#d1c-2-wire-and-admission-decisions)
  binds them to the transports and their shared admission.
- **Resolver adapter for the new kinds.** D3-4a adds `project_claim` and
  `claim` to the SQLite resolver behind an optional claim reader (see
  [Claims and multi-step effects](#claims-and-multi-step-effects)). The
  composition that mounts the claim operations must pass the store's claim
  reader and the runtime's own clock, the clock the runner reads as the
  phase's `now`. `schedule` has an adapter since D3-10, over the export
  schedule ledger. `remote_request` carries its stored submitter. D3-12 adds its
  adapter and the one of `worker_attempt`.
- **Store adapter for transitions and receipts.** Done in D1b: a `completed`
  record keeps its confirmed transitions (a removed slot as a JSON `null`), and
  the fingerprint key file and its rotation (D6) are the adapter's.
- **Transports.** Register only operations that `availableOn` allows for the
  listener, and never register `claim.force_release` or `runtime.force_stop`
  on MCP. A transport that mounts a mutation releases it through
  `mutationRelease` and, on `commit_failed`, ends the response without a
  further envelope.
- **Buffered mutation release.** Met by the MCP adapter (D2b-2): it calls
  `mutationRelease` outside admission, passes the request's signal and aborts
  it when its deadline passes or its caller is gone. The runner does not bound
  a pending `stage` by the deadline, so every later transport that passes
  `stage` keeps this obligation.
- **Further uses of `acquire` and idle effects.** D3-3a defines delivery
  for the four project mutations that prepare an admitted effect. The claims
  and runtime families also acquire the registration hold. A new consumer must define and test its delivery. An idle declared effect must
  also apply the pre-effect policy at the admitted `commit()` recheck.
- **Background authorization specifications.** Queued or scheduled work keeps
  an immutable authorization specification and an owner reference, never a
  closure over a request. Export schedules meet this since D3-10.
- **The I1 original-intent lookup.** Met by D3-7:
  [`test_run.lookup_intent`](#local-test-runs-and-the-queue-d3-7) reads the
  origin stored in [schema step 62](architecture.md#test-run-origins-schema-step-62-integration-branch-only).
- **Bootstrap.** It injects an `OperationObserver` that logs stream disposal
  failures.
- **Provider session transport.** The browser transport resolves the cookie
  through the provider runtime, then stages the result and mints the context
  in the same request. Only that resolution result may reach `stage`. It
  creates one `ProviderSessionVerifier` with the provider storage as its
  reader, and gives the reader and the runner the same clock. It binds
  `eligible` to the runtime's disposal state, session-authority support and
  storage availability. The runtime exposes `isSessionAuthorityEligible()`
  and request-scoped `resolveRequest()` with `result` and `settled`; bootstrap
  binds the predicate with its maintenance, stopping and pinned
  configuration guard, and the API transport consumes the resolution. It must
  call `verify` and `current` where `currentSession` may read: the storage
  requires core admission. It must not release a `credentialId`, because for a
  provider session it is the session's row ID.
- **Operation-bound proof.** Closed. D3-9 removed the Ed25519 owner proof
  together with the Vault's own access flow.

## Not implemented

- Store adapters. Two SQLite adapters exist (see
  [SQLite adapters](#sqlite-adapters)): the grants snapshot, and a resolver for
  the `registration`, `project` and `knowledge_record` kinds. The store exposes their read
  ports for the mounted operations. Over readers and ports that the controller
  supplies, the resolver also answers `project_claim`, `claim`, test runs,
  intents and export schedules. Every other resource kind has no resolver and
  answers `internal`. The SQLite idempotency store (D1b) is
  composed by the controller only. All three mounted mutations declare
  `retain`. The offline CLI has no idempotency store. The installation-token, anonymous,
  agent-token and provider-session verifiers exist, with a composite that
  dispatches without fallback (see [Actors and authentication](#actors-and-authentication)
  and [Provider sessions](#provider-sessions)). The bootstrap
  `buildOperationsRuntime` composes those adapters, one clock, the store's own
  admission, a fresh grants factory, disposal diagnostics and a registry pinned
  to `session.describe`, the three [project reads](#project-reads-d2a),
  [thread creation](#knowledge-thread-write-d2b-2),
  [Knowledge content](#knowledge-content-and-approvals-d3-2a) and
  [account administration](#account-administration-d3-1a), exposed through a frozen read-only view with bound read
  methods and no registration method. Its explicit active mode fixes both
  installation verification and each served listener boundary. Unknown modes, including
  `legacy`, construct no boundary or verifier and answer `unauthenticated` /
  `unknown_mode` on this new surface alone.

  Bootstrap separates controller eligibility from provider-session eligibility.
  In every mode, controller eligibility refuses maintenance and stopping. It
  gates every listener boundary together with that listener's own `open`, the
  top of mint, and offline mint and revalidation together with the owner lock.
  Provider-session eligibility shares the existing throwing guard's maintenance,
  stopping and pinned-configuration checks, requires the provider runtime to be
  ready, and requires a synchronous `true` from its session-authority predicate.
  Only provider sessions use this additional gate: mint checks it before staging
  a resolved session, and the verifier checks it on every `stage`, `verify` and
  `current`. A provider outage or pending configuration change therefore refuses
  human contexts at their next revalidation while agent tokens, the unix
  operator and the offline CLI retain access if the controller remains eligible.
  Mint, including the offline path through the composition, provider stage and
  provider verification run in one synchronous core admission callback. Offline
  mint and every revalidation require both controller eligibility and a
  synchronously held owner lock. Thrown failures use the runner's public
  classification: contention is `busy` / `admission_refused`, an aborted admission is
  `unavailable` / `request_cancelled` with retry `retry`, and an unexpected
  throw is `internal` / `unexpected_failure`, without exposing thrown details.
  Cookie resolution belongs outside it. Staging is bounded
  to 16 handles and 5000 ms; no timer or new connection is created. Transports
  must supply the resolution for the current request and retain raw credential
  multiplicity. The returned `eligible` is the controller-level predicate for
  every request's read-release; human contexts enforce the additional provider
  condition through their own revalidation. Cookie transports check the returned
  `providerSessionEligibility` before reading the body and starting provider
  work. It answers `eligible`, `ineligible` or `busy` at once. On `busy` they ask
  `awaitProviderSessionEligibility`, which waits for the same decision in the
  gate's bounded queue: one browser's requests arrive together, and the provider
  work of each holds admission for a moment. The boolean `providerSessionEligible`
  convenience returns false for both ineligibility and contention. Provider
  administration owns a stable accessor with the fixed `better-auth` ID and the store's session reader,
  which exists before loading. Its synchronous eligibility check uses existing
  core admission for configuration validation. Under contention the entry check
  of resolution waits in the same queue, and what holds once it is admitted
  decides; a wait that is refused or runs out rejects resolution with `busy` /
  `admission_refused`, without starting provider work. The same
  composition and verifier work when that provider later becomes ready. Failed loads remain failed; configuration changes
  require a new controller boot, not replacement within this lifetime. Stage and
  verify share one synchronous admission callback, so no staged handle crosses
  a provider replacement. `resolveSession` uses the current provider outside
  admission and retains its real settlement independently of the public result.
  Its delivery check queues for core admission with the request's abort signal.
  Contention delays delivery; refused admission rejects with retryable
  `busy` / `admission_refused`, and an aborted wait with
  `unavailable` / `request_cancelled`. An evaluated refusal still returns null.
  The accessor rejects with `ControllerOperationSessionResolutionError` only
  when the entry check could not run or the request was already cancelled.
  Connection errors from provider work and from the delivery check reach the
  operations composition unchanged, which classifies them: contention is
  retryable `busy`; a closed, draining or poisoned store and a provider fault
  such as an expired borrow are `unavailable` / `database_unavailable` without
  a retry instruction. The provider's own cancellation, raised when the request
  is aborted after its borrow was admitted, is `unavailable` /
  `request_cancelled` like every other aborted wait.
  Administration also owns the browser's shared 16-slot request budget, with
  four slots reserved for completions. Its initiating acquisition and release
  after both response completion and work settlement are shared by the API
  operations cookie path. It counts as initiating work, leaving the four
  completion slots available to the browser handler.
  Settlement must be called exactly once, with all started work joined.
  Shutdown and listener-start failure stop the budget synchronously before
  listener drain.
  Controller start builds this once from its immutable active mode. API, worker and
  unix mounts use it for `session.describe` only. HTTP success serializes and
  ends the response inside `readRelease` admission. The API owns at most 32
  new requests; unix shares its existing 32 accepted-work slots with `/auth`.
  Capacity is retained through response completion and work settlement. Close
  fences and aborts requests synchronously and drains before storage release.
  Body ceilings are 65536 bytes on API and 16384 on unix (262144 on both for
  Knowledge content writes). The default response ceiling is 262144 bytes.
  [Knowledge attachments](#knowledge-attachments-d3-2c) have per-operation
  limits. The default deadline is 10000 ms, including body and admission.
  See [waits](#waits) for the time added to an accepted project wait.
  The error envelope is `{ error: { category, status, reason, retry, effect } }`,
  with HTTP status taken from the public error and `Retry-After: 1` when its
  retry disposition is `retry`. Method refusals use 400 /
  `invalid_request` / `method_not_allowed`; malformed and unknown operation
  targets use 404 / `not_found` / `operation_not_found`. All replies are no-store.
  Principal-incarnation detection remains unimplemented.
- Enforcement of the project ID grammar. A project ID in the contract matches
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$` (`src/shared/contracts/operations.ts`),
  and the owner decided on 2026-11-17 that Knowledge project IDs must follow it
  as part of the breaking release. D3-2a enforces this for newly generated
  project IDs and the exact target of a Hub import, including a resumed
  batch. Older installations may contain IDs outside this grammar.
  The two read adapters treat such an ID differently.
  The resolver leaves the project out of its listing. The grants snapshot
  fails harder: `account_grants.project_id` checks length only, so a grant on
  such a project is a valid stored row, and the adapter validates every row
  of an account before it answers. One grant on a non-conforming project
  therefore makes `accountKind` and `grantsFor` answer `internal`
  (`invalid_stored_grant`) for the whole account, which then reaches no
  project at all. On the integration branch such an ID in "upgrade needed" now
  [stops the upgrade](authentication.md#knowledge-project-ids-that-stop-the-upgrade):
  `upgrade inspect` issues no plan and `upgrade apply` refuses with
  `upgrade_project_ids_invalid`. The offline, read-only `project-ids inspect`
  lists them all. A current database is still only reported. The
  [project transfer](#project-transfer-d3-10b) refuses such an ID in a bundle.
  The owner decided on 2026-11-19 that
  hand migration is due before the release, not before the grants snapshot is
  mounted, and the release stays blocked on conforming IDs, prevention and a
  repair procedure. The agreed procedure is a separate offline operator tool
  with an explicit mapping, a prior backup and a second inspection. The
  integration branch implements it, unreleased, as
  [`project-ids apply`](authentication.md#repair-the-project-ids). Schema step 64
  holds the
  [import origins](architecture.md#knowledge-import-origins-schema-step-64-integration-branch-only),
  which the upgrade records after a repair. The upgrade does not remap IDs, and
  the grammar is not widened.
- The project resource views in row 1.R, the test queue and capacity are
  on the operations listener. The legacy endpoint has no resource left.
- Moving the 204 current operations onto the registry, as decided in the
  accepted [authorization operation dispositions](authorization-operation-dispositions.md).
- Admin without `secrets` and reader with `logs:read` do not guarantee
  non-disclosure of secrets that an application prints into its logs.
