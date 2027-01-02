---
audience: "maintainers building, verifying and handing over Worktree Control release artifacts, and operators installing the optional account provider"
last_reviewed: "2027-01-02"
source_of_truth: "release artifact contract for the Community package and the optional account provider"
status: "active"
---

# Release packaging

This guide describes `0.2.0`, dated 2026-11-09. Confirm Community package
availability in the [npm version listing](https://www.npmjs.com/package/worktree-control?activeTab=versions)
or with `npm view worktree-control@0.2.0 version`. The optional provider is
delivered separately as described below.

This page is also shipped as `worktree-control-provider-INSTALL.md` inside the optional provider
download, so its links point to the versioned documentation. Replace `v0.2.0`
in a link with your release tag when you read it for another version.

A release has two independent artifacts built from the same clean commit:

| Artifact | CI artifact name | Distribution | License |
| --- | --- | --- | --- |
| Community package `worktree-control-<version>.tgz` | `portable-package` | npm registry, published from the CI tarball | MIT |
| Optional Better Auth provider `worktree-control-auth-provider-better-auth-proof-0.0.0.tgz` | `optional-auth-provider` | Attached to the GitHub Release of the same version; never on npm and never an npm dependency | MIT, with bundled third-party notices |

The Community package works on its own in `open` and `token` modes. Account mode
(`better-auth`) additionally needs the provider installed into its own
directory. The Community dependency graph, `dist/cli` and `out` contain no
provider engine. No commercial license, entitlement or hosted signup is part of
either artifact.

## Community package

`scripts/package-trial.mjs` packs the Community tarball and writes
`SHA256SUMS`, `provenance.json` and the installer companions. Publication
follows
[Publish a release](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/package-trial.md#publish-a-release).

## Optional provider artifact

### What it is

The provider package keeps its historical name
`@worktree-control/auth-provider-better-auth-proof` and package version `0.0.0`.
It began as the account-mode proof, and the controller checks the loaded
module's capabilities, not its name: provider contract `5`, storage revision
`3`, implementation `0.0.0-proof.5` and Better Auth `1.7.14`. The historical identity is retained for continuity. With the extracted-package
installation below, the module path is the operator-chosen `DIR/dist/index.js`;
renaming the npm package alone does not change that path. Because the package version never changes,
identify a release's provider by its `worktree-control-provider-provenance.json`, not by its file name.

The download contains:

```text
worktree-control-auth-provider-better-auth-proof-0.0.0.tgz
worktree-control-provider-npm-shrinkwrap.json
worktree-control-provider-THIRD_PARTY_NOTICES.md
worktree-control-provider-LICENSE
worktree-control-provider-INSTALL.md
worktree-control-provider-SHA256SUMS
worktree-control-provider-provenance.json
```

`worktree-control-provider-provenance.json` records:

- `compatibleCore.version`: the Community version this provider is for, `0.2.0`
  for this release;
- `source.commit` and `source.dirty`: the full release commit, which must be
  `false` for dirty;
- `artifact.sha256` and `dependencyLock.sha256`: the tarball and lock digests;
- `provider.contract` (`5`) and `provider.implementationVersion`
  (`0.0.0-proof.5`);
- `reproducibility`: two builds, identical;
- `ci.runUrl`: the CI run that built it.

### Install

Install without a source checkout, on the same machine and OS user as the
controller. Download all seven provider assets listed above into one directory
so the checksum command can verify every listed companion. You need Node.js 22 or newer, npm, `tar` and registry access for
`npm ci`.

```bash
sha256sum --check worktree-control-provider-SHA256SUMS
umask 077
PROVIDER_DIR="$HOME/.local/lib/worktree-control-provider-0.2.0"
mkdir -p "$(dirname "$PROVIDER_DIR")"
mkdir "$PROVIDER_DIR"
tar -xzf worktree-control-auth-provider-better-auth-proof-0.0.0.tgz \
  -C "$PROVIDER_DIR" --strip-components=1 --no-same-owner
npm ci --prefix "$PROVIDER_DIR" --omit=dev --ignore-scripts
ls "$PROVIDER_DIR/dist/index.js"
```

Before installing, confirm that `worktree-control-provider-provenance.json` names the expected
`compatibleCore.version`, commit and `"dirty": false`, and that
`artifact.sha256` equals the tarball line in `worktree-control-provider-SHA256SUMS`.

Do not use `npm install <tarball>`: npm ignores a dependency's
`npm-shrinkwrap.json` there and resolves newer transitive versions than the
tested lock. `npm ci` in the extracted directory installs exactly the shipped
lock. Keep the directory private: the controller refuses a module that other
users can modify, and the private `umask` above prevents group-writable files.
The directory name is an example; any private path outside Git working trees
works.

The module path for `auth provider configure` is `$PROVIDER_DIR/dist/index.js`.
Continue with
[Turn on account mode](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication.md#turn-on-account-mode).
The same guide is in the installed Community package at
`docs/authentication.md`. To find it:

```bash
package_dir="$(dirname "$(dirname "$(dirname "$(readlink -f "$(command -v worktree-control)")")")")"
less "$package_dir/docs/authentication.md"
```

Keep the verified download and the installed directory for recovery. A later
`0.2.x` controller may need a different provider; check its release notes.

### Build

`pnpm test:package:provider` (or `node scripts/package-provider.mjs --output
<empty-directory>`) builds the provider twice, refuses a release if the two
tarballs differ and writes the files above, by default to
`dist/provider-release/`. The provider `package.json` is `private: true`, so
`npm publish` refuses it.

Dependencies are locked by the committed
`packages/auth-provider-better-auth-proof/release/npm-shrinkwrap.json`. The
build copies it into the tarball and never resolves versions from the registry.
`node scripts/provider-lock.mjs --check` (also run by the unit suite) requires
every shipped package version to be the one tested through `pnpm-lock.yaml`,
and requires `THIRD_PARTY_NOTICES.md` to list exactly the shipped closure. After
changing provider dependencies, run `pnpm install`, then
`node scripts/provider-lock.mjs --write`, and update the notices.

Reproducibility is checked between the two local builds of one run. Whether a
CI build is byte-identical to a local build depends on the toolchain and has not
been established; release bytes always come from CI.

## Installed acceptance

`scripts/package-rbac.mjs` installs the Community tarball and the provider into
separate temporary prefixes and drives only installed executables:

| Baseline | Command | What it proves |
| --- | --- | --- |
| `public-0.1.1` (default) | `pnpm test:rbac-artifact` | The pinned registry package (schema 28) seeds an owner, an agent, a grant, tokens and Knowledge history. Establishment and upgrade each take a backup. Schema 57 converts the sole active owner to a human admin. Old sessions, agent credentials and grants lose authority. The installation token, mode, principal IDs and history survive. The enrolled former owner manages accounts but cannot disable the last admin. |
| `fresh` | `pnpm test:rbac-artifact:fresh` | A new schema 64 database starts with a current fence, a complete upgrade marker and no admin. The local operator selects account mode with zero accounts and creates a human and an agent. The human can enroll and sign in. Account management stays unavailable to that person until the operator explicitly grants the first admin role. |
| historical installed | `node scripts/package-rbac.mjs <input.json>` | An explicitly fingerprinted installed old package, such as the earlier schema-43 trial |

Both package scripts test the exact `dist/provider-release/` directory. Pass
`--community <tgz> --community-sha256 <hex> --provider-dir <directory>` to test
exact CI artifacts instead of packing the checkout; the CI job
`package-rbac-acceptance` does this once for each baseline. Each run writes
`dist/rbac-artifacts/acceptance-<baseline>.json` unless `--report` is given. A
schema-43 result does not prove an upgrade from the public `0.1.1` release.

On the integration branch, `evidence.accounts` records the owner conversion,
account operations and refusals. Check both the private socket and offline
CLI. A connected keyed request can replay. Offline use of a key must fail
before a write. In token and open modes the installation sees 122 tools on
`/mcp/operations`. The eight account and five role tools return
`accounts_not_enabled`. In account mode the agent sees 107 tools. Calling a
hidden account or role tool or `knowledge_approve_memory` must give the same
answer as calling an unknown one.

Both catalogues include [`project_wait`](authentication.md#wait-for-a-project-change-integration-branch).
Check `evidence.projectWaits` on both baselines. Test runs use
[`test_run_wait`](authentication.md#run-tests-integration-branch).

- In `probes`, check all nine successful observations. Each returns the
  first compact status page. A second wait on the same binding times
  out with the same cursor and no status page. Unbound API and CLI
  calls can share a cursor in open and token modes. The MCP client has
  its own session. The report omits the issued cursors.
- In `recheck`, the agent whose reader role was revoked receives
  `resource_not_found` over both HTTP and MCP even with its earlier cursor.
- In `offline`, check that `projects wait` reports `controller_unavailable`
  in all three modes and leaves no lock behind.

If a controller exits with a code before readiness, check `startExits`
in the failure report. Each entry gives the exit code and either
`address_in_use` when the controller reported `EADDRINUSE` or `other`
when the cause is unknown. The report omits controller output.

Check `evidence.knowledge` for both baselines. The `catalogue` counts
include thread creation, 26 other content tools for full authority
(25 for agents) and five attachment tools for both groups.
The `legacy` probes must reject all 37 retired operations on both
`/api/knowledge` and `/mcp`, including the former project archive,
restore and runtime link operations.

- `network`, `socket` and `offline` cover all three modes. A keyed task
  created by the installation over HTTP must replay over MCP with one
  history entry. Verify the local operator's author and method for CLI
  writes both with and without a running controller.
- `attachments` covers the five file operations on each of those three
  surfaces in every mode. Check the downloaded bytes, replay of a keyed
  upload and accounting for a committed retry in a batch. Offline, the
  CLI must refuse both a keyed upload and a batch that names a retry key.
  The report and retained metadata must omit the file contents.
- `agent` records the role changes in
  `knowledge-agent-human-and-operator-authority`. An agent with
  the project operator role can write a memory. Approval requires a fresh
  human session or full authority. After revocation, the agent must lose
  both read and replay access while the retained result stays unchanged.
- In `agent.attachments`, check that the operator can upload, a reader
  can download but cannot upload or check a batch, and revocation also
  blocks replay of the operator's earlier upload.
- For `public-0.1.1`, check both entries of `restored`. The installation
  must read the restored task and attachment policy over HTTP and MCP.
  A renewed agent without a project role must get `resource_not_found`.

Check `evidence.provider` against the [enrollment and recovery contract](authorization-contract.md#human-enrollment-and-recovery-d3-1d)
in both baselines.

- `operatorFirst` and `lastAdmin` cover the operator enrolling the first
  person in `better-auth` and recovering the last administrator's account.
- `admin` and `selfRecovery` check that recovery ends the target's sessions.
  An administrator who recovers their own account gets HTTP 401 with
  effect `committed`. After signing in again, a keyed replay must return
  the original account ID and revision without another password change.
- `factors` checks that preserving TOTP keeps the challenge and explicitly
  resetting it allows sign-in with the new password alone.
- `quarantine` checks refusal before protected resume and upgrade, followed
  by operator recovery and successful sign-in with the new password.
- `leaks` must report zero matches. The harness also checks the report
  itself for fixture passwords, enrollment names and email addresses.

Check `evidence.roles` for the first admin grant, protection of the last
admin and two concurrent grants at the same revision. Exactly one grant
must succeed. The other must return `role_revision_conflict`.

The harness creates an agent and issues its credential in account mode.
Check `evidence.tokens` against the [agent token contract](authorization-contract.md#agent-tokens-d3-1c)
in both installed baselines.

- `seeding` identifies the issuer. The fresh installation uses the local
  operator in account mode. Only the historical package uses the former
  identity commands to prepare upgrade data.
- `modeBoundary` checks the same active account token across restarts.
  In token mode the dashboard, Knowledge, both MCP endpoints and the
  operations API must refuse it without recording credential use. The
  installation token must still work. In `better-auth`, the operations
  API must identify the agent and Knowledge must deny the ungranted read.
- `lifecycle` covers an administrator issuing a token, a discarded answer,
  recovery by the local operator and a final revocation. An authorized
  replay of either issue must return its original receipt without a token.
  Check existing MCP clients as well as new requests. The replaced and
  revoked credentials must stay invalid even after a project role returns.
- `leaks` records scans of the database, WAL, database copy, retained
  results, audit events and controller output. No delivered token or secret
  part may appear there or in the report.
- For `public-0.1.1`, check both entries in `restored`. After restoring
  into an existing installation and into an empty one, the operator issues
  a new agent token in account mode. The agent must authenticate. Without
  a project role, `knowledge.task` must give the same `not_found` answer
  for the restored task as for a missing one.
  After a restart in token mode the same credential must fail authentication.
  Revocation in account mode must leave the agent with no active token.

A signed-in administrator grants `operator` on one project. The same agent
token must authorize `knowledge.create_thread` and its replay. After the
local operator revokes the role, both a new write and the replay must
fail. Verify that only one thread exists and that the replay record is
unchanged. A direct grant-table insert would bypass the operation and
cannot establish this result.

The harness also exercises runtime diagnostics as the installation in token
mode. It checks that the retired runtime credential commands are unavailable
and disables a disposable agent while its MCP client is connected.

On the integration branch, `evidence.operatorProvenance` records the
reserved author checks, upgrade decisions to create or retain the row,
preservation of earlier history and the results for each access path.
In open, token and account mode, the private socket and connected CLI
record `operator` with `local_socket`. The offline CLI records `local_lock`
and refuses a keyed write before any effect. Each successful write must
match the returned author, the stored thread and exactly one creation
event. A replay between the socket and CLI keeps that event. API and MCP
installation requests keep `none` in open mode and `installation_token`
in token mode. A project role named `operator` gives no local identity.

Both baselines exercise an orderly shutdown during a keyed thread write.
Check `fenceRecovery.shutdownBeforeCompletion`. A test preload observes
the committed thread and its creation event while the request is still
`started` and no transaction is open. It invokes the installed controller's
`SIGTERM` handler in process at that point. This tests shutdown ordering.
The operating system does not deliver a signal in this test.

The controller must exit with code 0. Restart it without the preload and
repeat the same request twice. A completed record must return the original
thread. An unfinished one must yield `previous_attempt_outcome_unknown`.
Neither retry may add a thread, a history entry or a request record.

Both baselines also exercise a later interruption during witness publication.
The `fenceRecovery` report records an ordinary keyed write as a control,
then a lost confirmation and a restart. The fixture observes the chosen
idempotency record reaching `completed` in the disposable controller
process. Only the schema 55 triggers on the idempotency table should
advance the checkpoint in that transaction. A fixture write to settings
would mask a missing trigger.

The fixture fails one confirmation rename. The controller blocks further
database access, including the project check before releasing the answer.
The first caller receives HTTP 503 with reason `database_unavailable`,
effect `cleanup_unconfirmed` and retry `inspect_first`. A second attempt on
the blocked controller returns `database_unavailable` with no effect and
retry `retry`, and changes nothing.
Two offline inspections leave the prepared witness intact. The installed
controller then starts without the fixture, confirms the committed checkpoint
and retains authority. The same operator, key and input return the original
thread without extending the record's expiry. The `fenceRecovery` report
tracks `operator` and `local_socket` through the lost confirmation and the
restart. Changed input and unauthorized callers are refused.

The explicit restore case keeps both completed keys in the snapshot.
Quarantine drops their retained results and marks both outcomes `unknown`.
After upgrade and restart the same request returns HTTP 409 with reason
`previous_attempt_outcome_unknown` and creates no second thread. The two
original threads and their creation events retain their authors. A separate
interruption during a token command leaves only an announcement and the old
checkpoint. Both startup and offline status refuse access until explicit
recovery and upgrade.

The table describes the script in this checkout, which on the
`integration/auth-unification` branch targets the unreleased schema 64. The
`0.2.0` release was accepted with the earlier script, which migrated the
public `0.1.1` installation to schema 49 at start and preserved its grants and
tokens.

### Rehearse an upgrade from account mode on 0.2.0

On `integration/auth-unification`, use a clean checkout and a private umask
(`077`). From the [0.2.0 release](https://github.com/pioootrek/worktree-control/releases/tag/v0.2.0),
copy just these three assets into `dist/cutover-provider-020/`. Give the
directory mode `0700` and the files mode `0600`.

```text
worktree-control-auth-provider-better-auth-proof-0.0.0.tgz
worktree-control-provider-npm-shrinkwrap.json
worktree-control-provider-provenance.json
```

Run `pnpm build`, then `pnpm test:package:cutover:provider:020`. The latter
replaces `dist/provider-release/` with the provider built from that checkout.
It checks the three release digests and the new provider's provenance before
installing the packages. It needs npm registry access and uses a disposable
installation with synthetic accounts.

The final JSON line records both provider checksums. In `coverage`,
`ownerCookie` and `humanCookie` give the HTTP status for each session from
before the upgrade. A `200` means the session still identifies the same person
with their current permissions. A `401` means the controller refused it.
The trial checks fresh sign-ins separately. It tests a locally packed build
and does not accept a CI tarball.

### Rehearse a provisioned worker upgrade from 0.2.0

On `integration/auth-unification`, run `pnpm build`, then
`pnpm test:package:cutover:worker:020`. The test needs npm registry access.
It installs the pinned release and a locally packed candidate, then uses the
release to provision a synthetic broker and a separate worker installation.
Only the broker issues a worker token.

The test upgrades both installations in `token` mode without mapping decisions.
It checks the stored revocations before and after registration. In the final
JSON line, `coverage.brokerRegistrations` must be `1` after two calls with the
same key, and `coverage.workerRegistrations` must be `0`. The trial uses
loopback controllers. It does not start a worker listener or submit work.

### Check ordinary startup before and after the 0.2.0 upgrade

On `integration/auth-unification`, run `pnpm build`, then
`pnpm test:package:cutover:modes:020`. The test needs npm registry access.
It installs the pinned release and a locally packed candidate. The release
creates three small synthetic installations in `token` mode, in `open` mode
with a dormant token (`open-dormant`) and in `open` mode without a token
(`open-bare`).

On each stopped installation the candidate first tries `start`, then
`auth status` and `session describe`. Each must exit with status 1, write
nothing to standard output and end standard error with the expected
`upgrade_required` JSON directing the operator to `upgrade inspect`. The test
compares installation file digests after each refusal, excluding SQLite
shared memory and an empty write-ahead log. It checks separately that
neither ownership lock remains. A refused start must also preserve the
permissions of the compared files and all installation directories.
After the explicit upgrade it checks sessions on the first start, stops
the controller, checks the configured mode with `auth status` and starts
the controller again.

The final JSON line gives elapsed milliseconds per installation in
`coverage.ms`. Read `releaseReady`, `candidateReady` and `candidateRestart`
as time to observed readiness on the last release start and the two
candidate starts. They include port selection and polling at 100 ms
intervals, and exclude session checks and shutdown. The other fields time
calls to the test harness. In particular, `refusedStart` includes file
snapshots and process checks. `coverage.applyMs` measures the upgrade
separately. These observations have no pass threshold and cannot predict
downtime on a real installation.

## Release delivery

Before the next breaking release, which ships the authorization unification
from `integration/auth-unification`, these recorded release blockers must be
settled; each is described in the
[authorization contract](authorization-contract.md) and the changelog:

- Knowledge project IDs outside the contract grammar: the hand migration,
  prevention in create and import, and the agreed repair procedure. The
  integration build [refuses to upgrade](authentication.md#knowledge-project-ids-that-stop-the-upgrade)
  such an installation until the operator runs the unreleased
  [offline repair](authentication.md#repair-the-project-ids). The owner still
  holds the hand migration, and release stays
  [blocked on conforming IDs](authorization-contract.md#not-implemented),
  prevention and that procedure.

  The [return to `0.2.0`](authorization-upgrade.md#return-to-a-previous-release)
  from a pre-repair backup has been
  [tested with the published package](authentication.md#the-pre-repair-backup-and-rollback)
  in a separate installation. `pnpm test:package:cutover:repair:020` runs that
  case. It used synthetic data, `token` mode, a trusted schema 49 database and a
  format 2 schedule ledger, with a locally built candidate. It tried no export
  run. A repair on a pending schema 64 upgrade, a return to `0.1.x` after an ID
  repair, other modes and real data have not been tested. This result alone does
  not show that the release is ready.

For `0.2.0`:

1. Use both artifacts from the same successful CI run and attempt on the final
   merged release commit on `main`, within the seven-day retention. The run must
   have succeeded on its first attempt: after a re-run, a job can receive an
   artifact that an earlier attempt uploaded under the same name. If the run
   needed a re-run, start a new `Verify` run on the same commit and use that
   one. Documentation
   changes alter the shipped guides, so earlier artifacts cannot be reused as
   final release bytes. Verify their checksums and that both provenances are
   clean, name the same commit/run/attempt and identify Community version `0.2.0`.
2. Create tag `v0.2.0` on that commit, then publish the Community tarball from
   `portable-package` to npm as described in
   [Publish a release](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/package-trial.md#publish-a-release).
   The tag makes the versioned installation links resolve.
3. Attach every file of `optional-auth-provider` to the GitHub Release,
   unchanged: the provider tarball and all `worktree-control-provider-*`
   companions. Community companions keep their unprefixed names; none collide.
4. In the release notes, identify the provider by its source commit,
   `compatibleCore.version` and tarball sha256, and link the account-mode guide.

Release notes for account mode state the verification boundary: the installed
acceptance and production composition pass, while the full provider proof run
on `370bac2` on 2026-11-08 finished with 1,107 passes, five historical
native/older bounded `factor-compatibility` failures and zero skips. These
fixtures are not shipped; the full suite is not green. No hardware passkey or
manual visual QA was performed.
See
[Verification status and known limitations](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication.md#verification-status-and-known-limitations).
