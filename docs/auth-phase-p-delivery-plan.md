---
audience: "owner, implementers and reviewers of auth unification"
last_reviewed: "2026-12-28"
source_of_truth: "P(b) D3 delivery plan implementing the owner-accepted order of revision 5"
status: "reference"
---

# P(b): deliver and remove one operation family at a time

The owner accepted this plan with the D3-1a corrections on 2026-12-16
([decision record](auth-phase-p-plan.md)). The accepted order and removal
rule come from Knowledge reply `27a4e509-7d6f-41e3-aa6e-74f6444145dc`.
The budgets are estimates. Baseline: `fcaa3ea4`, schema 53,
five mounted registry operations out of the 150-operation target inventory.
All five still have old paths. The old 30–40-PR estimate did not estimate the
remaining families and must not be used as a delivery promise.

## Sequence and family boundaries

S1 fence repair and S2 operator authorship precede D3-1.
D3-1 comes before D1c to measure an entire migrated family and exercise grant
creation. D1c can follow it; it has no dependency on D3-1 and may be brought
forward if a concrete session consumer demands it. D1c still precedes claims,
cancel/ownership consumers and worker reports. CP follows completed D3-1,
before committing to the rest of the family sequence below.

The section-10 item numbers remain identifiers, not execution order. Each
family includes its operations on every allowed surface, application wiring,
both dashboards' data access, removal of old paths, and its own gate. Splitting
a family into PRs does not defer its removal to the end of the release.

| Delivery | Dispositions item / scope | Prerequisites | Primary risk / removal obligation |
| --- | --- | --- | --- |
| D3-1 | 5: accounts, token delivery, project roles, admin roles; remove old paths of already-mounted reads | S1, S2 | grant writer and lost-admin recovery; old identity/admin and project-read callers |
| CP | Owner checkpoint on completed D3-1 | D3-1 measured | choose continuation, revise cut or reconsider one breaking release |
| D1c | Coordination sessions, item 2 remainder | S1/S2 schema coordination; its own accepted plan | durable binding and expiry; preserve existing request budgets |
| D3-2 | 4: Knowledge content, approval, then attachments/context exports | D3-1 | ID grammar in create/Hub import; old Knowledge MCP/HTTP/CLI removal including create_thread |
| D3-3 | 6: project creation, archive, restore and wait, registration attach, detach and move | D3-1, D1c for waits | one project identity, two-project access, port selection, transition receipts and authorization at wait delivery |
| D3-4 | 7: claims | D1c, D3-3 | session ownership, availability bound, no permission from possession of a claim |
| D3-5 | 8: runtime lifecycle and metrics | D3-4a, then a joint cutover with D3-4 | process ownership/capacity, recheck after readiness and each awaited effect |
| D3-6 | 9: configuration, profiles and presets | D3-4/5 | structural/value split, secret-safe receipts, reservation protection |
| D3-7 | 10: local tests, cancellation, history/metrics/admin and intent lookup | D1c, D3-6 | queued work outlives transport; truthful outcome and original-intent proof |
| D3-8 | 11: storage, capacity/settings, logs/diagnostics, Godot, events | read projections from preceding families | separately review long-lived event release, destructive cache work and Godot; remove remaining aggregate consumers |
| D3-9 | 12: Vault | D3-3/6, secret delivery contract | ciphertext grants confer no authority; preserve AAD and mapping semantics |
| D3-10 | 13: user schedules/artifacts and logical transfer | Knowledge, grants, safe file delivery | operator-owned schedules invisible to accounts; imported history never authorizes. Done in three PRs: 10a (schedules, artifacts, recovery), 10b (project transfer) and 10c (dashboard view) |
| D3-11 | 14: installation backups/restore/rebind | S1, earlier authority/state adapters | post-shutdown completion authority and restore handoff; old backup adapters |
| D3-12 | 15: remote submitters and worker protocol/recovery | D1c, D3-7/9/11 as used | separately authorized requester/executor, generation-bound work, open-mode exposure acknowledgement |
| E | Slice 5: common shell, descriptors and remaining named shell deferrals | all families | remove mode/prefix UI gating; no remaining duplicate family API |
| F | Slice 6: legacy conversion/removal, consolidated schema, upgrade rehearsals, release | E and all release blockers | immutable released baselines, one-way migration, owner-authorized release/cutover |

Items may need more than one PR, particularly attachments, streams, Vault and
backups. Cut on an authorization or effect boundary, never by equal row count.
If dependencies discovered in a family change this order, record the exact
dependency and revised removal owner before starting the conflicting work.

## Definition of done for every family

1. List target operation IDs and map **every** old MCP tool, raw HTTP route,
   CLI command, background caller, credential type and browser accessor to its
   replacement, named deferral or intended removal. Use section 5's inventory
   and source search, not just tool names. Each allowed transport shares the
   runner and application operation; transport DTO conversion adds no policy.
2. Exact input bounds and output allowlists are implemented and covered. The
   runner authorizes before effects and again at required rechecks/release.
   Keep one eligibility policy; grant/token revocation, project remapping,
   stale session, archived/parentless resources and retained replay get negative
   controls with their exact reasons. Every neighbour-checklist row maps to an
   executable assertion or a named deferral.
3. Dashboard and AccountDashboard data access use the new operations for the
   family; i18n, accessibility, reading flow and layout stay intact. Browser
   tests exercise both, including refused access and refresh. Delegate any
   actual GUI code/review to an eligible model; this plan specifies data
   contracts only. A descriptor is a hint, never a permission check.
4. Delete obsolete production paths and their live callers within that family.
   Test the old path is absent/terminally refused and cannot fall through to a
   broader legacy authenticator. Narrow import guards deliberately, never
   delete the global guard to make a mount pass. No compatibility alias is
   silently carried into the breaking release.
5. Managed verification has source attribution, the final PR head has green
   Verify, independent review and security attack/recheck as applicable, and
   the lead has read the complete production diff. Report production lines
   added and removed **separately and net**, tests/docs separately, along with
   operation IDs and every surviving named deferral.

No family is done solely because it mounted new operations. Branch/PR
acceptance is distinct from release readiness and real-host validation.

## D3-1: first measured family

The 13 target operations are `account.create`, `account.enroll`,
`account.list`, `account.get`, `account.disable`, `account.recover`,
`account.token_issue`, `account.token_revoke`, `role.grant`, `role.revoke`,
`role.list`, `admin_role.grant`, `admin_role.revoke`. Verify their flags against
section 3.11: token delivery, provider enrolment and fresh human authority are
not interchangeable. Full-authority open/token/operator behaviour comes from
the common contract; do not make a new scoped-token exception in token mode.

| Proposed PR | Work and deletion | Acceptance boundary |
| --- | --- | --- |
| D3-1a | Convert principals and owner continuity readers. Move account list/get/create/disable and both account data clients. | Reject cancelled requests at re-admission before effects. Protect the last active admin atomically on disable, including the operator exception in section 4.8. Preserve S1 continuity and S2 attribution. Deny disabled identities on live calls and replay. Convert owner accounts explicitly while preserving history. |
| D3-1b | Replace old role writers and readers. Extend atomic last-admin protection to role revocation. | Use the installed package to create an agent, grant a project role and write via knowledge.create_thread. Revoke the grant and verify denial. Test concurrent last-admin changes. |
| D3-1c | Token issue/revoke and once-only delivery; delete old owner/worker token issuance and acceptance for this family | lost secret answer gives receipt/no replayed secret, revoked generation fails, no credential fallback or duplicate admin path |
| D3-1d | Replace provider enrollment and recovery commands with `account.enroll` and `account.recover`. Keep local operator recovery. | Require fresh login, reject a changed subject, preserve or reset factors and recover the last admin. Verify self-recovery commits before the old session loses the answer. Check the [installed evidence](release-packaging.md#installed-acceptance) for both baselines and the full-authority and agent MCP catalogues. |
| D3-1e | Remove old paths of mounted reads, finish browser migration and family gate/measurement | removed session/project read paths; exact named residuals below; cross-mode installed matrix and two dashboards |

On 2026-12-19, D3-1e was split into two PRs (Knowledge reply
`c9a0bd1e-e98f-409e-80cd-730d5d86e9f6`). The first puts read and query
refusals under the final access check and moves MCP project resources to
that same delivery path. It removes the five old MCP tools and three project
resource views from `/mcp`. The second migrates the two dashboards and
remaining HTTP and CLI callers, removes the corresponding old reads and
completes the family measurements. This brings the planned count to six.
The four mounted reads still count only as cleanups at CP.

The original five-PR cut was a planning hypothesis. Tight code dependencies may require
splitting a row into two green PRs; record that before dispatch. If the family
exceeds six PRs, or two calendar weeks from its first implementation assignment,
hold an early scope checkpoint instead of silently consuming an unbounded
budget. These are review thresholds, not promises or execution timeouts.

Each PR must be green with its own removal set. For temporarily shared routers,
name the remaining operation and delete only its family dispatch cases; do not
remove a module still needed by an explicitly deferred family. Grant writing
must be in the first measured family; a raw fixture INSERT does not prove it.

The grant/write proof in D3-1b needs a normally issued agent credential. Move
the minimal `account.token_issue` path from D3-1c into that PR if an existing
supported issuer cannot satisfy the new contract without preserving a removed
credential path. Do not substitute fixture insertion or defer the proof until
the family gate. D3-1c then completes delivery/revocation and removes the
remaining issuance paths; report the actual cut in the measurement ledger.

### D3-1 addendum on credential usage

The S1-4 decision is to keep credential usage recording off the shared
operations surface. Verifying a bearer token, rechecking access and authorizing
a replay leave `principal_credentials.last_used_at` unchanged. Its last writer
left with the old authenticator, so a stored timestamp comes from an earlier
release: it can predate actual use, and a null value can belong to an active
credential. D3-1 must never infer inactivity, expiry
or permission to revoke a credential from that field.

The credential table is fenced. Updating a timestamp on a read would require
an announcement, preparation and confirmation, and a crash before commit
could require operator recovery. Even a rate limit would give the first read
in each interval that failure mode. Keep the HTTP and MCP checks that assert
unchanged timestamps and no calls to the legacy usage writer. Issuance,
revocation and explicit session renewal retain their own write rules.

## D3-2 delivery boundaries

The [Knowledge disposition table](authorization-operation-dispositions.md#57-family-7-knowledge)
is the operation-by-operation inventory. Start at `07579e4a` with
`knowledge.create_thread` already mounted. The family adds 26 content
operations and five attachment operations. The work has three steps.

1. **D3-2a, content and approval authority.** Enforce the project ID grammar
   at creation and Hub import. Resolve each named record by project, kind and
   ID, including both memories in a replacement. Run the operations for rows
   7.1–7.12 and 7.15–7.29 against real stores in isolation before enabling
   any new public entry point. Check the complete retained result before
   committing. The runner owns replay. Record the authenticated author in
   the content and its history. A person's permission to approve a memory
   leaves the [owner consent rules](knowledge-current-state-design.md#owner-consent-tiers)
   unchanged. Test a provider approval that does not establish owner consent.
2. **D3-2b, switch content clients together.** Mount those operations on
   the API, operations MCP listener and operator CLI. Remove the corresponding
   old entry points in the same change, including the old thread creation
   path. Rows 7.13 and 7.14 use `project.status` and `project.list`. The two
   dashboards lose the separate Knowledge credential and disconnect controls.
   Before enabling CLI approval, update the format 2 transfer checks for
   local approvals. A current approval must match its history event by
   project, memory, revision, author and time. Require the reserved author
   and a local method together. Preserve earlier approval events after
   edits and supersession. Refuse ambiguous evidence before any file or
   database write. Test a round trip through both local methods and verify
   that neither establishes owner consent. Format 1 remains unchanged.
3. **D3-2c, attachment effects and limits.** Move rows 7.33–7.37 together.
   Verify manifest and file limits separately, including a refusal before a
   file write and an authority change at admission. Keep large request and
   response allowances local to their operations. Record their test cost.

| Caller at the start of D3-2 | Replacement or deletion |
| --- | --- |
| `/api/knowledge` in the dashboard and authentication routers, `ProviderKnowledgeApplication` and `KnowledgeService.dispatch` | `/api/operations/knowledge.<name>` for each migrated content and attachment operation. Retire each old case when its replacement mounts. |
| `registerKnowledgeTools` on `/mcp` | `knowledge_<name>` on `/mcp/operations`. Expose approval only on the full-authority catalogue. Use the existing project read tools for rows 7.13 and 7.14. |
| `knowledge-management.ts` generic JSON and input-file calls | Private unix socket or offline controller lock, alongside the existing `knowledge threads create` command. Keep Hub planning local and execution under the offline operator lock (7.40–7.41). |
| `knowledge-client.ts`, editors, memory, task, export and attachment views in both dashboards | Operation calls under the current installation, open or account session. No separate bearer or automatic retry of an uncertain write. |
| Package smoke and authorization checks, proxy trial, provider proofs, browser fixtures and integration clients | Exercise the replacement routes and retain explicit refusal probes on the retired paths. |
| Project archive, restore and runtime links (7.30–7.32) | D3-3 replaces archive and restore and removes linking. Until then only these cases may remain on the old routers after D3-2. |
| Offline project transfer (7.38–7.39) | D3-2b covers the local approval provenance change above. D3-10b moved the transport and validates the destination, including project IDs on import. |

Legacy idempotency records cannot answer a retry through the operations
registry. Reconcile any uncertain legacy write before switching clients.
Prevention of new invalid project IDs leaves existing IDs untouched. Release
still requires the agreed manual repair procedure and conforming stored IDs.

**Hub import dependency discovered in D3-2b.** The step-26 constraint on
`knowledge_import_batches.authentication_method` excludes `local_lock`.
Publishing a new project also tried to give its author a legacy grant,
which the step-56 guards forbid for the reserved operator. Row 7.41
therefore needs both a storage and a publication change in D3-2b. Extend
the provisional step-56 rebuild to pair the operator with `local_lock` on
import batches. Keep existing batch authors, methods, staging rows and
source references intact. Create no grant for the operator. A batch that
belongs to a different author still fails the identity check on resume
or replay. Rebuild integration fixtures and check the released baseline
through the explicit upgrade. The released steps through 49 stay frozen.

## D3-3 delivery boundaries

Start at `9726ac44` with 52 operations mounted. A project owns Knowledge
and grants. A registration identifies a repository on one machine. Several
registrations can belong to the same project. Keep the two IDs distinct
even when upgrading a database where the strings happen to match.

1. **D3-3a, prepare and commit the six mutations.** Exercise the definitions
   over SQLite before mounting them. Authorize a fresh attempt before Git
   discovery or port selection. Release database admission during this work.
   On return, recheck the caller, mappings, deadline and connection before
   accepting either a result or a refusal. Repeat the path and configured
   port checks before the declared commit point. Create a project and its
   optional registration in one transaction. Keep project status revisions
   separate from registration mapping versions.
2. **D3-3b, switch callers and retire the old paths.** Mount all six on
   HTTP, operations MCP and the operator CLI. Both dashboards must be able
   to reach registrations beyond the first 16 through authorized reads.
   Show a parentless registration only to full authority. Use the observed
   mapping version for detach and move. On a conflict, refresh the mapping
   before the user decides whether to try again.
3. **D3-3c, wait for a project change.** Bind `project.wait` as a bounded
   one-event stream on the same three surfaces. Recheck access after the wait
   and at delivery, including a timeout and the final MCP write. Keep the
   default wait at 10 seconds and the maximum at 20 seconds. Bound the number
   of waiters and dispose them on cancellation. Leave the run target with
   D3-7 and the general event subscription with D3-8.

| Caller or effect | Replacement and verification |
| --- | --- |
| `POST /api/projects`, socket and CLI project add, installation dashboard | `project.create` with a registration. Choose an omitted port in the operation. Return a summary without executable, arguments or environment. |
| `create-knowledge-project` through identity administration | `project.create` without a registration. Both forms require installation permission `projects:create`. |
| `archive_project` and `restore_project` through legacy Knowledge dispatch | `project.archive` and `project.restore` require `project:manage` and the observed revision. Record the authenticated author in history. |
| `link_runtime` and the last legacy Knowledge routes and tools | Remove them. Use `registration.attach` for a new registration and `registration.move` for an existing one. Check management rights on both the original and the destination projects, including at release and replay. |
| Project DELETE, socket and CLI project remove, dashboard removal | `registration.detach` removes only the machine registration. Verify the project, history, grants and content remain. Confirm the removal through the resolver. |
| `wait_for_status_change` with a project target | `project.wait` uses a project cursor. Retire only the project target from the legacy wait while run waits still depend on it. |

D3-3a landed through [PR #210](https://github.com/pioootrek/worktree-control/pull/210)
at `80c1383d`. It added preparation, reauthorization and lease cleanup
to mutation delivery. D3-3b landed through
[PR #211](https://github.com/pioootrek/worktree-control/pull/211) at
`99879cfc`. It mounted the six writes, bringing the registry to 58
operations. Knowledge reads the project header from the first status
page. Views that display registrations follow the remaining pages.

### D3-3c acceptance cases

- Start with a cursor the controller has never issued. Expect an immediate
  answer with a fresh cursor and the first compact status page. Use that
  cursor for the next wait. Without a change, expect a timeout carrying
  the cursor and retry advice, with no repeated snapshot.
- Exercise an empty project and a project with more than 16 registrations.
  A change on the second page must wake the caller. The caller can use
  `project.status` to read the remaining pages. Changes in a different
  project must leave the cursor alone.
- Change the caller's access during the wait and again while MCP prepares
  a reply. Check that the final decision covers both a change and a timeout.
  A refusal must withhold the cursor and all status fields.
- While a wait is idle, run an independent admitted operation. Abort the
  wait and check that another request can use the freed slot. Exercise
  cancellation, shutdown and the shared limits with run waits still open.
- Reject a project target on the old MCP tool, including a request that
  supplies both target IDs. Keep a positive test for a run target.

## D3-4 delivery boundaries

This section records the pre-cutover inventory and review at D3-4a.
The [joint cutover](#d3-5-joint-cutover) takes the remaining obligations
together. See the [current definitions](authorization-contract.md#claims-and-runtime-d3-4-and-d3-5)
for the mounted operations.

Start at `925c7b91` with 59 operations mounted. A claim reserves the managed
server of one registration for one coordination session. It never starts,
stops, moves or selects a server (owner decision `42019833`), and only a
human breaks another session's claim, never on MCP (`fb1567d5`). The lead's
D3-4 decisions L1 to L9 and their two amendments fix the cut below.

**Dependency discovered in D3-4.** The old runtime paths accept only a
legacy holder proof that the old claim issuers create:

- `/mcp` `start_project`, `restart_project` and `stop_project` need a claim
  that `claim_project` stored in the MCP session;
- `/api/runtime/mutate` start, restart and stop need the provider-bound
  human lease of its own `claim` operation;
- the installation dashboard acts as `local-user`, whose lock only
  `POST /api/projects/:id/reservation` creates.

A coordination-session claim satisfies none of them. Deleting the old claim
entry points before `runtime.start` exists (D3-5) would therefore leave
agent start and stop on `/mcp` without any working path. D3-4a deleted
nothing and mounted nothing. On 2026-12-22 the owner chose **variant A**
and authorized D3-5 (Knowledge replies `f366ddee` and `a39116f5`).
D3-5 owns the removal of the old claim entry points. The replacement
operations for claims and runtime control must reach clients together.

1. **D3-4a, unmounted claim operations.** This step adds the strict shared
   input contract and result decoder of `claim.acquire`, `claim.renew`,
   `claim.release` and `claim.force_release`, their four definitions over
   bootstrap ports, and the sealed `liveSession` requirement with its
   refusal `unauthenticated`/`coordination_session_required`. It also binds
   the request fingerprint of such an operation to the session, adds
   `claim.acquire` to the runner's acquiring allowlist, and lets the
   resolver read `project_claim` (the registration's slot) and `claim` (the
   instance addressed by registration ID and claim ID). Schema step 60
   adds `registration_claim_slots` and `registration_claim_floor` with
   their slot store. Composition tests run on synthetic SQLite. No
   production composition builds the operations, no reader is switched, no
   client changes and the registry stays at 59 operations. See the
   [contract](authorization-contract.md#claims-and-runtime-d3-4-and-d3-5).
2. **Later sub-steps.** The lifecycle hold and real delivery, background
   renewal, the read projections (`own`, holder kinds, claim ID), bridges
   for the old runtime, configuration and test paths, mounting, both
   dashboards, the CLI and the retirement of the old entry points. The
   [joint cutover](#d3-5-joint-cutover) covers these changes.
   Of the 29 old entry points in the inventory at `925c7b91`, the joint
   cutover retires 26 claim paths and the `runtimeMutate` client.
   Session claim handle disposal and MCP session claim gauges belong to
   D3-8. Of the 17 internal deferrals, 7 belong to D3-5, 1 to D3-6,
   4 to D3-7, 3 to D3-8 and 2 to D3-12.

The security double review of D3-4a was done by two reviewers from
different model families, a static review and an attack review. None of
their findings is reachable through a transport at the D3-4a head, because
the four operation flows are unmounted; schema step 60 itself runs in every
integration build. Both reviewers re-checked head `7d420e17` and
recommended merging D3-4a as an unmounted step, with no blocker. The items
of that re-check are taken in D3-4a: the slot's registration ID in the
operation contract's grammar, one time domain for every claim instant, test
isolation and coverage, and wording. The remaining open items are
obligations of the later sub-steps, to be met before the operations mount:

- **Clock.** An authoritative non-decreasing clock, or a fail-closed rule
  for a clock that moves back, covering reads as well as writes. Today only
  a write earlier than the slot's last write is refused.
- **One phase time.** The runner samples the phase time once, before
  resolution, and the handler and store share that sample; the resolver
  samples the clock again at each claim lookup. With a clock that only
  moves forward, the later lookup can see a claim elapsed that the earlier
  phase sample still sees live, for example an acquisition resolved over an
  empty slot that the store, at the phase time, still finds held, answered
  as `claim_store_disagreed`. The opposite order, live in resolution and
  elapsed in the effect, needs a clock that moved back (see the item
  above). The runner's phase time must be passed into claim resolution
  before mounting.
- **Exact confirmation.** Transition confirmation must be bound to the
  revision that the store returned, or every slot change must be
  serialized through confirmation by the lifecycle hold. Otherwise a
  successor's acquisition and release before confirmation could be
  confirmed as the earlier receipt.
- **Audit retention.** The claim audit events need retention. Today they
  are bounded only per acquisition cycle and removed with their
  registration.
- **Discovery cancellation.** Done in D3-4a. The acquisition preparation
  lists the registration's worktrees with one Git listing under the
  request's signal and reads no tree's status. An abort removes a listing
  that is still queued for Git capacity before it starts, and stops one
  that is running.
- **Preparation refusal on the direct path.** A `claim.acquire`
  preparation that rejects reaches the caller differently by path. Through
  `run()` without a delivery the runner returns the rejection at once,
  before phase 3, so no fresh decision runs even when the caller's grants
  were revoked during the wait. Through `mutationRelease` the runner holds
  the failure and answers only after phase 3, whose fresh decision wins, for
  example as `not_found`/`resource_not_found`. The real preparation reports
  an unlisted worktree as a verdict, which waits for phase 3 on both paths.
  It rejects on cancellation, a failed listing
  (`unavailable`/`worktree_discovery_failed`), a database admission failure
  or an internal error. `runner.claim-acquire.test.ts` pins both paths;
  the behaviour is unchanged in D3-4a. Before mounting, either every
  transport reaches `claim.acquire` only through the delivery path, shown by
  a test, or the direct path decides again before it reports the
  preparation's refusal.
- **No claim-only mount.** The operations must not mount before the
  cutover below. Until then legacy effects cannot see a new claim, and the
  two stores together could admit two holders.
- **Legacy expiry.** An unreleased legacy reservation blocks acquisition
  even after its legacy expiry has passed. The store does not repeat the
  legacy agent and provider-sidecar expiry rules. This is deliberately
  fail-closed in D3-4a, and no transitional mount may carry it.

Cutover checklist, in one head:

1. One issuer. Release every unreleased legacy reservation, elapsed rows
   included. Guard the database against every new legacy writer, make the
   legacy acquisition fail closed before mounting, and prove that no legacy
   row can appear after a new slot.
2. One protection reader for effects. Switch or explicitly deny every
   legacy reservation check: runtime for agents, provider sessions and
   humans, configuration, and test enqueue and dispatch. An exact-session
   bridge compares the server-resolved full binding. Equality of principal,
   owner string, credential, account or tab is not enough.
3. Every read and registration transition. Switch project list and status,
   the legacy dashboard and compact projections, registration move, detach
   and removal, and the human lease and force paths. An active new claim
   blocks move and detach where required. Removal must not become an
   implicit force release that agents can reach.
4. Human-only break glass. Before registration, test force release for an
   API installation caller in token mode, anonymous open mode, MCP, the
   worker, offline and agents, against the accepted rule: in open and token
   mode the human-only rule holds by surface, because the dashboard is the
   installation actor on the API listener (owner decision `fb1567d5`).
5. One phase clock and exact confirmation, as above. Test direct and
   buffered delivery and replay at the exact expiry, with the clock moving
   forward and backward.
6. Legacy expiry parity. Test agent and provider-sidecar expiry and a
   successor's acquisition at the exact boundary.
7. Bounded and disclosed history. Add the audit bound. Keep the
   acquisition's `coordination-session:<id>` actor, the worktree, the
   expiry, claim IDs and release actors out of any client audit projection
   unless that exact disclosure is authorized.
8. Mounting and recovery proof. Only then register the HTTP, MCP and unix
   surfaces, with force release off MCP, the worker and offline. Test
   quarantine, the explicit upgrade, registration removal and recreation,
   successor replay, `outcome_unknown` and schema rewind on synthetic
   fixtures.

There is never a period in which both stores can issue claims. The cutover
step releases every active legacy reservation, adds a database guard
against new unreleased legacy rows and switches every reader in one head.
Until then an acquisition refuses while the registration has an unreleased
legacy reservation. Every unreleased row counts, including one whose legacy
expiry has passed; this is deliberate until the cutover.

## D3-5 joint cutover

The starting point is `b64eabfb` (PR #213, schema 60, 59 mounted
operations). The four claim operations and the six runtime operations
bring the expected total to 69. The [runtime
dispositions](authorization-operation-dispositions.md#34-runtime) and
[lifecycle rules](authorization-operation-dispositions.md#41-lifecycle-invariants-and-the-claim-rule)
govern every client. Check the following sequences on the same revision
as the D3-4 checklist above. The focused WTC preset
`node:test:claim-runtime` runs `pnpm run test:claim-runtime` across the
store, runner, lifecycle, mounted MCP renewal, input and receipt
contracts, and CLI. Exercise the installed package and both dashboards
separately.

1. On HTTP, MCP and the online CLI, acquire a discovered worktree and
   observe that the server remains stopped. Start, restart and stop it
   explicitly. Check that the claim survives each operation. Start again and release it
   while the server is running and verify the server continues to run.
2. With no claim, an authorized caller can start, restart, stop and switch.
   Recheck the slot immediately before each effect. With a claim, a second
   session of the same principal cannot act as the holder. A switch moves
   the holder's claim with the worktree and leaves an empty slot empty.
3. Keep the existing capacity slot across restart. Check port occupancy,
   process ownership, loss of authority while awaiting readiness and
   failure after stopping. Return the actual effect state. A retry must
   never repeat a completed stop or spawn.
4. Exercise `runtime.force_stop` and `claim.force_release` independently
   on the dashboard and online CLI. The first leaves the claim intact.
   The second leaves the process intact. Neither is available on MCP in
   any mode. Filter `runtime.metrics` by current project read access.
5. Exercise the [coordination rules](auth-phase-p-sessions-plan.md)
   with an idle client. Automatic renewal ends within 15 minutes of the
   last qualifying activity. A successor can acquire within 45 minutes.
   Closing a session leaves its claim to expire and preserves the server.

## D3-6 configuration and presets

The base is `71582db4` (PR #214, schema 61). The
[configuration operations](authorization-contract.md#configuration-and-presets-d3-6)
bring the registry from 69 to 88 operations. The
[family 3 replacements](authorization-operation-dispositions.md#53-family-3-configuration-and-environment-profiles)
apply to all eleven rows. Row 4.1 adds `test_preset.list`. The remaining
test-run rows belong to D3-7. The three Godot operations remain together
in D3-8. Historical schema 48 receipts are still validated during upgrades.

| Retired access | Replacement |
| --- | --- |
| Registration HTTP suffixes `tls`, `environment`, `environment-profiles` and `environment-profile-selection` | `config.tls_set`, separate structure and values operations, `profile.delete` and `profile.select` |
| `test-environment-profiles`, `test-preset-profiles` and `test-preset-timeouts` | `test_profile.*`, `test_preset.assign_profile` and `preset.timeout_set` |
| Cookie `/api/runtime/configuration` and the presets action of `/api/runtime/tests` | The same operations under `/api/operations` with provider session checks |
| Installation and scoped MCP configuration tools, including `list_test_presets` | [Operations tools and permissions](authentication.md#configure-a-registration-integration-branch) |
| Dashboard configuration and preset fields, account profile and timeout requests | Per-registration operations on both dashboards |
| Provider and scoped configuration writers and retry caches | Shared runner, session slot check and SQLite configuration port |

Use `node:test:configuration` for focused checks. Inspect the retained receipt
and audit, check holder and other-session writes, revocation and revision
conflicts, and compare the two dashboards after a refresh. Exercise preset
discovery separately from test execution.

## D3-7 test runs and the queue

The base is `49a9a139` (PR #215, schema 61). The
[test run operations](authorization-contract.md#local-test-runs-and-the-queue-d3-7)
bring the registry from 88 to 102 operations. Schema step 62 stores the
[origin of each run](architecture.md#test-run-origins-schema-step-62-integration-branch-only),
which closes the intent lookup deferred from D2 (`6d680061`).
[Rows 4.2 to 4.11, 6.6, 6.7 and 6.9](authorization-operation-dispositions.md#54-family-4-verification-and-test-runs)
apply.

| Retired access | Replacement |
| --- | --- |
| Test tools and the queue resource on `/mcp`, installation and scoped | `test_run.*` and `test_queue.*` on the operations endpoint |
| `wait_for_status_change` | `test_run.wait` |
| Token routes for runs, history, metrics and the queue limit | The same operations under `/api/operations` |
| Cookie `/api/runtime/tests` and `HumanVerificationService` | The same operations with provider session checks |
| CLI and socket `test-run inspect` and `test-run stop` | `test_run.admin_inspect` and `test_run.admin_stop` |
| `testRuns` and `testQueue` in the dashboard aggregate | Per-registration history and the queue read on both dashboards |

Use `node:test:test-runs` for focused checks.

## D3-8a storage, capacity, logs, diagnostics and Godot Web

The base is `fc136828` (PR #216, schema 62). D3-8 is split on an authorization
boundary. The first part moves
[twelve bounded operations](authorization-contract.md#storage-capacity-logs-diagnostics-and-godot-web-d3-8)
and brings the registry from 102 to 114. The second part adds the long-lived
`events.subscribe` and removes the dashboard aggregate. There is no schema step.
[Rows 5.1 to 5.3](authorization-operation-dispositions.md#5-disposition-of-every-matrix-row),
6.1 to 6.5, 6.8, 13.1 and 13.4 apply.

| Retired access | Replacement |
| --- | --- |
| `/api/settings/capacity`, `/api/directories`, `/api/mcp/diagnostics` | `capacity.set`, `directory.browse`, `diagnostics.mcp` |
| Registration HTTP suffixes `storage/refresh`, `storage/cache`, `godot-web` and `godot-web/rebuild` | `storage.refresh`, `storage.cache_delete`, `godot_web.*` |
| The remaining installation tools, scoped diagnostics tools and capacity resource on `/mcp` | The same operations on `/mcp/operations` |
| CLI `mcp diagnostics`, `project godot-web`, `project rebuild-web` and their socket commands | `system OPERATION --input-stdin` |
| Automatic storage measurements during dashboard refreshes | An explicit `storage.refresh` |

Use `node:test:system` for focused checks. Cache deletion and Godot Web each
need a separate review.

## D3-9 DEV Vault

The base is `e5046042` (PR #219, schema 62). The
[six Vault operations](authorization-contract.md#dev-vault-d3-9) bring the
registry from 115 to 121. There is no schema step.
[Rows 8.1 to 8.13](authorization-operation-dispositions.md#58-family-8-vault)
apply, and deferral D4 is closed. The first pull request replaces the
operations and removes every old path. The second adds the dashboard view.

| Retired access | Replacement |
| --- | --- |
| `POST /api/dev-vault` and the `dev_vault` tool on `/mcp` | `vault.*` under `/api/operations` and on `/mcp/operations` |
| CLI `vault --endpoint URL` with its token and owner key variables | `vault OPERATION --input-stdin` through the controller's private socket |
| `WORKTREE_CONTROL_DEV_VAULT_OWNER_PUBLIC_KEY_FILE` and the signed owner proof | The `secrets` role |
| Requests, approvals, once grants and their receipts | `role.grant` and `role.revoke` |
| The Vault's own restore boundary | Not needed: a stored grant has no effect |

Use `node:test:dev-vault` for focused checks. Review the encryption, the
fenced table and the key change separately.

## D3-10 user schedules and logical transfer

The base is `d9d82336` (integration, schema 62). There is no schema step.
[Section 3.10](authorization-operation-dispositions.md#310-backups-and-exports)
and rows 7.38, 7.39 and 10.1 to 10.7 apply. The work is three pull requests:

| PR | Content | State |
| --- | --- | --- |
| 10a | The [seven schedule, artifact and recovery operations](authorization-contract.md#user-schedules-and-exports-d3-10), registry 121 to 128, ledger format 3 | done |
| 10b | The [three project transfers](authorization-contract.md#project-transfer-d3-10b), registry 128 to 131 | done |
| 10c | The [Exports view](dashboard.md#exports) of the dashboard | done |

| Retired with D3-10a | Replacement |
| --- | --- |
| `GET` and `POST /api/user-backups` | `user_backup.*` under `/api/operations` and on `/mcp/operations` |
| Socket command `user-export-recovery` and CLI `backup user-cleanup` | `user_export.recovery_*`; CLI `user-backup` |
| The dashboard schedule panel and its separate credential | The view of 10c |
| `UserSchedules.authorize` and the stored actor | The stored principal, decided on current grants |

| Retired with D3-10b | Replacement |
| --- | --- |
| CLI `backup export-project` | `transfer export` |
| CLI `backup import-project`, for new projects alone | `transfer create`, and `transfer import` into the existing project |
| Offline use alone | The controller's private socket, or offline |

For 10b, review the file handling, the merge into an existing project and the reading
of imported approvals separately. The step
`project-transfer-between-two-installations` of the installed acceptance moves
a project between two installations.

## D3-11 installation backups, restore and rebind

The base is `aed14743` (integration, schema 62). There is no schema step.
[Section 3.10](authorization-operation-dispositions.md#310-backups-and-exports)
and rows 9.1 to 9.10 apply. The work is two pull requests:

| PR | Content |
| --- | --- |
| 11a | The [ten operations](authorization-contract.md#installation-backups-and-restore-d3-11), registry 131 to 141, handoff format 3, the CLI |
| 11b | The dashboard view |

| Retired with D3-11 | Replacement |
| --- | --- |
| `GET` and `POST /api/backups` | `backup.*` under `/api/operations` and on `/mcp/operations` |
| Socket commands `backup`, `backup-remote` and `backup-monitor` | The same operations on the private socket |
| CLI `backup now` and `backup list` | `backup create` and `backup overview` |
| The credential check inside backup and restore work | The stored principal, decided on current grants |
| The empty authorization of an offline restore | The local operator under the controller lock |

Review the restore handoff separately from the transports.

## D3-12a worker recovery

The base is `ae75bf32` (integration, schema 62). There is no schema step.
Section [3.12](authorization-operation-dispositions.md#312-remote-verification-and-workers)
and rows 12.9 and 12.10 apply. The remote submitters, the worker protocol and
the registration of workers are separate pull requests of D3-12.

`worker.recovery_inspect` and `worker.recovery_reconcile` take the registry from
141 to 143. The [contract](authorization-contract.md#worker-recovery-d3-12)
describes them.

| Retired with D3-12a | Replacement |
| --- | --- |
| The owner session and the environment credential of `remote-verification inspect` and `reconcile` | The local operator under the controller lock |
| The raw journal in the output of `inspect` | Allowlisted attempts and `truncated` |

The commands keep their names and options. A real reboot was not repeated on
this build: the tests simulate the boot of the journal.

### Removing maintenance backups: design only

`pre-migration-*`, `pre-establishment-*`, `pre-project-id-repair-*` and
`pre-upgrade-*` copies are the way back from an upgrade or a project ID repair.
They are never retention candidates, and today the operator removes them by
hand. No accepted disposition names an operation that
deletes them, so D3-11 adds no code. The design, for the owner to decide:

- `backup maintenance list DIRECTORY` and `backup maintenance remove ID
  --directory DIRECTORY --confirm CONFIRMATION`, for the local operator only.
  Neither is an HTTP or MCP operation, and no schedule or age rule deletes one.
- Only a directory whose name matches the pattern, directly in `DIRECTORY`,
  private, owned by the controller's user, and holding exactly the files its
  manifest lists. A link, a foreign file or an unreadable manifest refuses.
- The list shows ID, source schema, time, size and a confirmation computed from
  the ID and the manifest. `remove` checks it again right before the change.
- Refused while a restore or an upgrade is unfinished, when a restore record
  names the copy, and for the last copy that can return to an older schema
  unless a verified newer copy of the current schema exists.
- One copy at a time: a durable intent, a rename inside the directory, then the
  removal. A crash leaves either the whole copy or an intent that the next
  `remove` finishes.

## Explicit deferrals and exclusions

| Old path / unfinished obligation | Why it remains | Deleting or resolving step |
| --- | --- | --- |
| Legacy `/mcp` in `mcp-runtime.ts` | Closed in slice E: the runtime, its session governor and its place holder in the shared budget are deleted. `/mcp` answers 410 and the listener serves only `/mcp/operations` | F2 removes active `legacy` mode and adds the [confirmed conversion](authentication.md#convert-a-legacy-installation-integration-branch). Later F work stays open |
| Internal `IdentityService.describeIdentity` calls | Closed: D3-12 removed `remote-verification-controller.ts`, their last caller | None. D3-10a removed `UserSchedules.authorize`. D3-1a retired owner sessions and preserved historical author IDs |
| Sensitive output field allowlists (D5) and source-reading residues (D8) | different application resources and awaited effects | each affected family, with exact DTO and await-site assertions |

D3-8b removed the last aggregate readers. Both dashboards compose
`project.list`, `project.status`, `project.worktrees` with `insights`,
`storage.read`, `godot_web.status`, `runtime.metrics`, the capacity reads and
the D3-7 test operations, and read again what an `events.subscribe` event names.
`diagnostics.mcp` supplies the MCP status and the listen address of the
open-mode banner. `doctor` composes `project.list` and `project.worktrees`, and
`service status` reads `capacity.detail_read`. An unknown default branch, merge
state or worktree status protects the worktree from cleanup, as the snapshot did.

| Retired with D3-8b | Replacement |
| --- | --- |
| `GET /api/dashboard`, `GET /api/dashboard/live` and the socket command `project` with `dashboard` | The reads above |
| `POST /api/projects/<id>/metadata/refresh` | `project.worktrees` and `test_preset.list` |
| `GET /api/events` | `events.subscribe` |

D3-12b takes the registry from 143 to 150, adds schema step 63 and worker
protocol 2. The [contract](authorization-contract.md#remote-verification-and-the-worker-protocol-d3-12)
describes them. After slice E, the read `remote_verification.list` takes the
registry to 151 and adds indexes to step 63.

| Retired with D3-12 | Replacement |
| --- | --- |
| MCP `submit_remote_verification` on `/mcp` | `remote_verification.submit` (MCP `remote_verification_submit` on `/mcp/operations`, HTTP, CLI `remote-verification submit`) |
| MCP `get_remote_verification` | `remote_verification.get` (MCP `remote_verification_get`, CLI `remote-verification status`), without the output |
| MCP `get_remote_verification_logs` | `remote_verification.get_logs` (MCP `remote_verification_get_logs`, CLI `remote-verification logs`) |
| MCP `cancel_remote_verification` | `remote_verification.cancel` (MCP `remote_verification_cancel`, CLI `remote-verification cancel`) |
| `POST /remote-verification/v1/poll` and `/report` on the worker listener | `POST /api/operations/worker.poll` and `worker.report` there, protocol version 2. Broker and worker are upgraded together |
| CLI `remote-verification provision` on the broker | `worker.register` (dashboard, MCP `worker_register`, CLI `worker register`). Submitters need `tests:run` instead of a grant |
| CLI `remote-verification provision` on the worker's machine | None needed: the mappings of the worker's configuration are enough |
| Worker tokens (`wts_`) and CLI `remote-verification revoke-token` | The token of the worker's agent account, revoked with `account.token_revoke`; in token mode the installation token and its rotation |
| Owner session of CLI `remote-verification inspect` and `reconcile` | The same commands as `worker.recovery_inspect` and `worker.recovery_reconcile`, for the local operator of a stopped controller |

The deferral inventory is bounded by these deletion steps. Add each newly
found caller to its family before accepting the change.

## Test budget and execution policy

The following are planned per-family verification envelopes, not benchmark
results and not permission to increase WTC timeouts. Avoid repeating a full
unchanged suite after a docs-only amendment; record which evidence is reused.
All commands use managed presets, one heavy job at a time.

| Family group | Focused tests during implementation | Mandatory final gate / budget accounting |
| --- | --- | --- |
| D3-1 accounts/roles | runner/identity/role negative matrix and each changed provider boundary | full node:check (configured 1800s ceiling), build, installed artifact, both dashboards; three provider proof shards after schema changes |
| D3-2 Knowledge | content/approval, attachments/exports as separate focused groups | check/build, installed authorization matrix, two dashboard flows, docs; record large-payload test cost separately |
| D3-3 projects | mapping/transition/resolver and port-selection tests | check/build, installed matrix, project creation/move UI; provider shards if schema changes |
| D3-4/5 claims/runtime | session/lease races, exact expiry, process ownership and capacity fixtures | check/build, installed matrix, managed runtime UI in synthetic environment; each actual process test marked heavy |
| D3-6 configuration | structure/value projections and secret receipts | check/build, installed matrix, profile/config UI |
| D3-7 tests | queue/cancel/intent/release outcomes and diagnostics | check/build, installed matrix and two test views; do not replay unrelated remote reboot acceptance |
| D3-8 system/streams | waiter/event cancellation, cache admission, bounded aggregates; Godot separately | check/build, installed matrix, event/live-refresh UI; actual external tooling checks explicitly scoped |
| D3-9 Vault | crypto/AAD/grants/retention and restore boundary | check/build, installed matrix and Vault data flow; no real secrets |
| D3-10 schedules/transfer | owner isolation, artifact delivery, imported history and ID grammar | check/build, package transfer fixtures, both relevant dashboards |
| D3-11 backups | interrupted restore and handoff, old-format baseline fixtures | check/build, package backup/restore acceptance, synthetic recovery only |
| D3-12 remote | requester/executor/generation assignment, rotation and recovery | check/build, installed worker matrix, open non-loopback acknowledgement; distinguish isolated fixtures from later approved real worker trial |

For each PR budget **one** targeted run while stabilizing and **one** final
full gate once the head is stable; failures or changed code justify more, not
automatic repetition of every historical acceptance. Use `node:test:fast`
for the fast tier when applicable. Full `node:check` remains the PR gate, not
the older 900-second `node:test` preset as its substitute. Most other existing
presets have a 900-second ceiling: discover the actual binding each time. If
a suite exceeds it, split tests at meaningful boundaries/register appropriate
presets; do not bypass WTC or alter guards. The ceiling is not estimated
runtime. Record actual wall time, queue time, suite count, retries and failures
for each family. Auth-provider proof shards are not silently credited to CI.

## CP measurement and decision

Start the ledger with D3-1a's first assignment and finish at the final merged
family head. Include preparation, implementation, review and correction time;
separate queue time and owner wait. List PR count, calendar days, human
decisions, actual added/removed production lines, test/docs lines, new target
operations, and eliminated old entry points. Report denominator 13 for newly
migrated account/role operations and list the separately cleaned four mounted
reads; do not inflate throughput by counting deletions as new operations.

The ledger has a row for each of the 13 new operation IDs and separate rows
for each of the four mounted-read cleanups. Each row records actual production
lines added, removed and net, linked PRs and active calendar dates/days. Put
shared runner, transport and dashboard changes in an explicit shared-cost row
with the consuming operation IDs; count each changed line once, not once per
consumer. Reconcile those rows with family totals. Report family PRs/days and
production additions/removals per new operation using the denominator 13,
alongside the actual rows, never as a uniform cost estimate. Overlapping
per-operation dates are not summed into family elapsed days. Test/docs changes
remain separate, and already-mounted cleanup does not inflate the denominator.

CP asks whether one breaking release still holds and whether the remaining
family cut is affordable. Provide remaining target operations and unresolved
dependencies, never multiply one unusually easy family into a confident
project estimate. Options are continue, reduce/re-cut scope, or change the
release strategy; the owner chooses. No automatic release or continuation
past this checkpoint is implied by approving P.

## Release blockers and carried findings

| Finding | Resolving step and proof |
| --- | --- |
| Unclean-stop fence (`13e00db3`) and hidden failure causes (`bed9dded`) | P(c), S1 matrix and safe cause preservation |
| Local authorship of Knowledge threads | [P(d), S2](auth-phase-p-operator-plan.md) records `operator` with `local_socket` or `local_lock`. Verify history across replay and transfer, and keep historical authors separate from trusted requesters. |
| No project grant writer / no installed authorized agent write | D3-1b, use the public new operation then the retained Knowledge write |
| Project-ID grammar create/Hub import and manual nonconforming-ID migration | D3-2; inspect before release, explicit operator mapping, never silently rename |
| Vault ciphertext embeds grants | Closed in D3-9: the service reads only entries and audit events, and the next write drops the rest. The upgrade test opens a released state that holds an approved grant. |
| Open worker listener off loopback | D3-12, owner decision 4(b) of 2026-12-26: refused at start unless the operator sets `listener.acknowledgeOpenModeExposure`. No synthetic test certifies live exposure |
| Live-credential in-place upgrade not rehearsed | isolated synthetic live-credential rehearsal after D3-1, full released-baseline matrix at F; any real-backup inspection requires its own owner-named source and current AGENTS exception |
| HTTP read/query refusal outside admission (D2b-1) | D3-1e part 1, the runner delivers operation refusals inside admission. The adapter handles refused admission and release-policy failures. |
| Already-aborted signal at re-admission (D2b-1) | D3-1a before its first mutation, with exact cancellation and no-effect assertions |
| Acquire/idle effect delivery (D2b-1) | D3-3 first needs preparation before admitted project writes and bounded one-event delivery. D3-4a adds claim acquisition to the acquiring allowlist, unmounted; its delivery is verified when it mounts. D3-8 covers general streams. Verify each with its consumers. |
| Shutdown between content transaction and completion (D2b-2) | D3-1b checks `fenceRecovery.shutdownBeforeCompletion` in [both installed baselines](release-packaging.md). A retry returns the original result or an unknown outcome without duplicating the write. |
| Imported history treated as decisions | D3-10 and Knowledge import in D3-2; provenance does not authorize |
| Worker re-registration / generation-bound installation jobs | Closed in D3-12: an attempt keeps the generation of its worker's registration, and a token rotation or mode change cancels the pending requests of the installation |
| Resume recovery fails without useful row/category | S1 diagnostics: bounded protected category, no secret rows in public errors |
| No supported repair of fence-covered data | F operator runbook: explicit restore/quarantine only; a repair tool needs separate design, never ad-hoc SQL |
| Maintenance-backup deletion missing | D3-11 retention/cleanup command design; operator-controlled, owned bounded files |
| upgrade_backup_failed hides its cause / 0700 requirement | S1 diagnostics and F installed upgrade negative case |
| Ordinary startup cost unmeasured | S1 measurement and F final released-baseline timing |
| Provisional schema consolidation, legacy conversion, startup upgrade policy | F; released migration checksums frozen and rehearsed. F2 covers the [legacy conversion](authentication.md#convert-a-legacy-installation-integration-branch) |

The owner approved four release conditions on 2026-12-26 (Knowledge reply
`711749d9`). F implements them:

1. An "Upgrade notes" section of the release, as 0.2.0 has: the change is
   one-way, how long the installation is down, what expires, and a link to
   the guide.
2. One upgrade guide: preparation, `upgrade inspect`, a decisions file with an
   example, `upgrade apply`, the first start, and granting the roles again.
3. A table from every retired MCP tool, HTTP route and CLI command to its
   replacement, with the change of the shared `worktree-control` skill. The
   "retired" tables of this plan are its source.
4. The way back: the previous build with the copy taken before the upgrade,
   and what is lost. The dress rehearsal follows the guide literally and
   includes this path.

The original MCP task's production evidence gaps remain separate acceptance
work, mapped in [P(a)](auth-phase-p-sessions-plan.md). Completing a design or
passing synthetic tests does not close them.
