---
audience: "people previewing Godot Web exports through Worktree Control and contributors changing that runtime"
last_reviewed: "2026-11-06"
source_of_truth: "godot-web launch preset, export configuration, publication and live reload"
status: "active"
---

# Godot Web preview

The `godot-web` launch preset serves a Godot project's Web export on the
project's stable port, rebuilds it while you edit, and reloads the page after
each complete export. It is an explicit opt-in. Automatic detection still
registers a root `project.godot` as the verification-only `none` preset, and
existing projects are never migrated.

Live reload restarts the game. It is not hot module replacement: scene state,
game progress and the WebAssembly heap are lost on every reload. Editor
scene and script synchronization belongs to the Godot editor's debugging
tools and is unrelated to Web export.

## How it works

1. Starting the project runs a small static server bundled with Worktree
   Control as the managed runtime. It is an owned process group on the
   project's port, subject to the usual claim, capacity and stop rules. The game
   repository needs no `package.json`.
2. While that runtime is running, the controller watches the configured source
   paths in the selected worktree and queues an export after a quiet period.
3. Every export is a finite job in the shared test queue (preset ID
   `godot:web-export`). It respects the global parallel limit, per-worktree
   exclusion, cancellation, the preset timeout and the assigned test environment
   profile. At most one export per preview is queued or running, and changes
   that arrive meanwhile collapse into a single follow-up.
4. After the exporter exits successfully, the controller copies the output into
   a new immutable generation and switches the served pointer atomically. A
   failed, cancelled or timed-out export leaves the previous generation in place.
5. The browser receives a server-sent event and reloads the whole page. The
   overlay can disable automatic reload for a gameplay session; a **Reload**
   button then appears when a newer build is ready.

Stopping or switching the runtime ends the watcher and event stream, cancels
that preview's export through the queue, and suppresses publication of any
export that completes afterwards. The next export session waits for confirmed
cleanup of the previous one before reusing export storage; a cleanup timeout
fails initialization instead of allowing overlapping exporters. A generation is bound to the worktree that
produced it: after a switch, the previous worktree's build is not served.

A page that is already open when the runtime switches leaves the previous
worktree's build as soon as its event stream reconnects to the new runtime,
even with auto-reload off and whether or not the new worktree has published
anything yet. It then shows the new worktree's build, or the placeholder
until that worktree's first export succeeds. A restart of the same worktree
does not reload the page. If the page's build has since been pruned, the
overlay says it is no longer served and offers **Reload**.

## Configure an exporter

Choose one exporter. Both run without a shell, from the worktree root.

### Standard Godot export preset

```json
{
  "exporter": { "kind": "preset", "preset": "Web", "godotExecutable": "godot" }
}
```

The controller runs `godot --headless --path <worktree> --export-release
"Web" <staging>/index.html`, writing into a controller-owned staging directory
rather than the worktree. Create the Web preset in the Godot editor first
(`export_presets.cfg`). `godotExecutable` is a program on `PATH` or an absolute
path on this installation. Install export templates that match the engine
version. Worktree Control never installs or upgrades Godot or its templates;
missing prerequisites fail the export with Godot's own message in the run log.

### Project-owned export command

Use this when the project prepares its export itself, for example when it stages
a subset of assets, runs import steps, checks the pack, or wraps a host-specific
resource guard:

```json
{
  "exporter": {
    "kind": "command",
    "command": ["bash", "scripts/project.sh", "export-web"],
    "outputDirectory": "exports/web"
  },
  "watch": { "paths": ["game", "scenes", "assets", "project.godot"], "ignore": [] }
}
```

The first argument is a program on `PATH` or a worktree-relative executable
script; the remaining arguments are passed unchanged. The command must leave
a complete flat Web export with `index.html` at the root of `outputDirectory`,
inside the worktree. A wrapper may delegate to a heavy-task runner or other
resource guard that the host requires; the queue still owns the outer process
group and timeout.

### Common options

| Field | Default | Meaning |
| --- | --- | --- |
| `watch.paths` | `["."]` | Directories (recursive) or files to watch, relative to the worktree |
| `watch.ignore` | `[]` | Extra ignored prefixes |
| `watch.debounceMs` | `750` | Quiet period before an export is queued |
| `liveReload` | `true` | Inject the reload overlay and event stream |
| `crossOriginIsolation` | `true` | Send COOP/COEP headers |

`.git`, `.godot`, `.import`, editor directories, `node_modules`, the output
directory and paths that Git ignores in the worktree are never watched.
Use a `.gitignore` entry or `watch.ignore` for any other directory an exporter
writes into. Git rules are checked for incoming paths, including files and
directories first created by an export. Checks are coalesced in bounded batches;
publication waits for pending checks. Editing or atomically replacing a
`.gitignore` in a watched directory reconciles subscriptions, including
directories that become unignored. Changes to Git global excludes or
`.git/info/exclude` require restarting the preview to reconcile subscriptions.
If Git cannot classify events or the
event backlog exceeds its bounds, watching becomes unavailable until restart;
manual export remains available. When sources change during three exports in a row, automatic
rebuilds pause, because that usually means the exporter writes into a
watched path. **Export again** resumes them.

## Set it up

Dashboard: stop the server, open **Configuration → Godot Web**, choose the
exporter and select **Save and enable Godot Web**. In released versions, open
the project's **Godot Web settings** instead. **Disable Godot Web** returns the project to
verification-only. Registration also offers the **Godot Web** preset; it starts
with the standard `Web` preset configuration.

On the integration branch, register the repository with
`worktree-control projects create --name Game --repository /path/to/game --preset godot-web --godot-web-config godot-web.json`.
The CLI accepts a configuration file of up to 64 KiB. Use the
returned registration ID with the
[`godot_web.*` operations](authentication.md#storage-capacity-logs-and-godot-web-integration-branch).
A configuration of `null` returns the registration to verification-only.

```bash
printf '%s' '{"registrationId":"my-game","config":null}' |
  worktree-control system godot_web.configure --input-stdin
printf '%s' '{"registrationId":"my-game"}' |
  worktree-control system godot_web.rebuild --input-stdin
```

The release candidate uses these commands with the JSON shown above.

```bash
worktree-control project add /path/to/game --preset godot-web --godot-web-config godot-web.json
worktree-control project godot-web <project-id> --config godot-web.json
worktree-control project godot-web <project-id> --disable
worktree-control project rebuild-web <project-id>
```

In the release candidate, HTTP uses `POST /api/projects/<id>/godot-web` with `{"config": {...}}` or
`{"config": null}`, `POST /api/projects/<id>/godot-web/rebuild`, and
`GET /api/projects/<id>/godot-web`. MCP: `configure_godot_web`,
`rebuild_web_export` and `get_web_export_status`. The 0.2.0 release candidate
also includes `webExport` in `get_project_status`. Configuration changes require a stopped server,
respect existing reservations and increment the project's configuration
revision, like other launch settings.

The HTTP routes and MCP tools of the release candidate require the installation authority (the
installation token or the legacy controller token). Scoped agent credentials
do not receive them and cannot read export status, which contains worktree
paths. A scoped agent with runtime delegation can still claim and start a
`godot-web` project; the static server is then bound to the claimed worktree.

## Serving and security

- The static server answers `GET` and `HEAD` only. It serves files from
  published generations, never the worktree, and only regular files with
  allowlisted Web extensions (`.html`, `.js`, `.wasm`, `.pck`, images, audio,
  fonts, `.json`, `.css`, `.txt`, `.webmanifest`). Dotfiles, symlinks, encoded
  traversal and malformed URLs are refused. Publication copies files with
  `O_NOFOLLOW` and skips everything else.
- `/` redirects to `/g/<generation>/`. All relative resources of one page load
  come from that immutable generation, so a reload during publication cannot
  mix two builds. Each generation also carries a private worktree key; direct
  generation URLs from a different worktree return 410 after a switch. Generation assets are cached as immutable; HTML and state
  are `no-cache`/`no-store`.
- The current generation and its most recent predecessor are retained. A generation is
  limited to 4,096 files, 1 GiB and nesting depth 8.
- Served pages receive only an opaque generation ID and coarse build state.
  A page names its own generation when it opens the event stream and learns
  only whether this runtime still serves it; the worktree key stays private.
  No controller token, path, log line or control endpoint is exposed on the
  game's port. Build logs remain in the dashboard's test run view.
- The root `build.json` is treated as private export provenance and is never
  published (for example, a project wrapper may put local report paths there).
  Other allowlisted export files are served verbatim; exporters must keep secrets
  and machine-local reports outside their public output. Export commands are
  trusted local code, not a sandbox against other processes of the same OS user.
- The preview binds `0.0.0.0` unless `HOST` is set in the project environment.

## Threads and secure contexts

With `crossOriginIsolation` on, pages are sent with
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`, which thread-enabled exports
need for `SharedArrayBuffer`.

The Godot 4.7 Web shell refuses to start outside a secure context, even for a
single-threaded export: it shows "Secure Context - Check web server
configuration (use HTTPS)". `http://localhost` and `http://127.0.0.1` qualify.
Plain HTTP from a LAN address or a local hostname does not, and managed HTTPS
is not available for this preset. The static server and live-reload stream
still answer on such an origin, but the engine does not boot. To test from
another device, forward the port so that the device opens a loopback address
(for example `ssh -L 8080:127.0.0.1:<port> <host>`, then
`http://localhost:8080`), or put your own HTTPS reverse proxy in front of the
port. Single-threaded exports (the Godot 4.3+ default) avoid the extra
isolation requirement. Disable progressive web app options in the Web preset;
a service worker can serve stale builds.

## Source evidence

A preview may intentionally serve a dirty development worktree. Process success
is not clean-source verification: exports of uncommitted changes are recorded
as test runs whose process passed but whose source attribution is `uncertain`,
and the dashboard labels such a build. Source edits detected after an export starts
supersede its output. Watch events invalidate immediately, before the debounced
rebuild request; Git changes observed between process start and finish also
suppress publication. The copy checks freshness before publishing and reruns
when invalidated. This is bounded observation, not an atomic snapshot of sources;
ignored inputs and edits restored between observations are outside that guarantee.

## Limits and acceptance status

- The source watcher is an explicit exception to the controller's
  no-recursive-watcher policy. It exists only while a `godot-web` runtime is
  running, uses one non-recursive watcher per directory, skips symlinks and
  ignored paths, and falls back to manual export above 4,096 directories.
- Exports run the full Godot export each time; there is no incremental pack.
- Unit and integration tests cover configuration, migration, queue hooks, the
  watcher, publication, the static server and the controller workflow with a
  fake exporter.
- `pnpm test:e2e:godot-web` (after `pnpm build`) runs a built controller in a
  temporary directory, registers a `godot-web` project whose command exporter
  runs through the test queue, and drives Chromium against the bundled static
  server. It checks a whole-page reload after a source edit, that disabling
  auto-reload survives a reload and leaves a **Reload** button, that a failed
  export keeps the previous generation, the isolation headers on `localhost`,
  and that a non-loopback plain-HTTP origin is not isolated. It publishes a
  synthetic export by default. To start a real engine, place a flat Godot Web
  export in `.godot-web-acceptance/export/` (Git-ignored) or set
  `WTC_GODOT_WEB_EXPORT` to its directory; the test then also expects engine
  startup on `localhost`, a restart after each reload and the secure-context
  refusal on the non-loopback origin.
- A switch test, always with the synthetic export, keeps an open tab with
  auto-reload off through a same-worktree restart, then switches to a second
  worktree whose first export is held and then fails, and back while the tab's
  event stream is blocked until the first worktree has published again. The
  tab must leave the other worktree's build each time without reload loops.
- Another browser test runs the standard `preset` exporter through the queue
  against a tiny Godot project, then edits its script and checks that the
  reloaded engine runs the new version. Link a Godot executable at
  `.godot-web-acceptance/godot` or set `WTC_GODOT_EXECUTABLE`, with matching Web
  export templates installed. Without that executable the test is skipped.
  It uses the current user's Godot configuration and template directories.

See the [Godot 4.7 Web export guide](https://docs.godotengine.org/en/4.7/tutorials/export/exporting_for_web.html)
for preset options and browser requirements.
