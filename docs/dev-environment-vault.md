---
audience: "owner, backend contributors, and coding agents"
last_reviewed: "2026-12-25"
source_of_truth: "implemented DEV Vault operations, keys, storage and limits"
status: "active"
---

# DEV environment Vault

The Vault keeps development credentials encrypted, one Vault per registration.
Each Vault holds up to 16 named entries, and an entry is a set of variables.
Whoever holds the `secrets` role on the project can read and change them in the
dashboard, over HTTP or over MCP. The CLI on the controller host needs no role. It acts as the local
operator, with full authority.

**Integration branch.** This page describes the next breaking release. Released
versions still use the request and approval flow with a signed owner proof. For
those, read the copy of this page at the release's tag.

**Development credentials only.** Never import staging or production
credentials. The controller cannot tell them apart. It refuses only the values
that name themselves: `APP_ENV`, `ENVIRONMENT`, `DEPLOYMENT_ENV` or `STAGE` set
to staging or production.

The Vault stores and returns values. It does not deliver them: no server, test
job, setup script or worker receives a Vault entry. To give a process literal
values, use an [environment profile](authentication.md#configure-a-registration-integration-branch).

## Provide the key

Create 32 random bytes in a private file outside every Git checkout and outside
the controller's data and state directories. Name the file in the controller's
environment and restart it.

```sh
(umask 077 && head -c 32 /dev/urandom > /path/outside/the/data/vault.key)
export WORKTREE_CONTROL_DEV_VAULT_KEY_FILE=/path/outside/the/data/vault.key
```

The controller never creates, repairs or searches for a key. It refuses a
symbolic link, a file that group or others can access, a file in a Git
checkout and any size other than 32 bytes. It also refuses a file whose content
changes while the controller runs. Without a usable key the Vault answers
`vault_unavailable`, and `config.read` returns `vaultEntries: null` for a
registration that has one. Everything else works.

**Back the key up separately.** A controller backup contains the encrypted
Vaults and never the key. Without the key the values are gone, and
no operation can bring them back.

## Use the dashboard

**DEV vault** in the sidebar shows the Vault of the registration chosen at the
top. What you see there follows your permissions, listed under
[Use the Vault](#use-the-vault). With `secrets:read` alone you may not see the
project in the list. Then type the registration's ID to open its Vault.

**Values stay hidden until you ask.** The list shows entry and variable names,
and the search covers only those. Open an entry to show one value or all of
them, or to copy a name, a value or the whole entry as `.env`. A value that a
`.env` cannot carry is left out, and the notice names it. Shown values hide
again after a minute without interaction, when you switch to another browser
tab, and when you leave the entry.

**Add an entry** with **New entry**. Paste a `.env`, choose or drop a file, or
type the variables. The browser checks the text before it is sent and names up
to 20 problems, each by its line where it has one. A text with a problem is not
read in, and stays hidden until you choose to correct it. The
[format](#dotenv-format) is the same as for the operations.

**Change an entry** with **Edit**, or with **Update from .env…** in its menu. A
variable that the `.env` leaves out stays unless you tick it for removal.
**Review changes** shows what will change, and only that is sent. If someone
saved the entry meanwhile, your draft stays. You see their changes and can put
yours on top. You cannot delete an entry, only empty it.

**Compare entries** from the menu of an entry. This reads both and shows which
variables are the same, differ or are missing. Their values stay hidden until
you show them. If one of them changes, choose **Compare again**.

**History** lists the last changes, for whoever has `roles:manage`. See
[what is recorded](#what-is-recorded).

**Recovery after a key change** stands below the Vault for whoever has
`vault:recover`. It explains the two settings, moves every Vault to the new key
and shows the three counts. See [change the key](#change-the-key).

## Use the Vault

| Operation | Permission | Result |
| --- | --- | --- |
| `vault.list` | `secrets:read` | Entries with ID, name, revision, times and variable names. No values |
| `vault.read` | `secrets:read` | One entry with its values. The only operation that returns them |
| `vault.import` | `secrets:write` | A new entry, from a dotenv text or a `values` object |
| `vault.update` | `secrets:write` | A renamed entry, changed variables, or both |
| `vault.audit` | `roles:manage` | The last 128 changes: when, what, who and which entry |
| `vault.recover_key` | installation `vault:recover` | Counts only. See [change the key](#change-the-key) |

An admin without the `secrets` role cannot read values. An agent with the role
can, over MCP too, with no further question to anyone. Grant the role to an
agent only if that is what you want. What an agent reads also stays in its
transcript.

HTTP uses `POST /api/operations/<operation>`. The MCP tools on `/mcp/operations`
have the same names with an underscore for the dot, and `vault_recover_key` is
listed for full authority only. The CLI reads one JSON
object from a pipe and talks to the running controller:

```sh
printf '%s' '{"registrationId":"my-registration"}' |
  worktree-control vault vault.list --input-stdin
```

`vault.read` prints values to standard output. Keep that output out of logs and
shared terminals.

`vault.import` takes `registrationId`, a `name` that is free in this Vault, and
exactly one of `dotenv` and `values`. `vault.update` takes `entryId`, the
`expectedRevision` you last read, and a new `name`, `values`, or both. A
variable you leave out stays as it is, and `null` removes it. If someone else
changed the entry, the answer is `vault_revision_conflict`: read it again and
review your change. No operation deletes an entry. Remove its variables to empty
it.

Writes accept an idempotency key. Repeating a request with the same key returns
the first result, which holds the entry's ID, name and revision and never a
value. The caller's permission is checked again each time.

### Dotenv format

One `NAME=value` per line, up to 32 KiB, 100 variables, 8192 bytes per value and
48 KiB of values per entry. Empty values, comment lines, CRLF, a leading
`export` and quotes around a one-line value are accepted. Quote a value that
contains spaces, quotes, `#`, `$`, a backtick or a backslash. Single quotes keep
it literal. Double quotes refuse `$`, backticks and backslashes, because other
tools would expand them. Duplicate names, control characters, values over
several lines and comments after a value are refused. The text is never
evaluated. Names that control the runtime, such as `PATH`, `PORT`, `NODE_ENV`,
loader and shell startup variables and the controller's own, are reserved.

The controller answers a refused text with `invalid_vault_dotenv` and does not
say where the problem is, because the text holds secrets. The dashboard finds
the lines itself, before it sends anything.

## Change the key

1. Write the new key to a new file.
2. Set `WORKTREE_CONTROL_DEV_VAULT_KEY_FILE` to the new file and
   `WORKTREE_CONTROL_DEV_VAULT_RECOVERY_KEY_FILE` to the old one.
3. Restart the controller. Vaults under the old key answer `vault_unreadable`.
4. Run `printf '{}' | worktree-control vault vault.recover_key --input-stdin`.
   This runs as the local operator. You can also use **Recovery after a key
   change** in the dashboard. There, and over HTTP, an account needs the
   installation `admin` role and a fresh login. Agents cannot run it.
5. Check the counts, remove the recovery variable, and restart.

The answer has three counts. `recovered` Vaults moved to the new key, `current`
ones already used it, and `unreadable` ones open with neither key. It contains
no name or value. Entries keep their IDs, names, revisions and values.

All Vaults move in one transaction. If the controller stops midway, each Vault
is still under its old key. Repeat the operation: it skips what already moved.
Unreadable Vaults are left as they were, so a later run with the right key can
still recover them. Keep the old key until `unreadable` is zero, and longer if
you keep backups made before the change.

This is a move between two keys you have. It cannot replace a lost key.

## Storage and upgrade

`dev_environment_vaults` holds one row per registration: its ID, a version and
one ciphertext. Each entry's values are sealed again inside it. Both layers use
AES-256-GCM with a random 96-bit nonce. The authenticated data is
`["wtc-dev-vault-v1", registrationId, "state", version]` for the row and
`["wtc-dev-vault-v1", registrationId, entryId, revision]` for an entry, so a
ciphertext cannot be moved to another registration, entry or revision. Moving a
registration to another project changes neither, and the new project's roles
decide access from then on.

A write replaces the row only if its version has not changed. The row is
behind the [security fence](authentication.md#external-security-fence-and-protected-resume-p3b),
which refuses a database rolled back outside the supported restore.

Older Vaults open with the same key and need no migration. Their profiles
become entries whose name is their ID until you rename them. Older states also
contain access requests, grants and saved answers. Those are never read, give
nobody access, and disappear with the next write to that Vault. Until then they
remain in the ciphertext, and longer in older backups.

A registration with a Vault cannot be detached or removed (`vault_present`),
even when its entries are empty. There is no operation that deletes a Vault.

Literal environment profiles are separate. They are stored unencrypted and
nothing copies them into the Vault or out of it. Project exports contain no
Vault data.

## What is recorded

Changes are recorded inside the encrypted Vault: the time, the operation, the
entry's ID, and the account, installation or local operator that made them.
Reads are not recorded. An older Vault also lists its earlier events, reads and
access requests included, until newer changes push them out.

Logs, errors, receipts and events contain no values, variable names, ciphertext
or keys. The Vault itself refuses with one of these codes. Login, permission and
request errors are the same as for every other operation.

| Code | Meaning |
| --- | --- |
| `vault_unavailable` | No usable key |
| `vault_unreadable` | The key does not open this Vault, or its data was altered |
| `vault_entry_not_found` | No such entry. Answered only to callers who may see the Vault |
| `vault_revision_conflict` | The entry changed since you read it |
| `vault_name_taken` | Another entry has this name |
| `vault_limit` | Too many entries, variables or bytes |
| `mapping_version_conflict` | The registration moved to another project |
| `project_archived` | The project is archived. Restore it before writing |
| `invalid_vault_input`, `invalid_vault_dotenv` | The request or its dotenv text is not valid |
| `vault_recovery_key_unavailable` | The old key is not configured or not usable |
| `vault_recovery_key_unchanged` | Both variables name the same key |

## Limits of the protection

The Vault protects values in the database file and its backups. It does not
protect them from someone who can read the key file, act as the controller's
user, or use a session with the `secrets` role. In open mode everyone who can
reach the controller has full authority, the Vault included. In token mode the
installation token opens it.

Removing the role stops further reads. It cannot take back what was already
read, so replace those credentials at their provider.
