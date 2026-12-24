# Dashboard features

`dashboard/use-dashboard.ts` owns the installation session, mutation
notifications, one metrics polling timer and one event stream. It composes each
registration's snapshot from separate operations; `dashboard/refresh-plan.ts`
says what an event, a regained focus or an own change reads again. Worktree and
preset discovery scan Git: only a new session, a `topology` or `metadata` event,
an own change and the user's refresh may start one, never focus or a timer.

A tab holds one event stream (`events/event-stream.ts`), opened by
`use-dashboard.ts` or by `account/account-dashboard.tsx`. A panel that reads its
own data follows it through `events/live-changes.ts`; adding a panel must not
open another stream.

A fact Git could not read is unknown, never "clean" or "not merged"
(`projects/worktree-insights.ts`): such a worktree is not offered for cleanup.

Keep worktree-dependent keys on the test and storage panels. Their selection
state must be recreated when the selected target changes. Preserve the dialog
open/close boundaries that initialize draft settings from the current snapshot.

The static-export browser tests exercise real components with a fixture API and
no listening server. See [module development](../../docs/module-development.md)
for setup and their integration limits.

For layout, controls, readers or dialogs, follow the [UI standards](../../docs/ui-standards.md).
