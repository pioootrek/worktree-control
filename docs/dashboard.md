---
audience: "people using the Worktree Control dashboard"
last_reviewed: "2026-12-28"
source_of_truth: "views, project choice, command palette, keyboard shortcuts, copying and comparisons in the dashboard"
status: "active"
---

# Find your way in the dashboard

This page describes the dashboard of the authorization integration branch.
It is the same in every authentication mode. What you see depends on what
your session may do.

## Views

The sidebar lists the views your session may use.

| View | What you do there | Shortcut |
| --- | --- | --- |
| **Worktrees** | Start, stop, switch and lock worktrees | `g` `w` |
| **Tests** | Run tests and read their results and output | `g` `t` |
| **Test analysis** | See how long tests take, and compare two runs | `g` `a` |
| **Resources** | Check disk use and the memory and CPU of servers, delete a `.next` directory | `g` `r` |
| **Logs** | Read and search server output | `g` `l` |
| **Workers** | See the other machines that run a project's tests and the requests sent to them, register a worker and connect it. See [Workers](#workers) | `g` `m` |
| **Configuration** | Change environment profiles, HTTPS, Godot Web and test presets of one registration | `g` `c` |
| **Knowledge** | Read and write tasks, discussions and memory | `g` `k` |
| **DEV vault** | Keep development credentials of one registration: read, copy, change and compare its entries. See the [Vault guide](dev-environment-vault.md#use-the-dashboard) | `g` `v` |
| **Exports** | Set up regular exports of project discussions, read and download their files. See [Exports](#exports) | `g` `e` |
| **Installation backups** | See whether the installation is backed up, make a backup and restore one. See [Installation backups](#installation-backups) | `g` `b` |
| **System** | Check the server limit, agent connections (MCP) and the test queue | `g` `s` |
| **Accounts** | See accounts. A signed-in administrator can also change them | `g` `u` |
| **Roles** | Grant and revoke project roles. Accounts only | `g` `o` |

**Security** is in the **Preferences** menu at the top right, for accounts
only (`g` `y`). The same menu holds the language, the theme,
**Keyboard shortcuts** and **Sign out**.

The address names the open view and the chosen registration, for example
`?view=tests&project=<registration ID>`. `project=*` means all projects. You
can bookmark the address, send it to someone and use the browser's Back
button. In Knowledge it names the Knowledge project and the record instead.
If your session may not use the view in an address, the page says so and,
where a permission would help, names it.

## Choose a project

The list at the top selects one registration or **All projects**. Type to
search by name or path. **Refresh list** and **Manage projects** are at the
end of the list. Knowledge, Exports, Installation backups, System, Accounts, Roles
and Security do not use this choice.

An address that names a registration opens it. If your session cannot see that
registration, the page says **The project in this address was not found** and
shows your earlier choice. When the address names none, the browser uses the
choice it remembers. For an account it remembers nothing: the choice lasts
until you sign out or the session ends, and the address then drops it.

## Worktrees

The strip at the top shows the server and the claim of the project. When both
are for the same worktree, it names that worktree once. Below it, the figures
filter or sort the list. In a narrow window they are small buttons on one
wrapping line, and the server has none because the strip shows it. The help
button beside **To review** says how the figures are counted.

Worktrees reads the list from Git when you open the view. To read it again,
select **Read the worktrees again**. See [when the dashboard reads Git](#when-the-dashboard-reads-git).

## Commands and shortcuts

Select **Find a command**, or press `Ctrl+K` (`⌘K` on a Mac). Type part of a
command, a project or a path. You can open a view, choose a project or
worktree, and act on the current worktree: the one you last focused in the
list or chose in the palette. If there is none, it is the one with the running
server, then the one you claimed. The heading **This worktree** names it, and
its commands follow in this order: the server, copying, the claim. If the
server or the claim is on another worktree, the command says which one. A
command you cannot use now stays in the list with the reason.

Some commands depend on the view:

- **Search Knowledge** opens Knowledge at its search field from any other view.
- In Knowledge, **Open a listed record…** finds a record among those the list
  shows.
- In Tests, **Run test** opens the form, **Run again** repeats your last test
  of a project, and **Open a test result…** offers the latest runs.

| Keys | Action |
| --- | --- |
| `?` | Show all shortcuts |
| `/` | Go to the search field of the view |
| `g`, then a letter | Open a view |
| `g` `p` | Choose a project |
| `↑` `↓` | Move in the lists of Worktrees, Tests, Resources and Knowledge |
| `j` `k` | Move down or up in Worktrees, Tests and Resources |
| `Enter` | Open the focused row |
| `Esc` | Close a dialog, details or an open Knowledge record |

These keys also work in the Worktrees list:

| Keys | Action |
| --- | --- |
| `s` | Start the server, or switch it to this worktree |
| `o` | Open the running app |
| `r` | Restart |
| `x` | Stop |
| `c` | Copy the branch name |
| `p` | Copy the path |

Stop, restart and switch ask for confirmation. Shortcuts do nothing while you
type or while a dialog or menu is open. If single keys conflict with your
browser or screen reader, open **Keyboard shortcuts** and turn off
**Shortcuts without a modifier key**. The palette shortcut, the arrows and
`Enter` keep working.

## Read test results

When something fails, Tests starts with what fails and where. With
**All projects** it names up to three runs with their project and worktree;
select one to open it.

The details of a run show its result and then its output. If the run had
already ended without passing, the dashboard reads the output as you open the
details. For any other run, select **Show output**. New events never read it
again; select **Refresh output** for that. Reading output requires the
`logs:read` permission. **Why it may be outdated** explains why the result may
not apply to the current code.

**Test analysis** starts with how many runs passed. A run that was cancelled or
has no recorded result is left out, and the sentence says how many. The list
of runs comes next; select two and then **Compare**. Results, phase times,
memory and CPU are under **Performance details**.

## Exports

**Exports** appears when your roles let you export at least one project
(`knowledge:export` and `attachments:read`) or manage backups
(`backups:manage`). An account sees its own schedules. The installation token
and `open` mode see every schedule with its owner. The operator allows the
projects and places for files first, with the
[start options](../README.md#optional-user-export-schedules); until then the
view shows those options.

- **New schedule** (`n`) asks for the project, the place, how often to export and how
  long to keep the files. A schedule can be switched off, not deleted.
- A suspended schedule says why and what helps. When you may act, **Resume**
  saves it again.
- **Results** lists the exports. Open one to read and search its discussions,
  or select **Download**.
- **Clean up export files** needs `backups:manage`. It lists files without
  their owner, project or path, and deletes one after a confirmation. This
  cannot be undone.

## Workers

A worker is another machine that runs the tests of a project on the commit you
pushed. **Workers** appears when you may run tests in a project (`tests:run`) or
manage workers (`workers:manage`). It shows the workers of the projects in which
you may run tests. Registering, changing and withdrawing a worker needs
`workers:manage` and a recent sign-in.

The list says which workers can take a test now, since when a silent one has not
reported, and what is missing when one cannot work. The workers of an archived
project get no work and can only be withdrawn.

- **Register a worker** (`n`) asks for a name and for the presets the worker may
  run. With accounts it also asks for the agent account the worker signs in with,
  which needs the `executor` role in the project. The suggested ID has a random
  end, because an ID belongs to one machine in the whole installation. If the
  machine already works for another project, enter the ID it has.
- The next page says what to do on the other machine and gives the configuration
  to copy, with marked places to fill in. It never shows or asks for a token. It
  notices the first contact by itself, and says where to look when none comes.
  [Connect a worker](remote-verification-plan.md#connect-a-worker-integration-branch)
  has the details. A box says whether the project has dependencies, and the
  configuration changes with it. The last step explains every reason for which a
  test can fail before it starts. **Setup** opens the page again later.
- **Edit** changes the name and the presets. After a change of presets, change
  them in the configuration on the other machine too. Another account has to be
  confirmed, because it ends the test the worker has under way.
- **Withdraw…** ends the worker's work for this project. Its other projects stay
  as they are, except after a change of the way of signing in: withdrawing then
  also registers the worker for the installation in all its projects. The page
  says so before you confirm.

A form you have begun waits in the tab when you open another view or sign in
again. If the answer to a registration was lost, send the same one again; it is
never saved twice.

### Tests sent to workers

Below the workers, **Tests sent to workers** lists the selected project's remote
requests, newest first, 20 to a page, also when the project has no registered
worker. It needs `tests:run`. With **All projects**, choose the project under
**Project's tests**; this includes projects without a registration on this
installation, and archived ones. Each row shows the state, the reason of a
failure, the preset, the worker, the time of submission, and the request ID and
full commit SHA, which you can copy. **Newer** and **Older** change pages.
**Only mine** keeps your own requests; with the installation token or in `open`
mode it is called **Only sent by this installation** and covers all its clients.
Use the list to find a request when you are not sure that a submission arrived,
and see [what to compare](remote-verification-plan.md#check-the-worker-and-submit-a-check).

**Cancel…** appears on your own request while it can still be cancelled and,
with `workers:manage`, on anyone's. It asks you to confirm. A request that no
worker has taken is cancelled at once. For a test that a worker already has, the
cancellation is only requested until the worker confirms it, and the test may go
on or even finish. If the answer is lost, check the state in the list.

A worker's **Setup** page shows an earlier successful test of this project, with
its date and commit, when the worker has reported and the page ends with the
command that sends a test. It is history, not proof that the current
configuration works. It looks only at the 200 newest requests of this project
and worker, so showing none does not mean there never was one; see the list for
the whole history.

## Installation backups

**Installation backups** holds copies of the whole installation, not of one
project. It appears with the installation token, in `open` mode and for an
account with `backups:manage`. The host's operator decides where backups go, how
often they are made and what may be done from the browser, with the
[start options](../README.md#optional-installation-backups). **Rules** shows
these settings and the command that changes them.

The first sentence says how old the last good backup is and whether something
needs attention. What someone has to act on is listed below it, with what to do.
Then come the schedule, the last good backup and the copy off this host, and for
each of the last 14 days whether there is a good backup to return to. Select a
day to see its backups alone in the list.

- **Back up now** makes a copy. You can leave the view meanwhile; the tab
  remembers the request until its outcome is known, also after a reload. If the
  answer was lost, the page keeps asking for the request and lets you send the
  same one again. If the controller has no record of it once the time for making
  one is over, the page says that the request was not accepted.
- **Off this host** shows the encrypted transfers. A failed one can be tried
  again. A confirmed transfer is not proof that a restore works.
- **Restore…** opens a page for one backup. The controller reads the whole copy
  first, which may take minutes; you can go back to the list meanwhile.

A restore replaces every project, account and record, stops all servers and
tests, and ends every session, token and password. The controller then stays
stopped until someone runs a few commands on the host. The page lists them
before you confirm: copy them first, because the page cannot be opened again
until the controller runs. After the restore is accepted, a controller that does
not answer is expected, also when an HTTPS proxy in front of it reports that. If
something answers but does not say what became of the restore, the page says so
and names the commands to check it on the host. If the controller refuses the
backup itself, because it is damaged, changed or gone, check it again or choose
another. If the restore could not start, the page says that it failed or was
interrupted; the data are then unchanged, but check on the host whether the
controller still runs.

## Copy and compare

Paths, branches, commits, addresses, ports and IDs have a copy button. The ID
of your own claim is in the details of its worktree. With a mouse, the button
appears when you point at the value. If the browser does not allow copying,
the dashboard selects the text so you can copy it yourself.

The dashboard shows differences in the same way in these places:

- **Configuration** shows **Changes to save** before you save. If someone
  changed the same settings, you choose between **Saved** and **Yours**.
  Changed secret values are named, but their content stays hidden.
- **Knowledge** compares your draft with the saved version after a conflict.
  In the revision history of a memory, select **Show changes**.
- **Test analysis** compares two runs you select.
- **Roles** shows which permissions an account loses before you revoke a role.

## When the dashboard reads Git

Opening Worktrees reads the worktrees that are not current. Tests and
Resources do the same for the selected project. While one of these views is
open, a reported change can start another read of the selected project, at
most once a minute. With **All projects**, only opening Worktrees or
refreshing it reads Git. New log lines never do.

Disk use is measured only when you ask. In **Resources**, open a worktree and
select **Measure now** or **Refresh measurement**.
