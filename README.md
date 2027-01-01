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
before changing modes or credentials. The unreleased integration branch has no
`legacy` mode. Its explicit upgrade
[converts such an installation to token mode](docs/authentication.md#convert-a-legacy-installation-integration-branch)
only after you confirm it. Before you try that build on disposable data, read
the [authorization upgrade guide](docs/authorization-upgrade.md#before-you-start).

To update an existing client for the integration build, look up the old
[MCP tool](docs/authorization-mcp-migration.md),
[HTTP route](docs/authorization-http-migration.md) or
[CLI command](docs/authorization-cli-migration.md). Check the required
credentials and inputs even when the name stays the same.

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
token privately in your client's configuration. In `0.2.0` you can instead set
`WORKTREE_CONTROL_TOKEN` before running the command to include it in the output.
Do not commit that output. On the integration branch, protected modes print a
placeholder and `open` omits the authorization header.

On the **authorization integration branch**, MCP is served only at
`/mcp/operations`; see
[Move MCP clients from `/mcp`](docs/authentication.md#move-mcp-clients-from-mcp-integration-branch)
before upgrading. Connect there for `session_describe`, `project_list`, `project_status`, `project_worktrees`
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

For a finite check on the released controller:

```text
list_test_presets → run_test → get_test_run_status → get_test_run
```

Use the exact worktree path discovered by the controller. Reuse the idempotency key when
retrying the same submission. Claims expire and belong to the creating MCP
session; an agent cannot force-release someone else's reservation. Automatic
renewal stops 15 minutes after the session's last tool call, so a claim lapses
at most 45 minutes after an agent stops using MCP.

Use the [bundled agent skill](skills/worktree-control/SKILL.md) from the
package that runs your controller. Keep the released skill for `/mcp`.
Switch to the integration skill when you move to `/mcp/operations`. See the
[MCP migration table](docs/authorization-mcp-migration.md) for changes to
tools, arguments and permissions.

For Codex, first check that `worktree-control` resolves to the intended
installation. The following example also works with a user-owned `--prefix`.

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
format 3. A `legacy` installation first needs the
[conversion to token mode](docs/authentication.md#convert-a-legacy-installation-integration-branch).
Before the rewrite, the controller copies the old ledger to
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
that an agent owned cannot be resumed.

There is no downgrade in place.
[Return to a previous release](docs/authorization-upgrade.md#return-to-a-previous-release)
in the upgrade guide has the full procedure and what it loses. Stop the upgraded
controller and [keep its service offline](docs/authorization-upgrade.md#keep-the-service-offline)
throughout the return. To read the old schedules with the previous version,
set up a separate installation.

1. Install that version separately and give it new, empty data and state
   directories. Isolate it from clients and the network before you restore.
2. Restore the backup that the upgrade wrote with that version's
   `backup restore`: `pre-establishment-…` for 0.1.1, `pre-upgrade-…` for 0.2.0.
   After a [project ID repair](docs/authentication.md#the-pre-repair-backup-and-rollback),
   0.2.0 gets the old IDs from `pre-project-id-repair-v49-…` instead. Never run
   0.2.0, including `auth fence resume`, on the repaired or upgraded
   installation itself. The tested returns were in `token` mode. No return to
   0.1.0 was run.
3. For 0.2.0, keep the controller stopped and run `auth fence inspect`,
   `auth fence resume` and `auth token generate`. This revokes every old
   credential and grant.
4. For 0.1.1, the restore can revive old credentials, including ones revoked
   after the backup. With the controller still stopped, follow
   [Finish 0.1.1](docs/authorization-upgrade.md#finish-011) to rotate the
   installation token and revoke every agent token and owner session. If you
   cannot account for all old owner credentials, do not start this copy
   normally.
5. Before the first start, copy the old ledger to
   `<database>.backup-operations/user-schedules.json` of the new installation,
   in a private directory (mode `0700`) and as a private file (mode `0600`).
   Use a copy that you saved with the restored backup if you have one.
   Otherwise take `user-schedules.format-<n>.json` if the integration build has
   started. If it never started, for example right after a project ID repair,
   take its `user-schedules.json`. If there was never a ledger, copy nothing. If
   the file is missing for any other reason, stop. Bringing a ledger back to
   0.1.1 has not been tested.

The ledger holds the schedules, their results and the names of exported files.
0.2.0 lists a schedule only to its owner. If the backup has an active owner,
[recover an owner session](docs/authorization-upgrade.md#finish-020) before
starting the copy. In the tested 0.2.0 return, that
owner saw the schedules with the reason `forbidden`, after the resume had revoked
the old credentials and grants. No export run was tested.

If both installations use the same target directory, switch the schedules of the new one off first, because each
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

An installation backup is a copy of the whole installation: the database, with
every project, account and record, and the Knowledge attachments. It does not
hold your repositories, logs, startup options, the security witness or the
files the controller keeps beside the database. One
[project transfer](docs/authentication.md#move-a-project-between-installations-integration-branch)
is a different thing.

The commands, API routes and MCP tools in this section belong to the unreleased
authorization integration build. Versions 0.1.x and 0.2.0 have
[other commands](#replace-the-released-backup-commands).

### Turn backups on

Automatic copies, and create and restore over the network, are off by default.
Only the operator of the host sets this policy, with arguments of `start` or
`service install`. A directory alone enables neither.

```sh
worktree-control start --backup-dir /private/installation-copies \
  --backup-interval-seconds 1800 --backup-retain-count 30 \
  --backup-retain-days 30 --backup-max-bytes 17179869184 \
  --backup-timeout-seconds 300 --backup-queue-limit 4 \
  --backup-ui-actions create,restore
```

`service install --refresh` keeps these options. The interval is 60 to
2,592,000 seconds. Retention defaults to 30 copies and 30 days, the space
budget to 16 GiB, the cooperative timeout to 300 seconds and the number of
pending or running requests to four. These are application limits, independent
of the limits of the host process. A request that times out publishes no
successful copy. Filesystem work can run past the timeout until the next check.

`--backup-ui-actions none|create|restore|create,restore` says what a caller may
do over the network, on top of the permission. It covers the dashboard, the API
and MCP:

| Value | Allows |
| --- | --- |
| `create` | `backup.create`, `backup.remote_reupload` and `backup.remote_retry` |
| `restore` | `backup.restore` |

Without it those calls answer `backup_policy`. The other operations need only
the permission. The local operator's CLI is not limited by the option.

`--backup-before-migration` is deprecated in this build. Start no longer
migrates an existing database, so the option takes no copy and prints a notice.
`auth fence establish --backup-dir` and `upgrade apply --backup-dir` take the
maintenance backups instead. Local copies are useful only while the host and
the filesystem survive; see [remote transfer](#encrypted-remote-transfer).

### Who may use backups

Every backup operation needs `backups:manage` on the installation:

| Caller | How |
| --- | --- |
| The local operator | The CLI, with a running or a stopped controller |
| The installation token, in `token` mode | Dashboard, API and MCP |
| Anyone who reaches the listeners, in `open` mode | Dashboard, API and MCP, without a credential |
| A person's account with the `admin` role, in `better-auth` mode | Dashboard and API, with the browser sign-in |

No project role grants it. Agent accounts cannot hold `admin`, so no agent
reaches backups in `better-auth` mode. In `open` mode everything that can reach
the API or MCP port can read, preview and, where the option above allows,
restore the installation. Released versions refused this in `open` mode.

The dashboard shows **Installation backups** (`g` `b`) to the installation token,
in `open` mode and to an account with `backups:manage`. See
[Installation backups](https://github.com/pioootrek/worktree-control/blob/main/docs/dashboard.md#installation-backups).

### Commands and routes

The CLI prints JSON. A refusal goes to standard error with exit code 1. Every
command accepts `--data-dir` and `--state-dir`.

| Command | What it does | Controller |
| --- | --- | --- |
| `backup overview` | Copies, recent requests, schedule and limits | running |
| `backup create [DIRECTORY]` | Request a copy | running; stopped with `DIRECTORY` |
| `backup preview BACKUP_ID` | Check one copy and say what a restore would do | running |
| `backup restore BACKUP_ID` | Replace the installation with a catalogued copy | running |
| `backup restore DIRECTORY` | The same from a directory | stopped |
| `backup status OPERATION_ID` | One create or restore request | running |
| `backup status --idempotency-key KEY --request create` or `restore` | The same by its key | running |
| `backup monitor` | [Finite health probe](#monitor-the-copies) | running |
| `backup remote status`, `remote retry`, `remote reupload` | [Remote transfer](#encrypted-remote-transfer) | running |
| `backup remote rebind` | Move transfer to another repository | stopped |

A catalogued copy is one in `--backup-dir`. `overview` lists it with an ID such
as `backup-<uuid>`, `pre-upgrade-v<n>-<uuid>` or
`pre-establishment-v<n>-<uuid>`.

Over HTTP use `POST /api/operations/<operation>`; over MCP, on
[`/mcp/operations`](docs/authentication.md#project-resources-on-mcp-integration-branch),
use the tools `backup_overview`, `backup_create`, `backup_preview`,
`backup_restore`, `backup_status`, `backup_monitor`, `backup_remote_status`,
`backup_remote_reupload` and `backup_remote_retry`. A host path is accepted only
from the local operator, so the API and MCP name catalogued copies. There is no
`remote_rebind` over the network.

These examples read and create copies. The HTTP one needs `create` in
`--backup-ui-actions`.

```sh
curl --fail-with-body -X POST http://127.0.0.1:47831/api/operations/backup.create \
  -H "Authorization: Bearer $WTC_INSTALLATION_TOKEN" \
  -H 'Idempotency-Key: nightly-copy-1' \
  -H 'Content-Type: application/json' --data '{}'
```

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"backup_status","arguments":{
  "request":"create","idempotencyKey":"nightly-copy-1"}}}
```

### Create a copy

```sh
worktree-control backup create --idempotency-key before-change-1
worktree-control backup status --idempotency-key before-change-1 --request create
```

The answer holds `operationId`, the `backupId` of the new copy and
`"state": "queued"`. The copy is made after the answer, so read its status until
it is `succeeded`, `failed` or `interrupted`. When the work starts, the
controller checks again that whoever asked still holds the permission; if not,
the copy is `failed`.

Without `--idempotency-key`, `create` and `restore` choose a key and print
`Idempotency key: …` to standard error before they send anything. Keep it. A key
is 1 to 128 characters of `A-Z a-z 0-9 . _ : -`. With a running controller the
same key returns the same request, also a failed or interrupted one. For a new
attempt use a new key.

The local operator may name a new directory instead of the configured one:

```sh
worktree-control backup create /private/manual-copy --idempotency-key manual-1
```

With the controller stopped, a directory is required. The command waits for the
copy and prints how it ended. A copy that was not made is an error with exit code 1.

### Restore an installation

A restore replaces the whole installation with the copy. Everything saved after
the copy was made is lost: projects, registrations, Knowledge, attachments,
accounts, Vault entries and history. Export schedules are suspended.

It also ends all access, including what the copy held: every session, password,
second factor, installation token (yours too), agent token and role grant.
Claims are released and running tests are interrupted. The controller stops its
managed servers, replaces the data and **exits. It stays stopped until someone
with a shell on the host resumes it.** Do not start without that shell.

The dashboard can restore a catalogued copy when `--backup-ui-actions` includes
`restore`. It lists the host commands before you confirm; copy them. The open tab
keeps them, but while the controller is stopped the page cannot be opened or
reloaded.

**Before you start.** If the installation still works, make a copy of it and
wait for `succeeded`. That copy is your way back.

1. Find the copy and check it. Preview reads every file, can take several
   minutes and changes nothing.

   ```sh
   worktree-control backup overview
   worktree-control backup preview BACKUP_ID
   ```

2. Restore it. The confirmation text is fixed.

   ```sh
   worktree-control backup restore BACKUP_ID \
     --confirm replace-entire-installation
   ```

   The command prints the idempotency key, checks the copy and answers
   `"state": "requested"` with an `operationId`. Write both down. Nothing has
   been replaced yet.

3. Wait for the controller to stop. After the answer it checks your permission
   and its security fence once more, drains, replaces the data and exits with
   code 1. Its terminal or service log says:

   `The controller stopped after the restore (security_fence_recovery_required). On this host, run auth fence inspect, then auth fence resume.`

4. On the host, stop the service. It restarts the controller, which is refused
   each time until you finish. Skip this for a controller you started in a
   terminal.

   ```sh
   worktree-control service stop
   ```

5. Resume, in this order. Add the same `--data-dir` and `--state-dir` that the
   controller uses. `--expect` takes the value that the command before it
   printed.

   ```sh
   worktree-control auth fence inspect
   worktree-control auth fence resume --expect <preflight> --mode token
   worktree-control upgrade inspect
   worktree-control upgrade apply --expect <plan hash> --backup-dir <dir>
   worktree-control auth token generate
   worktree-control service start
   ```

   Follow the `nextStep` that each command prints. `--mode` is `token`, `open`
   or `better-auth`, and you choose it now; the restore does not. A resume
   leaves the [explicit upgrade](docs/authentication.md#the-explicit-upgrade-unreleased-integration-build)
   pending, also for a copy that was up to date, so run it before you create any
   credential. The resume sets the mode, so give `upgrade inspect` no
   `convertLegacyTo` decision, also when the copy was in `legacy` mode.
   If `upgrade inspect` answers with `nextStep: "project-ids inspect"`, a
   Knowledge project ID [stops the upgrade](docs/authentication.md#knowledge-project-ids-that-stop-the-upgrade),
   and needs the
   [offline repair](docs/authentication.md#repair-the-project-ids) before the
   upgrade.
   `auth token generate` is for `token` mode. In `better-auth` mode,
   [appoint an administrator](docs/authentication.md#appoint-an-installation-administrator)
   and [restore sign-in](docs/authentication.md#enroll-or-recover-a-human-account-integration-branch)
   instead. If systemd refuses to start the service because it was started too
   often, run `systemctl --user reset-failed worktree-control.service`.

6. Give access back. Issue agent tokens and
   [grant roles](docs/authentication.md#manage-roles-integration-branch) again,
   check the restored records, and read the request:
   `worktree-control backup status <operationId>` shows `verified`. Before you
   repeat a keyed write made after the copy, check whether its effect already
   happened.

To go back, restore the copy you made before step 1 in the same way.

### If a restore does not finish as expected

| What you see | What happened | What to do |
| --- | --- | --- |
| The answer was lost, or the command or a proxy timed out | It may or may not have been accepted. A connection that closes while the copy is still checked cancels the request | Ask by key: `backup status --idempotency-key KEY --request restore`. `backup_not_found` means nothing was accepted; wait a few minutes and repeat the restore with the same key. If that answers `previous_attempt_outcome_unknown`, the controller stopped before it recorded anything: use a **new** key. `backup_busy` means a check is still running |
| The controller is gone when you look | It may have replaced the data | Read its log. An `auth fence inspect` that asks for `auth fence resume` confirms it: continue at step 5 |
| `requested` or `maintenance` | Accepted, the controller still runs or drains | Wait. It starts at the latest a minute after the request was accepted. While it drains, requests are refused as `release_not_eligible` |
| `executing`, or the host or the controller died during the replacement | The data is the old or the new installation, never a mix | Start the controller with the same options. It finishes the restore and stops at the fence. Continue at step 4 |
| `failed` | Nothing was replaced. The permission was gone, the copy was no longer usable, or the security state could not be read; or the drain failed and the controller exited | Read the log: `backup.restore_refused` with a reason, or `Restore handoff failed`. Fix the cause, then ask again with a **new** key |
| `interrupted` | The controller stopped before the replacement began. The data is unchanged | Start it and ask again with a **new** key |
| `verified` | The copy is installed | Finish the steps above |

For 24 hours a repeated key answers with the first answer, `requested`, without
asking again. That is why a `failed` or `interrupted` restore needs a new key.
Once a restore succeeded, do not send it again under a new key: that restores a
second time.

While the controller is stopped after a restore, the offline `backup` commands
answer `Start the controller to complete restore authentication recovery before
offline administration.` Step 5 clears this.

A proxy with a short idle timeout can cut a long preview or restore request.
Preview saves nothing, so run it again. For a restore, ask by key.

### Restore with the controller stopped

This needs no working database. Give the copy as a directory, absolute or
starting with `./`; a bare copy ID is read as a catalogue ID and refused.

```sh
worktree-control backup restore /private/manual-copy \
  --confirm replace-entire-installation --idempotency-key recover-1
```

Add `--data-dir` and `--state-dir` to restore into another installation. The
command checks the copy, replaces the data and answers `"state": "verified"`.
The restored installation is fenced like any other, so continue with step 5.
If the command was interrupted, run it again with the same key; offline, the
same key resumes. A running controller answers `backup_offline_required`.

### Refusals

| Reason | Meaning and what to do |
| --- | --- |
| `permission_denied` | The caller lacks `backups:manage` |
| `unknown_mode` | The stored authentication mode is not supported |
| `invalid_backup_input` | A wrong or missing argument, such as `--confirm` |
| `backup_path_not_permitted` | Only the local operator names a path |
| `backup_policy` | Start the controller with the needed `--backup-ui-actions` |
| `backup_offline_required` | Stop the controller: a restore from a directory and `remote rebind` need it stopped |
| `backup_destination_not_configured` | No `--backup-dir`, or an offline command without a directory |
| `remote_backup_not_configured` | Remote transfer is off |
| `backup_not_found` | No such copy or request. A key finds only your own request |
| `backup_busy` | Another check or restore is under way, or the controller is stopping. Try again later |
| `backup_limit`, `backup_limit_<reason>` | A limit of space, history or queue. `<reason>` is for example `queue` or `manual_history` |
| `backup_limit_restore_history` | 1,024 restore requests are recorded; they need operator review |
| `backup_invalid` | The copy does not pass its checks or is not the one recorded under its ID: choose another copy. Or a retry names the wrong generation |
| `backup_changed` | The copy changed while it was checked |
| `backup_request_conflict`, `idempotency_conflict` | The key was used for something else. Use a new one |
| `backup_failed`, `backups_unavailable` | The work could not finish, which says nothing about the copy. Check the files, the space and the log |
| `offline_lock_unavailable` | The command could not take the lock of the installation, for example because another command held it for longer than a few seconds |
| `database_unavailable` | The controller, or a command without one, cannot use its data now, for example because the disk is full. Free some space and try again |
| `request_in_progress` | The first request with this key is still being handled. Ask by key |
| `previous_attempt_outcome_unknown` | The controller stopped while it handled this key. Ask by key what was recorded; for a new attempt use a new key |
| `release_not_eligible` | The controller is draining or stopping |
| `remote_configuration_invalid`, `remote_repository_unverified` | `rebind` cannot use the new repository |
| `admin_outcome_unknown` | The request was sent and no answer came. Ask by key before you repeat it |

A copy that ended `failed` carries `backup_failed` or `backup_limit`, with the
measured `limit` when there is one.

### Retention and records

Retention runs only after a successful scheduled backup. Disabling the schedule
keeps the copies and runs no retention. Manual copies, maintenance backups,
unknown material, the latest recovery points and every copy that a restore
named are protected. Retention refuses altered candidates.

Request records are files beside the database, so a restore does not rewind
them. Copy records are capped at 1,024 manual requests per installation. Old
schedule records without a remaining copy are pruned beyond the last 50, with a
durable deadline watermark that prevents a replay. Reaching a cap refuses new
requests and needs operator review. Interrupted private staging and earlier
restore generations stay on disk for recovery and use space.

### Monitor the copies

The monitor runs once in a separate CLI process:

```bash
worktree-control backup monitor                         # disabled, no probe or alerts
worktree-control backup monitor --enabled \
  --warn-after-seconds 2700 --critical-after-seconds 3600 --timeout-ms 5000
```

It reads a small metadata reply from the running controller's private socket
without opening SQLite, scanning backups, starting the controller or sending
notifications. Configure an external scheduler and notification delivery
separately. Exit codes are `0` for healthy or disabled, `1` for warning, `2` for
critical and `3` for unknown. An enabled probe reports unknown when the
controller is absent, unreadable, incompatible or timed out, and also while a
restore drains it. A controller with both
service scheduling and remote transfer off produces no stale-backup alerts.
Local-only scheduling produces no remote alerts; enabled remote transfer is
monitored even when copies are created by hand and the schedule is off.
Thresholds belong to this CLI invocation and cannot change service policy.
Invalid options also return safe JSON with `unknown`, exit `3` and
`invalid_options`, without repeating the arguments or checking the controller.

Local and remote ages use the time the copy was requested, queue delay included.
A recent upload never refreshes the age of the remote data. Failed attempts,
unavailable local copy paths and retention errors are reported separately. The
reply holds no filesystem paths, credentials, actors or backup contents. It
checks recorded evidence and local file types; it does not hash copies again,
contact the remote repository or prove that a restore works.
`remoteReachability: not-checked` and `recovery: not-measured` say so.

### Encrypted remote transfer

Transfer is off by default and independent of the local schedule. The first
adapter uses an existing restic HTTPS REST repository. Provision the repository
and keep its password outside the source host before you turn transfer on;
Worktree Control never initializes, prunes or changes its keys. All policy comes
from operator CLI arguments. Only credentials are read from private files: a
restic repository password file and a JSON file with
`{"username":"...","password":"..."}` for the REST server. Keep both in a
private directory, owned by the controller user, mode `0600`, without symlink or
hardlink aliases. The executable must be an absolute, trusted restic path. Get
the repository's cryptographic ID with `restic cat config`.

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

Use `--backup-remote-ca-file <private-pem-file>` when you need an explicit CA;
otherwise restic verifies HTTPS with the system roots. Userinfo, query strings,
HTTP and other backends are rejected. Repository and password commands, restic
credentials of the environment and proxy settings are not inherited. TLS and
authenticated encryption come from
[restic](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html).

New successful copies in the configured catalogue are eligible while transfer
is on. Copies in a directory you named, maintenance backups and scheduled
exports are not transferred. Every upload shares the single backup and export
executor. A stable installation ID, backup ID, manifest hash and repository ID
fence retries; confirmation reads back the authenticated manifest and checks the
exact remote file inventory. An incomplete snapshot never counts as confirmed.
Nothing is pruned remotely; the owner of the repository manages that.

```sh
worktree-control backup remote status
worktree-control backup remote retry BACKUP_ID --generation <next-generation>
```

Both need the running controller. The API and MCP offer the same as
`backup.remote_status` and `backup.remote_retry`; the dashboard shows the
transfers under **Off this host**, where a failed one can be tried again. Status
separates local success from remote confirmation and always says recovery
`not-measured`. Data age uses the local admission time, not the end of the
upload. Automatic attempts are bounded per round. An explicit retry raises the
reported `retryGeneration` by one and starts a new bounded round; repeating an
accepted generation returns its state. After a crash, an unknown last attempt is
reconciled first, without a new upload. Sources that are pending or failed stay
protected from local retention, also while transfer is off. Their limit refuses
new catalogue copies before copying and never deletes pending data to make room.
Copies in a directory you name stay available for rescue. The history of
confirmed receipts is compacted only after the source and its durable service
operation are retired, and the latest confirmation stays visible.

`service install --refresh` keeps and checks the installed local and remote
settings you leave out; an explicit option replaces only that setting. Use
`--unset --backup-interval-seconds` to turn off the local schedule, or
`--backup-remote-disabled` to turn off remote transfer. That keeps the retry
material and makes no background connections or alarms.

The cryptographic repository ID fences receipts. Changing the HTTPS hostname,
port, path or trailing slash of the same repository keeps pending work. For
another repository ID, stop the controller and rebind:

```sh
worktree-control backup remote rebind --from <current-destination-id> \
  --target-config /private/backup-secrets/new-restic.json --generation <next-generation>
```

Take `--from` from `destinationId` in `backup remote status`; it is the SHA256 of
the restic repository ID, not the raw ID from `cat config`. Prepare the new
startup options and a maintenance window first. Keep a supervised service
stopped, without automatic restart, while you change the binding, and refresh
its definition before you start it. Rebind changes neither. A start with stale
repository options fails closed. A start with `--backup-remote-disabled` allows
local operation and keeps the old pins if the new policy cannot be installed
yet.

The private JSON has the restic configuration fields `executable`, `repository`,
`repositoryId`, `passwordFile`, `credentialsFile`, optionally `caFile`,
`uploadKiBPerSecond` and `policy`. The command checks the target with a
read-only repository read under the controller lock and the database lock. It
waits silently for a target that does not answer, up to `timeoutSeconds` of the
target's `policy` (300 by default), and then answers
`remote_repository_unverified`. An unfinished restore refuses the rebind. One atomic write archives all old
receipts, confirmations and pins of uncertain sources. The new target starts
with no confirmed protection. A matching retry returns the accepted generation;
a stale or conflicting one is refused. Never delete the ledger to retarget.

At most four archived bindings and a 4 MiB ledger are kept. At a limit, new
publications are refused and no evidence is dropped. `backup remote status`
shows the active destination, generation and confirmation apart from the counts
of archived receipts and pins. Old receipts keep old copies from uploading by
themselves. To send one archived source that is still in the catalogue:

```sh
worktree-control backup remote reupload BACKUP_ID
```

A controller killed during a transfer leaves a restic lock in the repository.
Transfers and retries go on, but your own `restic check` refuses until you run
`restic unlock`.

It needs the running controller and verifies the archived manifest and the
original data age. Asking twice changes nothing; a failed transfer needs an
explicit retry generation. A confirmation on the new target never releases an
uncertain pin of the old one.

Reconciliation lists at most 256 matching snapshots in 512 KiB, then validates
at most 32 new candidates per pass. Authenticated ID and tree proofs and budgets
survive a restart and a reordered inventory. Only a full successful
authenticated mismatch proves a partial copy; errors and malformed or truncated
output stay unknown and allow no further write. Read output is bounded to
256 MiB per pass and eight automatic passes (2 GiB reserved in total), within
the 8 MiB manifest and 64 MiB tree limits per command. Upload progress has a
separate 64 MiB bound. Proofs are limited to 256 per receipt and 1,024 across
all bindings. Confirmation and rebind discard the proof and inventory caches and
keep receipts, original identities, budget counters, confirmations and uncertain
pins. Continuations share the executor and the retry spacing.

A changed inventory fails closed as `remote_inventory_changed` until a
`backup remote retry BACKUP_ID --generation <next-generation>` renews the
inventory fence and budgets while keeping the source identity and proofs. The
same applies to an uncertain upload that may already have made a snapshot: the
renewal reads the current inventory before any new write. Several complete
candidates, unknown reads or exhausted capacity leave the source protected. The
application never runs `forget`, `prune` or a remote deletion. Keep local rescue
copies, and use separately held maintenance credentials to investigate a
repository. Do not remove unknown or last copies.

To recover, use a trusted restic and the separately held repository password and
backend credentials to restore the full confirmed snapshot ID into an empty
private directory (`restic restore <snapshot-id> --target <directory> --verify`).
Then [restore from that directory](#restore-with-the-controller-stopped) with
new `--data-dir` and `--state-dir`. Check restored records and attachment bytes
through authenticated clients, rotate credentials after an incident and set the
startup policy separately. Keep the source state before any rollback after new
writes. A transfer receipt is not a recovery drill or a guarantee of recovery
after a host loss: the monitor reports ledger metadata, and key custody and
recovery time on a real host need a rehearsal by the operator.

### Replace the released backup commands

Versions 0.1.x and 0.2.0 keep the commands on the left. The integration build
has no alias for them.

| 0.1.x and 0.2.0 | Integration build |
| --- | --- |
| `backup now` | `backup create` |
| `backup list` | `backup overview` |
| `backup restore ID` or `DIRECTORY` | the same with `--confirm replace-entire-installation` |
| `backup status --idempotency-key KEY` | `backup status --idempotency-key KEY --request create` |
| `backup status BACKUP_ID --idempotency-key KEY` | `backup status --idempotency-key KEY --request restore`, or `backup status OPERATION_ID` |
| `GET /api/backups` | `POST /api/operations/backup.overview` |
| `POST /api/backups` | `backup.create`, `backup.preview`, `backup.restore`, `backup.status` under `/api/operations/` |
| Socket commands `backup`, `backup-remote`, `backup-monitor` | `/api/operations/backup.*` on the socket |

Also changed: a key may have at most 128 characters (it was 256); a stopped
`backup create DIRECTORY` prints the status of the request, not the manifest;
and `backup restore` answers with a request status instead of the text
`Backup restored.`

## Roadmap

Local server switching, verification and shared knowledge are available on
`main`. Remote verification is experimental and opt-in: push a commit, ask a
customer-owned worker to check that exact SHA, and read the result in your
existing client. In the unreleased authorization integration build an
administrator registers workers, and project roles decide who may submit and
who executes. It is not ready for production use. See
[connect a worker](https://github.com/pioootrek/worktree-control/blob/main/docs/remote-verification-plan.md#connect-a-worker-integration-branch).

Optional local account login is available from `0.2.0`. Agent-fleet
coordination and maintainer-operated hosting are planned. There is no hosted
signup or pricing offer today. Self-hosting is
intended to remain complete and independent. Read Knowledge memory `570757852db162a0d3c6d2c252b26e7e` and its `implementation-plan.md` attachment through the [knowledge workflow](https://github.com/pioootrek/worktree-control/blob/main/docs/knowledge/AGENTS.md).

## Documentation

| Guide | What it covers |
| --- | --- |
| [Authentication](docs/authentication.md) | Tokens, open mode, agent credentials, optional accounts, security fence and recovery |
| [Authorization upgrade](docs/authorization-upgrade.md) | Plan review, interruption and return for the unreleased authorization integration build |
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
