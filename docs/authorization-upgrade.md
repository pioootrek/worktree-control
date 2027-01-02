---
audience: "operators rehearsing the unreleased authorization upgrade on disposable data"
last_reviewed: "2027-01-02"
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

The upgrade has no downgrade in place. Four commands of the integration build
make changes that you cannot take back on that installation.

| Command | What it makes final |
| --- | --- |
| `auth fence establish` | A `0.1.x` database moves to schema 64 |
| `auth fence resume` | The database moves to schema 64 and every credential and grant ends |
| `project-ids apply` | Knowledge project IDs change, even while the schema stays at 49 |
| `upgrade apply` | The old authorization model is reset |

After you have run any of them, do not run an older version on that
installation, also when the command failed or was cut off. The one tested
exception is an `upgrade apply` killed while it copied its rehearsal. It needs
[proof that nothing changed](#keep-using-020-instead).

## Before you start

You need Linux, `bash`, Node.js 22 or newer, npm, `jq` and the GNU core tools.

### Set the paths

Work as a throwaway OS user, or in a throwaway VM or container, that cannot
reach a live installation. Run this check first in every shell that you use for
this guide. It must print `Ready`.

```bash
[[ ! -v XDG_DATA_HOME && ! -v XDG_STATE_HOME && ! -v XDG_CONFIG_HOME &&
  -z "${!WORKTREE_CONTROL_*}${!WORKTREE_SWITCHER_*}" ]] && echo Ready
```

If it prints nothing, stop and use another user or machine. These variables can
point to an installation outside the usual directories. An empty `XDG` value
counts too, because it selects the current directory. Do not unset them or
change `HOME` to pass the check. That would only hide the installation.

Then look for an installation in the usual places, once. Every line must say
that the file does not exist. If one exists, you are in the wrong place.

```bash
ls -d "$HOME"/.local/{share,state}/worktree-{control,switcher} \
  "$HOME"/.config/systemd/user/worktree-{control,switcher}.service
```

Set these values in every shell after its check. They keep each package in its
own prefix and the backups outside the data directory.

```bash
umask 077
WORK="$HOME/wtc-rehearsal"
OLD="$WORK/release/bin/worktree-control"
NEW="$WORK/candidate/bin/worktree-control"
SOURCE=(--data-dir "$WORK/source/data" --state-dir "$WORK/source/state")
LEDGER="$WORK/source/data/state.sqlite3.backup-operations"
```

Create the directories once.

```bash
mkdir "$WORK" && mkdir "$WORK/source" "$WORK/backups" "$WORK/answers"
```

If `mkdir` fails because the directory exists, choose another `WORK`. Never
reuse one. No parent of `$WORK` may be writable by group or others. Keep the path
short, because the state directory holds a Unix socket.

Pass the `SOURCE` paths to **every** controller command on the source. When
you [return to an older release](#return-to-a-previous-release), use
`"$BACK"` and the `RETURNED` paths for the separate copy. A command without
explicit paths uses the default installation of this OS user.

This guide uses two prefixes, and neither is on `PATH`. Linked pages write a bare
`worktree-control`, which would fail or run another installed version. For
commands on the source, substitute `"$OLD"` through the release backup and
file inventory, then `"$NEW"` from the first fence inspection onwards.
Append `"${SOURCE[@]}"` in both cases.

The [one-prefix procedure](authentication.md#upgrade-an-installation-from-020) is
a separate way to upgrade. Do not run its steps on this source, except where this
guide names one.

Save answers with `> file 2>&1`, as shown below. With `>` or a pipe alone, an
interactive terminal still gets the answer and the file stays empty. Check the
exit code each time. An error is saved to the same file. Names and IDs in an
answer come from stored data, so print them with `jq -a` and not with `jq -r`.

### Choose the artifacts

Identify each package by its checksum. The integration build also reports
version `0.2.0`, so `--version` cannot tell it from the release.

**Do not probe an unknown version with help or version flags.** In `0.1.0`,
`--help` and `--version` select `start`, and `service install --help` can
install a service.

| Release | Schema | SHA-256 of the npm tarball |
| --- | --- | --- |
| `0.1.0` | 28 | `070df41355923360be21495b84838543f3d29f62e5c15a3842aa006d423e9f3f` |
| `0.1.1` | 28 | `f6ddd1216a285d083055c15cafc117a7d2a621c5c0414491596180f152cb5c48` |
| `0.2.0` | 49 | `d48e297a26174ca350a9e8ac1171f36dbc0420fa19d59dcffef6ac18af06e6d5` |

Set the version and its checksum from the table, then download the package. The
last command installs it only if the checksum matches.

```bash
VERSION=0.2.0
SHA256=d48e297a26174ca350a9e8ac1171f36dbc0420fa19d59dcffef6ac18af06e6d5
(cd "$WORK" && npm pack "worktree-control@$VERSION" --ignore-scripts)
```

```bash
echo "$SHA256  $WORK/worktree-control-$VERSION.tgz" | sha256sum --check - &&
  npm install --global --prefix "$WORK/release" "$WORK/worktree-control-$VERSION.tgz"
```

[Build the integration package](authentication.md#upgrade-an-installation-from-020)
with step 1 of that section, from a clean checkout. Check it where it was built,
and write down the commit and the checksum.

```bash
BUILD=/path/to/checkout/dist/package-trial/worktree-control-0.2.0.tgz
(cd "$(dirname "$BUILD")" && sha256sum --check SHA256SUMS) && sha256sum "$BUILD"
```

Stop if the check fails or if the checksum is one from the table. Otherwise
paste the one you wrote down and install.

Keep the original tarball. Repacking the same files with different permissions
can change the checksum. Keep `umask 077` for the private rehearsal files.

```bash
BUILD_SHA256=PASTE_THE_CHECKSUM
echo "$BUILD_SHA256  $BUILD" | sha256sum --check - &&
  npm install --global --prefix "$WORK/candidate" "$BUILD"
```

### Create the synthetic source

For `0.1.0`, first run `"$OLD" auth token generate "${SOURCE[@]}"`. For
`0.1.1` and `0.2.0`, run the first start in an interactive terminal so the
controller can print the installation token once. Keep the token private.

```bash
"$OLD" start --host 127.0.0.1 --port 47931 --mcp-port 47932 --no-open "${SOURCE[@]}"
```

Add invented projects, Knowledge records, an attachment and whatever else you
want to follow through the upgrade. For a service rehearsal, now
[install the release as a user service](#use-a-service-on-a-disposable-machine).

### Record what you will have to restore

The upgrade revokes every agent token, worker token, owner session and old
grant. While the release still runs, write down the following.

- The output of `"$OLD" auth status "${SOURCE[@]}"`, which names the mode. This
  command also works while the controller runs.
- Which person and agent needs which project, and with what rights. You can list
  the agents and their grants [after the stop](#stop-and-back-up-with-the-release).
- The IDs of owner sessions. In a token `wts_<id>_<secret>` the ID is the middle
  part. You need them to return to `0.1.1`, which cannot list them.
- The startup options, service drop-ins, MCP clients, workers and export
  schedules.
- In account mode, record the configured provider path and keep its directory.
- For each worker, keep the provisioning files private and record the broker
  project, local registration, allowed presets and worker ID.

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

1. Stop the controller. In the foreground, press `Ctrl-C` in its terminal and
   wait for the process to exit. If you installed a service,
   [disable it and verify the stop](#keep-the-service-offline) before making any
   copies. For that service, `"$OLD" service status "${SOURCE[@]}"` must
   say `inactive/dead`.

   `service status` describes only the user service. Without one it says
   `not installed`, even while a foreground controller runs. In both cases, check
   that the lock file is gone.

   ```bash
   ls "$WORK/source/state/controller.lock"   # must not exist
   ```

   If it exists, a controller or a command may still run. Do not delete the file.
   [Check for a running process](authentication.md#a-start-refused-by-a-lock-file)
   before continuing. After an abrupt stop, the release can reclaim a stale
   lock on the next offline command. Stop if you cannot identify the owner
   or the command refuses the lock.
2. List the agents and their grants for your notes. This step is optional and
   depends on a credential that you already have.

   | Mode | Credential |
   | --- | --- |
   | `open` | None. Skip the prompt |
   | `token` | The installation token or an active owner session |
   | `legacy` or `better-auth` | An active owner session |

   If you lack it, skip this step. Do not run `identity bootstrap-owner` or
   `identity recover-owner` to get one, because both change the source. Paste the
   credential at the prompt, which does not show it.

   ```bash
   read -rsp "Owner credential " WORKTREE_CONTROL_OWNER_TOKEN && export WORKTREE_CONTROL_OWNER_TOKEN
   ```

   ```bash
   "$OLD" identity list-agents "${SOURCE[@]}"
   ```

   Repeat the next command with the ID of each agent.

   ```bash
   "$OLD" identity list-knowledge-grants --principal-id AGENT_ID "${SOURCE[@]}"
   ```

   ```bash
   unset WORKTREE_CONTROL_OWNER_TOKEN
   ```

   These commands fail while a foreground controller holds the lock. They also
   record when a session was last used, so run them before the backup and the file
   list.
3. Create the release backup.

   ```bash
   "$OLD" backup create "$WORK/backups/release" "${SOURCE[@]}"
   ```

   The command must print a manifest with the schema from the table. Stop on
   `backup_failed` and fix the directory or the free space.
4. Copy the export schedule ledger, which is a separate file beside the
   database.

   ```bash
   install -m 600 "$LEDGER/user-schedules.json" "$WORK/backups/user-schedules.release.json"
   jq -a '.payload.format' "$WORK/backups/user-schedules.release.json"
   ```

   The format must be `2` for all three releases. They write this file at every
   start, also without any schedule. If it is missing and the source has ever
   been started, stop and find out why. Only a source that was never started has
   none, and then write that down in your notes.
5. For a `0.2.0` source, list its files with their permissions and checksums
   before the first command of the integration build. Without this list you
   cannot [keep using 0.2.0](#keep-using-020-instead) later.

   ```bash
   list_source() (
     set -o pipefail
     cd "$WORK/source" || exit 1
     skip=(! -path ./data/state.sqlite3-shm ! '(' -path ./data/state.sqlite3-wal -empty ')')
     find . "${skip[@]}" -printf '%y %m %p\n' | LC_ALL=C sort || exit 1
     find . -type f "${skip[@]}" -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
   )
   list_source > "$WORK/answers/files.before" && echo Ready
   ```

   Stop unless the command prints `Ready`. A partial list cannot establish
   that the files stayed unchanged.

The backup, the ledger and the list belong together. If the release runs again,
also for a single `auth` or `identity` command, create all of them again under
new names. Use those names throughout the remaining steps. Keep all three as
private as the database. Nothing deletes them for you.

### Check the security fence

The fence is the private record beside the database that detects a rolled back or
copied database.

```bash
"$NEW" auth fence inspect "${SOURCE[@]}" > "$WORK/answers/fence.json" 2>&1
jq -a '{code, trusted, establishmentAllowed, schemaVersion, nextStep, preflight}' "$WORK/answers/fence.json"
```

| Source | Answer you need | Continue with |
| --- | --- | --- |
| `0.2.0` | `security_fence_current`, `trusted: true`, schema 49, `nextStep: "upgrade inspect"` | [Review the plan](#review-the-plan) |
| `0.1.0` or `0.1.1` | `security_fence_establishment_required`, `establishmentAllowed: true`, schema 28, `nextStep: "auth fence establish"` | Establish the fence below |
| Any, with `security_fence_recovery_required` | none | Stop and read below |

**Establish only an installation that was never upgraded before.** An old copy
without its fence record looks the same, and establishing it would revive
credentials revoked since. For a true `0.1.x` source, run this check. It must
end with `Ready`.

```bash
FENCE_HASH=""
test -f "$WORK/backups/release/manifest.json" &&
  FENCE_HASH="$(jq -er 'select(.establishmentAllowed == true and .schemaVersion == 28 and .nextStep == "auth fence establish") | .preflight' "$WORK/answers/fence.json")" &&
  echo Ready
```

Then establish the fence. Without a passed check, the command does not run.

```bash
"$NEW" auth fence establish --expect "${FENCE_HASH:?run the check first}" \
  --backup-dir "$WORK/backups/establish" "${SOURCE[@]}"
```

It must report `security_fence_current`, `changed: true`, schema 64 and
`nextStep: "upgrade inspect"`. The printed `backup` is named
`pre-establishment-v28-<UUID>`. Keep it. It is a way back to `0.1.1`, and the
later backups of this installation are not.

**Do not resume out of habit.** On a first inspection,
`security_fence_recovery_required` means that the installation was copied,
moved, restored or not stopped cleanly. Find out which. `auth fence resume` is
valid there only if `nextStep` names it, and it ends every credential and grant
and moves the database to schema 64. If you accept that, follow
[When the fence asks for a resume](#when-the-fence-asks-for-a-resume).

Any other answer needs its own page before you go on.

- `resolve the operator ID collision` is described in
  [Operator ID collisions](authentication.md#operator-id-collisions).
- `resolve the owner continuity failure` is described in
  [Unsupported account IDs](authentication.md#unsupported-account-ids).
- `upgrade_history_unrecognized` and `upgrade_intermediate_schema` mean a
  database from [an earlier integration build](authentication.md#databases-from-earlier-integration-builds).

## Review the plan

`upgrade inspect` changes no stored data. When an upgrade is possible, it writes
a plan beside the database and prints its hash. `upgrade apply` runs exactly the
plan whose hash you give it. It takes no decisions file.

### First inspection

Use the **current** mode. After a successful fence resume, use the mode you
chose there and remove `convertLegacyTo` from any saved decisions.

For a `token`, `open` or `better-auth` installation, inspect without decisions.

```bash
"$NEW" upgrade inspect "${SOURCE[@]}" > "$WORK/answers/inspect-1.json" 2>&1
```

For a `legacy` installation, save this as `$WORK/decisions.json` first.
Conversion to `token` is the only way out of `legacy` in this build, and other
modes refuse the key.

```json
{ "convertLegacyTo": "token" }
```

Then inspect with it.

```bash
"$NEW" upgrade inspect --decisions "$WORK/decisions.json" "${SOURCE[@]}" > "$WORK/answers/inspect-1.json" 2>&1
```

Read the result of the command for your mode.

```bash
jq -a '{code, state, nextStep, planHash, details}' "$WORK/answers/inspect-1.json"
```

| Answer | What to do |
| --- | --- |
| `state: "upgrade_needed"`, `nextStep: "upgrade apply"` and a `planHash` | Review it below |
| `state: "upgrade_needed"`, `nextStep: "project-ids inspect"` | Repair the project IDs, then inspect again |
| `state` is `pre_fence` or `fenced` | Go back to [the security fence](#check-the-security-fence) |
| `state: "current"` | Stop. This is not a source that still needs the upgrade |
| `upgrade_mapping_divergent` | Put the named remote identities into `isolate` for now and inspect again, so that you can see their bindings |
| Any other `upgrade_…` code | Stop. Read `details` and the [stop conditions](https://github.com/pioootrek/worktree-control/blob/3810255d01062f56a11cc658466c1cc795a05f1e/docs/architecture.md#stop-conditions) |

### Repair project IDs separately

Skip this unless the inspection asks for it. The repair is a separate one-way
change with its own plan, hash and backup. Stay offline. Read
[Repair the project IDs](authentication.md#repair-the-project-ids) for the rules,
but run the commands below instead of its numbered steps.

1. List the invalid IDs.

   ```bash
   "$NEW" project-ids inspect "${SOURCE[@]}" > "$WORK/answers/ids.json" 2>&1
   jq -a '{preflight, nextOffset, projectIds}' "$WORK/answers/ids.json"
   ```

   If `nextOffset` is not `null`, read each further page with both values from
   the page before.

   ```bash
   "$NEW" project-ids inspect --offset NEXT_OFFSET --expect PREFLIGHT "${SOURCE[@]}"
   ```

2. Write [the mapping file](authentication.md#the-mapping-file) for all of them as
   `$WORK/mapping.json`, then inspect it and
   [read the plan](authentication.md#read-the-plan-then-apply-it).

   ```bash
   "$NEW" project-ids inspect --mapping "$WORK/mapping.json" "${SOURCE[@]}" > "$WORK/answers/repair.json" 2>&1
   jq -a . "$WORK/answers/repair.json"
   ```

3. Run this check after your review. It must end with `Ready`.

   ```bash
   REPAIR_HASH=""
   test -f "$WORK/backups/release/manifest.json" &&
     REPAIR_HASH="$(jq -er 'select(.nextStep == "project-ids apply") | .planHash' "$WORK/answers/repair.json")" &&
     echo Ready
   ```

4. Apply the repair.

   ```bash
   "$NEW" project-ids apply --expect "${REPAIR_HASH:?run the check first}" \
     --backup-dir "$WORK/backups/repair" "${SOURCE[@]}" > "$WORK/answers/repair-apply.json" 2>&1
   jq -a . "$WORK/answers/repair-apply.json"
   ```

It must report `alreadyApplied: false`, the path of its `backup` and
`nextStep: "upgrade inspect"`. For any other result, use
[its recovery table](authentication.md#recover-an-interrupted-repair).

Keep the pre-repair backup. A `pre-project-id-repair-v49-<UUID>` copy can
return the old IDs to `0.2.0`. A repair during a pending schema 64 upgrade
produces a `v64` backup that no release can open. The upgrade's own backup
already has the new IDs. After the repair, do not run `0.2.0` on this
installation again. That includes its `auth fence resume`, even if an error of
`0.2.0` asks for it.

Return to [First inspection](#first-inspection). Do not continue with the
linked procedure. This guide applies the upgrade once, after you approve the
final plan.

### Decide the project mapping

On the first upgrade, the default is a **separate new project** for each
registration and each remote identity. A worker binding alone does not join
them. If a remote identity has bindings that lead to different projects,
inspection stops with `upgrade_mapping_divergent` until you choose consistent
bindings or isolate that identity. An existing link to a Knowledge project
needs approval because an agent could have created it. Review the plan on
each installation.

```bash
jq -a '.review.mapping.registrations[] | {id, name, link, outcome}' "$WORK/answers/inspect-1.json"
jq -a '.review.mapping.remoteIdentities[] | {id, name, bindings, outcome}' "$WORK/answers/inspect-1.json"
```

Take each ID from this output, never from a name or a path. Then choose one
option per row.

| Row | Keep the old relation | Give it a project of its own |
| --- | --- | --- |
| Registration with a `link` | `links`, with its `id` and `link.projectId` | `isolate.registrations` |
| Remote identity with `bindings` | `bindings`, with its `id` and a `registrationId` from its bindings | `isolate.remoteIdentities` |

- Ask the person who owns the project whether the link is right.
  `link.lastChange` names who last changed it, which is not an approval. It is
  `null` when the history has no such entry.
- Accepting and isolating the same row is refused. So is one registration in two
  projects.
- Several bindings of one remote identity are allowed only if their
  registrations end in the same project.
- A `0.1.x` source has no remote identities. Leave those keys out.
- A database that was upgraded once and then resumed also keeps a record of its
  earlier mapping. A row without a decision can then return to that project,
  with `basis: "journal_reuse"`. Use `isolate` if you do not want it.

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

Keep `"convertLegacyTo": "token"` in the same file only if the installation
is still in `legacy` mode. A fence resume has already changed the mode.
Unknown keys are refused.

### Approve the final plan

Save the file as `$WORK/decisions.json` and inspect again. If you need no
decisions, set `DECISIONS=()` instead.

```bash
DECISIONS=(--decisions "$WORK/decisions.json")
"$NEW" upgrade inspect "${DECISIONS[@]}" "${SOURCE[@]}" > "$WORK/answers/inspect.json" 2>&1
```

```bash
jq -a '{state, nextStep, schemaVersion, marker, planHash, decisions}' "$WORK/answers/inspect.json"
jq -a '.review.mapping | (.registrations[], .remoteIdentities[]) | {id, name, outcome}' "$WORK/answers/inspect.json"
jq -a '.review | {authority, accounts, authentication}' "$WORK/answers/inspect.json"
jq -a '.acts[]' "$WORK/answers/inspect.json"
```

Check all of this before you go on.

- Each `outcome.projectId` is the project you want. Accepted links say
  `basis: "accepted_link"` and accepted bindings `basis: "accepted_binding"`.
  You want every `created_project` and every `journal_reuse`.
- `review.authority.reservations` counts the claims that will be released, and
  `review.authority.testRuns` the runs that will be interrupted.
- `review.authority.admin` says whether the one active owner becomes an
  administrator. [Owner accounts at upgrade](authentication.md#owner-accounts-at-upgrade)
  explains the other answers.
- `review.authentication` says `keep` with your mode, or `convert` for `legacy`.

**Use only the hash from the answer you reviewed.** An inspection that prints a
`planHash` replaces the stored plan. So an inspection without your decisions
stores a plan that accepts no link, under another hash. Any other inspection,
also a failed one, leaves an older plan in place, and that plan can still be
applied with its own hash. If anything here is wrong, stop now. The inspection
itself changed no stored data.

### Apply the plan

This check must end with `Ready` and the hash you reviewed.

```bash
PLAN_HASH=""
test -f "$WORK/backups/release/manifest.json" &&
  PLAN_HASH="$(jq -er 'select(.state == "upgrade_needed" and .nextStep == "upgrade apply") | .planHash' "$WORK/answers/inspect.json")" &&
  echo "Ready $PLAN_HASH"
```

Then apply it.

```bash
"$NEW" upgrade apply --expect "${PLAN_HASH:?run the check first}" \
  --backup-dir "$WORK/backups/upgrade" "${SOURCE[@]}" > "$WORK/answers/apply.json" 2>&1
```

```bash
jq -a . "$WORK/answers/apply.json"
```

It must report `state: "current"`, `schemaVersion: 64`, your `planHash` and the
path of its `backup`. For any other result, go to
[After an interruption](#after-an-interruption).

Inspect once more.

```bash
"$NEW" upgrade inspect "${SOURCE[@]}" > "$WORK/answers/applied.json" 2>&1
jq -a '{state, marker, appliedPlan}' "$WORK/answers/applied.json"
```

It must report `state: "current"`, `marker: "complete"` and your hash as
`appliedPlan`.

### Prepare the credential

If you ran `auth fence resume`, go to step 4 of
[the resume procedure](#when-the-fence-asks-for-a-resume). The table below
applies only to an upgrade without a resume.

| Mode before the upgrade | What works now |
| --- | --- |
| `open` | No credential. Clients must send none |
| `token` | The same installation token. Agents lose their `wts_` tokens and use the installation token, which has full authority |
| `legacy`, converted | Nothing until you run `"$NEW" auth token generate "${SOURCE[@]}"`. It prints the token once. Store it in a password manager before the first start |
| `better-auth` | Active accounts keep their passwords and factors. Review roles again and issue new agent tokens. Test a fresh sign-in after replacing the provider |

#### Configure the provider

In `better-auth`, **configure the new provider before the first start**.
Skip these steps in any other mode. Use the same disposable OS user and
`WORK` directory as for the controller.

1. In the checkout that you built the controller from, run only step 1 of
   [Turn on account mode](authentication.md#turn-on-account-mode). Set
   `PROVIDER_DIR="$WORK/provider"` in place of its example path. After
   `pnpm build:auth-provider`, run this and compare the checksum as described
   below before you extract the archive.

   ```bash
   sha256sum dist/private-auth-provider/worktree-control-auth-provider-better-auth-proof-0.0.0.tgz
   ```

   Do not continue with step 2 there. The installation is already in account
   mode.
2. For an existing provider, use the same origin and keep `preserve` to
   retain its signing secret. If the configuration is missing or damaged,
   [restore it](authentication.md#protected-provider-maintenance) first.

   Only if you selected `better-auth` during a fence resume and this
   installation **never had a provider**, use `generate` in place of
   `preserve` below. Set the origin to the HTTPS address users will open.
   If you see `configuration_restore_required`, stop and recover the original
   configuration.

   ```bash
   jq -n --arg module "$WORK/provider/dist/index.js" --arg origin "https://controller.example" \
     '{module: $module, origin: $origin, signingSecret: {kind: "preserve"}}' > "$WORK/provider.json"
   ```

3. Apply it to the stopped installation and check the result.

   ```bash
   "$NEW" auth provider configure --input-file "$WORK/provider.json" "${SOURCE[@]}"
   "$NEW" auth provider status "${SOURCE[@]}"
   ```

   The first command must report `configured: true`. The second must report
   `configuration: "valid"`. After a fence resume, continue with `account list`
   in [step 4](#when-the-fence-asks-for-a-resume) to restore access.
   For an ordinary upgrade, continue at [Start and check](#start-and-check).

Both provider archives have the same filename. Stop if the replacement tarball
has SHA-256 `a8262b7b2dabef296b0171ac4e748ddcbf6c886615974e68b4b300d68e6139cc`.
That is the [0.2.0 provider](authentication.md#the-optional-provider-artifact).
It can pass startup checks even though enrollment and recovery fail.

**Do not count on the upgrade to sign people out.** In the installed trial,
both session cookies issued by `0.2.0` still worked after the upgrade. The
former owner had administrator permissions. The other person could sign in
but saw no projects. Check the new roles even for people who stayed signed in.

### Start and check

If you disabled a user service, [refresh that service](#refresh-the-service-after-the-upgrade)
and skip the foreground start below. Use its configured MCP port for the checks.
Otherwise start one foreground controller on separate ports, without any
`--user-backup-*` option yet.

```bash
"$NEW" start --host 127.0.0.1 --port 47931 --mcp-port 47932 --no-open "${SOURCE[@]}"
```

In `better-auth`, add your `--public-url`. For a Vault, set the same key file as
before.

In a second shell with the same values, run these.

```bash
"$NEW" auth status "${SOURCE[@]}"
"$NEW" projects list "${SOURCE[@]}"
"$NEW" config mcp --mcp-port 47932 "${SOURCE[@]}"
```

Check the mode and compare the projects and registrations with the approved
plan. Repeat this with each `nextCursor` until it is `null`.

```bash
"$NEW" projects list --cursor CURSOR "${SOURCE[@]}"
```

If a project has `registrationsTruncated: true`, run this with the last
`registrationId` you saw for that project. Repeat until the flag is false.

```bash
"$NEW" projects status PROJECT_ID --compact --after-registration-id REGISTRATION_ID "${SOURCE[@]}"
```

Open a Knowledge thread and an attachment. Check that an old agent token is
refused. Stop and start once more, and read the same thread again.

### Use a service on a disposable machine

Both packages control the same user service, even with separate data paths.
These steps use the standard Linux systemd user unit, a `0.2.0` source in
`token` mode and two package prefixes. For a replacement in the same prefix,
follow the [separate procedure](authentication.md#upgrade-an-installation-from-020).

After the first interactive start, stop the foreground controller with `Ctrl-C`
and wait for it to exit. Check both unit names as the disposable OS user.

```bash
systemctl --user show -p LoadState worktree-control.service worktree-switcher.service
```

Continue only if both report `LoadState=not-found`. If the user manager is
unavailable or either service exists, leave it alone. Otherwise install the
release, which starts and enables the service.

```bash
"$OLD" service install --host 127.0.0.1 --port 47931 --mcp-port 47932 "${SOURCE[@]}"
systemctl --user is-enabled worktree-control.service   # enabled
"$OLD" service status "${SOURCE[@]}"                    # active/running
```

Return to [recording what to restore](#record-what-you-will-have-to-restore).

#### Keep the service offline

A stopped service can start again at login or reboot. Before backup or return,
inspect the unit as the installation's OS user.

```bash
systemctl --user cat worktree-control.service
systemctl --user show worktree-control.service -p FragmentPath -p DropInPaths -p NeedDaemonReload
```

Check the unit file, the controller executable in `ExecStart`, its options and
the absolute paths to the data and state directories. In the two-prefix
rehearsal, the controller is under `$WORK/release` before the upgrade and
`$WORK/candidate` after a successful refresh. **After a failed refresh, either
prefix is possible.** Both must use the same `SOURCE` paths.

Leave an unrelated unit alone. Once you identify this installation's unit,
disable autostart and stop it immediately. Do this even if a failed refresh
put the release definition back.

```bash
systemctl --user disable --now worktree-control.service
systemctl --user is-enabled worktree-control.service   # disabled, exit 1
systemctl --user is-active worktree-control.service    # inactive, exit 3
```

Run the checks separately. The two nonzero exits shown here are expected.
Check the words too. A failed unit can also give exit 3. If you see `failed`,
[clear the failure after fixing its cause](#clear-a-service-failure) and
repeat the checks. Continue only with both `disabled` and `inactive`. Leave
the unit file in place.
Stop the rehearsal if the manager needs a reload, there are drop-ins or other
ways to start the unit, or you cannot verify the settings.

#### Refresh the service after the upgrade

After the upgrade reports `current`, check again that the service is disabled
and inactive. Preview the definition with the new package.

```bash
"$NEW" service install --print "${SOURCE[@]}"
```

The new `ExecStart` must name the executable below `$WORK/candidate` and the same
two `SOURCE` paths, and the listed changes must be ones you want. Only then
refresh the definition. This also starts and enables the service.

```bash
"$NEW" service install --refresh "${SOURCE[@]}"
```

After a successful refresh, check readiness before reconnecting clients.

#### Check service readiness

Verify that the definition names the new build and the service is enabled.
It starts at the next login, or at boot with
[lingering](user-service.md#linux-login-sessions-and-linger). The unit can
briefly appear active before startup fails. Run the checks twice, about ten
seconds apart. Look for `active`, the same controller PID and a `Dashboard:`
line both times. A project list alone can come from an offline command.

```bash
systemctl --user cat worktree-control.service
systemctl --user is-enabled worktree-control.service   # enabled
systemctl --user is-active worktree-control.service    # active
"$NEW" service status "${SOURCE[@]}"
```

If the service does not become ready, [keep it offline](#keep-the-service-offline)
and follow the steps below.

#### If the refresh fails

**Do not start or enable the service.** A failed refresh can restore the old
definition. In a separate prefix that can point to the release, which must
never run on upgraded data. The error alone does not tell you what is running.

```bash
systemctl --user cat worktree-control.service
systemctl --user is-enabled worktree-control.service
systemctl --user is-active worktree-control.service
```

If the unit is enabled or active, [disable and stop it](#keep-the-service-offline)
after verifying its identity. Clear any failure as described below. Once the
unit is disabled and inactive, repeat the preview and refresh with the new
package.

#### Clear a service failure

Read the latest failure in `journalctl --user -u worktree-control.service`
and fix the cause, such as an occupied port. Only if `is-active` still reports
`failed`, clear the failure and start counter before retrying. An inactive
unit may already be unloaded.

```bash
systemctl --user reset-failed worktree-control.service
```

Check for `disabled` and `inactive` again before resuming the interrupted step.
Clearing a failure does not start the service.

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
  [the credential for your mode](authentication.md#change-the-client). Update
  [tool names and arguments](authorization-mcp-migration.md) and acquire new
  claims for the registrations you need.
- **Scripts.** Look up each [HTTP route and request](authorization-http-migration.md)
  or [CLI command and environment variable](authorization-cli-migration.md).
  Check which identity performs the operation before retrying a write.
- **Workers.** Upgrade the broker and each worker as separate installations with
  this guide. On the running broker,
  [register each worker for each project](https://github.com/pioootrek/worktree-control/blob/3810255d01062f56a11cc658466c1cc795a05f1e/docs/remote-verification-plan.md#upgrade-an-existing-worker-integration-branch).
  Use the broker's project ID for `mappings[].projectId` on the worker. Keep
  `localProjectId` set to the worker's local registration ID. Before starting
  the worker, remove `tokenFile` for an `open` broker or replace its contents
  with the registered agent account's token for `better-auth`. For `token`
  mode, the file must hold the broker's installation token, which gives the
  worker full authority over the broker.
  Cancelled work has to be submitted again.
- **Export schedules.** The first start suspends each enabled schedule as
  `upgraded` and keeps the old ledger as `user-schedules.format-<n>.json`.
  [Resume or replace them](../README.md#upgrading-from-an-earlier-version) one by
  one. After an ID repair, save each with the new project ID.

## After an interruption

Do not start any controller. Do not delete or edit the database, its `-wal`
file, the plan, the backups or anything in `state.sqlite3.security`. Check that
no command still runs, then ask for the state, with the same `DECISIONS` as for
the plan you approved. In a new shell, set `DECISIONS` again first. If it is
missing, the command inspects without your decisions.

```bash
"$NEW" upgrade inspect "${DECISIONS[@]}" "${SOURCE[@]}" > "$WORK/answers/after.json" 2>&1
jq -a '{code, state, nextStep, schemaVersion, marker, preflight, planHash, appliedPlan, details}' "$WORK/answers/after.json"
```

The answer describes the installation now. It does not approve the next change.
Before each change, run the check that belongs to it in this guide.

| Answer | Meaning | Next |
| --- | --- | --- |
| `current`, `appliedPlan` is your hash | The upgrade finished | Continue at [Prepare the credential](#prepare-the-credential) |
| `current`, another or no `appliedPlan` | This is not the upgrade you approved | Stop and keep everything |
| `upgrade_needed`, `nextStep: "upgrade apply"`, the same `planHash` and `preflight` as in `inspect.json` | The database is still the one you reviewed | Fix the cause and repeat the same `upgrade apply` |
| `upgrade_needed`, another `planHash` | The database or the decisions changed | Review the new plan before you apply it |
| `pre_fence`, `nextStep: "auth fence establish"` | The fence was not established | [Inspect the fence](#check-the-security-fence) and run its check again |
| `fenced`, `nextStep: "auth fence resume"` | A change started and its result needs recovery | [Resume](#when-the-fence-asks-for-a-resume) |
| `fenced`, `nextStep: "start the controller"` | A normal write of an upgraded installation was cut off | If you had already finished the upgrade, start `"$NEW"` once. Do not resume |
| `upgrade_owner_running` | A controller or command still runs | Stop it. See [lock files](authentication.md#a-start-refused-by-a-lock-file) |
| `upgrade_restore_unfinished` | A restore was cut off | Run `"$NEW" auth fence inspect "${SOURCE[@]}"`, which finishes it, then follow its `nextStep` |
| Anything else | Not covered here | Stop and keep everything |

For an interrupted repair, use
[its own recovery table](authentication.md#recover-an-interrupted-repair) with
`"$NEW"` and the `SOURCE` paths. If it asks for a resume, run only the fence
commands [below](#when-the-fence-asks-for-a-resume), then go back to that table.
Once the repair is stored, return to [First inspection](#first-inspection)
with the current mode, even after a resume. The earlier inspection stopped
before you could [decide the project mapping](#decide-the-project-mapping).

If only the output of a finished upgrade was lost, repeating the same
`upgrade apply` reports `alreadyApplied: true` and changes nothing.

### Errors before any change

After these errors the database, its fence and the credentials are unchanged. No
resume is needed.

- **`upgrade_backup_failed`.** Fix what
  [`backupCategory`](authentication.md#why-a-backup-failed) names and repeat the
  same hash. A hidden `.partial-` directory is not a backup. Never restore it.
- **`upgrade_rehearsal_failed`.** Fix what `details` names, inspect again and
  review the plan before you apply its hash. Repeating it unchanged usually fails
  again. For `io`, [check the backup location and contents](authentication.md#rehearsal-before-the-database-is-fenced)
  as well as the database volume. A failed read or checksum check can give
  this result. The next attempt creates a new backup.
  A `storage` finding means that `state.sqlite3.rehearsal` holds something
  the command does not recognize.
  [Move it away](authentication.md#rehearsal-before-the-database-is-fenced), do
  not delete it.
- **`upgrade_witness_unchanged`.** Repeat the same hash.
- **`upgrade_base_changed`, `upgrade_plan_mismatch`, `upgrade_plan_missing`,
  `upgrade_plan_invalid`, `upgrade_plan_foreign` or `upgrade_step_mismatch`.**
  The plan is out of date or is not the one you named. Inspect and review again.
  Never reuse the old hash.
- **`security_fence_backup_failed` or `security_fence_rehearsal_failed`.** Fix
  the cause, then [inspect the fence](#check-the-security-fence) and run its
  check again.

### Keep using 0.2.0 instead

Usually, fix the cause and try the new build again, or make a
[separate copy of 0.2.0](#return-to-a-previous-release). Going on with `0.2.0` on
the same installation was tested for one case only, an `upgrade apply` killed
while it copied its rehearsal. Schema 49 and an absent marker do not prove that
case. You need all of this.

- The source was `0.2.0` in `token` mode. You ran no repair or resume. No upgrade
  ever finished, and you never started the integration controller on it.
- The apply was killed and gave no answer.
- You saved `files.before` before the first command of the integration build,
  and `0.2.0` has not run since.
- The inspection under [After an interruption](#after-an-interruption) was the
  last command. It also removes the locks of the killed command, which `0.2.0`
  cannot always recognize.

This check must print `true`. It compares that inspection with the plan you
approved.

```bash
jq -e --slurpfile plan "$WORK/answers/inspect.json" \
  '.state == "upgrade_needed" and .schemaVersion == 49 and .marker == "absent"
   and .planHash == $plan[0].planHash and .preflight == $plan[0].preflight' "$WORK/answers/after.json"
```

Then list the files again, with `list_source` from
[the backup step](#stop-and-back-up-with-the-release), and compare. In a new
shell, define the function again but do not overwrite `files.before`.

```bash
list_source > "$WORK/answers/files.after" &&
  diff "$WORK/answers/files.before" "$WORK/answers/files.after"
```

Stop if listing fails. The expected `diff` exit code is 1. The comparison
must show exactly these eight added lines and nothing removed or
changed. The three checksums differ from run to run. A `.lock` file is one line
too many.

```text
d 700 ./data/state.sqlite3.rehearsal
d 700 ./data/state.sqlite3.upgrade
f 600 ./data/state.sqlite3.rehearsal/rehearsal.json
f 600 ./data/state.sqlite3.rehearsal/state.sqlite3
f 600 ./data/state.sqlite3.upgrade/plan.json
<checksum>  ./data/state.sqlite3.rehearsal/rehearsal.json
<checksum>  ./data/state.sqlite3.rehearsal/state.sqlite3
<checksum>  ./data/state.sqlite3.upgrade/plan.json
```

If anything differs, or you lack one of these proofs, do not start `0.2.0` here.
If all of it holds, start it in the foreground with the same paths. Leave any
user service disabled.

```bash
"$OLD" start --host 127.0.0.1 --port 47931 --mcp-port 47932 --no-open "${SOURCE[@]}"
```

Leave the added files where they are. Before you try the upgrade again, stop
`0.2.0`, repeat [the backup step](#stop-and-back-up-with-the-release) and begin
with a new inspection. The old plan and the old backup are out of date.

### When the fence asks for a resume

This is the expected way on after `upgrade_outcome_uncertain` and
`upgrade_source_changed`. `committed: true` in the failed answer proves that the
change was stored. Without it, assume nothing.

**Resume costs all access.** It revokes every credential, grant and role,
releases all claims, cancels remote work, removes the installation token, and in
`better-auth` also deletes passwords, sessions and second factors. Projects,
accounts, Knowledge and history stay. It also moves the database to schema 64,
so later backups cannot go back to `0.2.0`.

```bash
"$NEW" auth fence inspect "${SOURCE[@]}" > "$WORK/answers/fence-2.json" 2>&1
jq -a '{code, nextStep, schemaVersion, preflight, witness}' "$WORK/answers/fence-2.json"
```

This check must end with `Ready`.

```bash
RESUME_HASH=""
test -f "$WORK/backups/release/manifest.json" &&
  RESUME_HASH="$(jq -er 'select(.nextStep == "auth fence resume") | .preflight' "$WORK/answers/fence-2.json")" &&
  echo Ready
```

Choose `token`, `open` or `better-auth`, then resume. `open` removes all sign-in,
so never pick it just to get past an error.

```bash
"$NEW" auth fence resume --expect "${RESUME_HASH:?run the check first}" --mode token "${SOURCE[@]}"
```

1. Remove `convertLegacyTo` from the decisions file if present. The resume has
   already set the mode.
2. Inspect with the remaining decisions. Set
   `DECISIONS=(--decisions "$WORK/decisions.json")` if you have any,
   or `DECISIONS=()` otherwise.

   ```bash
   "$NEW" upgrade inspect "${DECISIONS[@]}" "${SOURCE[@]}" > "$WORK/answers/inspect-1.json" 2>&1
   jq -a '{code, state, nextStep, planHash, details}' "$WORK/answers/inspect-1.json"
   ```

   If it reports `current`, skip to step 4. For any answer other than
   `upgrade_needed` with `nextStep: "upgrade apply"` and a plan hash, follow
   the [first inspection table](#first-inspection) before going further.
3. [Decide the project mapping](#decide-the-project-mapping) using this new
   inspection. [Review the final plan](#approve-the-final-plan), including
   each `journal_reuse`, and apply its new hash.
4. Only now create credentials, because the apply revokes them. In `token` mode
   run `"$NEW" auth token generate "${SOURCE[@]}"`. In `better-auth`
   first [configure the provider](#configure-the-provider). Run
   `"$NEW" account list "${SOURCE[@]}"` and [check every page](authentication.md#use-the-cli).
   Reuse existing accounts. For each person who needs a new account, run
   `"$NEW" account create human "${SOURCE[@]}"` and save `account.accountId`.
   Then [enroll or recover each person](authentication.md#enroll-or-recover-a-human-account-integration-branch)
   and [grant roles](authentication.md#manage-roles-integration-branch).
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

1. Stop the upgraded controller. In the foreground, press `Ctrl-C` and wait for
   the process to exit. For a service,
   [disable it and verify the stop](#keep-the-service-offline) and check that
   `"$NEW" service status "${SOURCE[@]}"` says `inactive/dead`. It tells you
   nothing about a foreground controller. Keep the definition and leave the
   service disabled throughout the return. Never run a `service` command of
   the returned package. It would act on the same unit.
2. Set the version and its checksum from
   [the table](#choose-the-artifacts), and the new paths.

   ```bash
   VERSION=0.2.0
   SHA256=d48e297a26174ca350a9e8ac1171f36dbc0420fa19d59dcffef6ac18af06e6d5
   COPY="$WORK/returned"
   BACK="$COPY/release/bin/worktree-control"
   RETURNED=(--data-dir "$COPY/data" --state-dir "$COPY/state")
   ```

3. Check the published package again and install it into a new prefix. If
   `$COPY` exists from an earlier attempt, choose another name and run the block
   above again.

   ```bash
   echo "$SHA256  $WORK/worktree-control-$VERSION.tgz" | sha256sum --check - &&
     mkdir "$COPY" && mkdir "$COPY/data" "$COPY/state" &&
     npm install --global --prefix "$COPY/release" "$WORK/worktree-control-$VERSION.tgz"
   ```

4. Restore by the full path of the backup directory. These releases take no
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
BACK_HASH="$(jq -er 'select(.code == "security_fence_recovery_required" and .schemaVersion == 49) | .preflight' "$WORK/answers/returned.json")" &&
  echo Ready
```

If this does not end with `Ready`, stop. Otherwise resume.

```bash
"$BACK" auth fence resume --expect "${BACK_HASH:?run the check first}" --mode token "${RETURNED[@]}"
```

It must report `quarantined: true`. Only then create a new installation token.

```bash
"$BACK" auth token generate "${RETURNED[@]}"
```

Store the token privately. Check the owner in the stopped copy.

```bash
"$BACK" auth provider status "${RETURNED[@]}"
```

Only if `owner.state` is `single` and `owner.principal.status` is `active`,
recover a session for that owner.

```bash
"$BACK" identity recover-owner "${RETURNED[@]}"
```

If `owner.state` is `none`, skip recovery. The installation token alone works.
To add a first owner in this case, run the following optional command while
the copy is stopped. For an ambiguous or inactive owner, stop and investigate
before attempting either identity command.

```bash
"$BACK" identity bootstrap-owner --label "Owner" "${RETURNED[@]}"
```

Each identity command prints a session token once on success. Store it
privately, then [put the ledger back](#put-the-schedule-ledger-back).

### Finish 0.1.1

**`0.1.1` has no fence. Every credential in the backup that has not expired when
you restore works again, including those you revoked after the backup.** Keep the
controller stopped and do these steps before its first start.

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
expires. These steps do not cover worker tokens. If you cannot account for every
credential, do not start this copy.

### Put the schedule ledger back

No restore brings the ledger back. Choose one file yourself, before the first
start.

| Situation | File |
| --- | --- |
| You saved it with the release backup | `$WORK/backups/user-schedules.release.json` |
| Not saved, and the integration build never started | `$LEDGER/user-schedules.json` |
| Not saved, and it has started | `$LEDGER/user-schedules.format-2.json` |
| The source was never started, and your notes say so | none, skip this section |

A missing file does not prove that there never was a ledger. If you cannot say
why it is missing, stop. Do not use the current `user-schedules.json` of a
started integration build, and do not write one by hand.

Set the file you chose and check it. The format must be `2`, which `0.1.1` and
`0.2.0` both write. The last line must be `Ready`.

```bash
CHOSEN="$WORK/backups/user-schedules.release.json"
TARGET="$COPY/data/state.sqlite3.backup-operations"
LEDGER_FILE=""
test -n "$COPY" && test -d "$COPY/data" &&
  jq -e '.payload.format == 2' "$CHOSEN" && test ! -e "$TARGET/user-schedules.json" &&
  LEDGER_FILE="$CHOSEN" && echo Ready
```

```bash
install -d -m 700 "$TARGET"
install -m 600 "${LEDGER_FILE:?run the check first}" "$TARGET/user-schedules.json"
```

In the return to `0.2.0` after an ID repair, the new owner session saw the
schedules in the overview with the reason `forbidden`. No scheduled export ran.
Only the owner of a schedule sees it. Bringing a ledger back to `0.1.1` has
not been tested.

Files exported after the backup stay on disk, and the old release does not know
them. Before you enable any `--user-backup-*` option, make sure that the two
installations do not share a target directory, because each deletes files that
the other still lists.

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

To return to the upgraded service, first stop the returned copy with `Ctrl-C`
and wait for it to exit. [Inspect the unit](#keep-the-service-offline).
Continue only if the upgrade completed and `ExecStart` names the new build
with the original data and state paths. With two prefixes, that means
`$WORK/candidate` and both `SOURCE` paths. With one prefix, repeat the
[CLI comparison from step 4](authentication.md#upgrade-an-installation-from-020).
The path alone cannot
distinguish the two versions. If the definition still points to the release,
leave it disabled and follow the [failed refresh procedure](#if-the-refresh-fails).

```bash
systemctl --user enable --now worktree-control.service
systemctl --user is-enabled worktree-control.service   # enabled
```

`service start` alone leaves autostart disabled. [Check readiness](#check-service-readiness)
again, then confirm that the expected projects are available. For the
[single-prefix procedure](authentication.md#upgrade-an-installation-from-020),
use its step 9 instead. If startup fails, disable the service again and
[diagnose the failure](#if-the-refresh-fails) before retrying.

### What has been tested

Installed packages on Linux x64, with small synthetic databases and a build of
this branch that is not a release, covered the following.

- Upgrades from `0.1.0`, `0.1.1` and `0.2.0`. The mapping decisions covered one
  accepted link and one new project.
- `0.2.0` in `token` mode and in `open` mode with and without a stored token.
  Before the explicit upgrade, `start`, `auth status` and `session describe`
  each returned `upgrade_required`. The database contents stayed unchanged
  and neither ownership lock remained after any refusal. After the upgrade
  the controller started twice and kept the configured mode. A separate
  trial covered live and expired claims.
- A broker and a worker provisioned on `0.2.0` in `token` mode. Both upgrades
  revoked the old grants and kept the remote and local projects separate.
  The broker revoked the worker token. Registering the same worker ID twice
  with one idempotency key recorded one registration. This trial ran no
  worker process or remote job.
- `0.2.0` already in `better-auth` mode. Replacing the provider preserved the
  signing secret. Both existing accounts signed in with their old passwords,
  and a newly enrolled person signed in too. The controller refused the old
  owner and agent tokens. It also refused the stored installation token
  because it was in account mode. The trial used HTTP requests over loopback
  to check the session cookies.
- Killing `upgrade apply` during the backup copy, the rehearsal copy and the
  rehearsal transaction, then applying the same plan. In one further case, after
  a kill during the rehearsal copy and a check that no file or permission of
  `0.2.0` had changed, `0.2.0` continued on its own database.
- The returns marked "Yes" above, started in the foreground. We tested
  restoring the ledger only on return to `0.2.0` after an ID repair. The
  package test used the original ledger before the upgrade and the copy
  kept by the candidate after its first start.

Two disposable Ubuntu 24.04 machines with systemd 255 exercised parts of this
guide with `0.2.0` in `token` mode and open claims. With two prefixes, the
disabled service stayed offline across reboots before upgrade, after a failed
refresh on an occupied port and during a return. A successful refresh enabled
the new build. After a foreground return without an owner, the new token worked
alone. We also tested creating a first owner and re-enabling the upgraded
service after stopping the copy.

The trials used a supplied release tarball, additional service options and
fixture-specific mapping decisions. They did not run the entire guide verbatim.

On a separate Ubuntu 24.04 VM, the environment check rejected both empty
and nonempty XDG path overrides. With `0.2.0` running in the foreground in
`token` mode, `auth status` worked and `service status` reported no installed
service. Both identity listings failed on the controller lock. After the
process exited, the lock was gone and an existing owner session could list
the agent and its grants before backup.

On that VM, importing a synthetic project with an invalid ID stopped the
upgrade at inspection. After the offline repair, a new inspection and an
explicit upgrade, the running controller listed both projects, including
the repaired ID. We restored the pre-repair backup into a separate `0.2.0`
installation and copied in the format 2 ledger saved before the repair.
The release could export the original ID again. Its schedule overview
refused the old owner session and accepted the recovered one. This trial
used a locally packed candidate.

Not covered by any of these runs are real data, accepted bindings, `isolate`
entries, a `legacy` conversion, second factors, passkeys, a browser, first-time
provider setup after a resume into `better-auth`, a return from `better-auth`,
loss of power, a kill after the
fence changed, a renamed data directory, platforms other than those named above,
custom units and drop-ins, the older `worktree-switcher` unit, a service for a
returned copy, and the untested returns named above. Treat each as unknown, not
as supported.
