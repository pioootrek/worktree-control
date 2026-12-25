# Worktree Control

**One dev port per project. Shared context for you and your coding agents.**

Switch a development server between Git worktrees without changing its port.
Queue builds and tests, see which code they checked, and keep the tasks,
discussions and decisions that the next session will need.

Worktree Control runs on your machine with a browser dashboard, CLI and MCP
server. It supports Node.js and Django servers, verification-only projects such as Godot and
Godot Web previews, stores state in SQLite, and needs no hosted account. Optional
individual accounts with per-project permissions run on the same machine. It is
MIT licensed.

[Website](https://pioootrek.github.io/worktree-control/) · [Why I built it](https://pioootrek.github.io/worktree-control/blog/managing-the-agents/) · [Try it locally](#quick-start) · [Connect your agent](#mcp-for-coding-agents) · [Project knowledge](#keep-project-context-between-sessions) · [Documentation](#documentation)

![Worktrees view of an example project: its server, this tab's claim, and every worktree with its state and actions](https://raw.githubusercontent.com/pioootrek/worktree-control/main/.github/assets/dashboard.png)

*Screenshots show the current dashboard with fictional demo data. The interface supports English and Polish, dark and light themes, and mobile layouts.*

## Keep development servers predictable

Your frontend can run `feature/checkout` on port 3000 while the API stays on
`main` at port 4000. Switching one project leaves the others alone.

- Claim a worktree while you use it.
- Let an agent claim a project, start or switch its server, and release the claim when it finishes. Release leaves the server running.
- Inspect the branch, local changes, server state and logs before taking action.
- Check worktree disk usage and remove a stopped, unlocked Next.js worktree's `.next` cache with confirmation.

Use your existing editor and Git tools to create worktrees. Worktree Control discovers
them. Humans and agents must use its controller for ownership rules to apply;
it cannot prevent an unrelated terminal from starting another process.

## Know what passed

Run a discovered test, lint, typecheck or build preset against a specific
worktree. A shared queue limits concurrent checks and allows at most one active
run per worktree. Submitting a test does not move or reserve the dev server.

![Tests view with a verdict on the current code, running and queued tests, and the output of a failed run](https://raw.githubusercontent.com/pioootrek/worktree-control/main/.github/assets/tests.png)

A passing command and a result that applies to your current code are separate
things. Tests shows the command outcome, Git observations around the run, current
relevance and output. Dirty or changed source stays visible. Local checks use
the worktree's files, including uncommitted edits; they are not immutable snapshots.

## Keep project context between sessions

Knowledge gives humans and agents the same project records through the dashboard,
MCP and CLI. It works without a running dev server or a Git repository.

- **Backlog:** capture a task, set its priority and status, and link the discussion that led to it.
- **Discussions:** keep findings, questions and replies together. Turn an agreed next step into a task.
- **Memory:** retain decisions and notes with sources, revision history and explicit approval.

![Knowledge backlog with a selected task, its current state and its context for an agent](https://raw.githubusercontent.com/pioootrek/worktree-control/main/.github/assets/knowledge.png)

Follow named links between records, search titles and content, and jump to the
reply that matched. Open attached documents in the reader. A task's **Next
session context** collects linked memory and source revisions for a handoff;
you can export that context as Markdown or JSON.

<details>
<summary>See the Memory reader</summary>

![Memory reader showing a proposed project decision and what its last revision changed](https://raw.githubusercontent.com/pioootrek/worktree-control/main/.github/assets/memory.png)

</details>

Search currently covers record titles and bodies. Attached documents can be
read in the dashboard but are not yet included in search.

Hub import, attachments, backup and project transfer are implemented. An existing
Hub project still needs a reviewed migration and a clear choice of where future
writes belong. See the [knowledge delivery plan](https://github.com/pioootrek/worktree-control/blob/main/docs/shared-project-memory-plan.md).

## Quick start

**Status:** pre-1.0. This README describes `0.2.0`, dated 2026-11-09; see the
[changelog](CHANGELOG.md). Check the [npm version listing](https://www.npmjs.com/package/worktree-control?activeTab=versions)
or run `npm view worktree-control@0.2.0 version` to confirm registry availability.
The local controller is in daily use by its author. Linux x64 is verified;
macOS and Windows are unverified. The CLI and data model may change.

Install [Node.js 22 or newer](https://nodejs.org/) and Git, then install and
start the controller:

```bash
npm install --global worktree-control@0.2.0
worktree-control start --host 127.0.0.1
```

The first start prints the installation token once. Save it in a password
manager; it is not shown again, and `worktree-control auth token rotate` issues
a new one. Open the controller's printed address and sign in with that token.
The token is printed only to an interactive terminal; in scripts and CI run
`worktree-control auth token generate` first. To keep the controller running
after you close the terminal, run
`worktree-control service install --host 127.0.0.1` instead of `start`. It
prints the token the same way if none exists yet; see
[Run it in the background](#run-it-in-the-background). A global install into the
system npm prefix may need elevated rights. The
[installation guide](docs/package-trial.md) shows a user-owned prefix and how to
install a checksum-verified tarball from CI instead of the registry.

The installed commands are `worktree-control` and the short alias `wtc`. The
product was named Worktree Switcher until 2026-10-05. To move an existing
installation, see
[upgrading an existing installation](docs/user-service.md#upgrading-an-existing-installation).

### Not the `worktree-switcher` package on npm

The npm package `worktree-switcher` by YitFei
([github.com/YitFei/worktree-switcher](https://github.com/YitFei/worktree-switcher))
is a different, unrelated project. It is a Windows-only command-line tool
(`wts`), published on 2026-10-05, and its documentation cites this repository as
the origin of the core idea. It is not a fork of this repository and was written
independently; this project has not reviewed its code. This project targets
Linux (macOS unverified), is published as `worktree-control`, and installs the
commands `worktree-control` and `wtc`.

### Build from source

Install the [pnpm](https://pnpm.io/installation) version declared in
[`package.json`](https://github.com/pioootrek/worktree-control/blob/main/package.json)
(currently `11.22.0`), then:

```bash
git clone https://github.com/pioootrek/worktree-control.git
cd worktree-control
pnpm install --frozen-lockfile
pnpm build
node dist/cli/index.js start --host 127.0.0.1
```

Other commands in this README that begin with `node dist/cli/index.js` run from
a source build. With the npm package, use `worktree-control` in their place.

### Add a project

1. Select **Add project**, choose a local Git repository and assign a port.
2. Choose a discovered worktree and select **Start**.
3. Open the app, then **Switch** to another worktree at the same address.
4. Open **Tests** and run a discovered preset. Install the project's dependencies first.

The command above binds the dashboard to loopback on port `47831`. MCP uses
loopback port `47832`. Without `--host`, the dashboard defaults to `0.0.0.0`.
For another device, use the [HTTPS setup](#self-hosting-and-https).

Upgrading `0.1.1` to `0.2.0` needs one protected offline step before the first
start; follow [Upgrade from 0.1.1 to 0.2.0](docs/package-trial.md#upgrade-from-011-to-020).
Installations created before authentication modes keep legacy authentication
until explicitly migrated; read the
[upgrade notes](docs/authentication.md#upgrade-notes-and-breaking-changes)
before changing modes or credentials.

### Run it in the background

Stop the foreground controller first, then:

```bash
worktree-control service install --host 127.0.0.1
worktree-control service status
worktree-control service open
```

The installer uses a Linux systemd user service or a macOS LaunchAgent. It needs
no `sudo` and does not change your firewall. See the [user-service guide](docs/user-service.md)
for updates, removal and platform limitations.

## MCP for coding agents

Keep your existing MCP-capable editor or coding client. Get the connection
configuration from:

```bash
worktree-control config mcp
```

In token mode, this prints a bearer-token placeholder. Supply the installation
token privately in your client's configuration, or set `WORKTREE_CONTROL_TOKEN`
before running the command to include it in the output. Do not commit that output.

On the **authorization integration branch**, connect to `/mcp/operations`
for `session_describe`, `project_list`, `project_status`, `project_worktrees`
and [`project_wait`](docs/authentication.md#wait-for-a-project-change-integration-branch).
Use a project ID for these reads. Use the registration ID on the same
`/mcp/operations` session to [reserve and operate the server](docs/authentication.md#reserve-and-operate-a-server-integration-branch).
`claim_acquire` only reserves. Start explicitly with `runtime_start`.
Use [configuration and preset operations](docs/authentication.md#configure-a-registration-integration-branch)
on that session too. Discover presets with `test_preset_list`.
[Run tests](docs/authentication.md#run-tests-integration-branch) there with
`test_run_enqueue` and follow them with `test_run_wait`.
See [project resources and unpaired registrations](docs/authentication.md#project-resources-on-mcp-integration-branch).

On that branch, use `projects create --name NAME` for a project without
a repository. Add `--repository PATH` for its first registration. The
[project management guide](docs/authentication.md#manage-projects-and-registrations-integration-branch)
covers moving a registration, detaching it and archiving the project.

For a managed dev server on the released controller:

```text
list_projects → list_worktrees → get_project_status → claim_project
  → get_project_status → work with the server → release_project_claim
```

For a finite check:

```text
list_test_presets → run_test → get_test_run_status → get_test_run
```

Use the exact worktree path discovered by the controller. Reuse the idempotency key when
retrying the same submission. Claims expire and belong to the creating MCP
session; an agent cannot force-release someone else's reservation. Automatic
renewal stops 15 minutes after the session's last tool call, so a claim lapses
at most 45 minutes after an agent stops using MCP.

The [bundled agent skill](https://github.com/pioootrek/worktree-control/blob/main/skills/worktree-control/SKILL.md)
teaches this workflow. It is included in the npm package. For Codex, copy it
from the installed package, found through the `worktree-control` command so a
user-owned `--prefix` works too (or copy `skills/worktree-control` from a checkout):

```bash
codex_skill_dir="${CODEX_HOME:-$HOME/.codex}/skills"
mkdir -p "$codex_skill_dir"
package_dir="$(dirname "$(dirname "$(dirname "$(readlink -f "$(command -v worktree-control)")")")")"
cp -R "$package_dir/skills/worktree-control" "$codex_skill_dir/"
```

Restart the agent session and configure MCP separately. In the managed project's
agent instructions, add:

```md
Use the worktree-control skill and MCP tools before starting or switching this
project's development server. Honor existing claims. Use its managed test queue
for available verification presets.
```

The repository root also contains [`server.json`](https://github.com/pioootrek/worktree-control/blob/main/server.json)
for the official MCP Registry. [Distribution](https://github.com/pioootrek/worktree-control/blob/main/docs/distribution.md)
covers publishing it and listing the project in MCP directories.

Knowledge tools include `knowledge_create_thread`, `knowledge_create_reply`,
`knowledge_create_task` and `knowledge_update_task`. An agent can save a finding
for you to read in the dashboard without editing repository files.

<details>
<summary>Use project knowledge from the CLI</summary>

These examples cover the 0.2.0 release candidate. On the integration branch,
use [the Knowledge operations](docs/authentication.md#use-knowledge-content-integration-branch).
Run `projects list` for discovery. The content CLI uses local operator
authority. For online retries, move `idempotencyKey` out of the JSON file
and pass its value with `--idempotency-key`.

In token mode, set `WORKTREE_CONTROL_TOKEN` privately before running these
commands. The installation token grants full access. Scoped agent credentials
and legacy owner sessions use their explicit project grants; see
[authentication](docs/authentication.md).

From the built checkout, create a knowledge project and list the available ones:

```bash
node dist/cli/index.js identity create-knowledge-project --name "My project"
node dist/cli/index.js knowledge projects
```

Create a memory entry using a source record and its current revision:

```bash
node dist/cli/index.js knowledge create_memory --input-file memory.json
```

Example `memory.json`, with your project, task ID and source revision:

```json
{
  "projectId": "<project-id>",
  "title": "Keep checkout state on the server",
  "body": "Store the cart server-side so checkout survives a page reload.",
  "category": "decision",
  "tags": ["checkout"],
  "legacyId": null,
  "sources": [{ "kind": "task", "id": "<task-id>", "revision": 1 }],
  "idempotencyKey": "checkout-state-decision-1"
}
```

Memory requires a source record or an explicit HTTP/HTTPS link. Approval is an
explicit owner operation; saving a decision does not approve it. Editing an
approved entry clears its current approval while retaining history.

```bash
node dist/cli/index.js knowledge search --json '{"projectId":"<project-id>","query":"checkout"}'
node dist/cli/index.js knowledge task_context --json '{"projectId":"<project-id>","taskId":"<task-id>"}'
node dist/cli/index.js knowledge export_context --json '{"projectId":"<project-id>","taskId":"<task-id>","format":"markdown"}'
```

Reuse the same idempotency key and input after a lost response. Updates require
`expectedRevision` to avoid overwriting someone else's changes. Lists and context
exports are paginated; follow `nextOffset`. Context exports contain source IDs
and revisions, not a model-generated summary, and are not project backups.

</details>

## Supported projects

| Project | How Worktree Control starts it |
| --- | --- |
| Node.js | Detects pnpm, npm, Yarn or Bun and the project's `dev` script |
| Next.js | Passes the configured `PORT`; supports optional development HTTPS |
| Vite, Astro and Nuxt | Passes the framework's supported port arguments |
| Angular | Uses `dev: ng serve` or the standard `start: ng serve` |
| Django | Runs a root-level `manage.py` with `.venv/bin/python`, `venv/bin/python` or `python3` |
| Godot / verification only | No managed server; finite verification presets run through the test queue |
| Godot Web (explicit `--preset godot-web`) | Bundled static server for the Web export; exports run in the test queue and the page reloads after each complete build |

For a verification-only repository, including one without `package.json`
or `manage.py`, use `worktree-control project add /path/to/repo --preset none`
on the released controller. On the authorization integration branch, use
`worktree-control projects create --name Game --repository /path/to/repo --preset none`.
Automatic detection chooses `none` for a root `project.godot` when neither
Node.js nor Django is detected. The configured port remains reserved in project
configuration but is unused. The dashboard shows **No server** and offers no
server controls or HTTPS settings. Runtime operations and MCP `claim_project`
(which starts a server) refuse these projects before acquiring a lease or capacity.
Run tests directly without a runtime claim; existing reservations still apply.

For Godot, a root `project.godot` and `scripts/project.sh` expose `godot:check`
and `godot:export-macos`. They execute `bash scripts/project.sh check` and
`bash scripts/project.sh export-macos` in the exact worktree, preserving the
public script's setup and resource guards. Without that script there are no
Godot presets. Worktree Control does not locate Godot or start an editor.
Use a test environment profile for script inputs such as `GODOT_BIN`.

Godot projects can commit an optional `scripts/worktree-control-presets.json`
to expose additional finite operations through the same public script:

```json
{"version":1,"godot":{"presets":["suite-game","suite-ai"]}}
```

This adds `godot:suite-game` and `godot:suite-ai`, executed as `bash` with
arguments `scripts/project.sh` and the chosen name. The built-in presets remain.
The `godot` section accepts only the fields shown, at most 16 unique names, each
1–63 lowercase ASCII letters, digits or hyphens, beginning with a letter.
Names cannot duplicate `check` or `export-macos`. An empty list is valid.
The JSON file must be at most 16 KiB and resolve to a regular file inside the
worktree; dangling links and links outside it are refused. Invalid files fail
discovery and resolution rather than silently falling back to the defaults.
The manifest is read again when resolving a command. Commit it with the public
script for reproducible verification; discovery does not check Git tracking.
It cannot configure commands, environment or timeouts. New presets
keep the default 15-minute timeout and the Godot default `tooling` test profile.
Existing per-preset timeout and profile controls apply as they do to built-ins.
Errors identify a bounded reason: `io_error`, `outside_worktree`,
`not_regular_file`, `too_large`, `invalid_utf8`, `invalid_json` or `invalid_schema`.
They do not include the file contents or resolved filesystem paths.

For Node.js, the queue discovers the `package.json` scripts `test`, `test:*`,
`check`, `lint`, `typecheck` and `build`, except names ending in `watch` or
`dev`. The same manifest can add other scripts of the worktree under `node`,
and can let callers pass a bounded set of arguments to a preset:

```json
{"version":1,"node":{"presets":[
  {"script":"qa:shots"},
  {"script":"qa:report","args":{"maxCount":8,"flags":{
    "--path":{"kind":"text","maxLength":120,"leadingSlash":true,"repeatable":true},
    "--viewport":{"kind":"enum","values":["mobile","desktop"]},
    "--diff":{"kind":"switch"}}}}]}}
```

Each `script` must be a string script in `package.json` of the same worktree and
must not end in `watch` or `dev`. A script that the default names already
discover can appear to declare its `args`. At most 32 unique scripts are
allowed. Without `args`, a preset accepts no caller arguments.

`args.flags` lists 1–16 long flags (`--` followed by 1–41 lowercase letters,
digits or hyphens). A flag is a `switch` with no value, an `enum` with 1–32
values, or `text`. Each flag may appear once unless `repeatable` is `true`.
`maxCount` (1–32, default 16) bounds the argument list, counting flags and
values. `text` values use only ASCII letters, digits and `. _ / : @ , + = -`.
They are at most `maxLength` characters (1–256, default 128), and cannot begin
with `-`, contain `//` or a `..` path segment, or begin with `/` unless
`leadingSlash` is `true`. Enum values follow the same character rules, at most
64 characters. Repository-supplied patterns are not supported.

Callers pass arguments as a list of separate elements, for example MCP
`run_test` with `"args": ["--viewport", "mobile", "--diff"]`. An empty list, an
unknown flag, a missing or invalid value, a repeated flag or too many elements is
refused before anything is queued, with reasons `not_allowed`, `too_many`,
`unknown_flag`, `repeated_flag`, `missing_value`, `invalid_value` or
`unsupported_package_manager`. Refusals never include the rejected values.
Arguments never pass through a shell. npm receives `run <script> -- <args>`;
pnpm 7 or later receives `run <script> <args>`, because pnpm forwards a literal
`--` to the script. Yarn, Bun and a declared pnpm before 7 refuse arguments.
A retry with the same idempotency key must repeat the same arguments. The
allowlist is checked again when the run leaves the queue. Remote workers do not
accept arguments. In a Node.js project an invalid manifest fails Node.js
discovery as well, and `unknown_script` and `watch_script` join the error reasons.

To play the game in a browser while editing, opt the project into `godot-web`.
Worktree Control then exports through the queue on source changes, publishes
only complete builds and reloads the page. It restarts the game; it does not
preserve game state. See [Godot Web preview](docs/godot-web.md).

Each worktree needs its own installed dependencies and runtime setup. Server
profiles provide named environment overrides. Tests have separate environment
policies and queue limits.

Every managed server starts without a shell and receives the project's port as
the `PORT` environment variable. A package script such as `dev` is run by the
package manager, which may use a shell, so `$PORT` in that script resolves there.
The command is derived from the launch preset, not entered as free text, so
there is no custom command in which to write `$PORT`. Profiles cannot override
`PORT`.

Resources shows cached worktree disk usage and Linux process-group RAM/CPU.
Logs can be filtered, searched, paused and exported. macOS reports unavailable
process metrics, and its service lifecycle still needs real-host verification.
Windows process-tree and service management are unsupported.

**Test analysis** shows retained verification history, phase timings and passive
per-run Linux RAM/CPU observations. Process outcomes and source evidence remain
separate; missing or partial measurements are labelled. See the
[history API and resource semantics](https://github.com/pioootrek/worktree-control/blob/main/docs/verification-history-api.md).

## Self-hosting and HTTPS

One Node.js controller serves the exported dashboard, owns SQLite, and manages
local repositories and processes. Next.js builds the UI; it is not a second
resident server. You can use the browser on another device.

For HTTPS, follow [Protect the controller with HTTPS](docs/controller-https.md).
Keep the controller on loopback behind Caddy and configure `--public-url`.
The dashboard proxy does not expose the loopback MCP listener. A managed
Next.js app's development HTTPS is a separate project setting.

To open a project at a readable address such as `http://frontend.localhost`
instead of its port number, see
[stable local hostnames](https://github.com/pioootrek/worktree-control/blob/main/docs/local-hostnames.md).
The controller does not manage that proxy.

Worktree Control executes project code under your OS user. Use trusted repositories and
clients; process ownership and preset validation are not a sandbox.

- `token` mode requires the installation token for browser, API, MCP and online CLI access.
- `open` mode removes authentication and is intended for trusted loopback use.
- Optional `better-auth` account mode gives each person and agent individual,
  revocable per-project permissions. It needs a separately installed provider and
  this HTTPS setup; see [account mode](docs/authentication.md#account-mode-better-auth).
- The controller stops only process trees it owns, never an unknown process on an occupied port.
- Literal environment values are stored in SQLite. Keep secrets out of those profiles; worker-side secret references remain planned.

Data defaults to `~/.local/share/worktree-control`; runtime state and logs use
`~/.local/state/worktree-control`. The controller respects `XDG_DATA_HOME` and
`XDG_STATE_HOME`, and startup options can override these paths. Without explicit
paths, an existing pre-rename `worktree-switcher` directory is used while the
corresponding `worktree-control` directory does not exist; data is never moved.

## Optional user export schedules

A schedule writes the discussion text of one project to a private local
directory at a fixed interval. Schedules are off by default, independently of
installation backups. This section describes the unreleased authorization
integration branch.

### Turn schedules on

The operator enables the supported scope and lists the allowed projects and
targets:

```sh
worktree-control start --user-backup-enabled \
  --user-backup-scopes knowledge-discussions \
  --user-backup-projects <project-id> \
  --user-backup-target local=/private/user-exports \
  --user-backup-min-interval-seconds 3600 --user-backup-max-schedules 4 \
  --user-backup-max-bytes 67108864 --user-backup-timeout-seconds 30 \
  --user-backup-queue-limit 2 --user-backup-retain-count 10 \
  --user-backup-retain-days 30
```

`service install --refresh` preserves omitted installed settings. Explicit
user-policy options replace only that setting; repeated `--user-backup-target`
options replace the entire target list. Use `--unset --user-backup-enabled` to
disable schedules, or `--unset STARTUP_FLAG` to reset another inherited option.
Preview changes with `service install --refresh --print`. An unreadable or
unsupported definition is refused before changing the service; inspect and
reconcile it first.

Repeat `--user-backup-target` for up to 16 private local targets. Projects are a
comma-separated allowlist of project IDs.
The only scope is current discussion text (`knowledge-discussions`). It excludes
history, authorship, import sources, identities, credentials, attachments, tasks
and memories.

### Who owns a schedule

A schedule stores an owner, never a credential or a session:

| Who creates it | Owner | Who sees and changes it |
| --- | --- | --- |
| The installation token, anyone in `open` mode, or the CLI in `open` or `token` mode | `installation` | Callers with full authority |
| The CLI in `better-auth` mode | `operator` | Full authority only; no account |
| A person's account | That account | The account and full authority |

Full authority means the installation token, `open` mode or the local operator.
An account with the `admin` role does not have it.

The owner and the caller need `knowledge:export` and `attachments:read` on the
project. Among accounts, only the human roles `maintainer` and `admin` grant
`knowledge:export`, so agents cannot own schedules. An account sees only its own
schedules: lists leave out the others, and saving or downloading one answers as
not found.

Use the **Exports** view of the [dashboard](https://github.com/pioootrek/worktree-control/blob/main/docs/dashboard.md#exports). It
creates, changes, resumes and switches off schedules, and shows and downloads
their files. In `better-auth` mode it is the usual way for a person to own a
schedule, because the CLI acts as the operator and MCP takes agent tokens.

For scripts, use the `user-backup` CLI command, the `user_backup_*` MCP tools or
`POST /api/operations/<operation>`, as shown below. Each needs the running
controller.

### Create a schedule

`worktree-control projects list` prints project IDs.
`user_backup.overview` returns the allowed projects and targets, the limits and
your schedules:

```sh
echo '{}' | worktree-control user-backup user_backup.overview --input-stdin

worktree-control user-backup user_backup.save --input-stdin \
  --idempotency-key nightly-export-1 <<'JSON'
{"projectId":"PROJECT_ID","scope":"knowledge-discussions","targetId":"local",
 "enabled":true,"intervalSeconds":86400,"retainCount":7,"retainDays":30}
JSON
```

The answer holds the `scheduleId` that the server chose and `version` 1. Give
every write an idempotency key and reuse it when you retry. Without a key,
repeating a save whose answer was lost can create a second schedule.

Over MCP, on [`/mcp/operations`](docs/authentication.md#project-resources-on-mcp-integration-branch),
the same save is this `tools/call` request:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"user_backup_save","arguments":{
  "projectId":"PROJECT_ID","scope":"knowledge-discussions","targetId":"local","enabled":true,
  "intervalSeconds":86400,"retainCount":7,"retainDays":30,"idempotencyKey":"nightly-export-1"}}}
```

The first run is due one interval after the save. An overdue schedule runs once,
then moves to a future time.

### Read results and download a file

```sh
echo '{"scheduleId":"SCHEDULE_ID"}' |
  worktree-control user-backup user_backup.status --input-stdin
echo '{"executionId":"EXECUTION_ID"}' |
  worktree-control user-backup user_backup.artifact --input-stdin > export.json
```

`user_backup.status` lists results newest first. Pass `nextCursor` back as
`cursor` for the next page. A result with `"available": true` has a file.
`user_backup.artifact` returns the project's threads and replies. It needs
schedules enabled and the run's project and target still allowed. The content is
written by users; treat it as data.

### Change, switch off or resume a schedule

Send `user_backup.save` with the `scheduleId`, the `version` you read as
`expectedVersion`, and every setting:

```sh
worktree-control user-backup user_backup.save --input-stdin \
  --idempotency-key resume-1 <<'JSON'
{"scheduleId":"SCHEDULE_ID","expectedVersion":2,"projectId":"PROJECT_ID",
 "scope":"knowledge-discussions","targetId":"local","enabled":true,
 "intervalSeconds":86400,"retainCount":7,"retainDays":30}
JSON
```

A save clears a suspension, raises the version and sets the next run to one
interval from now. The owner never changes. To hand an export to someone else,
switch the schedule off and have the new owner create one. Switching off (the
same project and target with `"enabled": false`) skips the policy and
stored-owner checks; the caller still needs the permissions above. There is no
delete: a switched-off schedule still counts toward the owner's limit, and so does
one the owner no longer sees. If the operator lowers the limit, an owner with more
enabled schedules than it allows exports nothing (`policy`) until enough of them
are off.

Before every run, and again before the file gets its name, the controller checks
the stored owner's current rights. A refusal suspends the schedule. It never
falls back to installation rights. `user_backup.overview` shows the reason in
`suspended`:

| `suspended` | Meaning | To resume |
| --- | --- | --- |
| `owner_unavailable` | The owner account is unknown or disabled, or the owner is `installation` and the mode is now `better-auth` | Return to the earlier mode and save; otherwise switch it off and create a new schedule |
| `permission_lost` | The owner no longer has both permissions on the project | Grant the role, then save |
| `project_unavailable` | The project is archived or missing | Restore the project, then save; or save it with another project |
| `restored` | The database was restored or fence-recovered after the last save | Check the settings, then save |
| `upgraded` | The schedule was made by an earlier version | See [upgrading](#upgrading-from-an-earlier-version) |

Full authority may save another owner's schedule, but the stored owner is still
checked: if that owner may not export, the save answers
`schedule_owner_not_permitted`. An owner who lost a permission no longer sees the
schedule; full authority does.

A schedule that is not suspended can still skip or fail a run. `reason`, on the
schedule or on its last result, says why: `policy` (outside the operator's
limits), `limit` (space, time, queue or history), `busy` (maintenance, or the
records cannot be written), `changed` (saved after the run was queued),
`interrupted` or `failed`. Results from before the upgrade can also say
`disabled` or `forbidden`.

### Upgrading from an earlier version

The first start after the explicit upgrade rewrites the schedule ledger to
format 3. If the installation is still in `legacy` mode, that waits for the first
start in another mode. Before the rewrite, the controller copies the old ledger to
`<database>.backup-operations/user-schedules.format-<n>.json` (`<n>` is 1 or 2;
`worktree-control config path` prints `<database>`). Settings, versions, results,
files and the owner, now the account with the same ID, are kept. The stored
credentials and request receipts are dropped, so do not retry a save from before
the upgrade.

Every enabled schedule is suspended as `upgraded`; a disabled one stays off. To
resume one, its owner needs the permissions above. The
[explicit upgrade](docs/authentication.md#the-explicit-upgrade-unreleased-integration-build)
revokes the old grants, but it makes a
[sole active owner](docs/authentication.md#owner-accounts-at-upgrade) an
administrator, who may export. The operator can resume that owner's schedules at
once, and their files still belong to that account. Any other owner needs a role
first, and roles can be granted only in `better-auth` mode. Without it, switch
the schedule off and create a new one, which the installation owns. A schedule
that an agent owned cannot be resumed. A controller in `legacy` mode runs no
schedule.

There is no downgrade in place. To read the old schedules with the previous
version, set up a separate installation:

1. Install that version separately and give it new, empty data and state
   directories.
2. Restore the backup that the upgrade wrote with that version's
   `backup restore`: `pre-establishment-…` for 0.1.x, `pre-upgrade-…` for 0.2.0.
3. For 0.2.0, run `auth fence inspect`, `auth fence resume` and
   `auth token generate`. This revokes every old credential and grant.
4. Copy `user-schedules.format-<n>.json` of the upgraded installation to
   `<database>.backup-operations/user-schedules.json` of the new one, in a private
   directory (mode `0700`), before the first start.

The old version then keeps the schedules, their results and the files they still
name. Their runs are refused as `forbidden`. If both installations use the same
target directory, switch the schedules of the new one off first, because each
prunes files that the other still names. Files exported after
the upgrade are not in the old ledger, so the old version does not manage them.

### Restore and retention

The ledger is a file beside the database, so an SQLite restore does not rewind
schedules, versions, deadlines or results. A restore suspends every enabled
schedule as `restored`, also when the admitted restore later failed. Moving the
ledger to another host is not supported.

Retention runs after a successful export of an enabled schedule. It removes only
verified files of the same schedule, project and target, keeps the newest, and
leaves installation, manual, migration, recovery and unknown files alone. A
retention failure is shown as `"retention": "failed"`. Disabled schedules delete
nothing.

Limits: minimum interval 60–2,592,000 seconds, 1–32 schedules per owner, 1 MiB–1
GiB per owner, a cooperative timeout of 1–300 seconds, 1–32 pending jobs per
owner, retention of at most 1–100 copies and 1–365 days. The command above shows
the defaults. The shared `--backup-queue-limit` (default four) also bounds all
pending and running service backups and user exports. One runs at a time, and
queued service jobs go first. An export holds at most 1000 threads and 1000
replies in a file just under 4 MiB; larger content is refused. A synchronous
phase can pass the timeout before the next check, but a run that fails a deadline check is never recorded as
succeeded. A file it already named stays for recovery. The ledger holds at most 256 schedules and 2048
execution records in 4 MiB. Do not delete or reset it to clear a limit.

### Recover files

The installation, the local operator or an `admin` account (`backups:manage`)
can delete the file of a `succeeded`,
`failed` or `interrupted` export, including a staging file left before
publication. This works over CLI, HTTP and MCP
(`user_export_recovery_*`), with the controller running, and under **Clean up
export files** in the **Exports** view:

```sh
echo '{}' | worktree-control user-backup user_export.recovery_list --input-stdin
echo '{"executionId":"EXECUTION_ID"}' |
  worktree-control user-backup user_export.recovery_preview --input-stdin
echo '{"executionId":"EXECUTION_ID","confirmation":"CONFIRMATION"}' |
  worktree-control user-backup user_export.recovery_cleanup --input-stdin \
  --idempotency-key cleanup-1
```

The list shows finished exports that still have a file, oldest first, with IDs,
states, sizes and times, never an owner, project, path or content. The preview
checks the file and returns `confirmation`. The confirmation binds the export,
target, checksum and file identity; a changed file needs inspection. Cleanup is
permanent and may delete the last successful copy. It refuses running exports,
symlinks, unknown hardlinks and files it does not recognize, and needs the
target still configured. The result of the export stays unchanged. Use it when
retained copies fill an owner's quota or the execution history.

The intent is recorded before any deletion, and the space stays charged until
the deletion is durable. After an interruption or a filesystem error, repeat the
cleanup with the same `executionId` and `confirmation` and a new idempotency key.
If the controller answers that it is busy because a record could not be written,
restart it first. A repeated cleanup never deletes newer files.

### Removed commands and routes

| Removed | Use |
| --- | --- |
| `backup user-cleanup list` | `user-backup user_export.recovery_list` |
| `backup user-cleanup preview ID` | `user-backup user_export.recovery_preview` |
| `backup user-cleanup cleanup ID CONFIRMATION` | `user-backup user_export.recovery_cleanup` |
| `GET /api/user-backups` | `user_backup.overview` |
| `POST /api/user-backups` | `user_backup.save`, `.status`, `.artifact` |
| Socket command `user-export-recovery` | `POST /api/operations/user_export.recovery_*` |
| Dashboard schedule panel and its separate credential | The **Exports** view of the dashboard |

Local exports require a surviving host and filesystem.

## Optional installation backups

The independent monitor runs once in a separate CLI process:

```bash
worktree-control backup monitor                         # disabled, no probe or alerts
worktree-control backup monitor --enabled \
  --warn-after-seconds 2700 --critical-after-seconds 3600 --timeout-ms 5000
```

It reads a small, owner-only controller metadata reply without opening SQLite,
scanning backups, starting the controller or sending notifications. Configure an
external scheduler and notification delivery separately. Exit codes are `0` for
healthy or disabled, `1` for warning, `2` for critical and `3` for unknown.
An enabled probe reports an absent, unreadable, incompatible or timed-out
controller as unknown. An available controller with both service scheduling and
remote transfer off produces no stale-backup alerts. Local-only scheduling
produces no remote alerts; enabled remote transfer is monitored even when copies
are created manually and the local service schedule is off.
Thresholds belong to this CLI invocation and cannot modify service policy.
Invalid invocation options also return safe JSON with `unknown`, exit `3` and
`invalid_options`, without echoing the arguments or checking the controller.

Local and remote ages use the recorded snapshot creation request time, including
queue delay. A recent upload completion never refreshes the remote data age.
Failed attempts, unavailable local copy paths, retention errors and maintenance
are reported separately. The reply contains no filesystem paths, credentials,
actors or backup contents. It checks recorded evidence and local file types;
it does not rehash copies, contact the remote repository, or prove restoration.
`remoteReachability: not-checked` and `recovery: not-measured` preserve those limits.

Encrypted transfer defaults to off and is independent of the local schedule.
The first adapter uses an existing restic HTTPS REST repository. Provision the
repository and preserve its password outside the source host before enabling
transfer; Worktree Control never initializes, prunes or changes its keys.
All policy comes from operator CLI arguments. Only credentials are read from
private files: a restic repository password file and a JSON file containing
`{"username":"...","password":"..."}` for the REST server. Keep both files
in a private directory, owned by the controller user, mode `0600`, without
symlink or hardlink aliases. The executable must be an absolute, trusted restic
path. Obtain the repository's cryptographic ID with `restic cat config`.

```sh
worktree-control start --backup-dir /private/installation-copies \
  --backup-remote-enabled --backup-remote-restic /usr/bin/restic \
  --backup-remote-repository rest:https://backup.example.test/installation/ \
  --backup-remote-repository-id <64-character-repository-id> \
  --backup-remote-password-file /private/backup-secrets/repository-password \
  --backup-remote-credentials-file /private/backup-secrets/rest-credentials.json \
  --backup-remote-pending-limit 4 --backup-remote-attempt-limit 3 \
  --backup-remote-retry-seconds 300 --backup-remote-timeout-seconds 300 \
  --backup-remote-upload-kib-per-second 10240
```

Use `--backup-remote-ca-file <private-pem-file>` when an explicit CA is required;
otherwise restic verifies HTTPS using system roots. Userinfo, query strings,
HTTP and other backends are rejected. Repository/password commands and ambient
restic credentials or proxy settings are not inherited. TLS and authenticated
encryption are supplied by [restic](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html).

New successful installation backups created in the configured catalog are
eligible while transfer is enabled. Explicit CLI destination copies, migration
copies and scoped user exports are not automatically transferred. Every upload
shares the existing single backup/export executor. A stable installation ID,
backup ID, manifest hash and repository ID fence retries; confirmation reads
back the authenticated manifest and checks the exact remote file inventory.
An incomplete snapshot never counts as confirmation. No remote retention is
performed; the repository owner must manage it separately.

```sh
worktree-control backup remote status
worktree-control backup remote retry <backup-id> --generation <next-generation>
```

These commands require the running controller's private administrative socket.
Status separates local success from remote confirmation and always labels
recovery `not-measured`. Data age uses the conservative local admission time,
not upload completion. Automatic attempts are bounded per round; an explicit
retry increments the reported generation by one and admits a fresh bounded
round. Repeating an accepted generation replays its status. Unknown final
attempts after a crash first reconcile without authorizing a new upload.
Pending/failed sources remain protected from local retention, including when
transfer is disabled. Their limit rejects new catalog backups before copying;
it never deletes pending data to make room. Local backups with an explicit
destination remain available for operator rescue. Confirmed receipt history
compacts only after the source and its durable service operation have retired,
using the existing service replay fence; latest confirmation remains visible.

`service install --refresh` preserves and revalidates omitted installed local
and remote settings. Explicit options replace only that setting. Use
`--unset --backup-interval-seconds` to disable the automatic local schedule,
or `--backup-remote-disabled` to disable remote transfer;
this preserves retry material and makes no background connections or alarms.
Remote policy/status is not available through dashboard, HTTP or MCP actions.

The cryptographic repository ID fences receipts; changing the HTTPS hostname,
port, path or trailing slash for that same repository preserves pending work.
For a different repository ID, stop the controller and explicitly rebind:

```sh
worktree-control backup remote rebind --from <current-destination-id> \
  --target-config /private/backup-secrets/new-restic.json --generation <next-generation>
```

Use the active `destinationId` from `backup remote status` for `--from`; it is
SHA256 of the restic repository ID, not the raw `repositoryId` from `cat config`.
Prepare the new startup parameters and a maintenance window first. Keep any
supervised service stopped without automatic restart while changing the binding;
refresh its configuration before resuming. Rebind does not change the service.
An enabled startup with stale repository parameters fails closed. An explicit
`--backup-remote-disabled` startup permits local operation while preserving old
pins if the new policy cannot yet be installed.

The private JSON uses the existing restic configuration fields: `executable`,
`repository`, `repositoryId`, `passwordFile`, `credentialsFile`, optional `caFile`,
`uploadKiBPerSecond` and `policy`. The command authenticates the target with a
read-only repository check under the existing controller and canonical database
owner locks. Unfinished restores refuse rebind without performing recovery.
One atomic ledger publication archives all old receipts, confirmations and
uncertain-source pins. The new target initially has no confirmed protection.
Matching retries replay the accepted generation; stale or conflicting requests
refuse. Rebind does not change startup arguments or service configuration: start
with the new target policy separately. Never delete the ledger to retarget.

At most four archived bindings and a 4MiB ledger are retained. Limits refuse
new publication without dropping evidence. Private `backup remote status`
separates active destination/generation/confirmation from archived receipt and
pin counts. Historic receipts prevent automatic uploads of old copies. To
select one archived source still present in the configured catalog:

```sh
worktree-control backup remote reupload <backup-id>
```

This requires the running controller's private administrative socket and verifies
the archived manifest identity and original data age. Duplicate admission is
idempotent; failed transfers require an explicit retry generation. Confirmation
on the new target never releases an uncertain old-target pin. Disabled transfer
preserves this material without making background connections.

Reconciliation inventories at most 256 matching snapshots in 512KiB, then
validates at most 32 new candidates per pass. Authenticated ID/tree proofs and
budgets persist across restart and inventory reordering. Only a full successful
authenticated mismatch proves a partial copy; errors, malformed or truncated
output remain unknown and cannot authorize another write. Read output is bounded
to 256MiB per pass and eight automatic passes (2GiB reserved total), preserving
the per-command 8MiB manifest and 64MiB tree limits. Upload progress has a separate
64MiB bound. Global proof limits are 256 per receipt and 1,024 across all bindings.
Confirmation and rebind discard disposable proof/inventory caches while retaining
receipts, original identities, budget counters, confirmations and uncertain pins.
Continuations share the existing executor and configured retry spacing.

Changed inventory fails closed as `remote_inventory_changed` until an explicit
`backup remote retry <backup-id> --generation <next-generation>` renews the
inventory fence and budgets while retaining stable source identity and proofs.
This also handles an uncertain upload that may already have created a snapshot:
renewal authenticates the current inventory before any new write. Multiple
complete candidates, unknown reads or exhausted capacity leave the source
protected. The application never runs `forget`, `prune` or remote deletion.
Keep local rescue material and use separately held maintenance credentials for
any independent repository investigation; do not remove unknown or last copies.

To recover, use a trusted restic and separately held repository password/backend
credentials to restore the full confirmed snapshot ID into an empty private
directory (`restic restore <snapshot-id> --target <directory> --verify`). Run
`worktree-control backup restore <directory> --data-dir <fresh-data-dir>
--state-dir <fresh-state-dir>` with the controller stopped. The existing restore
validates schema, integrity, references and attachments before publication.
Check restored records and attachment bytes through authenticated clients,
rotate credentials after an incident, and configure startup policy separately.
Keep the source/current state before any rollback after new writes. A transfer
receipt is not a recovery drill or a host-loss RPO/RTO guarantee: the finite monitor reports ledger metadata, while operational key custody and
real-host recovery measurements require a separate operator rehearsal. The
installed upgrade/recovery fixture described below provides isolated evidence.

Automatic backups and browser create/restore actions default to off. Only the
installation operator selects policy, through `start` or `service install`
arguments. A directory alone enables neither automation nor web actions.

```sh
worktree-control start --backup-dir /private/installation-copies \
  --backup-interval-seconds 1800 --backup-retain-count 30 \
  --backup-retain-days 30 --backup-max-bytes 17179869184 \
  --backup-timeout-seconds 300 --backup-queue-limit 4 \
  --backup-ui-actions create,restore
```

The same options are preserved by `service install --refresh`. The interval is
60–2,592,000 seconds. Retention defaults to 30 copies and 30 days; the budget
defaults to 16 GiB, the cooperative execution timeout to 300 seconds, and the
pending/running request bound to four. These are application limits, independent
of host process limits. A timed-out operation cannot publish a successful copy;
synchronous filesystem work may take longer before reaching its next limit check.

`--backup-before-migration` is deprecated in this build: start no longer
migrates an existing database, so the flag takes no copy and prints a notice;
`auth fence establish --backup-dir` and `upgrade apply --backup-dir` take the
maintenance backups instead. This local policy does not enable remote transfer
or attachment store garbage collection. Configure the optional remote transfer
separately as described above. Local copies require a surviving host and
filesystem to be useful.

```sh
worktree-control backup now --idempotency-key operator-request-1
worktree-control backup status --idempotency-key operator-request-1
worktree-control backup list
worktree-control backup create /private/manual-copy --idempotency-key manual-1
worktree-control backup restore backup-<uuid> --idempotency-key restore-1
worktree-control backup status backup-<uuid> --idempotency-key restore-1
```

Online CLI administration uses the existing owner-only Unix socket. A missing
channel refuses the operation without opening another SQLite owner. Online
restore selects an ID from the configured catalog. Offline `backup create` and
`backup restore` still accept a directory under the singleton lock; restore
requires explicit local administration. Keep the same idempotency key when
retrying a request. Failed or interrupted backup keys return their original
result; a new attempt requires a new key.

The operator dashboard is under **System → Installation backups**. It requires
the current installation token. Legacy pairing, project credentials and open
mode cannot browse or operate installation backups. Policy is read-only;
`--backup-ui-actions none|create|restore|create,restore` controls the two web
mutations. The list reports verification at publication; restore preview and
admission independently validate the complete artifact again.

Online catalog restore explicitly replaces the entire installation and loses
later changes.
A durable receipt precedes maintenance. Maintenance stops owned managed processes
and finite tests, closes SQLite, executes the recoverable replacement, and
rebuilds the controller with the same startup arguments. Current installation
authentication is fenced outside the restored database. Restored sessions and
scoped credentials are revoked; issue fresh credentials after reconnecting.
Offline CLI access is refused while an executing handoff still needs this fence;
start the controller to complete recovery first. Offline directory restore
preserves credentials and grants from the snapshot; inspect and revoke stale
credentials/grants as needed before exposing the recovered installation.
Use **Refresh status** after a disconnect, or retry the retained request with its
original key. This never repeats an already completed restore.

Retention runs only after a successful scheduled backup. Disabling the schedule
preserves copies and runs no retention. Manual copies, pre-migration copies,
unknown material, the latest recovery points and all admitted restore sources
are protected. Retention refuses altered candidates. Operation records stay
outside SQLite, capped at 1,024 per installation. Old service records without
remaining copies are pruned beyond the last 50, with a durable deadline watermark
preventing replay. Manual idempotency records remain; reaching the cap refuses new
admission and requires operator review. Interrupted private staging and previous
restore generations remain available for recovery and may consume disk.

## Roadmap

Local server switching, verification and shared knowledge are available on
`main`. Remote verification is still in development: the planned workflow is to
push a commit, ask a customer-owned worker to check that exact SHA, and read the
result in your existing client. Authorization, persistence and workspace
foundations are merged; connected-worker dispatch and the complete remote
workflow are not yet available. See the [remote verification plan](https://github.com/pioootrek/worktree-control/blob/main/docs/remote-verification-plan.md).

Optional local account login is available from `0.2.0`. Agent-fleet
coordination and maintainer-operated hosting are planned. There is no hosted
signup or pricing offer today. Self-hosting is
intended to remain complete and independent. Read Knowledge memory `570757852db162a0d3c6d2c252b26e7e` and its `implementation-plan.md` attachment through the [knowledge workflow](https://github.com/pioootrek/worktree-control/blob/main/docs/knowledge/AGENTS.md).

## Documentation

| Guide | What it covers |
| --- | --- |
| [Authentication](docs/authentication.md) | Tokens, open mode, agent credentials, optional accounts, security fence and recovery |
| [Dashboard](https://github.com/pioootrek/worktree-control/blob/main/docs/dashboard.md) | Views, project choice, command palette and shortcuts (authorization integration branch) |
| [User service](docs/user-service.md) | Installation, lifecycle, logs and removal |
| [Installation](docs/package-trial.md) | npm install, verified tarball, checksums, user-prefix installation and the 0.1.1 → 0.2.0 upgrade |
| [Changelog](CHANGELOG.md) | Release notes, the rename from worktree-switcher, platform status and known limitations |
| [Controller HTTPS](docs/controller-https.md) | Caddy, certificates and access from another device |
| [Reservations and MCP](docs/reservations-and-mcp.md) | Claims, locks, client integration and permissions |
| [Knowledge delivery](https://github.com/pioootrek/worktree-control/blob/main/docs/shared-project-memory-plan.md) | Discussions, backlog, memory, import and remaining migration work |
| [Knowledge evidence](docs/knowledge-evidence.md) | Attachment policy, logical capacity, preflight and evidence bundles |
| [Architecture](https://github.com/pioootrek/worktree-control/blob/main/docs/architecture.md) | Controller, persistence and module boundaries |
| [Test sandbox](docs/test-sandbox.md) | Throwaway loopback controller for external test suites: Knowledge and MCP on an empty database |
| [Test run administration](https://github.com/pioootrek/worktree-control/blob/main/docs/test-run-administration.md) | Local operator inspection and safe stop of one orphaned test run |
| [UI standards](https://github.com/pioootrek/worktree-control/blob/main/docs/ui-standards.md) | Layout, readers, focus and interaction rules |
| [Backlog workflow](https://github.com/pioootrek/worktree-control/blob/main/docs/knowledge/AGENTS.md) | Tasks, discussions and historical sources in Knowledge |

## Contributing and feedback

Try one repository with your usual coding client. [Open an issue](https://github.com/pioootrek/worktree-control/issues/new)
with your OS, framework, MCP client and the step that helped or got in the way.
Leave out tokens, private access links and secrets.

Read [AGENTS.md](https://github.com/pioootrek/worktree-control/blob/main/AGENTS.md)
for development and resource rules. The usual source checks are:

```bash
pnpm check
pnpm build
pnpm test:ui
pnpm smoke:package
```

Browser tests exercise the exported UI with a fixture API. CI also covers the
real controller, HTTPS, E2E flows and the installed package. Use the managed test
queue when this repository is registered in Worktree Control.

## Installed upgrade and recovery acceptance

`pnpm test:rbac-artifact` tests the actual public npm 0.1.1 package (schema 28)
against the release artifact in isolated installed prefixes, including backup
creation, fence establishment and the explicit upgrade with their backups, the
upgrade's authority reset (old grants and credentials revoked, data and the
installation token kept), and supported restore with protected quarantine and
the upgrade again into existing and empty directories. The
`test:rbac-artifact:fresh` preset covers a new installation. Both test the
separately packaged provider with its locked dependencies. Use the managed
queue and see [release packaging](docs/release-packaging.md).

The former schema-24 → schema-28 restic trial and its `test:package:upgrade`
and `test:package:upgrade:driver` presets are retired. The historical scripts
remain for reference; they predate the fence and are not 0.2.0 acceptance.
The current tests do not establish real-host/offsite RPO/RTO or physical
power-loss durability. Rehearse recovery for the actual installation and
account for writes made after its backup.

## License

[MIT](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for dependency attribution.
