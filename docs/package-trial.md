---
audience: "people installing Worktree Control from the npm registry or a verified tarball"
last_reviewed: "2027-01-01"
source_of_truth: "release artifact installation, first run, upgrade, and removal"
status: "active"
---

# Install the local controller

This guide describes `0.2.0`, dated 2026-11-09. The package installs the
complete local Worktree Control controller:
CLI, browser dashboard, MCP endpoint, SQLite state, user-service commands, and
the bundled agent skill. It is not a remote worker and does not need a hosted
account. Optional individual accounts need a separate provider artifact; see
[authentication](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication.md#account-mode-better-auth).
Upgrading from `0.1.1` needs one protected offline step; follow
[Upgrade from 0.1.1 to 0.2.0](#upgrade-from-011-to-020).

Release artifacts are CI-built tarballs with checksums and provenance. Use a
verified tarball to inspect the artifact before installing. Publication to the
npm registry is a separate owner action using those same bytes. Confirm that
`0.2.0` is available in the [npm version listing](https://www.npmjs.com/package/worktree-control?activeTab=versions)
or with `npm view worktree-control@0.2.0 version`; the instructions below select
that exact version.

## Install from the npm registry

```bash
npm install --global worktree-control@0.2.0
worktree-control doctor
```

A global install into the system prefix may need elevated rights. To stay
without `sudo`, create the user-owned prefix with the first two commands under
[Install without sudo](#install-without-sudo), then run `npm install --global
--prefix "$HOME/.local/worktree-control" worktree-control@0.2.0` and continue
with the first-run steps there.
The registry package is named `worktree-control`; the unrelated `worktree-switcher`
package on npm is a different project.

## Requirements and verified scope

- Linux x64 is the first verified platform. CI exercises Node.js 22.23.2 and
  Node.js 24.21.0 on Ubuntu 24.04.
- Node.js 22 or newer, npm, and Git must already be available.
- Installing production dependencies requires registry access. The native
  `better-sqlite3` dependency may need a compatible prebuilt binary or local
  compilation tools; the installer never installs operating-system tools.
  Allow about 1 GB of free memory for the installation.
- Managed repositories keep their own runtime and dependency requirements.
- macOS arm64 and Windows remain unverified for this release.

The download set contains:

```text
worktree-control-0.2.0.tgz
SHA256SUMS
provenance.json
INSTALL.md
package-smoke.mjs
package-install.mjs
package-lifecycle-trial.mjs
```

Check that `provenance.json` names the expected version, full source commit,
CI run, tarball digest, build toolchain, and verification targets. Then verify
the bytes before installing. Keep `package-install.mjs` beside the delivered
`package-smoke.mjs`, which imports it. The checksum manifest covers the tarball
and the smoke, installer and lifecycle scripts:

```bash
sha256sum --check SHA256SUMS
```

## Install without sudo

Use a writable, user-owned prefix. The example intentionally does not alter
the system npm prefix:

```bash
mkdir -p "$HOME/.local/worktree-control"
chmod go-w "$HOME/.local" "$HOME/.local/worktree-control"
npm install --global \
  --prefix "$HOME/.local/worktree-control" \
  ./worktree-control-0.2.0.tgz
export PATH="$HOME/.local/worktree-control/bin:$PATH"
worktree-control doctor
```

The `chmod` matters when your umask is `002`, as on Ubuntu. The controller
refuses a data or state directory below one that group or others can write to,
with `Unsafe data path or permissions` and the name of that directory. Remove the
permission with `chmod go-w` and try again.

Persist the `PATH` addition in the startup file for your shell. Installation
resolves production dependencies at that time; the tarball checksum does not
freeze their transitive versions. Keep the smoke report for the release artifact
when exact resolved dependencies matter for diagnosis.

A new installation runs in `token` mode. Its first start creates the
installation token. To run without a service manager:

```bash
worktree-control start --host 127.0.0.1
```

The first run prints the installation token once. Save it in a password manager
straight away; it is not shown again. If you lose it, run
`worktree-control auth token rotate` to issue a new one. Open the printed
address and sign in with the token. Keep the token out of logs and issues. Stop
the controller with `Ctrl-C` before installing the background service.

The token is printed only to an interactive terminal. In a script or CI job,
run `worktree-control auth token generate` first and store its output
privately. See [authentication modes](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication.md).

## Install the user service

On a Linux desktop with a systemd user manager:

```bash
worktree-control service install --host 127.0.0.1
worktree-control service status
worktree-control service open
```

If you skipped `start`, `service install` prints the installation token once
before it starts the service; save it as described above. `service open` opens
the dashboard sign-in page. For custom ports, directories, or a
public HTTPS origin, follow the bundled [user-service guide](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/user-service.md)
and [HTTPS guide](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/controller-https.md).

## Upgrade from 0.1.1 to 0.2.0

`0.2.0` migrates the database from schema 28 to schema 49 and adds an
[external security fence](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication.md#external-security-fence-and-protected-resume-p3b).
The first `0.2.0` start on a `0.1.1` database refuses until you establish the
fence with a protected offline command; establishment performs the migration.
Your existing mode keeps working: a `token` installation keeps its installation
token, an `open` installation stays open. Owner and agent principals, agent
tokens, Knowledge grants, projects and Knowledge history are preserved.
Existing agent tokens gain no new permissions. Individual accounts are optional
and need a separate provider; you can add them later.

This procedure was verified on Linux x64 by the installed acceptance, which
upgrades the registry `worktree-control@0.1.1` with a `0.2.0` release artifact in
separate prefixes. macOS and Windows are unverified. Rehearse on a copy first
if your installation matters, and keep every command on the same data and state
directories: add `--data-dir <path> --state-dir <path>` to each command if you
use custom paths. `worktree-control service install --print` shows the
installed service options without changing anything.

Stopping the controller ends MCP sessions and stops the development servers it
manages. Ask agents to finish their work and release their claims first.

### 1. Check the current installation

```bash
worktree-control --version          # 0.1.1
worktree-control auth status        # note mode and configuredMode
```

### 2. Stop the controller

```bash
worktree-control service stop
worktree-control service status     # must report the service as stopped
```

For a foreground controller, stop it with `Ctrl-C`. Every later step until
step 7 needs the controller stopped.

### 3. Back up with 0.1.1

While `0.1.1` is still installed, create an application backup in a new private
directory (the path below is an example):

```bash
umask 077
worktree-control backup create "$HOME/worktree-control-backups/0.1.1-before-0.2.0"
```

The destination parent must be private (mode `0700`) or not exist yet; the
command creates a missing parent privately. Do not use the home directory
itself as the parent: homes accessible to a group or other users are refused.
A `backup_failed` result can indicate unsafe destination permissions; do not
skip the backup. The command prints the backup manifest. Keep it outside
any Git working tree. The fence establishment in step 6 performs the migration
itself, so `--backup-before-migration` does not run for it: this backup is your
recovery point. Do not rely on a plain copy of the data directory instead; see
[Recovery](#recovery).

### 4. Install 0.2.0 into the same prefix

```bash
npm install --global worktree-control@0.2.0
worktree-control --version          # 0.2.0
```

Use the same `--prefix` you installed `0.1.1` with, or install the verified
`worktree-control-0.2.0.tgz` as described above. A service installed from that
prefix starts the new executable without a definition change. If you install
into a different prefix, refresh the service definition afterwards as
described in the
[user-service guide](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/user-service.md).

Do not start the controller yet. Until step 6, `0.2.0` refuses to start and
`worktree-control auth status` exits with a security-fence error. That refusal
is expected. With `--backup-before-migration`, a refused start can still
create a full backup before refusing; repeated service retries can create
several copies. Keep the service stopped until establishment completes.

### 5. Inspect the fence

```bash
worktree-control auth fence inspect
```

For a `0.1.1` database the result reports `code:
"security_fence_establishment_required"`, `establishmentAllowed: true`,
`schemaVersion: 28` and a `preflight` hash. Continue only with that result **and only if this installation has never
already been upgraded**. A plain pre-upgrade copy without its witness cannot
be distinguished from a never-upgraded store and must not be adopted. If
it reports `security_fence_recovery_required` or `establishmentAllowed: false`,
the database is not a plain `0.1.1` store (for example a restore is pending or a
witness already exists); stop and read [Recovery](#recovery).

### 6. Establish the fence

```bash
worktree-control auth fence establish --expect <preflight-from-step-5>
```

Establishment migrates the database to schema 49, writes the private witness
directory `state.sqlite3.security/` next to the database in the data directory
and reports `code: "security_fence_current"` with `changed: true`. The witness
is deliberately not part of application backups. Never delete, move or copy it,
and never place an older copy beside a database.

| Refusal | Meaning | What to do |
| --- | --- | --- |
| `security_fence_preflight_changed` | The database or witness changed after inspection | Repeat step 5 and use the new hash |
| `security_fence_owner_running` | A controller still owns the data directory | Stop it, then repeat step 5 |
| `security_fence_recovery_required` | Establishment is not allowed for this store | See [Recovery](#recovery) |
| `security_fence_pending` | Establishment did not finish | See [Recovery](#recovery) |

### 7. Start and verify

```bash
worktree-control auth status        # works again; mode unchanged
worktree-control service start
worktree-control service status     # version 0.2.0
```

Sign in to the dashboard with the same installation token. Reconnect MCP
clients; they use the same token, but their sessions ended with the restart.
Agent tokens keep their Knowledge grants. To grant agents runtime access or to
add individual accounts, follow
[authentication](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication.md).

### Recovery

There is no supported downgrade. `0.1.1` refuses a schema-49 database, and an
older executable is never a rollback. Recovery happens with `0.2.0`:

- **Refused before establishment.** If `establish` was refused with
  `security_fence_preflight_changed`, `security_fence_owner_running` or a
  refused preflight, nothing was migrated; `auth fence inspect` still reports
  schema 28. Fix the cause and repeat from step 5.
- **Establishment did not finish, or inspection reports
  `security_fence_recovery_required`.** Do not delete the witness or edit the
  database. Run `auth fence inspect` again and, only as a deliberate decision,
  `auth fence resume --expect <preflight> --mode token`. Resume keeps
  principals, projects and Knowledge history but revokes every credential,
  session and grant and clears the installation token. Afterwards generate a
  new token with `auth token generate`, then reissue agent credentials and
  grants explicitly. See
  [protected resume](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/authentication.md#protected-operator-workflow).
- **Restoring the pre-upgrade backup** into this installation uses `0.2.0`
  `backup restore` and is then fenced like any restore: the next start refuses
  until a protected resume quarantines the restored credentials. The commands
  below are those of `0.2.0`; the
  [unreleased integration build](#after-a-restore) also needs a confirmation.
  Restoring a `0.1.1` snapshot with `0.2.0` is covered by the public-baseline
  installed acceptance, in both existing and empty directories. With the
  service stopped:

  ```bash
  worktree-control backup restore "$HOME/worktree-control-backups/0.1.1-before-0.2.0"
  worktree-control auth fence inspect
  worktree-control auth fence resume --expect <new-preflight> --mode token
  worktree-control auth token generate
  ```

  Resume preserves the backup's principal IDs, projects and Knowledge history
  but revokes all credentials and grants. Reissue agent credentials and grants
  explicitly, then start the service. Old tokens, including tokens revoked
  after the backup, remain invalid. Writes made after the backup are lost.
- **Never** replace the data directory with an older plain copy, remove the
  witness directory, or copy an old witness next to restored data to avoid the
  quarantine. Revoked credentials and sessions would become valid again.

If you decide to run `0.1.1` again anyway, do it as a separate installation:
restore the pre-upgrade backup with a separately installed `0.1.1` into new,
separate data and state directories, never on the migrated database. That copy
carries every credential as of the backup, including any you revoked later, so
rotate its installation token and revoke stale agent tokens before exposing it.
This is a separate recovery copy, not a rollback of the upgraded installation.

## Unreleased integration build: the explicit upgrade to schema 64

This section applies only to `integration/auth-unification`. The released
versions above have their own upgrade instructions. Schema steps 50 to 64 are
frozen as one transition, but the build is unreleased. Use only disposable
synthetic data in isolated directories, with pinned release artifacts. A local
build can report the same version as a release, so identify each artifact by its
checksum.

Follow the [authorization upgrade guide](authorization-upgrade.md). If you have
only `INSTALL.md`, the guide is `package/docs/authorization-upgrade.md` inside
the candidate package archive. Read
[Before you start](authorization-upgrade.md#before-you-start) and
[Review the plan](authorization-upgrade.md#review-the-plan) first. If a command
is cut off, go to
[After an interruption](authorization-upgrade.md#after-an-interruption). The
notes below are a short reference for this build.

This build runs schema 64. It never migrates an existing database at an
ordinary start: every ordinary opening of the store (`start`, the service,
`service install`, `auth`, `identity`, `knowledge`, `project`, `doctor`,
`config mcp`, `remote-verification`, `transfer`) admits only a database that is current, and refuses any
other one before it writes anything:

| State | Recognised by | Refusal | Next step |
| --- | --- | --- | --- |
| Current | trusted fence, schema 64, upgrade marker `complete` | none | start |
| Upgrade needed | trusted fence, and schema below 64 or marker `pending` | `upgrade_required` | `upgrade inspect`, then `upgrade apply` |
| Pre-fence (`0.1.0` or `0.1.1`) | no fence | `security_fence_establishment_required` | `auth fence inspect`, then `auth fence establish` |
| Fenced | an unresolved or mismatched witness, or an unacknowledged restore | `security_fence_recovery_required` | `auth fence inspect`, then `auth fence resume` |

After an interrupted ordinary write, check `auth fence inspect` for
`witness.recovery: "automatic"` and `nextStep: "start the controller"`.
In this case, startup can finish confirmation before admission because the
prepared checkpoint and committed database match exactly. This keeps
credentials and grants intact. The old checkpoint after a crash
still requires recovery. See [restart outcomes](authentication.md#after-an-unclean-stop-or-a-storage-failure).

A fence refusal always wins: a rolled-back, restored or pending database goes
to recovery, never to the upgrade. A database with unrecognized migration
history, or a recognized one at schema 50 through 63, is refused before any of
these states. The history check comes first. Keep the original and follow
[databases from earlier integration builds](authentication.md#databases-from-earlier-integration-builds).
`service install` with a restore handoff
pending is the one exception to refusing first: it leaves the database to the
controller, issues no token and starts the service as before; that start
completes the restore and is then refused until `auth fence resume` and the
upgrade.

### What the upgrade resets and keeps

The upgrade is a one-way reset of the old authorization model:

- **Reset.** Every old grant (Knowledge grants and roles, runtime delegations,
  human runtime memberships, remote principal and worker grants) is revoked in
  place. Every agent token, worker token and owner session is revoked. Active
  claims are released, pending remote work is cancelled, and queued and
  running tests are interrupted. Runtime credential scope rows stay as inert
  rows; their credentials are revoked.
- **Kept.** Principals and their IDs, provider accounts, passwords and
  factors, registered projects, Knowledge and its history. In `open`, `token`
  and `better-auth` mode, also the authentication mode and installation token.
- **Legacy exception.** A `legacy` installation becomes `token` only after a
  [confirmed conversion](authentication.md#convert-a-legacy-installation-integration-branch),
  which keeps no token.
- **Converted.** Each owner becomes a human account with the same ID and
  status. Only a source with exactly one owner in total, and that owner
  active, receives an installation `admin` grant. Check
  [the account review](authentication.md#owner-accounts-at-upgrade) before
  applying the plan. The upgrade also creates the reserved
  local author `operator` if absent. This author has no grants or credentials.
  If the ID already belongs to an account, stop and follow the
  [collision guidance](authentication.md#operator-id-collisions).

If the upgrade reports [unsupported account IDs](authentication.md#unsupported-account-ids),
stop and preserve the original database. The upgrade leaves those IDs intact.

A remote verification broker and its workers must be upgraded together, and
each worker
[registered again](https://github.com/pioootrek/worktree-control/blob/main/docs/remote-verification-plan.md#upgrade-an-existing-worker-integration-branch).

### From `0.1.1` (pre-fence)

The [authorization upgrade guide](authorization-upgrade.md) has the full path.
It also covers the tested forward upgrade from `0.1.0`.

With the controller stopped and every command on the same data and state
directories:

1. While `0.1.1` is still installed, create an application backup with its
   command and keep it:
   `worktree-control backup create <new private directory>`.
2. Install the integration build into the same prefix. Do not start it.
3. `worktree-control auth fence inspect`: expect
   `security_fence_establishment_required`, `establishmentAllowed: true` and
   `nextStep: "auth fence establish"`.
4. `worktree-control auth fence establish --expect <preflight> --backup-dir <dir>`.
   It writes `pre-establishment-v28-<UUID>` into `<dir>` before it changes
   anything, migrates the structure to 64 with the upgrade marker `pending`,
   and reports `nextStep: "upgrade inspect"`. `--backup-dir` is required.
5. `worktree-control upgrade inspect`: the plan's hash, the operator's lines
   and the review: which registrations and remote identities map to which
   project, and how many grants and credentials the reset revokes. To accept
   existing links or bindings, or to isolate a registration, write a decisions
   file with the keys `links`, `bindings` and `isolate` and run
   `upgrade inspect --decisions <file>` again. A `legacy` installation also
   needs `"convertLegacyTo": "token"` in that file, and other modes refuse it.
6. Review it, then `worktree-control upgrade apply --expect <plan hash> --backup-dir <dir>`.
   It takes no `--decisions`, so use the hash from the inspection that read the
   file. It writes `pre-upgrade-v64-<UUID>` and completes the marker.
7. Check the [replacements for retired identity commands](authentication.md#retire-owner-sessions-integration-branch).
   In account mode, enroll or recover the converted human through the provider.
   Use the local operator for account administration. An old owner session
   cannot be renewed. Runtime delegation issuance is unavailable in this build.
8. After converting `legacy`, run `worktree-control auth token generate` and
   store the token privately. Until then `start` and `service install` refuse.
9. Start the controller or the service.

### From `0.2.0` (fenced schema 49)

Use the [authorization upgrade guide](authorization-upgrade.md), or follow
[Upgrade an installation from 0.2.0](authentication.md#upgrade-an-installation-from-020).
It has the whole path, from the package build to reconnecting MCP clients. The
fence is already trusted, so there is no establishment step.

### Invalid project IDs

If `upgrade inspect` reports `nextStep: "project-ids inspect"`, stay offline and
[repair the project IDs](authentication.md#repair-the-project-ids) before
`upgrade apply`. The repair is one-way in place. Never run an older version on a
repaired installation, even before the upgrade. Going back needs the
[pre-repair backup](authentication.md#the-pre-repair-backup-and-rollback) in a
separate installation.

### After a restore

`backup restore` replaces the database; the restored one is fenced. In this
build it needs a confirmation, online and offline. With the controller stopped:

```bash
worktree-control backup restore <directory> --confirm replace-entire-installation
worktree-control auth fence inspect
worktree-control auth fence resume --expect <preflight> --mode token
worktree-control upgrade inspect
worktree-control upgrade apply --expect <plan hash> --backup-dir <dir>
worktree-control auth token generate
```

A running controller restores a catalogued copy by its ID; the
[restore procedure](../README.md#restore-an-installation) covers both.

Resume quarantines the restored authority and leaves the marker `pending`.
Complete the upgrade before issuing credentials. If the restored database
already records an owner conversion, the upgrade does not recreate its admin
grant. The local operator can still manage accounts in `better-auth`.

### Maintenance backups

`pre-establishment-v<n>-<UUID>`, `pre-project-id-repair-v<n>-<UUID>` and
`pre-upgrade-v<n>-<UUID>` are plain backup
trees in the directory you name, beside the historical `pre-migration-v<n>-…`
copies. Nothing rotates or removes them: remove them yourself when you no
longer need them. In the configured backup directory the catalogue lists them
as protected, counts them toward its byte budget and never offers them to
retention. A backup is never a rollback: restoring one is a fenced restore
that needs resume and the upgrade again. Do not run an older executable on a
database this build migrated or repaired.

To return to an earlier release, install it separately and restore a backup
taken before the change into new data and state directories. Later writes are
missing there. A `0.1.1` restore can also revive old credentials, including ones
revoked after the backup, so keep it isolated until you have replaced or revoked
them. Follow
[Return to a previous release](authorization-upgrade.md#return-to-a-previous-release).

`--backup-before-migration` is still accepted, because installed service
definitions carry it, but it takes no copy and prints one notice. `--backup-dir`
keeps its meaning for scheduled backups.

### What a refusal leaves

A refused ordinary opening leaves the database file, a non-empty WAL, the
witness, an upgrade plan and the restore evidence byte for byte as they were.
It may create the lock files, an empty WAL and a shared-memory file, and narrow
the file modes of the database and its sidecars to `0600`. Two things happen
before the check, as they did before this build: an interrupted restore the
operator requested is completed first (the check then applies to the restored
database), and an interrupted restore request that never executed is recorded
as interrupted.

## Earlier upgrades

These notes cover older packages and the restic recovery trial.

Moving from a pre-rename `worktree-switcher` trial package to `worktree-control`
also renames the executable, user service, and environment variables. Follow
[upgrading an existing installation](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/user-service.md#upgrading-an-existing-installation).

The former schema-24 → schema-28 restic trial is historical evidence only.
Its `test:package:upgrade` and `test:package:upgrade:driver` presets have been
retired: they predate the security fence and must not be used as 0.2.0 evidence.
Their source remains for reference. Current installed upgrade and recovery
acceptance is `test:rbac-artifact` with the public 0.1.1 baseline, plus
`test:rbac-artifact:fresh`. Neither replaces an operator's off-host recovery
rehearsal or establishes off-host recovery targets.

Before changing a real installation, identify its actual artifact and schema,
verify private ownership/permissions, and rehearse with an isolated consistent
copy. Historical service installations used `umask 0077`; a foreground installation
created with `0022` may need an explicit ownership/permission review before the
current controller accepts its data directory. Do not silently repair unknown
or aliased paths.

Backups are optional and configured only through operator CLI/service arguments.
When `--backup-before-migration --backup-dir <private-directory>` is enabled,
a failed required copy blocks migration. With backups off, a supported migration
runs without a backup destination, but there is no backup-based rollback.
For the selected backup profile, verify the recovery point before the upgrade,
stop the sole owner in an agreed maintenance window, and preserve the previous
artifact. Never run old code against the migrated database. After new writes,
preserve and account for those changes before considering an older snapshot;
recover old code with its matching snapshot in a separate directory.

In `0.2.0` every restore, offline or online, is refused at the next start until
a protected `auth fence resume` quarantines the restored credentials, sessions
and grants. A real destination, recoverable keys, operator trial and rollout remain separate
acceptance steps. The imported storage-safety plan and dated evidence in Knowledge record the
isolated checks and the later operational and project-cutover procedure.

## Remove the installation

Remove the service definition before removing its executable:

```bash
worktree-control service uninstall
npm uninstall --global --prefix "$HOME/.local/worktree-control" worktree-control
```

This preserves repositories, the SQLite database, MCP credential, configuration,
and logs. Full data deletion is a separate, explicit operation. See
[reservations and MCP](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/reservations-and-mcp.md) before connecting an MCP client.

## Publish a release

For `0.2.0` (2026-11-09), maintainers publish the CI-built tarball. Download
`portable-package` and `optional-auth-provider` from the same successful `Verify`
run and attempt on the final merged release commit on `main`, within artifact
retention. Use a run that succeeded on its first attempt; if it needed a re-run,
start a new `Verify` run on the same commit, because after a re-run a job can
receive an artifact from an earlier attempt. Documentation changes alter the
shipped installation guides, so
artifacts from an earlier commit do not represent the final release. Verify
both checksum manifests and confirm both provenances name the same full commit,
CI run/attempt, `"dirty": false`, Community version `0.2.0` and matching tarball
digests. Create tag `v0.2.0` on that commit before publication so versioned links
in the shipped installation guides resolve, then run:

```bash
npm publish ./worktree-control-0.2.0.tgz --access public
npm view worktree-control@0.2.0 version dist.integrity
npm view worktree-control dist-tags.latest
```

The optional account provider is not published to npm. Attach the files of the
`optional-auth-provider` artifact from the same `Verify` run to the GitHub
Release for that version, after checking its
`worktree-control-provider-SHA256SUMS` and that its
`worktree-control-provider-provenance.json` names the same commit, `"dirty": false` and the matching
`compatibleCore`. See
[release packaging](https://github.com/pioootrek/worktree-control/blob/v0.2.0/docs/release-packaging.md).

`package.json` has a `prepublishOnly` script that always fails. It stops
`npm publish` run from a checkout, which would pack unverified local `dist/` and
`out/` without the fingerprint, clean-tree, checksum and provenance steps. npm
does not run lifecycle scripts when publishing a tarball, so the command above is
unaffected.
