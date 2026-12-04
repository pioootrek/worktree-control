---
audience: "owner and contributors planning the next auth-unification steps"
last_reviewed: "2026-12-04"
source_of_truth: "phase P proposals under Knowledge auth-unification plan revision 5"
status: "reference"
---

# Phase P: plans before the next auth implementation

The owner authorized starting phase P on 2026-12-04. This package prepares
decisions and implementation cuts; it does not implement or approve S1, S2,
D1c or D3. The accepted sequence is revision 5, Knowledge reply
`27a4e509-7d6f-41e3-aa6e-74f6444145dc`, task
`040062b4-eaa3-4540-9e7a-ca6d32408179`. Start record:
`d569eef1-f700-4708-b3ab-8df513493ded`.

Source baseline: integration branch `fcaa3ea47fa4497f63f365bad420e3f1ca7ef8a3`,
schema 53. Main remains schema 49. The five mounted operations are
`session.describe`, `project.list`, `project.status`, `project.worktrees` and
`knowledge.create_thread`; their old paths still exist. Nothing here changes
the three accepted modes: open, one installation token, and better-auth with
human/agent accounts and project RBAC. In particular, the October suggestion
to split installation tokens is not the accepted token-mode design.

## Package and proposed sequence

| P item | Reviewable plan | Next implementation after acceptance |
| --- | --- | --- |
| (a) | [Coordination sessions and MCP capacity](auth-phase-p-sessions-plan.md) | D1c: durable lifecycle and binding, then bounded first-use/rate policy |
| (b) | [Family delivery and removal](auth-phase-p-delivery-plan.md) | D3-1 accounts/roles, CP with the owner, then remaining families |
| (c) | [Interrupted fence writes](auth-phase-p-fence-plan.md) | S1: announced/prepared epoch and conservative post-commit recovery |
| (d) | [Operator authorship](auth-phase-p-operator-plan.md) | S2: durable provenance distinct from live authority |
| (e) | [Dispositions section 10](authorization-operation-dispositions.md#10-proposed-cut-of-slice-4) | One documentation PR to the integration branch |

S1 and S2 precede D3-1. D1c and D3-1 have no product dependency on each other;
this proposal puts D3-1 first to obtain the agreed whole-family measurement
sooner. D1c precedes every ownership/cancellation/worker consumer. CP remains
an owner decision before committing to the rest of D3. Family browser data
access migrates with that family, and old paths are removed there or explicitly
assigned a deleting step. E is the remaining shell work; F is release work.

## Decisions to accept with this package

1. **Fence recovery:** prefer automatic recovery of a prepared committed E1,
   while E0 after a process death still needs explicit quarantine. Automatic
   E0 acceptance would also accept rollback of a transaction that committed
   without a delivered answer. The choice and residual cost must be explicit.
   The proposed exact post-state binding costs three durable publications;
   performance evidence is required before implementation acceptance.
2. **Operator representation:** one reserved provenance principal and distinct
   local-socket/local-lock methods. Preserve historical installation/none
   records; no inference of old authors. S2 must preserve the contract's
   distinction between live authority and trusted durable requester facts.
3. **Delivery budget:** proposed five-PR first family, early checkpoint beyond
   six PRs or two calendar weeks, then the agreed CP on measured cost/removal.
   This is a scope-review threshold, not a promise or a host limit change.
4. **Session policy:** durable coordination separate from request owners;
   proposed 120-second first-use window, rate limiting before optional pressure
   reclamation, with compatibility proof on actual clients. Existing new-MCP
   10-second request deadline is retained; October's 30-second initialize
   proposal does not justify loosening it.

No accepted decision from revision 5 is reopened by these proposals. Where a
proposal changes a current contract detail, its implementation must include a
specific reviewed contract amendment. Tests must distinguish proposed behaviour
from existing behaviour rather than label a design as delivered.

## Evidence and review ledger

Preparation read the integration code, current Knowledge task and revision-5
decision, gate rule `84abdf8a-8f96-43bd-aa61-e3c66e17a85e` section 7, fence
task `13e00db3`, and the retained MCP acceptance/planning records. Source reads
are not runtime verification. P changes documentation only; isolated failure
experiments belong to the subsequent implementation cuts.

The attempted Fable 5.2/high drafting assignment failed on the provider's usage
limit before delivering work. Astra/high authored this draft. Independent
security review and final documentation validation are recorded in the PR and
the owning Knowledge discussion, with exact reviewed head and run IDs. Do not
infer approval or test success from this paragraph.

## Completion and handoff

P is ready for owner acceptance when all four plans are source-grounded,
independently reviewed (including the fence red team), material objections are
resolved or explicitly offered as owner choices, section 10 reflects revision
5, and managed documentation/check gates on the final head are recorded.
The documentation PR targets `integration/auth-unification`; publication of a
package, a merge to main, release and host cutover remain separate owner acts.
Plan approval does not imply any production rollout.

The auth task remains in progress. The original MCP task also remains in
progress until its real-client lease/reconnect/uncertain-write and separate
memory evidence is obtained or its criteria are explicitly changed. No sampler
restart, production interruption, SQLite second owner or extra controller is
part of phase P.
