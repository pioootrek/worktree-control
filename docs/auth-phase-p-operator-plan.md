---
audience: "owner and implementers of auth unification"
last_reviewed: "2026-12-17"
source_of_truth: "P(d) accepted operator authorship plan under auth plan revision 5"
status: "reference"
---

# P(d): durable operator authorship

The [phase P decision](auth-phase-p-plan.md#decisions-accepted-on-2026-12-16)
accepted a reserved operator principal and two local methods. S2 starts
from `ed344188`, schema 55 on `integration/auth-unification`, after S1.
The structural change is provisional step 56. This page defines the design
and acceptance checks for S2.

## Starting point at schema 55

The operations contract already has a live `operator` actor, minted by the
private unix boundary or a lock-held offline context. In
[`knowledge-writes.ts`](../src/server/modules/operations/knowledge-writes.ts),
`authorOf` records that actor as `installation` / `none`.
[`identity/contracts.ts`](../src/server/modules/identity/contracts.ts) has no
stored operator kind or operator authentication method. The constraints on
`remote_principals` and `knowledge_history` must change together with their
readers; historical migrations 42 and 39 show those respective rebuilds.
The stored-principal decision path is separate from live context minting.

## Representation and authority

- Add one reserved installation-local principal ID `operator`, kind
  `operator`, active, with no credential, provider subject or role binding.
  Use one canonical constant across stores and public provenance contracts.
  An existing row with that ID and another kind
  is an explicit upgrade collision, never overwritten or inferred to be an
  operator. Inspection must surface it before any migration/data act.
- Add provenance methods `local_socket` and `local_lock`. They distinguish
  online and offline operator writes while both map to the live actor kind
  `operator`. They are attribution values, not accepted network credential
  types or new authentication modes.
- Derive the method from the runner's trusted listener boundary. Reject caller
  supplied actor/method fields. The reserved principal row cannot authenticate:
  minting still requires the live private socket boundary or sticky lock
  ownership through the final admitted phase.
- Reject use of the reserved row for role assignment, account/token issuance
  or provider-subject mapping. Do not convert a history row or imported author
  into the operations module's trusted `StoredPrincipal`. Preserve that
  module's existing durable operator decisions as specified below. A forged
  JSON object saying `kind: operator` remains unrecognized live context.
- Credential loss, socket boundary closure or offline lock loss still refuses
  work/release. Persisting a principal must not replace those checks.

| Representation | Authority boundary |
| --- | --- |
| Reserved `remote_principals` operator row, local method, or imported history | Provenance only; never mints a live context or a trusted requester |
| Live operator from private socket or lock-held offline context | Existing full authority and rechecks; no credential derived from the row |
| Trusted operations `StoredPrincipal { kind: operator }` recorded from an admitted requester | Preserve `decideForPrincipal`/`authorizePrincipal`: full authority in admitted modes, but no credential, coordination session, intent-origin or fresh-login evidence |
| Live `request_submitter`, schedule ownership and durable-principal comparisons | Preserve current comparisons; possession of provenance does not satisfy them |
| Project role named `operator` assigned to an account | Existing project-scoped permissions only; unrelated to the reserved author and local operator actor |

This matrix preserves [the accepted stored-principal contract](authorization-contract.md#remote-requests-and-stored-principals)
and `operations/principal.ts`. The initial review proposed denying all stored
operator decisions; that would change the accepted remote-request model and
is rejected here. New remote consumers must create trusted requester facts
only from admitted live authority, never from imported history or a user DTO.

Keep provenance kind/method types separate from credential-authentication
types. Widening `PrincipalKind`/`AuthenticationMethod` alone would widen
`CredentialAuthenticatedPrincipal` through its current `Exclude` aliases.
Use explicit closed authentication unions and distinct stored provenance
types; operator/local methods cannot inhabit a credential-authenticated shape.
Inventory Knowledge history, transfer and task-state validators together.
Do not add local methods to `OWNER_CONSENT_METHODS` as part of this authorship
change: attribution alone does not establish a human approval.

Reserve both the canonical ID and kind against generic `savePrincipal` and
all credential/grant/role/provider writers. Only the explicit initialization
act may create that row. Forbid extra operator rows, status/kind changes,
revocation/deletion and authority records referring to it. Enforce the
singleton/active/no-credential invariants at storage boundaries and in the
versioned schema where expressible; test direct writers as well as transports.

## Data transition

Step 56 changes structural constraints, indexes, triggers and versioned
schema validation. A separate explicit upgrade act ensures the reserved principal
exists; fresh creation uses its corresponding fresh-install initialization.
Both run under the same controller-owned connection and established upgrade
transaction/fence protocol. No independent connection is opened.

Preserve all old rows, IDs, foreign keys, history ordinals and AUTOINCREMENT
watermarks. In particular **do not relabel old installation/none rows**: they
do not prove whether the origin was anonymous open mode or local administration.
Imported historical operator labels are provenance only, never proof of a
current principal or a permission grant. Old export formats remain readable;
new exports version the added kind/method values and report unsupported input
explicitly on old consumers rather than coercing it to installation.

`knowledge.create_thread` is the first consumer. Its content write and history
entry use the reserved operator row with the trusted method atomically. Live
installation writes stay `installation_token` or `none` according to mode;
human and agent attribution stays distinct. Other mutation families adopt this
one author projection when moved; avoid a second ad-hoc mapping per transport.

The two local paths share one author ID. The live operator's `via` field
distinguishes `unix` from `offline`. A CLI request sent to a running
controller uses `local_socket`. A CLI request that owns the database offline
uses `local_lock`. The client cannot choose a method in its payload. The
offline path still refuses a keyed write before any effect.

Historical business and history rows retain their authors. Idempotency results
do not survive S2 `upgrade apply` as replayable: the existing schema-53-or-later
upgrade invalidates retained records to `unknown` and clears result/transition
payloads. For a still-authenticated caller and a retained matching key, the
post-upgrade result is `outcome_unknown`, never fresh execution or reattribution.
Revoked credentials may instead fail authentication; expired records remain
subject to the existing finite horizon. Do not introduce a compatibility
exemption in S2. Ordinary retries within the same upgrade generation retain
the existing replay rules, including S1's validated completed-result recovery.

Quarantine keeps the operator provenance row and history; it clears/revokes
security state as before. Its presence does not restore any authority. S2
does not convert `owner` accounts to `human` or replace the fence's legacy
owner-continuity field; those changes belong together to D3-1. Thus the S1
prepared continuity tuple must support that subsequent versioned transition.

## Cut, checks and completion

| Cut | Changes | Evidence |
| --- | --- | --- |
| S2-1 | Constraints and versioned readers; reserved-ID preflight and explicit upgrade act; fresh install | collision aborts before changes; old histories byte-equivalent; rebuild preserves references, sequence and effective fence/non-fence triggers; quarantine/restore/upgrade |
| S2-2 | Shared trusted author projection and `knowledge.create_thread` mount expectations, exports | online socket vs offline lock vs token/open/human/agent provenance; same-generation replay retains attribution; upgrade replay is unknown; release still admitted |

Candidate source areas: identity and Knowledge contracts, SQLite migration
registry/schema inspection/history queries, upgrade inspection/acts, Knowledge
export/import validators, operations author projection and installed-artifact
tests. Read their local guides before implementation. Apply the new projection
to all already-mounted mutations (one at the baseline), and inventory every
reader of principal kind/method before changing a closed union.

For the installed build, compare each thread's returned `createdBy` with
its stored `created_by` and the principal and method of its `created`
history event. Check both local paths in each supported mode. Keep the
network controls for installation and account callers. Replaying a socket
write through the CLI must preserve the author and history count. Repeat
the check after S1 recovery of a committed completion. After explicit
quarantine and upgrade, the surviving key must have no replayable result
and the original thread and its history must still have the same author.

Required negative cases: network token with ID `operator`; imported author
promoted to a trusted remote requester; import attempting to create an authenticated
operator; role or credential issue for it; account mapping to its row;
counterfeit context; socket/lock loss before release; same-key replay across
the S2 upgrade returns unknown without executing; duplicate/incompatible
reserved ID; generic status change or extra operator row; credential-type
widening. Positive controls preserve trusted stored-operator decisions and
live request-submitter comparisons. Require exact denial causes
and no effect, no secret or global authority in exported history.

Use focused identity/history/operations and installed-artifact WTC presets,
full check/build, docs validation, and all three auth-provider proof shards
after the schema step. New tests are justified by the changed provenance and
authority boundary. The completion record names the head, migration version,
managed runs/source matches and independent/security reviews. The parent auth
task remains open; S2 proves authorship, not migration of the other families.
