---
audience: "contributors designing and implementing dashboard interfaces"
last_reviewed: "2026-12-24"
source_of_truth: "UI composition and interaction standards for new dashboard work"
status: "active"
---

# Dashboard UI standards

Apply these standards to new or changed dashboard flows. They are a working
contract for the GUI rework, not a claim that every existing screen complies.
The [approved visual direction](knowledge/AGENTS.md) (Knowledge attachment `860fe2f28d0548b78c8227f6b1583b09`)
remains authoritative. The [layout proposal](knowledge/AGENTS.md) (Knowledge attachment `df45f3da40867eb291156f9ac000a92c`)
explains the audit evidence and staged adoption.

## Composition

Use the existing owned shadcn components, semantic theme tokens and Lucide
icons. Keep the configured Radix preset. Extend a presentation component when
it has a concrete repeated use; feature compositions own domain state and data
access. Styling changes retain the single dashboard subscription and polling
owner. Adding a screen never creates a second refresh loop.

The frame has one navigation sidebar, one context header and a main work area.
Show the current project scope and section once where they remain easy to find.
Keep navigation labels visible in expanded mode. Installation-wide administration
belongs in named views, personal settings in the **Preferences** menu; important errors, unsafe authentication mode and stale
or unavailable data stay visible outside those menus. Session actions describe
their actual scope: one global sign-out for the session; the separate
credential for export schedules has its own disconnect action beside the
schedules, which preserves the session. Keep these actions out of content toolbars.
A green status must
represent known state, not merely absence of a rendered error.

Use three content patterns:

| Task | Pattern | Detail behavior |
| --- | --- | --- |
| Operate on projects, tests or resources | Compact summary, toolbar, list/table | Short supplemental information in a Sheet or disclosure |
| Read tasks, discussions and memory | Useful list before selection; list and reader after selection | Wide reader, with a clear back/expand action; long documents are page content |
| Diagnose logs | Scope and search followed by console | Matching project/run and selected hit visible, follow/pause explicit |

Dialogs are for focused forms and confirmations. Avoid modal-in-modal
compositions and controls whose trigger disappears before focus can return.
Do not make every section a card. Use spacing and typography before extra
borders. Runtime project identity and Knowledge project identity remain
separate until an explicit authorized mapping exists.

## Shared components

Use these before you write a new control. They are in `src/components` unless
another path is given.

- **Verdict.** A view that reports a state starts with one `Verdict`: a sentence
  and the few figures behind it. Use the tone `unknown` for data that could not
  be read.
- **View states.** Use `ViewLoading` for the first read, `ViewEmpty` with the
  next step when there is nothing, `ViewFailed` when there is nothing older to
  show, and `ViewStale` above data that stays after a failed refresh.
- **Values.** Show a path, branch, commit, address, port or ID that people carry
  elsewhere with `Value`. Use `CopyButton` for other text, such as a command.
  Give it a function when the page must not hold the text, such as a secret.
- **Differences.** Use `DiffView` for two texts and `FieldDiffView` for two
  records. Name secret fields in `masked`, so their values are never shown.
- **Long lists.** Use `Combobox` where the list can grow, such as projects
  and worktrees. Use `FilterSelect` for a short filter in a toolbar.
- **Commands.** A view offers its actions with `useCommands` from
  `src/features/commands`. Pass a memoized array. A command that cannot run now
  stays in the list with a translated reason in `disabled`.
- **Shortcuts.** Set them on the command, not in a separate key listener, so
  that the palette and the shortcut list show them. Mark a view's search field
  with `data-view-search`, so `/` finds it.
- **Unsaved changes.** An editor that holds a draft calls `useUnsavedChanges`
  from `src/features/navigation`. A control that would close it goes through
  `useLeave`. The shell then asks once before another view, project, Back or
  sign-out loses the draft.
- **Worktree actions.** Rows, the current worktree strip and the palette act
  through the one host, `src/features/projects/worktree-action-host.tsx`. It
  owns the confirmations. Do not send such an action from anywhere else.
- **Live data.** `useWorkspace` opens the one event stream. A panel that reads
  its own data follows it with `src/features/events/live-changes.ts`.

## Density and controls

Put the primary content and action before secondary metrics. Use compact
summaries in operating views; detailed resource metrics belong in Resources.
Empty queues and supplementary empty sections should not reserve large space.
Before selecting a Knowledge record, use the available width for its list.

One toolbar contains search, frequent filters, additional filters and the
section action. Give input, select and button controls aligned edges and labels.
A collapsed filter area exposes its active state/count, and filters remain
clearable. Search retains a useful width when labels wrap. Do not reduce text
to fit arbitrary column counts.

Use readable body text and subdued supporting metadata. Limit prose line
length; retain natural widths/scrolling for code and data tables. Show full long
names through an accessible detail, wrapping or expansion, not hover alone.
Use lime for selection and the main action. States include a word or icon as
well as color; ordinary stopped/reserved states are not errors. Both themes
need readable text and visible focus.

## State and operations

Selection is navigation or an operation target, never an implicit mutation.
The running server identity stays distinct from the selected worktree. Keep
actions attached to an explicit target and preserve confirmation and ownership
rules. Disabled operations expose the reason without requiring hover.

Preserve list query, filter, page and logical position when opening/closing a
reader or detail. Scope state by project and identity so it cannot select a
record from a previous authorization context. Loading, no results, no data,
stale data and failure are separate states with appropriate next actions.
Start a new result set at the top after an explicit search, filter or page
change. Passive refreshes and returning from a reader preserve the user's
position instead.

Keep test command outcome, source observations and current freshness distinct.
Display unknown information honestly. Presentation must not relax backend
admission, authorization, revision checks or source-attribution rules.
Known local changes remain visible even when a test's freshness is unknown;
they do not prove that the test covered the current working tree.

Explain an unknown test relevance with the evidence that prevents confirmation,
such as stale Git metadata, a missing worktree, incomplete observations or local
changes. Preserve known command outcomes and at-run observations alongside that
reason. Show an applicable recovery action; refreshing current Git metadata can
reassess relevance but cannot repair missing historical execution evidence.
Distinguish the revision recorded at enqueue from observations immediately before
and after execution. None of these observations proves every intermediate state.
A test's output action targets that exact run. Runtime-failure navigation targets
the matching project and known attempted worktree; never infer the failed branch
from the currently selected worktree. Failure labels describe observed facts:
a generic failed phase does not prove a startup failure rather than a later
crash or stop failure. If a diagnostic recommends a recovery action, expose
that action in the same view whenever the user is authorized to perform it.

Read a stored secret only when the user asks to see, copy, edit or compare it,
and keep only what is shown, in component state. Choosing the second entry of a
comparison, or opening one with the only other entry, is such a request: it
reads both entries and keeps which variables differ, without a value. When one
of them changes, offer to compare again instead of reading them again. An
editor is the exception: until it closes, it keeps the entry it changes, its
draft and a pasted text that was not read in. While a secret is hidden, its
value is not on the page at all, not even in a field or an attribute. Hide it
again on request, on another entry, view, project or session, when the browser
tab is hidden and after a minute without interaction. A value never enters
storage, the address, the title, a notice, a log or an idempotency record.
`src/features/dev-vault` is the example.

## Focus, scrolling and small screens

Use native links/buttons and named landmarks. Every icon-only action has an
accessible name; both PL and EN translations are required. Opening a modal
moves focus inside; closing returns it to a visible stable trigger. Opening a
mobile reader focuses its heading, and Back returns to the originating item
or a meaningful surviving list target.
Returning focus belongs to closing a reader or navigating Back. Changing
project or section clears the old return target and preserves focus on the
control the user just operated.
When responsive layouts have separate controls for the same record, restore
focus to its currently visible control in the originating list or group; a
duplicate of the record elsewhere on the page is a different return target.
If a refresh removes the record, use a meaningful fallback in the same
mounted section; never focus a hidden or detached trigger or reach into
another project. A restored control must also be on screen: preserve scroll
for a visible target, but reveal one displaced by a layout change. Check
table actions at the breakpoint with the sidebar expanded, including
intermediate laptop widths.

Operating lists normally scroll the page. A desktop reader may deliberately
have separate list/content scroll areas; consoles may own their scroll. Name
those regions and prevent sticky UI from covering focused elements or hits.
Keep desktop reader expand/restore controls outside the scrolling content so
the previous layout remains reachable at every reading position. Expanding or
restoring a reader retains the selected record, filters, and list position.
An automatically collapsed log section must not silently retain a frozen
buffer. Its hit count must follow live output, or its paused state and resume
action must remain visible while collapsed.

At small widths show list or reader, not compressed parallel columns. Core
row identity, state and primary action must be available without horizontal
scrolling. Secondary data can be disclosed. Keep the mobile frame compact;
large error messages remain readable even when they take more space. Menus
and panels must fit a short viewport and be scrollable when necessary.

## Reading documents

Give a document a stable address within its authorized project and parent
record. Opening, returning and browser Back/Forward preserve the surrounding
reading context. Put supported documents in the main reading path; keep
downloading the unchanged original as a separate action. Background refreshes
retain an unchanged open document, scroll position and focus while revalidating.
Clear visible content when its authorization or parent scope is lost.

Treat document contents as data. Do not execute embedded HTML or scripts,
resolve local filesystem paths, or automatically fetch external images.
Relative links target known authorized attachments; missing and ambiguous
targets need an explicit state. Bound preview size and disclose unsupported,
oversized, invalid or inaccessible files without presenting them as empty.

Present imported structured content only when recorded provenance proves its
relationship to the current body. Native edits take precedence over historical
source material. Keep original content accessible in secondary details.
Headings, lists, tables and code have distinct readable treatments; wide tables
and code may scroll locally without making the entire page scroll sideways.

List titles identify the topic; repeated transport or import prefixes belong in
secondary provenance. Derive alternate titles only from verified relationships
and retain the original content in details. Native or edited text takes
precedence over historical presentation hints. Use the same title in the list
and reader, and make that visible title searchable before server pagination.
A reply count describes the whole thread, not the loaded page. Do not present
import timestamps as conversation activity or invent a last-reply summary.

Keep historical presentation stable across unrelated status or description
changes. Recheck the fields and provenance that actually determine its meaning.
Use indexed provenance lookups; a single-record read must not verify every
record in the project. Search visible topics before pagination. Short previews
must preserve Unicode characters at their truncation boundary.

Historical replies follow a verified source sequence before pagination. A
source date, import timestamp or hashed ID does not prove that sequence.
Unverified source order needs an explicit state and stable fallback. Keep
historical authorship/date distinct from the account/time that recorded the
import. Native replies show their own author and creation time. Calendar-only
dates must not shift across timezones, and missing/invalid dates stay explicit.
Treat unverified attribution separately from genuinely absent source fields.
Withholding an author or date must not claim that the source omitted it.

## Linked records and search destinations

A record link identifies its destination by readable title and kind; an ID is
secondary context. Explain relationship type and direction relative to the
current record. Resolve by project, kind and ID together. A missing target has
an explicit unavailable state instead of a guessed route or stale title.
Useful relationships belong after the main content, outside technical metadata.

A reply search result identifies its discussion and shows bounded context around
the matched text when the body matched. Do not visually clamp an active search
excerpt in a way that hides its match on narrow screens. Opening it reaches the exact reply,
including the correct page, with visible selection and one-time focus/scroll.
Links, modified clicks, reload and browser history retain that destination.
Passive refresh must not repeatedly move the reader. Keep return-to-results
query, filters, page and originating focus scoped to the identity and project;
clear obsolete reply/document targets on unrelated navigation.
User-requested reply pagination moves focus to the new page's first reply after
loading, without resetting the record or unrelated relation pagination. Cancel
that pending focus when navigation changes or the request fails.

Resolve a bounded result page through authorized shared operations. Do not fetch
all reply pages in the browser to find one target, or issue one HTTP request per
relation row. Preserve raw content and export independently of display labels.

## Revision history

Show the recorded event date, actor, readable operation and revision before
technical details. Distinguish recording/import identity from source authorship.
Explain approval, its invalidation and supersession using the actual revision
and verified transition; never infer an event solely from today's status.

Compare the two states belonging to that event. A stored previous snapshot is
not the current record, and a later edit cannot stand in for a historical after
state. Validate project, record identity and consecutive revision boundaries;
missing, invalid, oversized or discontinuous history has an explicit unavailable
comparison. Keep raw original snapshots available as secondary details without
rewriting stored history or exports for presentation.

Use concise event rows with on-demand, named before/after fields. Stack the
comparison on narrow screens, preserve whitespace and render content as text.
Bound snapshot parsing and rendered output. Expensive display projections are
opt-in: ordinary agent/API history reads retain raw response shape and avoid
copying whole before/after bodies unless explicitly requested.
Loading, paging or retrying history
must not hold up or discard the record being read. Scope and cancel history
requests independently; clear old content when identity/project/record changes.
Passive refresh retains reading position and focus. Intentional paging has a
stable focus destination after loading, canceled on navigation or error.

## Verification and exceptions

Review actual content, including long names, empty/error states, foreign
reservations and read-only identities. Verify desktop 1440 and 1366 widths,
mobile 390 and 320 widths, a short viewport, PL/EN and dark/light. Include
keyboard focus/return and real 200% zoom in visual acceptance; a narrowed
viewport alone is not evidence of browser zoom. Record unverified cases.

Protect risky behavior with focused tests. Prefer meaningful flow assertions
over exact Tailwind classes or screenshots of only a happy-path title. Use the
repository's managed verification workflow, inspect accepted screenshots and
record the exact tested revision. UI standards are checked alongside React
quality and existing accessibility tests during review.

A feature-specific exception belongs beside its rationale and evidence. If
review establishes a reusable rule, update this document and link it from the
relevant local guide rather than duplicating the full standard in each feature.
