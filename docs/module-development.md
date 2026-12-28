---
audience: "contributors developing and testing application modules"
last_reviewed: "2026-12-24"
source_of_truth: "implemented module entry points and focused verification workflow"
status: "active"
---

# Developing a module

The controller still has one process and one database owner. `ControlService`
is the compatibility facade for runtime operations. Bootstrap in
`src/cli/index.ts` constructs the authentication service, the facade and the
operation runner. For every operation the runner alone decides who the caller is
and what the caller may do. Runtime modules still share the facade's lifecycle dependencies.

## Where to change a workflow

| Change | Application code | Browser code | Focused verification |
| --- | --- | --- | --- |
| Project creation, status changes and registration ownership | `src/server/modules/operations/project-mutations.ts`, `src/server/bootstrap/project-mutations.ts`, lifecycle and SQLite writers | `src/features/projects/project-management-*` | `pnpm test:project-mutations` for preparation, admission, SQLite and replay, `pnpm test:project-reads` for the catalogue |
| Server environment profiles and restart policy | `src/server/modules/environments/` | `src/features/environments/` and `src/features/configuration/` | `pnpm test src/server/modules/environments` |
| Test environment filtering and preset assignment | `src/server/modules/environments/` and `verification/` | `src/features/configuration/` | `pnpm test src/server/modules/environments src/server/test-job-manager.test.ts` |
| Runtime start/stop/switch or TLS | `src/server/modules/runtime/` and shared `lifecycle/` | `src/features/projects/` for start, stop and switch, `src/features/configuration/tls-section.tsx` for TLS | `pnpm test src/server/control-service-capacity.test.ts src/server/control-service-agent.test.ts src/server/modules/lifecycle` |
| Test-run SQL or storage history | `src/server/infrastructure/sqlite/test-run-queries.ts` or `storage-queries.ts` | Owning feature, if payload presentation changes | `pnpm test src/server/infrastructure/sqlite` |
| Per-run temporary directory (TMPDIR) and its startup sweep | `src/server/modules/verification/run-directory.ts` (contract), `src/server/infrastructure/run-directories/` (filesystem adapter), wired in `src/cli/index.ts`, created and bound to each run's process group in `src/server/test-job-manager.ts` | None | `pnpm test:run-directory`; opt-in removal scale measurement on the OS temporary directory and a disk-backed directory, `pnpm test:run-directory-scale` |
| Remote verification: submissions, worker registration and protocol, exact-commit workspaces | `src/server/modules/remote-verification/`, `src/server/modules/operations/remote-verification.ts`, `src/server/bootstrap/remote-verification.ts`, `src/server/infrastructure/sqlite/remote-verification-queries.ts` and `src/server/infrastructure/git/remote-verification-workspace.ts` | `src/cli/remote-operation-commands.ts` and `src/server/transports/remote-worker-http.ts` | `pnpm test src/server/modules/remote-verification src/server/infrastructure/sqlite src/server/infrastructure/git` |
| Installation authentication and live administration | `src/server/modules/authentication/`, `src/server/admin-socket.ts`, `src/cli/auth-management.ts` | `src/features/dashboard/access-token-form.tsx` and `use-installation-session.ts` | `pnpm test src/server/modules/authentication src/server/installation-token-transports.test.ts src/cli/auth-management.test.ts` |
| Knowledge identity, content and recovery | `src/server/modules/identity/`, `src/server/modules/knowledge/`, Knowledge definitions in `src/server/modules/operations/`, SQLite helpers and transports | `src/features/knowledge/` | `pnpm test:knowledge-content` for the shared operations and SQLite, `pnpm test:project-transfer` for exporting and importing a project, `pnpm test:knowledge` for storage and existing clients, built integration and Knowledge UI suites |
| MCP listener, session budget, initialize rate and claim renewal | `src/server/mcp-http-server.ts`, `src/server/bootstrap/coordination-budget.ts`, `src/server/modules/mcp-sessions/` (rate limiter) and `src/server/transports/mcp-claim-renewals.ts` | `src/features/mcp/` shows the connections in the System view | `pnpm test:mcp-diagnostics` |
| Schema upgrade | `src/server/infrastructure/sqlite/migrations.ts` | None | `pnpm test src/server/infrastructure/sqlite` |
| Test analysis dashboard (history, metrics, comparison) | `src/server/modules/verification/history-service.ts` (read-only contract) | `src/features/telemetry/` | `pnpm test src/features/telemetry`; `pnpm build` followed by `pnpm test:ui tests/ui/telemetry.spec.ts` |
| DEV Vault encryption, entries, key change and access | `src/server/modules/dev-vault/`, `src/server/modules/operations/vault.ts`, `src/server/bootstrap/vault.ts`; the dotenv parser in `src/shared/contracts/vault-dotenv.ts` | `src/features/dev-vault/` | `pnpm test:dev-vault`; `pnpm build` followed by `pnpm test:ui:dev-vault` |
| Session and refresh of the dashboard | None | `src/features/dashboard/`: `use-dashboard.ts` (`useWorkspace`), `refresh-plan.ts` and `session-access.ts`. A session comes from `use-installation-session.ts` or `src/features/account/account-workspace.tsx` | `pnpm test src/features/dashboard`; `pnpm build` followed by `pnpm test:ui` |
| Views, sidebar, addresses and project choice | None | `src/features/shell/`, with the list of views in `views.ts` | `pnpm test src/features/shell`; `pnpm build` followed by `pnpm test:ui tests/ui/shell.spec.ts tests/ui/account-access.spec.ts` |
| Command palette and shortcuts | None | `src/features/commands/`; the shell's commands are in `src/features/shell/shell-commands.tsx` | `pnpm test src/features/commands`; `pnpm build` followed by `pnpm test:ui tests/ui/commands.spec.ts` |
| Event stream: publishing, access per frame and its HTTP response | `src/server/bootstrap/event-hub.ts`, `src/server/modules/operations/events.ts`, `src/server/transports/operations-events-http.ts` | `src/features/events/` | `pnpm test src/server/bootstrap/event-hub.test.ts src/server/transports/events-subscribe-route.test.ts src/server/transports/operations-events-http.test.ts src/server/modules/operations/runner.stream-release.test.ts` |
| Git discovery | `src/server/modules/operations/adapters/worktree-discovery.ts` and `src/server/git-worktrees.ts` | `src/features/dashboard/refresh-plan.ts` decides when to scan | `pnpm test src/server/git-worktrees.test.ts src/server/modules/operations/project-reads-transports.test.ts` |

These are entry points, not claims that a change can ignore its callers.
Cross-workflow behavior still needs the relevant integration tests.
No token savings have been measured.

## Application seams

Each server module exposes an `index.ts`; cross-module imports use that API.
Modules accept narrow structural dependencies, including `Pick<StateStore, ...>`
and execution ports, so a test can provide only the methods the workflow needs.
The modules do not instantiate a database, process manager, queue, or lock map.
`ProjectLifecycle` owns the sole project lock map and pending-start capacity set.

Runtime operations and environment changes share this lifecycle instance with
verification admission and the facade's project/reservation operations.
A profile restart calls `operateLocked` while already holding the project lock.
It does not reacquire that lock. Capacity remains held across the stop and start.

The server keeps no dashboard projection: the browser composes the shared reads.
`CoalescingWorktreeDiscovery` runs the Git reads of `project.worktrees`, shares
the ones in flight and caches nothing. Its result never reaches runtime, claim,
verification, storage or cache maintenance operations; those
validate against fresh Git discovery. `SystemGitWorktreeReader` shares one bounded, priority-aware subprocess admission
boundary across both display reads and operational validation. Each priority has
its own queue budget so display saturation cannot reject fresh validation.

`SqliteStateStore` opens one connection, runs the unchanged schema initialization
and migrations, and lends the connection to query helpers. Helpers do not close
it. Reservation and profile transactions stay with the owner; storage retention
keeps its existing transaction. `src/server/sqlite-store.ts` remains a compatible
public entry point. SQL mapping types are internal persistence records.

The snapshot verifier child imports the narrow public entry
`src/server/infrastructure/sqlite/backup-verification/index.ts`. Keep that entry
limited to snapshot validation. The main SQLite barrel also loads controller
store, Knowledge and restore dependencies on every child launch. Those repeated
loads dominated the remote-backup continuation test
(task `878b9330-cbfb-47fc-9e12-80f075916b94`). Verification still runs in a fresh
child against a disposable clone, with the same schema, checksum, integrity and
foreign-key checks.

`RemoteVerificationService` is the broker. The operations registry authorizes
each call; the service keeps requests, worker registrations and assignments,
and `RemoteVerificationAttemptService` applies the rules of a report.
`RemoteVerificationQueries` uses the controller's existing SQLite connection.
`RemoteVerificationWorker` is the outbound loop of a worker installation. It
runs assignments through the existing finite queue. See the
[contract](authorization-contract.md#remote-verification-and-the-worker-protocol-d3-12).

`SystemRemoteVerificationWorkspacePreparer` fetches only a registered Git
remote and accepts a commit only when a fetched remote-tracking ref contains
it. It creates a detached, clean clone below the controller-owned run root
without registering another project worktree or moving the development
checkout. Cleanup reconstructs the owned path from the request ID and leaves
sibling workspaces alone. The adapter receives the controller's shared
`GitCommandAdmission`; remote fetches use at most one shared slot and cannot occupy
the whole pool.

## Verification commands

Use managed verification presets when available, as required by the root guide.
The supported finite commands are:

- `pnpm test:modules`: extracted application/persistence tests and import-boundary checks.
- `pnpm test <path>`: one module or an existing integration test.
- `pnpm check`: lint, TypeScript, and all Vitest tests, including architecture checks.
- `pnpm build`: the static dashboard export and controller bundle.
- `pnpm test:ui`: Chromium checks against the already built `out/` directory.

Install the browser once with `pnpm exec playwright install chromium` if it is
not available. Rebuild after UI changes before running `test:ui`; the command
uses the existing export and does not rebuild it. Browser verification uses one
worker and no automatic retries. Failures retain traces and screenshots in the
ignored `test-results/` directory.

The UI suite intercepts requests to a fixture origin and serves the exported
files directly inside Chromium. It opens no HTTP listener, takes no server
claim, and uses no real project, session token, or controller database. It
checks rendered components, translated labels, mutation payloads, draft settings,
dialog focus restoration, test output, and one active event subscription.
It does not verify a live SSE transport, real Git discovery, process lifecycle,
or a live dashboard/controller integration. Current UI suites include mobile
layout checks, but these are fixture evidence. Separate `test:integration`,
`test:https` and `test:e2e` suites exercise built controllers and owned fixture
processes. A test against a managed development server needs a separate claim.

`src/architecture.test.ts` resolves both relative and `@/` imports. It rejects
server/CLI/Node/SQLite dependencies in browser code and shared contracts,
feature imports in reusable UI, cross-module access to server internals, and
cycles in local imports, including type-only imports.

## Deliberately remaining work

The facade still owns project registration/removal, reservation and claim
operations, cache maintenance, and controller shutdown. Most runtime HTTP/MCP
routing and bootstrap retain their existing locations; knowledge handlers
already live under `src/server/transports/`.
Extract these when their next workflow needs it, using the same lifecycle.

Cache deletion already shares lifecycle serialization with runtime, reservations,
project removal and test admission. That race was fixed in
[DONE-20260908-cache-lifecycle-serialization](knowledge/AGENTS.md) (Knowledge task `0b0a441e853543691b7148f730062518`).
Preserve the shared authority during further extraction.
The browser's subscription lives in `src/features/events/`. A tab has one event
stream and one timer for metrics and MCP diagnostics, both owned by `useWorkspace`.
