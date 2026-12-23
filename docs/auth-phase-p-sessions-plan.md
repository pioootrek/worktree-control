---
audience: "owner, implementers and reviewers of coordination and MCP lifecycle"
last_reviewed: "2026-12-22"
source_of_truth: "P(a) D1c proposal and reconciliation of task 48284853 with auth revision 5"
status: "reference"
---

# P(a): coordination sessions and MCP capacity

The transport assessment below describes the baseline at `fcaa3ea4`.
The D1c-1 admission map records the first implementation decisions.
The proposed tuning values still need client acceptance.
Read with [the authorization contract](authorization-contract.md) and
[session dispositions](authorization-operation-dispositions.md#31-session-and-coordination).
The original MCP acceptance task is `48284853d99c88ae756dfb967a93e5de`;
its October evidence and memory `956b10f7-12e8-4134-aabb-780bd420c32c`
do not establish behaviour of the new endpoint.

## The two existing transports

Legacy `/mcp` retains SDK sessions governed by `modules/mcp-sessions`, with
64 global / 32 per credential admission, initializing and draining included.
It has 15-minute claim-renewal idle, 60-minute open-session idle, 60-second
reconnect grace, 120-second drain and 8-hour absolute lifetime. The October
observations established per-credential saturation, including many never-used
open sessions. They do not prove current production saturation.

New `/mcp/operations` in
[`operations-mcp.ts`](../src/server/transports/operations-mcp.ts) creates a
stateless SDK server/transport per request (`sessionIdGenerator: undefined`).
It already bounds body, response, request deadline and 32 in-flight requests;
the common deadline is 10 seconds at this baseline. It strips incoming session
headers before SDK dispatch. Capacity lasts through response completion and
real started-work settlement. These are request owners, not durable logical
sessions. Do not retain SDK instances merely to add coordination, or replace
the existing 10-second bound with the older proposed 30-second initialize
budget. Long-running operation contracts must explicitly arrange their own
accepted work and bounded response, not disable admission.

The production credential verifiers return `coordinationSession: null`.
D1c-1 adds a separate presentation at the listener boundary. It checks the
stored session against the authenticated actor and the issuing listener.
Claim holders, run origins and worker assignments compare the full reference.
The transport adapters start presenting sessions in D1c-2.

## D1c contract proposal

### D1c-1 admission and delivery map

The owner started D1c after the D3-1 checkpoint on 2026-12-19. The first
cut starts from `804c8b5c` and reserves provisional schema 59. It adds
no route, tool or command. The following map fixes the contract to review
before exposing a session. The three operations use the existing synchronous
admitted mutation path with `authenticated`, empty resource slots and
exactly `{}` as input. The listener supplies the presentation separately.
Worker and offline contexts cannot invoke them. CLI coordination requires
the online private unix listener.

| Operation | Before the effect and at the commit point | Completion and fresh release |
| --- | --- | --- |
| `coordination.open` | Authenticate the current actor without borrowing another session. Capture the server's binding. Check capacity under sole ownership. Declare commit before the first durable session change. | Use the runner's secret receipt hooks. Only the initial execution's single delivery attempt may include the secret. Confirm the new row still matches the live binding before handing out the secret. A completed keyed replay returns the ID alone, even after expiry. |
| `coordination.renew` | Require an active presentation. Check the original binding and deadlines again before declared commit. Extend only the renewable deadline within the absolute and first-use limits. | No retained result. Revalidate the unchanged session identity and binding. A concurrent close, expiry or revocation prevents a success. |
| `coordination.close` | Authenticate a close-only presentation against the exact active row or its unexpired closed receipt. Validate before entry. At entry close that row once or keep its original terminal result. | No general idempotency record. Confirm the same closed row and original terminal result under fresh authority. A missing row, a different row or an expired receipt cannot confirm close. |

The closing transition concerns authentication state. The runner's
`transitions` slots describe resolver resources and cannot stand in for
that check. Only close can use the terminal proof. It must confer no active
session on a read, a different mutation or a stored principal. Every final
phase, including a second phase after staging, checks the live listener,
actor, credential or local policy, grants and delivery policy. Lost
eligibility cannot authorize a write. A post-commit failure keeps the
runner's effect classification. A lost open response requires a fresh open
with a new key to obtain a new secret.

The same session comparison applies to the mint baseline and to resolver,
decision and projection checks. Match the ID, session generation and full
binding. For a credential match path, credential ID and generation. For the
unix operator match the installation in the security checkpoint, operator
and unix provenance, active mode and policy generation. Neither comparison
substitutes for the existing credential proof on an intent.

Use the sole SQLite adapter to store coordination ID, secret verifier, trusted
actor identity, a discriminated authority binding, session generation, creation,
first qualifying use, last persisted qualifying activity, expiry and closed
state. Schema structure is separate from fresh/upgrade data acts; there are
no migrated legacy owners. The session table is fenced and quarantined from
its first migration. S1 precedes its production mount so routine renewals do
not expand the known fence interruption problem.

An unpredictable session secret is shown once; store only its verifier.
Possession is necessary but never sufficient: every request also needs current
authentication, its original binding/generation and current grants. An
account's second token cannot resume the first token's session. Rotation,
disable, generation change, expiry or explicit close invalidates it. No
mutation takes the session ID or owner from its business payload.

### Credential and local-operator bindings

The credential branch stores the original accepted path, credential ID and
generation. Anonymous open mode already uses `anonymous-installation` and
its policy-derived generation in `installation-verifier.ts`; reuse that
identity, not an invented agent identity. Token and better-auth bindings use
their existing verifier identities without changing credential authentication.

The online unix operator has no credential. Add an explicit `local_operator`
binding with installation ID, actor `operator`, `via: unix`, active mode and
the installation authentication-policy generation. These are server-resolved
facts, read under the same admission as the session. They are neither a token
nor the reserved provenance row from S2. Presenting the session secret must
also pass the live private unix boundary at initial admission and release.
TCP, browser, MCP and a lock-held offline context cannot present this binding,
even when they have full authority. An ordinary unix reconnect or controller
restart may resume the same unexpired session when all binding facts match
and the new live boundary is valid; no old socket is itself authority.

Policy-generation change or a change of **active** mode permanently invalidates
the local binding. A stored pending mode choice alone has the existing effect
of taking effect at the next controller start. Before any normal admission,
startup must invalidate all persisted bindings that mismatch its activated
mode/policy generation. Invalidation is durable and never reversed, so changing
mode A→B→A cannot revive an old A session. In-process generation changes use
the same invalidation boundary. If invalidation cannot commit, admission stays
closed. This is bounded by the coordination-store capacity and uses S1's sole
owner/fence protocol; it creates no second lifecycle or connection owner.

D1c-1 explicitly amends `CoordinationSessionRef`: retain ID/session generation
and replace the credential-only member with the discriminated binding above.
Copying, mint-baseline equality, revalidation, resolver relation snapshots,
claim-holder and run-origin comparisons all compare the complete binding;
no wildcard/null-credential equality. Credential-backed refs still require
an exact verifier identity match. The unix mint path gets its own trusted
session reader because it bypasses `CredentialVerifier`; its credential
baseline remains null. Neither a session nor `StoredPrincipal(operator)`
supplies credential/provider evidence. `intent_origin` still requires its
existing real credential proof: this change does not invent an operator
credential to satisfy it. Any later operator intent-lookup support needs an
explicit D3-7 contract decision, while ordinary claim ownership uses the
coordination binding. No legacy claim ownership is adopted by the new shape.

Offline commands retain their existing lock-based authority and do not resume
an online unix coordination session. CLI `session open/renew/close` in this
proposal uses the running controller's unix path; an unavailable controller
is an explicit refusal, not a fallback that changes the binding. Record that
online-only coordination choice and the reference-shape amendment in the
D1c contract review before mounting; it is not an implicit change to the
catalogue's broad CLI surface or authority for unrelated offline operations.

`coordination.open` creates an independent session and secret after admitted
validation. Its retained receipt contains identifiers only. Lost delivery of
the secret is repaired by opening a new session; retrying the original key
returns the receipt, never recovers the secret or takes the first session's
claims. The unused orphan expires. `renew` cannot revive a closed/expired
session. `close` is idempotent for a correctly bound presentation, and does
not disclose another caller's session. A malformed/foreign presentation still
fails authentication; "no typed refusal after entry" does not bypass that.

Renewal changes expiry, not session identity/generation; otherwise it would
invalidate the context performing the renewal. Close declares its own expected
transition. Final release rechecks the credential and original binding while
allowing exactly that session's closed state, not an arbitrary missing/stale
session. A repeat close may authenticate the secret against a bounded retained
tombstone and return only the original terminal receipt. This is a dedicated
close/replay path, never an active coordination context for other operations.
After that tombstone expires, return a terminal session-unavailable result;
do not create a replacement. Tests must cover own-close release, repeat close,
concurrent credential revocation and forbidden use of the closed binding.

Proposed TTL: 60-minute idle expiry after qualifying use, maximum lifetime
8 hours. First-use deadline 120 seconds from creation, unaffected by discovery,
ping, reconnect or renewal alone. These values require real-client acceptance.
Renewing a coordination lease is not qualifying application activity for
claim renewal. Qualifying activity is an accepted tool call or resource read,
recorded at start and settlement, consistently with the old claim policy.
First qualifying use is durable before relying on the used-session policy.
Subsequent persistence may be coalesced only conservatively: stored activity
must never be later than actual activity, and a restart may not extend a lease
beyond its recorded expiry. A coalescing interval and its possible early-expiry
cost must be stated and tested before enabling it; initial implementation uses
explicit durable renewals, without reviving `last_used_at` on every auth check.

Expiry is enforced at verification/admission even if the bounded sweeper has
not deleted the row. Activation sweeps elapsed deadlines before listeners
start. When a matching authenticated presentation reaches its expiry, remove
that exact row under the fence. Apply the same rule to the retention deadline
of a close receipt. This makes an observed expiry final across reconnect and
restart once cleanup commits. A valid read performs no such write. A wrong
secret or a different binding cannot cause this cleanup.

Deadlines use the controller's wall clock in epoch milliseconds. Refuse a
clock reading earlier than the row's creation, recorded activity or close.
The controller cannot detect time that passed during an outage if the clock
was then set back before it observed expiry. A restart preserves all
remaining deadlines. Tombstones and expired rows have bounded retention.
Claim, job and audit references outlive session storage. Deleting a session
row cannot delete claims or accepted jobs.

## Transport binding

| Surface | Presentation and lifecycle |
| --- | --- |
| Browser | One session per tab, secret in tab storage as specified by OPEN-2. Reload may continue the same still-valid session. Opening a second tab creates a new session; copied IDs alone give nothing. Existing origin/CSRF/cookie and release checks precede any session write. |
| CLI | Explicit online `session open` writes a private file bound to installation and the discriminated authority binding (local operator on unix); `session close` removes it after confirmed close. Reject symlinks, unsafe ownership/mode and wrong installation. File content is never a CLI argument or diagnostic. Lock-first offline commands remain full-authority operations; they do not borrow an online session or create resumable offline idempotency state. |
| MCP | Initialize creates a coordination binding automatically, without a public `coordination_open` tool. Proposed opaque `Mcp-Session-Id` handle is a secret presentation, mapping to an internal coordination ID and verified with the bearer on every request. DELETE closes that binding; disconnect alone does not. Per-request SDK owners still dispose after each response. |
| Worker | Assignments bind to a durable coordination session established by the worker protocol. Assignment/report wiring belongs to the worker family, after D1c; an arbitrary report cannot pick a session. |

MCP framing and headers are a deliberate D1c protocol extension to the current
stateless adapter. Prove with the pinned SDK and real client versions that
initialize returns the handle, later requests present it, DELETE/expiry are
understood, and reinitialization does not replay a mutation. Keep the handle
out of SDK-generated diagnostics and public session summaries. Keep the
adapter's existing response allowlist; add only the validated session header.
If the pinned SDK cannot support this without retaining transport objects,
stop that cut and return a revised binding design for review; do not smuggle
the session into tool arguments. Read operations may continue without a
coordination binding where their contract permits it; claim/enqueue/cancel
consumers require one. A presented stale binding is refused, never ignored.

Source inspection of the pinned SDK 1.30.0 supports exploring this boundary:
its client saves an `mcp-session-id` response header and sends it on subsequent
requests; its stateless server requires a fresh transport per request and skips
SDK session validation. Thus the application adapter, not an ephemeral SDK
instance, must validate the durable binding and process DELETE. This source
reading is not a compatibility result. In particular, do not assume that a
client automatically reinitializes after a refusal or safely retries a lost
write. Record actual client/proxy versions and those behaviours in D1c-2.

The local `mcp-remote` 0.8.2 fixture used for the
[MCP measurements](mcp-diagnostics.md#reproduction) adds two checks for
D1c-2. In its bundled `sendToServer`, an HTTP 404 with a session ID triggers
reinitialization and a resend of the original message. This includes tool
calls. Its `doReinitializeSession` logs the replacement session ID by default.
The isolated trial must use `--silent` with debug logging off, capture no
raw handle in evidence and check the number of requests and committed effects
separately. Exercise expiry before dispatch and a lost answer after commit.
Do not treat successful reconnection as proof that a write was safe to retry.
The [D1c-2 trial](mcp-diagnostics.md#coordination-transport-trial)
records the observed attempts and durable effects for these cases.

Cross-request cancellation keys include the authenticated coordination ID and
request identity, with bounded registration and lifetime. One caller cannot
cancel another session's request even under the same token. Transport
cancellation stops delivery/waiters where supported; it never invents rollback
of accepted application work. Reconnecting with the same valid presentation
may retain ownership; a new session never adopts ownership.

### D1c-2 wire and admission decisions

Start from the reviewed D1c-1 tree merged in `53d81b7c`. Keep the old
credential selection, origin checks, bounded parsing, admission and final
release on each surface. The credential authenticates the caller afresh
on every request. Never pass a coordination secret to the identity provider,
a log, a discovery response or a tool argument.

API and unix use `POST /api/operations/coordination.open`,
`coordination.renew` and `coordination.close` under the same prefix, with
exactly `{}`. The singleton `Coordination-Session` header presents the
secret on renew, close or a bound application request. Open refuses this
header. A missing, malformed, duplicate or wrong-listener presentation
cannot become a successful unbound request. Existing operations that allow
unbound calls still accept a request with no presentation. Workers and
offline callers cannot use these bindings.

After proving the installation or cookie identity, the dashboard opens
a tab binding when it first reads the project list. Present it on the list
pages and the project's status and worktree reads. Keep identity probes
and unrelated endpoints independent. A reload can resume a binding only
when the new document can establish exclusive use. A second tab must
discard any inherited copy without closing the original tab's session.
Keep the secret out of persistent storage, messages between tabs and
lock names. Sign-out discards the local session before attempting close.

Distinguish a validated coordination refusal from a lost login. Discard
the affected binding. A safe read can restart once with a fresh session,
starting pagination from the beginning. An ambiguous write never triggers
replay. A tab that presented a binding must obtain a new one after
refusal, including on later refreshes. If capacity prevents a first
binding in token or open mode, the installation dashboard can still use
ordinary reads that accept unbound requests.

The account dashboard always requires a binding for project reads.
Confirm the account with a bound `session.describe` after opening or
resuming. Refuse the read when capacity is full. An unbound read could
run under a different cookie even if the same account answered probes
before and after the read. A second tab could switch the shared login
twice during pagination.

The unix socket also carries `Coordination-Operator` on a fresh successful
open and on subsequent bound requests. Its value is the checkpoint
installation ID, mode and decimal policy generation separated by dots.
The client stores those facts beside the ID and secret. The server checks
them against its own current facts under admission. They confer no authority.
The CLI prints only the ID and the applicable timestamp. A receipt without
a secret cannot populate the file. The online project commands can present
the file. The lock-held offline path ignores it, and independent operator
recovery commands remain available.

On `/mcp/operations` a successful initialize delivers the secret through
`Mcp-Session-Id` alone. An initialize with a supplied handle is invalid.
The application verifies the header before forwarding a body to a fresh
stateless SDK pair. Only a successful SDK negotiation can lead to open,
and the runner's confirmed release commits both the header and the bounded
negotiation response. A lost response leaves at most the unused lease.
A new initialize starts an independent lease. DELETE requires a close
presentation. A stale handle fails authentication before dispatch. Avoid
HTTP 404 for this refusal because the proxy can resend a write. The
`mcp-remote` 0.8.2 source also retries some HTTP 401 responses after
reauthorization. For an authenticated request with a valid RPC ID and
a stale binding return a JSON-RPC error carrying the operation refusal
over HTTP 200. A well-formed notification has no RPC ID. If authentication
succeeds but the supplied binding fails at mint or final release, return
HTTP 409 with the session refusal reason. Keep credential failures on the
existing authentication path. Count the HTTP attempts and the durable
effects in the proxy trial.

A cancellation identifies a live logical session and a typed JSON-RPC
request ID. A number and its string representation are distinct. Reserve a
request identity once, refuse an outstanding duplicate and remove the entry
only for the request that registered it. A cancellation for another session
or a request that no longer exists has no effect. Keep the existing request
limit, ten-second deadline and ownership through actual settlement.

Count a logical session once from the start of initialization through its
last accepted request and response. Live rows survive process restarts.
An expired, closed or revoked row can cease to authorize work before its
last handler settles. Until then its owner still consumes a slot. In
particular, closing a socket cannot release capacity for a replacement
while an accepted handler continues. Recheck capacity synchronously under
the sole database admission when converting an initialization reservation
into a durable row. Rate limits precede allocation and SDK construction.
Discovery and keepalive alone cannot satisfy first use.

Separate the owner used for admission from the identity checked for
revocation. A scoped credential on the older MCP endpoint in token mode
uses the installation allowance. Keep its verified principal and
credential IDs to detect revocation. An installation or anonymous identity
has no machine credential to look up. During admission, invalidate durable
rows only on proof of revocation, and tell the older endpoint to stop
accepting work for revoked credentials. A caller may have to retry while
that endpoint finishes outstanding work and releases its place.

## Claims and session closure

During the binding's life, auto-renew claims only under current authorization
and within 15 minutes of the last qualifying application activity. Cap claim
TTL at 30 minutes. Therefore an abandoned claim must be available no later
than 45 minutes after the last qualifying activity, independent of discovery,
session keepalive and the physical connection. This bound is enforced at
application admission, not inferred from a cached diagnostics handle.

On session expiry, close or credential invalidation: reject new owned work,
stop automatic renewal, dispose bounded transport subscriptions and let
existing claims reach their recorded expiry. Do not force-release a claim,
stop the managed server or cancel an accepted test just because its client
disappeared. Explicit `claim.release` remains separate. Current owners may
finish accepted work under the runner's required rechecks; unknown write
outcomes remain unknown. The claims family wires these effects and proves
the bound; D1c alone cannot be marked as having proved production lease
availability. The owner rule still excludes force-release/force-stop from MCP
in every mode.

D3-4 decisions refine this. A claim reserves the managed server of one
registration, and each registration has one claim slot. The slot stores its
holder by value: the session ID, session generation and binding facts that
`sameSession` compares, without a reference to the session row, a verifier
or a token. A claim's TTL is not capped at its session's lifetime. When the
session ends, renewal stops and the claim expires within one TTL, at most
30 minutes. The MCP scheduler submits `claim.renew` under the original
binding. A queued renewal checks the activity deadline again at admission.
The operation definitions are in the
[contract](authorization-contract.md#claims-and-runtime-d3-4-and-d3-5).

## Capacity proposal

Keep distinct budgets for retained logical bindings and in-flight requests.
The latter already exists; neither a closed socket nor a timed-out Promise
releases work which has not settled. Proposed logical budget remains 64/32.
While both endpoints live, one bootstrap-owned budget accounts for legacy
logical sessions and new durable MCP bindings together; two independent
64-slot pools would double the intended protection. Non-MCP browser/CLI
coordination storage also needs an explicit bounded budget, proposed 64 per
installation with 16 per account/operator, separate from the MCP logical pool.
The unix operator shares that pool. Recovery and other ordinary operator
commands continue to work without opening a session.

D1c-1 also limits the space reserved by one owner for live sessions and
retained close receipts together. At creation, allow at most 64 such rows
per owner in the MCP pool and 32 in the browser/CLI pool, within 512 rows
across both pools. Close always reuses its row. Reaching a limit refuses
new sessions and preserves every existing receipt until its deadline.
The [shared observations](mcp-diagnostics.md#shared-mcp-capacity) cover
the logical MCP pool. Receipt retention and the physical row limit remain
separate checks during creation.

In better-auth, aggregate MCP capacity and initialization rate by stable
account across its credentials, as well as by credential and global budget.
In token/open mode the installation is one shared actor, by the owner's
accepted three-mode design. Creating extra tokens is not a fairness solution
in those modes. Never identify an agent by its untrusted client name or PID.

Stage timeout and limiter before optional pressure reclamation. Proposed
initialize buckets: burst 8, refill 1/10s per account/installation; global
burst 16, refill 1/5s. No map for unauthenticated arbitrary IDs. Bound retained
buckets (candidate 256); expire only idle fully replenished entries, refuse
new entries at the cap rather than evicting active limiter state. Rate-limit
before SDK construction/session persistence/reclaim, with safe Retry-After;
failed attempts consume budget. Validate normal multi-connection client startup.

Before mounting creation in D1c-2, account for credential revocation in
the shared budget. A revoked token, a removed provider session or a disabled
account already fails authentication. Without cleanup its rows can still
consume slots until expiry. Prove that replacement credentials regain slots
after invalidation while accepted work retains its slot through settlement.
Include a full owner budget at rotation and a second owner as a control.

Only after client acceptance consider reclaiming the oldest never-used MCP
binding of the same budget owner, age at least 60 seconds, with initialization
finished and no claim, accepted handler, pending request response, waiter,
subscription or worker assignment. Selection and marking are atomic with
first-use admission; at most one victim per allowed attempt. Admit a successor
only after actual cleanup and a fresh capacity check. If cleanup is pending,
return bounded retry guidance. Do not queue an unbounded waiter or evict used
sessions to guarantee availability. Pressure reclamation can be deferred
without holding up the basic timeouts and limiter.

## D1c-3 diagnostics and client acceptance

The two MCP endpoints share the admission limits mounted in D1c-2.
Read the current occupancy from the same enumeration used for admission.
An operations session held by several requests contributes one place.
When the row stops being live, count it as draining until the last hold
ends. Legacy sessions stay in the legacy count throughout their own drain.
For each pool or owner limit, race the two paths for the last place and
require exactly one successful admission.

Expose only aggregates through the existing administrative snapshot.
Take one bounded inventory under database admission, including before
the first request after a restart. Skip credential reconciliation on this
read. Observing an expired row must never delete it or advance the
security checkpoint. Record one outcome per initial budget decision.
Rechecking capacity when the operation commits consumes no second attempt.
The [operator guide](mcp-diagnostics.md#shared-mcp-capacity) defines
the counts and unavailable states.

The two-minute first-use deadline applies to durable operations sessions.
The legacy endpoint retains its [own idle and reconnect
policy](reservations-and-mcp.md#session-liveness-cleanup-and-admission).
The ten-second operations request deadline stays in force. Test clients
that initialize multiple times per launch under one token. A refused
start must leave established clients usable. After a stale operations
request, start a fresh client explicitly and confirm that the original
write has no effect. Count requests and effects again with a successful
write whose reply is lost. No scenario may assume that the proxy can
safely resend a write.

## Cut and acceptance

| Cut | Deliverable | Test focus |
| --- | --- | --- |
| D1c-1 | Store, verifier decoration and session operations; schema after S1/S2, no transport mount | secret delivery/replay, binding/generation, exact expiry, quarantine, restart counts, FK-safe retention |
| D1c-2 | Browser and CLI binding, MCP initialize/header/DELETE binding and cross-request cancellation | real SDK plus actual client/proxy versions; late first use after 120s; reload/restart; wrong token/session; lost initialize answer |
| D1c-3 | Shared logical budget, first-use expiry and initialize limiter; bounded diagnostics | repeated initializes under shared token; concurrent exact limits; no false release during draining; no unbounded maps |
| D1c-4, optional | Pressure reclaim after compatibility evidence | activity/selection race; one victim; same owner; no protected work evicted |

These are integration cuts, not permission for an unbounded intermediate
mount. D1c-1 includes atomic admission/counting in the store, and D1c-2 must
wire the shared legacy/new budget and bounded initialization before exposing
creation. First-use expiry also applies from the first mounted binding.
D1c-3 completes rate-policy tuning, diagnostics and client acceptance; if those
protections cannot be separated safely, merge its prerequisite parts with
D1c-2. No intermediate PR may expose creation first and promise limits later.

Before implementing D1c-1, map this lifecycle onto the runner's expected
transition and retained-result contracts explicitly. If a coordination
transition needs a contract extension, include its reviewed tests and amendment
in D1c-1; do not bypass the normal final admission to make close succeed.

D1c depends on S1 for durable writes and coordinates schema allocation with
S2. It and D3-1 have no product dependency on each other; recommend finishing
D3-1 first to measure a complete family before adding more protocol machinery.
No claims, test cancellation or worker report family mounts before D1c is done.

Use existing operations boundary/installed-artifact and MCP diagnostics
presets, new narrowly scoped session tests and docs validation through WTC.
After schema changes run full check/build and all provider proof shards.

Include online unix operator open/renew/close and claim-ownership positive
cases; wrong installation, cross-listener/offline presentation, another unix
session, listener loss before release, policy-generation changes and active
mode A→B→A negative cases. Prove valid same-policy reconnect/restart resumes
without an invented credential, and closed/expired bindings never revive.
Test anonymous open mode separately against its existing verifier identity.
Test each phase with one manual clock and then actual HTTP/SDK clients; fake
clock success is not a real-client certificate. Record operation outcomes,
source SHA and `observed_match`, not only a green process exit.

Remaining historical acceptance stays explicit: real availability within
45 minutes with last activity/renewal/expiresAt and a normal successor claim;
real reconnect and reinitialization after expiry; uncertain writes without
blind replay; comparable controller and client/proxy memory separately.
Do not repeat the already-accepted CLI crash/Hostinger reboot/T3 scope of
PR #108. Do not restart the removed sampler or manufacture production claims.
