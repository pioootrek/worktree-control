---
audience: "owner, security reviewers and implementers of auth unification"
last_reviewed: "2026-12-17"
source_of_truth: "P(c) implementation plan for task 13e00db3 under auth plan revision 5"
status: "reference"
---

# P(c): interrupted fence writes

The owner accepted this design and the start of S1 on 2026-12-16
([decision record](auth-phase-p-plan.md)). The planning baseline was
`fcaa3ea4`, schema 53 on `integration/auth-unification`. S1-2 introduced
schema 54 in PR #192. S1-3 uses that schema for
[ordinary recovery](architecture.md#transaction-epochs-schema-step-54-integration-branch-only).
The accepted order is Knowledge reply `27a4e509-7d6f-41e3-aa6e-74f6444145dc`
in task `040062b4-eaa3-4540-9e7a-ca6d32408179`. The incident and existing
isolated measurements belong to task `13e00db3-b180-4734-b2c4-9f553cc26165`.

## Schema 53 baseline and threat boundary

[`security-fence.ts`](../src/server/infrastructure/sqlite/security-fence.ts)
publishes a pending witness before a fenced row changes. The BEFORE triggers
write random epochs; after the owned statement/transaction the fence confirms
the observed epoch. `inspect` refuses pending witnesses. `execute` can confirm
a rollback witnessed by the still-running sole owner, but a new process cannot
infer that the previous process rolled back. The migration and coverage files
define the versioned trigger inventory, including additions after schema 49.

The old proposal that an E0 database is safe merely because it matches the
last confirmed epoch is insufficient. Crash after COMMIT, then restoration of
the preceding E0 database, is observationally the same as crash before COMMIT.
Automatically accepting E0 would permit that rollback, including a revocation
which committed but whose answer the client never received. Missing an answer
is not permission to undo a committed security change.

The existing witness is checksummed, not a signature protecting against the
service UID. Preserve its threat boundary: detect replacement or rollback of
the database without the protected witness/restore procedure. Do not claim
resistance to an actor who can rewrite the database and trusted witness
together, or arbitrary SQL tampering that preserves all trusted checkpoints.
The existing inode, canonical path binding, installation, owner continuity,
policy generation, restore provenance, private-file and live-image checks stay.

## Recovery and the old-epoch decision

Only consider automatic recovery of a **prepared, committed announced E1**.
Keep E0 after a process death fenced and requiring the existing explicit
quarantine recovery. This fixes the post-commit window without silently
weakening rollback detection. It does not fix every interruption.

The owner accepted this remaining availability cost. Any change to E0
recovery requires a separate decision. An alternative that
distinguishes a crash from restoration of the identical E0 image needs another
trusted durable fact; this proposal does not invent one. Do not add a generic
"trust this database" command as a shortcut.

To bind legitimate policy/owner transitions as well as E1, recommend a
prepared publication before COMMIT. This adds a third durable publication to
a successful fenced transaction. A two-publication optimization is deferred
until it proves the same post-state binding. Cost must be measured before
acceptance; the previous two-publication timing is not its performance result.

## S1-1 wire format

Format 3 covers ordinary `announced` and `prepared` records only. The base is
a confirmed format 1 or 2 payload, including any previous recovery and upgrade
receipts. The announcement carries E1 and a transaction nonce. Preparation adds
the final policy and owner and a SHA-256 digest of the ordered JSON array
`["worktree-control/security-fence/ordinary/v3", base, nextEpoch, nonce, policy, owner]`.
The existing envelope checksum covers the whole payload in schema order.
Confirmation uses format 1 or 2 with the new checkpoint and final policy and
owner. This keeps the receipt chain bounded across ordinary transactions.

The caller supplies a `FenceObservation` independently of the witness. It
contains the path binding, file identity, installation, epoch, policy, owner,
restore ID and `pendingOperation`. An incomplete or unknown observation
returns `observation`. Only `pendingOperation: "none"` allows inspection of
the bytes. A pending maintenance, upgrade or restore operation returns
`maintenance_pending`, `upgrade_pending` or `restore_pending` respectively,
even when the witness is missing or matches the observed checkpoint.

The classifier accepts at most 4096 bytes. It distinguishes missing, oversized
and malformed input from a checksum mismatch. The only format 3 purpose is
`ordinary`. A historical pending record returns `pending`, and one embedded
as the base returns `unconfirmed_base`. The classifier rejects epoch reuse
(`reused_epoch`), an announcement without preparation (`unprepared`), a
prepared digest mismatch (`digest`) and a prepared E0 image (`old_epoch`).
Other mismatches identify the field without returning its value.

Only a matching confirmed checkpoint yields `current`. An exact prepared E1
yields `prepared_candidate` and still requires independent checks and durable
confirmation. These results remain internal. In S1-1 and S1-2 the mounted
reader rejected format 3. S1-3 uses it only for ordinary transactions.

## Protocol

Use a new bounded witness format for ordinary transactions, discriminated from
establish/resume/upgrade/restore receipts. Keep strict readers for historical
formats. A legacy pending witness has no proof for automatic recovery.

1. At the outer owned write boundary, take the existing admission and singleton
   ownership, check the current confirmed witness, durability, file identities
   and restore state. All fenced effects in this boundary must be in **one
   explicit SQLite transaction**, including multi-statement `exec`, provider
   calls and implicit single statements. An already-owned transaction joins
   its outer owner; nested statements/savepoints do not own confirmation.
2. Before the first fenced effect, choose a fresh 256-bit E1, distinct from E0,
   and durably publish `announced`: E0, E1, transaction nonce, base continuity
   tuple and purpose `ordinary`. The trigger callback does no SQL re-entry.
   Fixed triggers obtain E1 from the owned transaction's registered function,
   never from caller input. Every fenced row in that transaction writes E1.
   A missing transaction owner refuses the write.
3. Before COMMIT, after all user effects and constraints, read the final
   checkpoint and continuity tuple on that same connection and publish
   `prepared` durably. Bind E0/E1/nonce and a canonical digest of the final
   installation, policy mode/generation, owner-continuity identity and restore
   receipt identity, plus the unchanged path/file binding. This is a digest of
   the continuity tuple, **not** a content hash of the whole database. Its trust
   in E1 has the same trigger/atomic-transaction premise as the current fence.
   No further application statement may run between preparation and COMMIT.
4. COMMIT with required SQLite durability. Then publish `confirmed` for E1 and
   the prepared tuple. Release the successful application answer only after
   durable publication. A failed publication latches the process and keeps
   the first response uncertain. It never authorizes fresh execution on retry;
   recovery and replay of an already committed result are distinguished below.
5. On explicit rollback under the original live owner, verify E0 and the base
   tuple on the sole connection before confirming E0. If the boundary cannot
   prove rollback, latch it. Savepoint rollback must not reuse E1 across two
   committed outer transactions. An ignored statement whose BEFORE trigger
   ran must still follow this protocol or prove the outer transaction rolled
   back; it is not assumed to be read-only.

A committed E1 is never reused. Each next outer transaction publishes a fresh
announcement. A function executing several autocommit statements cannot share
one E1: otherwise a copy between statements would pass as the final database.
If the execution wrapper cannot enforce this invariant for a writer, S1 is
blocked for that writer, rather than silently treating it as covered.

Preparation belongs inside the wrapped transaction callback, immediately
before the driver's COMMIT, not after `exclusive-connection.ts` returns from
its transaction wrapper. A COMMIT exception with a still-active transaction
allows only rollback/inspection, no further application statement. Confirm E0
only after the original owner proves that rollback and the base tuple; otherwise
latch. A COMMIT exception with no active transaction proves neither rollback
nor success. An E1 checkpoint remains uncertain until the recovery protocol;
even E0 requires positive live-owner rollback evidence and unchanged binding,
not an inference from the exception. I/O ambiguity or rollback failure latches.

If `ROLLBACK TO` undoes every fenced effect and restores E0, the original owner
must prove the base continuity tuple and absence of surviving fenced effects.
It may commit remaining unfenced work and confirm E0; it must not publish a
prepared-E1 assertion about an E0 checkpoint. A death before confirmation still
leaves announced E0 fenced on restart. A later fenced effect in the same outer
transaction restores E1; a new outer transaction always chooses a fresh E1.

After ordinary prepared-E1 recovery, a durable, unexpired `completed`
idempotency record may return its original retained result, marked replayed,
after normal authentication, authorization, fingerprint/resource and release
checks. This is the chosen proposal: an uncertain first answer can later be
resolved by committed evidence without executing the effect again. A secret
result still yields only its retained receipt. If completion did not commit,
restart repair leaves the outcome unknown; never reconstruct completion from
the business effect or retry under a new key. In particular test a committed
`completed` record whose confirmation fails and whose attempted `unknown`
repair is refused by the latched fence. Keep the existing finite retention
horizon; once evidence expires, a client cannot safely infer permission to
repeat an uncertain write. Upgrade/quarantine invalidation remains separate
and does not preserve completed results as ordinary recovery does.

## Startup and failure matrix

Recovery runs under both existing ownership locks before normal admission,
schema migration, provider setup or worker/schedule activity. Read-only
inspection reports the classification but does not publish. The writable
recovery path revalidates the inspected file and witness before publishing.

| Witness after interruption | Database | Outcome |
| --- | --- | --- |
| Confirmed E0, announcement not durable | E0 and matching tuple | ordinary opening |
| Announced E0/E1, no prepared proof | E0 or any other epoch | refuse; explicit recovery |
| Prepared E0/E1 | E0 | refuse; old-epoch ambiguity |
| Prepared E0/E1 | E1, exact prepared tuple and all independent checks match | durably confirm E1, then open |
| Prepared E0/E1 | E1, changed policy/owner/file/restore/binding | refuse |
| Prepared E0/E1 | unrelated epoch or installation | refuse |
| Confirmed E1 | E0 or earlier | refuse rollback |
| Confirmed E1 | E1 and matching tuple | ordinary opening |
| Legacy pending, maintenance, upgrade or restore receipt pending | any | existing explicit recovery only |
| Malformed/missing/oversized witness, unsafe path or unsupported format | any | refuse; never infer a fresh installation |

A crash while recovery publishes confirmation repeats the same classification
on the next start. A rename visible before directory fsync is not reported as
durable. Preserve the existing attempt to republish uncertainty after a failed
confirmation; failure of that attempt must not erase the first cause. A later
process may accept only the durable evidence it actually reads and validates.

An ordinary transaction may change policy/owner legitimately: validate its
prepared final tuple, not the old tuple. An upgrade or quarantine cannot gain
ordinary recovery merely by having an E1. Purpose, receipt chain and entry
point must match. At the schema 53 baseline the maintenance and upgrade flows register a
no-op pending callback; the new epoch function therefore needs an explicit
maintenance transaction adapter. Unknown combinations refuse, never fall back.

## Schema and implementation cut

All cuts target the integration branch. S1-1 merged in PR #191 at schema 53.
S1-2 uses schema 54 for [transaction epochs](architecture.md#transaction-epochs-schema-step-54-integration-branch-only).
S2 and D1c allocate their steps after S1. Keep schema 49 frozen.

| Cut | Owned area and deliverable | Required evidence |
| --- | --- | --- |
| S1-1 | New witness format/parser and side-effect-free classification; protocol fixtures, not mounted recovery | strict formats, purpose separation, exact mismatch reasons; legacy readers remain |
| S1-2 | One schema step replacing effective fence triggers, versioned coverage/validation, explicit transaction epoch owner and maintenance/upgrade adapters | every covered writer enters one outer transaction; missing callback and unwrapped writers fail; fresh/upgrade/resume paths |
| S1-3 | Prepared publication, committed-E1 startup recovery, cause preservation and installed-artifact acceptance | complete crash/rollback matrix on released baseline versus new build; no live data |
| S1-4 | Fence the operation idempotency table and settle usage recording proposal; proof-suite and gate report | restore/restart cannot erase acknowledged replay protection; measured cost and full gate |

S1-4 allocates provisional step 55 to the three row triggers on
`operation_idempotency`. They use the step 54 transaction owner. Preserve
the table and both indexes from step 53 and the trigger definitions and
checksums through step 54. Keep passive credential checks free of usage
writes under the [D3-1 addendum](auth-phase-p-delivery-plan.md#d3-1-addendum-on-credential-usage).

Prove rollback protection by saving an image before a keyed write, completing
the write, then presenting the older image at the same path and inode with
the later witness. Ordinary startup must refuse before an absent key can run
again. Test explicit restore separately. It invalidates surviving evidence
and cannot recover a key first used after the snapshot. The operator must
reconcile those later effects before retrying.

The installed completion fault must rely on the table's own trigger. Remove
the S1-3 fixture update to the authentication settings row. The harness may
observe the selected transition and fail confirmation once. Completion and
repair must never recursively re-enter admission or acknowledge an uncertain
mutation. Measure the separate reservation, start and completion transactions
and compare them with a retained replay.

Primary source boundaries: `security-fence.ts`, `security-fence-migration.ts`,
`security-coverage.ts`, `database-validation.ts`, migration registry and schema
inspection, `security-maintenance.ts`, upgrade/restore entry points,
`sqlite-state-store.ts`, and `operation-idempotency-queries.ts`.
The existing boundary and private-storage helpers remain the sole owners.

The schema 53 coverage helpers concatenate trigger additions. S1-2 must define
an effective, versioned replacement by trigger name, retaining the exact
historical inventory below its schema version and selecting exactly one new
definition at/above it. Migration drop/create SQL, `securityTriggersAt`,
`schemaTriggersAt`, checksums, backup recognition and live validation must agree.
Do not append duplicate names or mutate the frozen schema-49 entries. Preserve
non-fence triggers; S2 table rebuilds recreate this effective inventory.

Diagnostics preserve structured internal `cause`, phase and whether COMMIT is
known, without raw SQL, credential values, private paths or row payloads in
public errors. A bounded operator-only inspection reports phase and mismatch
category. Do not replace every failure with a generic startup/shutdown error.
Public errors retain their existing safe shape and uncertain-write semantics.

## Security review and validation

Required red-team cases: E0 restored after a committed revocation; an E1 image
from an earlier transaction; multi-statement autocommit; nested savepoint and
rollback; trigger `IGNORE`/failure; direct provider statements; publication
failure at write/fsync/rename/directory-fsync; crash at each matrix boundary;
policy change, owner conversion and credential rotation in the transaction;
foreign witness, altered inode, symlink, WAL substitution; pending upgrade or
quarantine disguised as ordinary recovery; repeated interrupted recovery;
failure during idempotency completion and repair. Assert the exact refusal
cause, not merely a nonzero exit. Never kill a production controller.

Explicit fault cases include deferred-constraint COMMIT failure, a COMMIT
exception while still in a transaction versus after it, failed rollback,
savepoint-restored E0 followed by unfenced work, and I/O faults immediately
before/after durable COMMIT. Cover the initial uncertain answer and the later
authorized replay of a recovered completed record in one installed flow.

Use existing `node:test:security-fence`, restore compatibility, schema/module
and idempotency presets as applicable, the installed package gate, full
`node:check`, build and the three auth-provider proof shards after a schema
step. Add missing focused presets through WTC. One heavy job at a time; all
fixtures synthetic or released-baseline artifacts, with isolated storage.

Measure ordinary start and fenced writes with the same build/environment and
representative synthetic table sizes: count durable publications, elapsed
distribution, CPU and peak memory. Do not copy the historical 5 ms window as
a current result. The gate rejects unbounded full-database scans per request.
Acceptance includes preserved rollback refusals and honest remaining E0
recovery cost, not a promise that every power loss recovers automatically.
