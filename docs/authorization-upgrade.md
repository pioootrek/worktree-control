---
audience: "operators rehearsing the unreleased authorization upgrade on disposable data"
last_reviewed: "2027-01-01"
source_of_truth: "operator path for the explicit authorization upgrade, its recovery and the return to a previous release"
status: "active"
---

# Authorization upgrade guide

This guide takes one stopped installation from `0.1.0`, `0.1.1` or `0.2.0` to
the unreleased integration build (schema 64), and back to a separate copy of
the old release if you need it.

**Use disposable synthetic data only.** The build is not released. Do not run
these steps on a live installation, its data or its service. The evidence behind
this guide is [listed at the end](#what-has-been-tested).

The upgrade has no downgrade in place. Four commands are one-way for the
installation they run on.

| Command of the integration build | What it makes final |
| --- | --- |
| `auth fence establish` | A `0.1.x` database moves to schema 64 |
| `auth fence resume` | The database moves to schema 64 and every credential and grant ends |
| `project-ids apply` | Knowledge project IDs change, even while the schema stays at 49 |
| `upgrade apply` | The old authorization model is reset |

After any of them, never run an older version on that installation.

## Before you start

You need Linux, `bash`, Node.js 22 or newer, npm and `jq`. Run everything as one
OS user.

### Set the paths

Keep each package in its own prefix, and keep the backups outside the data
directory. Use the same shell for the whole guide, or set these values again.

```bash
umask 077
WORK="$HOME/wtc-rehearsal"
OLD="$WORK/release/bin/worktree-control"
NEW="$WORK/candidate/bin/worktree-control"
SOURCE=(--data-dir "$WORK/source/data" --state-dir "$WORK/source/state")
LEDGER="$WORK/source/data/state.sqlite3.backup-operations"
mkdir "$WORK" "$WORK/source" "$WORK/backups" "$WORK/answers"
```

No parent of `$WORK` may be writable by group or others. Keep the path short,
because the state directory holds a Unix socket. Create the synthetic source
with `"$OLD"` and the `SOURCE` paths. Pass those paths to **every** command. A
command without them uses the default installation of this OS user.

Save answers with `> file 2>&1`, as shown below. With `>` or a pipe alone, an
interactive terminal still gets the answer and the file stays empty. Check the
exit code each time. An error is saved to the same file.

### Choose the artifacts

Identify each package by its checksum. The integration build also reports
version `0.2.0`, so `--version` cannot tell it from the release.

| Release | Schema | SHA-256 of the npm tarball |
| --- | --- | --- |
| `0.1.0` | 28 | `070df41355923360be21495b84838543f3d29f62e5c15a3842aa006d423e9f3f` |
| `0.1.1` | 28 | `f6ddd1216a285d083055c15cafc117a7d2a621c5c0414491596180f152cb5c48` |
| `0.2.0` | 49 | `d48e297a26174ca350a9e8ac1171f36dbc0420fa19d59dcffef6ac18af06e6d5` |

```bash
VERSION=0.2.0
(cd "$WORK" && npm pack "worktree-control@$VERSION" --ignore-scripts)
sha256sum "$WORK/worktree-control-$VERSION.tgz"
npm install --global --prefix "$WORK/release" "$WORK/worktree-control-$VERSION.tgz"
```

[Build the integration package](authentication.md#upgrade-an-installation-from-020)
with step 1 of that section, from a clean checkout. Write down its commit and
checksum, then install it by its full path.

```bash
sha256sum /path/to/checkout/dist/package-trial/worktree-control-0.2.0.tgz
npm install --global --prefix "$WORK/candidate" \
  /path/to/checkout/dist/package-trial/worktree-control-0.2.0.tgz
```

Stop if a release checksum differs. Stop too if the integration build's checksum
equals one in the table.

### Record what you will have to restore

The upgrade revokes every agent token, worker token, owner session and old
grant. While the release still runs, write down the following.

- The output of `"$OLD" auth status "${SOURCE[@]}"`, which names the mode.
- Which person and agent needs which project, and with what rights.
  `identity list-agents` and
  `identity list-knowledge-grants --principal-id ID` help here. They need an
  owner credential in `WORKTREE_CONTROL_OWNER_TOKEN`.
- The IDs of owner sessions. In a token `wts_<id>_<secret>` the ID is the middle
  part. You need them to return to `0.1.1`, which cannot list them.
- The startup options, service drop-ins, MCP clients, workers and export
  schedules.

No backup contains `authentication-provider.json`, the Vault key file, the
export schedule ledger or the service definition. Keep private copies of those
you use. Never copy or restore the directory `state.sqlite3.security`.

### Plan the downtime

The installation stays offline from the stop below until you have checked the
new build. The upgrade copies the database twice and runs its transaction twice.
Time your own rehearsal, because the test timings come from tiny databases.

- The database volume needs free space for one more database plus 16 MiB, and
  room for the changes themselves.
- The backup volume needs the database plus attachments for each backup. Expect
  one from the release and one from each of `auth fence establish`,
  `project-ids apply` and `upgrade apply`. Every attempt adds another.

Stopping ends MCP sessions and the development servers the controller manages.
Let agents finish and release their claims first. Let workers deliver their
queue, and stop each worker normally before its broker.

### Stop and back up with the release

1. Stop a foreground controller with `Ctrl-C` and wait for it to exit. On a
   disposable machine with a user service, run `"$OLD" service stop` and check
   with `"$OLD" service status` that it is inactive. Keep it stopped.
2. Create the release backup.

   ```bash
   "$OLD" backup create "$WORK/backups/release" "${SOURCE[@]}"
   ```

   The command must print a manifest with the schema from the table. Stop on
   `backup_failed` and fix the directory or the free space.
3. Copy the export schedule ledger, which is a separate file beside the
   database.

   ```bash
   if [ -e "$LEDGER/user-schedules.json" ]; then
     install -m 600 "$LEDGER/user-schedules.json" "$WORK/backups/user-schedules.release.json"
   else
     echo "no ledger" > "$WORK/backups/user-schedules.none"
   fi
   ```

The two belong together. If the release runs again, create both again under new
names. They hold credentials and project data, so keep them as private as the
database. Nothing deletes them for you.

### Check the security fence

The fence is the private record beside the database that detects a rolled back or
copied database.

```bash
"$NEW" auth fence inspect "${SOURCE[@]}" > "$WORK/answers/fence.json" 2>&1
jq '{code, trusted, establishmentAllowed, schemaVersion, nextStep, preflight}' "$WORK/answers/fence.json"
```

| Source | Answer you need | Continue with |
| --- | --- | --- |
| `0.2.0` | `security_fence_current`, `trusted: true`, schema 49 | [Review the plan](#review-the-plan) |
| `0.1.0` or `0.1.1` | `security_fence_establishment_required`, `establishmentAllowed: true`, schema 28 | Establish the fence below |
| Any, with `security_fence_recovery_required` | none | Stop and read below |

**Establish only an installation that was never upgraded before.** An old copy
without its fence record looks the same, and establishing it would revive
credentials revoked since. For a true `0.1.x` source, run this.

```bash
"$NEW" auth fence establish --expect "$(jq -er .preflight "$WORK/answers/fence.json")" \
  --backup-dir "$WORK/backups/establish" "${SOURCE[@]}"
```

It must report `security_fence_current`, `changed: true`, schema 64 and
`nextStep: "upgrade inspect"`. The printed `backup` is named
`pre-establishment-v28-<UUID>`. Keep it. It is a way back to `0.1.1`, and the
later backups of this installation are not.

**Do not resume out of habit.** On a first inspection,
`security_fence_recovery_required` means that the installation was copied,
moved, restored or not stopped cleanly. Find out which. `auth fence resume` is
valid there, but it ends every credential and grant and moves the database to
schema 64. If you accept that, follow
[When the fence asks for a resume](#when-the-fence-asks-for-a-resume).

Any other `nextStep` needs its own page before you go on.

- `resolve the operator ID collision` is described in
  [Operator ID collisions](authentication.md#operator-id-collisions).
- `resolve the owner continuity failure` is described in
  [Unsupported account IDs](authentication.md#unsupported-account-ids).
- `upgrade_history_unrecognized` and `upgrade_intermediate_schema` mean a
  database from [an earlier integration build](authentication.md#databases-from-earlier-integration-builds).

## Review the plan

`upgrade inspect` writes a plan beside the database and changes nothing else.
`upgrade apply` runs exactly the plan whose hash you give it. It takes no
decisions file.

### First inspection

For a `token`, `open` or `better-auth` installation, inspect without decisions.

```bash
"$NEW" upgrade inspect "${SOURCE[@]}" > "$WORK/answers/inspect-1.json" 2>&1
```

For a `legacy` installation, start with this file and pass it with
`--decisions "$WORK/decisions.json"`. Conversion to `token` is the only way out
of `legacy` in this build, and other modes refuse the key.

```json
{ "convertLegacyTo": "token" }
```

| Answer | What to do |
| --- | --- |
| `state: "upgrade_needed"`, `nextStep: "upgrade apply"` | Review it below |
| `nextStep: "project-ids inspect"` | Repair the project IDs, then inspect again |
| `upgrade_mapping_divergent` | Put the named remote identities into `isolate` for now and inspect again, so that you can see their bindings |
| Any other `upgrade_…` code | Stop. No plan was written. Read `details` and the [stop conditions](architecture.md#stop-conditions) |

### Repair project IDs separately

Skip this unless the inspection asks for it. The repair is a separate one-way
change with its own plan, hash and backup. Stay offline and follow
[Repair the project IDs](authentication.md#repair-the-project-ids), with
`--backup-dir "$WORK/backups/repair"`.

Keep `pre-project-id-repair-v49-<UUID>`. The backup that the upgrade takes later
already has the new IDs. After the repair, do not run `0.2.0` on this
installation again. That includes its `auth fence resume`, even if an error of
`0.2.0` asks for it.

### Decide the project mapping

Without decisions, every registration gets a **new, empty** project. An existing
link to a Knowledge project is not accepted by itself, because an agent could
have created it. List what the plan would do.

```bash
jq '.review.mapping.registrations[] | {id, name, link, outcome}' "$WORK/answers/inspect-1.json"
jq '.review.mapping.remoteIdentities[] | {id, name, bindings, outcome}' "$WORK/answers/inspect-1.json"
```

Take each ID from this output, never from a name or a path. Then choose one
option per row.

| Row | Keep the old relation | Give it a project of its own |
| --- | --- | --- |
| Registration with a `link` | `links`, with its `id` and `link.projectId` | `isolate.registrations`, or no entry |
| Remote identity with `bindings` | `bindings`, with its `id` and a `registrationId` from its bindings | `isolate.remoteIdentities` |

- Ask the person who owns the project whether the link is right.
  `link.lastChange` shows who made it, which is not an approval.
- Accepting and isolating the same row is refused. So is one registration in two
  projects.
- Several bindings of one remote identity are allowed only if their
  registrations end in the same project.
- A `0.1.x` source has no remote identities. Leave those keys out.

This example keeps the web shop registration in its Knowledge project, joins the
remote identity of the same repository to it, and separates a scratch
registration and an old remote identity. The IDs are invented.

```json
{
  "links": [
    {
      "registrationId": "6b1f0c52-8a3e-4d7b-9c41-2f5e7a90d318",
      "projectId": "c2d94e07-51b6-4f8a-a3c9-7e10b46d52fa"
    }
  ],
  "bindings": [
    {
      "remoteIdentityId": "e87a3b14-0c6d-49f2-8b57-d1934fa6c025",
      "registrationId": "6b1f0c52-8a3e-4d7b-9c41-2f5e7a90d318"
    }
  ],
  "isolate": {
    "registrations": ["93de7f60-b425-4c18-8e0a-5a6c1b27f4d9"],
    "remoteIdentities": ["1f5c28ab-7d90-43e6-9a12-c40be8735d61"]
  }
}
```

A `legacy` installation keeps `"convertLegacyTo": "token"` in the same file. All
keys are optional, and unknown keys are refused.

### Approve the final plan

Save the file as `$WORK/decisions.json` and inspect again.

```bash
"$NEW" upgrade inspect --decisions "$WORK/decisions.json" "${SOURCE[@]}" > "$WORK/answers/inspect.json" 2>&1
jq -r '.acts[]' "$WORK/answers/inspect.json"
jq '{state, nextStep, schemaVersion, marker, planHash, decisions, authority: .review.authority, accounts: .review.accounts, authentication: .review.authentication}' "$WORK/answers/inspect.json"
```

Check all of this before you go on.

- Accepted links say `basis: "accepted_link"` and accepted bindings say
  `basis: "accepted_binding"`. Every `created_project` is one you want.
- `review.authority.reservations` counts the claims that will be released, and
  `review.authority.testRuns` the runs that will be interrupted.
- `review.authority.admin` says whether the one active owner becomes an
  administrator. [Owner accounts at upgrade](authentication.md#owner-accounts-at-upgrade)
  explains the other answers.
- `review.authentication` says `keep` with your mode, or `convert` for `legacy`.

**Every inspection replaces the stored plan.** Always repeat the same
`--decisions` file. An inspection without it stores a plan that accepts no link,
under another hash. If anything here is wrong, stop now. Nothing has changed.

### Apply the plan

```bash
PLAN_HASH="$(jq -er .planHash "$WORK/answers/inspect.json")"
"$NEW" upgrade apply --expect "$PLAN_HASH" --backup-dir "$WORK/backups/upgrade" "${SOURCE[@]}" > "$WORK/answers/apply.json" 2>&1
jq . "$WORK/answers/apply.json"
```

It must report `state: "current"`, `schemaVersion: 64`, your `planHash` and the
path of its `backup`. For any other result, go to
[After an interruption](#after-an-interruption).

Run `upgrade inspect` once more. It must report `state: "current"`,
`marker: "complete"` and your hash as `appliedPlan`.

### Prepare the credential

| Mode before the upgrade | What works now |
| --- | --- |
| `open` | No credential. Clients must send none |
| `token` | The same installation token. Agents lose their `wts_` tokens and use the installation token, which has full authority |
| `legacy`, converted | Nothing until you run `"$NEW" auth token generate "${SOURCE[@]}"`. It prints the token once. Store it in a password manager before the first start |
| `better-auth` | People keep their sign-in. Replace the provider first with step 7 of [the service procedure](authentication.md#upgrade-an-installation-from-020). Agents need new tokens |

If you ran `auth fence resume`, use
[its own credential steps](#when-the-fence-asks-for-a-resume) instead.

### Start and check

A foreground controller is enough for a rehearsal. Keep it away from the default
ports, and add no `--user-backup-*` option yet.

```bash
"$NEW" start --host 127.0.0.1 --port 47931 --mcp-port 47932 --no-open "${SOURCE[@]}"
```

In `better-auth`, add your `--public-url`. For a Vault, set the same key file as
before. There is one user service per OS user with a fixed name, so install the
service only on a disposable machine. There, preview with
`"$NEW" service install --print` and then run
`"$NEW" service install --refresh`, which also starts it. The
[service procedure](authentication.md#upgrade-an-installation-from-020) has the
details.

In a second shell with the same variables, run these.

```bash
"$NEW" auth status "${SOURCE[@]}"
"$NEW" projects list "${SOURCE[@]}"
"$NEW" config mcp --mcp-port 47932 "${SOURCE[@]}"
```

The mode is the one you expect, every project is listed, and each accepted
registration is in its old project. Open a Knowledge thread and an attachment.
Check that an old agent token is refused. Stop and start once more, and read the
same thread again.

### Restore access

Nothing restores old access for you. Use the notes you took at the start.

- **Roles.** They exist only in `better-auth`.
  [Appoint an administrator](authentication.md#appoint-an-installation-administrator)
  if the plan granted none, then
  [grant project roles](authentication.md#change-access-to-a-project). Issue
  [agent tokens](authentication.md#manage-agent-tokens-integration-branch) last.
  A token alone opens no project.
- **MCP clients.** `/mcp` now answers `410`. Change the address to
  `/mcp/operations` and
  [the credential for your mode](authentication.md#change-the-client). Tool names
  differ. Claim projects again.
- **Scripts.** Replace the
  [retired owner and identity commands](authentication.md#retire-owner-sessions-integration-branch).
- **Workers.** Upgrade the broker and each worker as separate installations with
  this guide, then
  [register every worker again](remote-verification-plan.md#upgrade-an-existing-worker-integration-branch).
  Cancelled work has to be submitted again.
- **Export schedules.** The first start suspends each enabled schedule as
  `upgraded` and keeps the old ledger as `user-schedules.format-<n>.json`.
  [Resume or replace them](../README.md#upgrading-from-an-earlier-version) one by
  one. After an ID repair, save each with the new project ID.

## After an interruption

Do not start any controller. Do not delete or edit the database, its `-wal`
file, the plan, the backups or anything in `state.sqlite3.security`. Check that
no command still runs, then ask for the state, with the same decisions file as
before.

```bash
"$NEW" upgrade inspect --decisions "$WORK/decisions.json" "${SOURCE[@]}" > "$WORK/answers/after.json" 2>&1
jq '{code, state, nextStep, schemaVersion, marker, planHash, appliedPlan, committed, details}' "$WORK/answers/after.json"
```

Leave `--decisions` out only if you approved the plan without it.

| Answer | Meaning | Next |
| --- | --- | --- |
| `current`, `appliedPlan` is your hash | The upgrade finished | Continue at [Prepare the credential](#prepare-the-credential) |
| `upgrade_needed`, same `planHash` | It stopped before changing anything | Fix the cause and repeat the same `upgrade apply` |
| `upgrade_needed`, another `planHash` | The database or the decisions changed | Review the new plan before you apply it |
| `pre_fence` | Establishment changed nothing | Inspect the fence and establish again |
| `fenced`, `nextStep: "auth fence resume"` | A change started and its result needs recovery | [Resume](#when-the-fence-asks-for-a-resume) |
| `fenced`, `nextStep: "start the controller"` | A normal write of an upgraded installation was cut off | Start `"$NEW"` once. Do not resume |
| `upgrade_owner_running` | A controller or command still runs | Stop it. See [lock files](authentication.md#a-start-refused-by-a-lock-file) |
| `upgrade_restore_unfinished` | A restore was cut off | Run `auth fence inspect`, which finishes it, then follow its `nextStep` |

For an interrupted repair, use
[its own recovery table](authentication.md#recover-an-interrupted-repair). Losing
only the output is harmless. Repeating the same `apply` on a finished upgrade
reports `alreadyApplied: true` and changes nothing.

### Errors before any change

After these errors the database, its fence, the credentials and the plan are
unchanged. No resume is needed.

- **`upgrade_backup_failed`.** Fix what
  [`backupCategory`](authentication.md#why-a-backup-failed) names and repeat the
  same hash. A hidden `.partial-` directory is not a backup. Never restore it.
- **`upgrade_rehearsal_failed`.** Fix what `details` names, inspect again and
  apply the hash it prints. Repeating it unchanged usually fails again. A
  `storage` finding means that `state.sqlite3.rehearsal` holds something the
  command does not recognize. [Move it away](authentication.md#rehearsal-before-the-database-is-fenced),
  do not delete it.
- **`upgrade_witness_unchanged`.** Repeat the same hash.
- **`upgrade_base_changed`, `upgrade_plan_mismatch`, `upgrade_plan_missing`,
  `upgrade_plan_invalid`, `upgrade_plan_foreign` or `upgrade_step_mismatch`.**
  The plan is out of date or is not the one you named. Inspect and review again.
  Never reuse the old hash.
- **`security_fence_backup_failed` or `security_fence_rehearsal_failed`.** Fix
  the cause, run `auth fence inspect` and establish with the new `preflight`.

### Keep using 0.2.0 instead

You can go back to `0.2.0` on the same installation only if all of this is true.

- The source was `0.2.0`, and you ran no repair and no resume.
- The inspection above reports `upgrade_needed`, `schemaVersion: 49` and
  `marker: "absent"`. Running it also clears the locks of a dead command, which
  `0.2.0` may not recognize.

Then start `"$OLD"`. Any later write makes the plan and the release backup out of
date. Stop it, back up again and begin with a new inspection.

### When the fence asks for a resume

This is the expected way on after `upgrade_outcome_uncertain` and
`upgrade_source_changed`. `committed: true` proves that the change was stored.
Without it, assume nothing.

**Resume costs all access.** It revokes every credential, grant and role,
releases all claims, cancels remote work, removes the installation token, and in
`better-auth` also deletes passwords, sessions and second factors. Projects,
accounts, Knowledge and history stay. It also moves the database to schema 64,
so later backups cannot go back to `0.2.0`. Check first that the release backup
is still in `$WORK/backups/release`.

```bash
"$NEW" auth fence inspect "${SOURCE[@]}" > "$WORK/answers/fence-2.json" 2>&1
jq '{code, nextStep, schemaVersion, preflight, witness}' "$WORK/answers/fence-2.json"
"$NEW" auth fence resume --expect "$(jq -er .preflight "$WORK/answers/fence-2.json")" --mode token "${SOURCE[@]}"
```

Run the resume only if `nextStep` is `auth fence resume`. Choose `token`, `open`
or `better-auth`. `open` removes all sign-in, so never pick it just to get past
an error.

1. Remove `convertLegacyTo` from the decisions file. The resume has already set
   the mode.
2. Run `upgrade inspect` with the remaining decisions. If it reports `current`,
   skip the next step.
3. Review the new plan and apply its new hash.
4. Only now create credentials, because the apply revokes them. In `token` mode
   run `"$NEW" auth token generate "${SOURCE[@]}"`. In `better-auth`
   [restore each person's sign-in](authentication.md#after-an-unclean-stop-or-a-storage-failure)
   and then the roles.
5. Continue at [Start and check](#start-and-check).

If the resume itself fails, inspect the fence again and follow its answer. Do
not repeat `resume` or `establish` blindly. Stop and keep everything if two
inspections in a row give the same refusal after you fixed the named cause.

## Return to a previous release

A return is a **new, separate installation** of the old release, restored from a
backup taken before the change. The upgraded installation stays as it is, and
stopped.

Everything written after that backup is missing from the returned copy. That
includes records, attachments, projects, exports, settings, role changes and
**revocations**. Export anything you need first.

### Choose the backup

| Return | Backup to restore | Tested |
| --- | --- | --- |
| `0.2.0` after the upgrade | `release`, or `pre-upgrade-v49-…` | Yes, in `token` mode |
| `0.2.0` after an ID repair | `release`, or `pre-project-id-repair-v49-…` for the old IDs | Yes, in `token` mode |
| `0.1.1` | `release`, or `pre-establishment-v28-…` | Yes, in `token` mode without schedules |
| `0.1.0` | none | No. Do not rely on it |

These cases have no supported return here.

- You have only backups named `…-v64-…`. No release can open them.
- The repair ran on a pending schema 64 database. Its backup is `v64`, so only an
  older backup helps, and this has not been tested.
- The source used `open`, `legacy` or `better-auth`. The steps are untested there,
  and the provider file is not in the backup.
- You want the upgraded directory itself to run an older version. Do not try it,
  also not after a refusal that suggests a command.

### Restore the copy

1. Stop the upgraded controller. On a disposable machine with a service, stop
   it and keep its definition. Do not run any `service` command of the old
   package, because both share one service name.
2. Check the checksum of the published package again and install it into a new
   prefix. Use new, empty directories.

   ```bash
   VERSION=0.2.0   # or 0.1.1
   sha256sum "$WORK/worktree-control-$VERSION.tgz"
   npm install --global --prefix "$WORK/returned/release" "$WORK/worktree-control-$VERSION.tgz"
   BACK="$WORK/returned/release/bin/worktree-control"
   RETURNED=(--data-dir "$WORK/returned/data" --state-dir "$WORK/returned/state")
   mkdir "$WORK/returned/data" "$WORK/returned/state"
   ```

3. Restore by the full path of the backup directory. These releases take no
   `--confirm`.

   ```bash
   "$BACK" backup restore "$WORK/backups/release" "${RETURNED[@]}"
   ```

   It must print `Backup restored.` Do not move or copy this installation
   afterwards. Continue with the section for its version.

### Finish 0.2.0

The restored copy is fenced. The resume is required and ends every old
credential and grant, also those you never revoked.

```bash
"$BACK" auth fence inspect "${RETURNED[@]}" > "$WORK/answers/returned.json" 2>&1
jq '{code, schemaVersion, preflight}' "$WORK/answers/returned.json"
"$BACK" auth fence resume --expect "$(jq -er .preflight "$WORK/answers/returned.json")" --mode token "${RETURNED[@]}"
"$BACK" auth token generate "${RETURNED[@]}"
"$BACK" identity recover-owner "${RETURNED[@]}"
```

Expect `security_fence_recovery_required` and schema 49 from the inspection. The
resume must report `quarantined: true`. The last two commands each print a secret
once. Store both privately, then
[put the ledger back](#put-the-schedule-ledger-back).

### Finish 0.1.1

**`0.1.1` has no fence. Every credential in the backup works again, including
those you revoked later.** Keep the copy offline until you have ended them.

1. Replace the installation token. Paste the new one at the prompt, which does
   not show it. These commands accept it as the owner credential.

   ```bash
   "$BACK" auth token rotate "${RETURNED[@]}"
   read -rsp "Installation token " WORKTREE_CONTROL_OWNER_TOKEN && export WORKTREE_CONTROL_OWNER_TOKEN
   ```

2. List the agents and the tokens of each, and revoke every active token.

   ```bash
   "$BACK" identity list-agents "${RETURNED[@]}"
   "$BACK" identity list-agent-tokens --principal-id AGENT_ID "${RETURNED[@]}"
   "$BACK" identity revoke-token --credential-id CREDENTIAL_ID "${RETURNED[@]}"
   ```

3. Revoke each owner session with the same `revoke-token` command and the IDs you
   recorded.
4. Run `unset WORKTREE_CONTROL_OWNER_TOKEN`.

`0.1.1` cannot list owner sessions, and one created without a lifetime never
expires. If you cannot account for all of them, do not start this copy.

### Put the schedule ledger back

No restore brings the ledger back. Copy one file before the first start.

| Situation | File to copy |
| --- | --- |
| You saved it with the release backup | `$WORK/backups/user-schedules.release.json` |
| Not saved, and the integration build never started | `$LEDGER/user-schedules.json` |
| Not saved, and it has started | `$LEDGER/user-schedules.format-2.json` for `0.2.0`, `format-1` for `0.1.1` |
| There never was a ledger | none |

If a file is missing for any other reason, stop. Do not use the current
`user-schedules.json` of a started integration build, and do not write one by
hand.

```bash
TARGET="$WORK/returned/data/state.sqlite3.backup-operations"
install -d -m 700 "$TARGET"
test ! -e "$TARGET/user-schedules.json" &&
  install -m 600 "$WORK/backups/user-schedules.release.json" "$TARGET/user-schedules.json"
```

In `0.2.0` the schedules come back as records, their runs are refused as
`forbidden`, and only the new owner session sees them. Bringing a ledger back to
`0.1.1` has not been tested. Files exported after the backup stay on disk, and
the old release does not know them. Before you enable any `--user-backup-*`
option, make sure that the two installations do not share a target directory,
because each deletes files that the other still lists.

### Start the returned copy

```bash
"$BACK" start --host 127.0.0.1 --port 48031 --mcp-port 48032 --no-open "${RETURNED[@]}"
```

Check an old thread, an attachment and the old project ID. Check that a token
from before the return is refused, and that a later record is absent. The copy
lists the same repositories and development ports as the upgraded installation,
so never run both at once. Its MCP address is `/mcp` again. Create agent tokens
and grants anew. Keep the backups, both ledgers and the upgraded directories
until you no longer need either side.

### What has been tested

Installed packages on Linux x64, with small synthetic databases and a build of
this branch that is not a release, covered the following.

- Upgrades from `0.1.0`, `0.1.1` and `0.2.0`. The mapping decisions covered one
  accepted link and one new project.
- `0.2.0` in `token` and `open` mode, and its live and expired claims.
- Killing `upgrade apply` during the backup copy, the rehearsal copy and the
  rehearsal transaction, then applying the same plan. In one further case
  `0.2.0` continued on its own database.
- The returns marked "Yes" above, started in the foreground. The ledger was
  brought back only after an ID repair, from the files in the upgraded
  installation.

Not covered by these package runs are real data, accepted bindings, `isolate`
entries, a `legacy` conversion, `better-auth`, loss of power, a kill after the
fence changed, a renamed data directory, a user service installed beside a returned copy, and the
untested returns named above. Treat each as unknown, not as supported.
