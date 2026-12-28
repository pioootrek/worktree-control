# Dashboard features

`dashboard/use-installation-session.ts` (token and open mode) and
`account/account-workspace.tsx` (account mode) each give a `WorkspaceSession`;
`useWorkspace` in `dashboard/use-dashboard.ts` serves any such session, and
`shell/workspace-shell.tsx` shows the same views for all of them. The hook owns
the registry, one event stream and the polls, and composes each registration's
snapshot from separate operations. An answer for a replaced session changes
nothing.

`shell/views.ts` is the one list of views: what each is called, who has it and
the permission it needs. A view imports nothing of the shell. What each role
reaches is the table in `tests/ui/account-access.spec.ts`.

`dashboard/refresh-plan.ts` decides what is read: only what the open view shows
(`VIEW_READS`) and the session may read. A view that needs another read is added
there, and to the budget in `tests/ui/session-reads.spec.ts`. What is not shown
stays marked as unread until a view shows it.

Worktree and preset discovery scan Git. Opening Worktrees scans what is not
current; Tests and Resources do so for the selected registration
(`SCANNING_VIEWS`). The user's refresh scans what it names, and a test form or
a worker's form that opens reads the presets. An event or a reopened stream may
scan only the selected registration while one of these views is open, once in
60 seconds. Focus, timers and log events never scan. Where no scan starts by
itself, `projects/find-worktrees.tsx` offers it.

`operations/operation-client.ts` sends the operations: it turns a credential
into headers and an answer into JSON or an `OperationError`. The clients that
use it keep what an operation takes and what its answer must say. Beside it,
`tab-coordination.ts` sends the closing request of a tab and `event-stream.ts`
reads the stream.

`dashboard/session-access.ts` answers what the session may do. A denied control
is left out and a denied read is not sent; "unknown" offers the control, because
the controller decides. Ask it, never the way the user signed in: `actingAccount`
says whether what concerns accounts exists for the session. The mode chooses
wording and commands only. What a worktree offers comes from
`projects/worktree-actions.ts`, whatever the place that shows it. A stop, restart
or switch is confirmed.

The address never carries a credential. `account/retired-link.ts` clears the
`#token=` of an earlier version's sign-in link unread; other fragments stay.

A tab holds one event stream (`events/event-stream.ts`), opened by
`useWorkspace`. A panel that reads its own data follows it through
`events/live-changes.ts`; adding a panel must not open another stream.

`workers/use-workers.ts` reads the workers of one project by itself while the
view is open, because no event reports a worker's contact: every 15 seconds, and
every 3 while the setup page waits for the first contact of its worker. A failed
read is repeated more slowly, unless access was refused. A hidden tab reads
nothing.

`workers/use-requests.ts` reads one page of the tests sent to those workers. It
has no timer: it follows the reads of `useWorkers`, so a view that shows the
history mounts both. An answer belongs to its project, filter and page alone.
Without a chosen registration, `workers/remote-history.tsx` offers the projects
by name, because one may have no registration here; it reads only the chosen
one. `workers/request-model.ts` says what a request's state is: a cancellation
stays a request until the worker confirms it, and an earlier success is shown
with its date, never as proof of the present configuration.

A fact Git could not read is unknown, never "clean" or "not merged"
(`projects/worktree-insights.ts`): such a worktree is not offered for cleanup.

Keep worktree-dependent keys on the test and storage panels. Their selection
state must be recreated when the selected target changes. Preserve the dialog
open/close boundaries that initialize draft settings from the current snapshot.

The static-export browser tests exercise real components with a fixture API and
no listening server. See [module development](../../docs/module-development.md)
for setup and their integration limits.

For layout, controls, shared components, commands, readers or dialogs, follow the [UI standards](../../docs/ui-standards.md).
