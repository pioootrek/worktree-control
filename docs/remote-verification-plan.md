---
audience: "owner, contributors, and coding agents"
last_reviewed: "2026-12-28"
source_of_truth: "remote verification and worker direction from the owner discussion on 2026-09-05"
status: "active"
---

# Remote verification of pushed commits

**Integration branch (D3-12).** Workers use the shared operations and worker
protocol 2. They have no tokens, grants or provisioning file of their own.
[Connect a worker](#connect-a-worker-integration-branch) describes the setup, and
[Upgrade an existing worker](#upgrade-an-existing-worker-integration-branch) the
change. Released builds keep the earlier setup, which their copy of this
document describes. The worker recovery commands need the lock of the stopped
controller and no credential. [Owner sessions are retired](authentication.md#retire-owner-sessions-integration-branch).
The historical crash and reboot results below apply to their recorded builds,
which used an owner session.

## Implementation status, 2026-10-26

Request authorization/persistence, attempt-state operations and exact-SHA
workspace preparation were already implemented on `main` at `17d0c9d`.
Merged PR105 adds an opt-in worker protocol, durable worker receipts and reports,
existing finite-queue execution, local provisioning and MCP submit/status/log/cancel
operations. Merged PR106 adds explicit worker-local pnpm preparation, a
preparation deadline with cancellation through Git and installation, and
owner recovery operations. This remains experimental. A finite Angular trial
completed on two Linux machines on 2026-10-26, using WTC source
`bb56f485ac75481297a3dcf3aa5688f459576a1f` on merged product baseline
`681c0c1a763cb7e2659c35755fdbf696e90cb77a`.

Dependency-free Node projects remain supported without installation. Dependencies
require an explicit mapping policy selecting an available pinned Node/pnpm 11
toolchain, committed pnpm lockfile and setup-script trust. The setup contract
below defines the boundary. The owner selected the existing Angular fixture,
replacing WinPath. The [finite acceptance runbook](../scripts/remote-worker-acceptance.md)
records exact revisions, artifact digest, prerequisites and sanitized results.
The actual MCP SDK client observed a real assertion failure at the failed SHA,
a pass at the fixed SHA, eventual delivery after a real network cut, offline
cancellation before natural completion, and unchanged terminal replays. Both
stopped-controller audits passed with four executions and confirmed cleanup.
The initial cache-permission setup refusal is recorded separately.

The completed trial used frozen dependency setup with installed RxJS. It did
not validate the existing interactive T3 MCP connection, controller process-crash
or reboot recovery, or resource/performance targets. Those gates remain open,
and later documentation commits do not inherit the tested revision's provenance.
Completion evidence is in Knowledge thread `4aa80e3623977202ad6fa9a39dfbb170`,
reply `f7c90101-30e3-4b1e-b7d5-a7b17f797474`, project `k7a-worktree-switcher`.

See the [remaining implementation slices](knowledge/AGENTS.md) (Knowledge attachment `64ab7a29d6c4ae015d5cd794c58a8a68`).

## Owner need and priority

The owner wants to work with an LLM remotely, including from a lightweight
device, and request build/test verification on a prepared remote machine.
The motivating flow resembles the owner's remote work with T3 Code; no
particular T3 integration or vendor capability has been verified or selected.
The agent stays in its existing client while verification runs elsewhere.

Promote this to an early experiment, ahead of autonomous fleet execution. It
does not depend on a complete forum, Hub migration, instruction generation,
paid SaaS, or remote agent launching. Memory can later link tasks and
discussions to run results. Existing urgent runtime reliability fixes keep
priority; queue reliability and truthful source attribution are foundations.
Track delivery in
[FEAT-20260905-remote-commit-verification](knowledge/AGENTS.md) (Knowledge task `0e2204a2e0e0945eee4f754b2f932eed`).

The complete accepted worker workflow remains pending beyond this finite trial.
Disposable trial installations were removed after audits; this is not a deployed
remote service. Other people's willingness to pay remains a hypothesis; start
with the owner's real workflow.

On 2026-10-23 the owner explicitly started implementation before completion of
the product-interest test, superseding the earlier ordering recorded in
Knowledge task `0e2204a2e0e0945eee4f754b2f932eed`. On 2026-10-26 the owner
changed the acceptance target to the existing Angular fixture to exercise
pnpm dependency setup. The first scope is one owner-controlled Linux worker,
one project and one verification preset without application secrets, plus a finite slow
check for disconnect/cancel observation. Protocol development and fault testing
use isolated fixtures. The separate two-host trial uses disposable installations;
its operator provisions tools, private Git access, TLS and an SSH tunnel.
Implementation authorization includes tests, local commits and PR preparation,
but excludes merging, deployment, service changes, host-limit changes and
account configuration. Backup diagnostics and automatic-backup acceptance are
separate work.

## First complete workflow

1. A human or agent commits and pushes changes to an authorized Git remote.
2. Through MCP, CLI, or web, the caller requests a registered project, exact
   commit SHA, configured verification preset, and selected worker.
3. The worker fetches from its configured source and prepares a clean workspace
   dedicated to the run. It checks that the executed SHA equals the requested
   SHA. Missing or unauthorized source fails without substituting branch HEAD.
4. The worker executes the preset through its local queue and resource policy.
5. The caller retrieves a durable run ID, status, terminal result, bounded
   output, and authorized links to retained logs or artifacts.
6. The agent reads the failure, pushes a fix, and submits another run. Evidence
   for the failed and corrected revisions remains separately attributable.

Local uncommitted edits are excluded. Branch names can help locate source but
are not execution identities. Record requested/executed SHA, repository,
preset version or resolved definition hash, worker, toolchain/environment
metadata without secrets, timestamps, and exit/termination details. A fixed
commit alone does not guarantee reproducibility. Distinguish setup failure
from test failure.

## Deployment and trust boundary

| Component | Responsibility |
| --- | --- |
| Self-hosted or optional SaaS control plane | Authorize requests, persist dispatch/run state, expose status and results |
| Customer-owned Worktree Control worker | Fetch approved code, prepare workspaces, enforce local policy, execute presets, report evidence |
| Existing LLM client | Request checks, read results, edit code, decide the next action |
| Optional knowledge module | Link runs to tasks, discussions, playbooks, and reviews |

Use the existing controller as the basis for an installable worker mode. A
worker can be a laptop, home server, or customer-owned cloud VM. Register its
stable identity, projects, supported presets, and capacity. It initiates an
authenticated outbound connection to the control plane; do not require inbound
SSH, port forwarding, or broad access to the customer's computer.

Requests select typed operations, not arbitrary shell commands, repository
URLs, or filesystem paths. Workers revalidate authorization, registered source,
preset, and local capacity at execution time. Remote dispatch never overrides
local limits or reservations. GitHub Actions and GitHub-specific APIs are not
required; an authorized Git source only needs to supply the requested commit.

Each controller owns its local SQLite/runtime state. Do not share a database
file across machines. A remote protocol reconciles durable request and attempt
identities. [Connect a worker](#connect-a-worker-integration-branch) defines
transport, registration, credentials and local persistence. The worker listener
is separate from the API and MCP listeners, and reaching it grants no rights
beyond those of the presented credential and the registration, except in
`open` mode.

## Initial execution scope

The [environment runtime plan](environment-runtime-plan.md) extends existing
profiles with worker-side secret references and scoped injection. Secret-free
checks can ship independently; integration jobs requiring credentials must
verify that authorization and source-trust boundary before enabling injection.

Start with one owner-controlled worker and trusted repositories. Support build,
unit tests, lint, and typecheck first. Resolve configured commands through
adapters as executable/argument arrays. Repository scripts execute code: an
allowlisted preset and separate directory are not a security sandbox. Define
who may push executable source and which runs may access test secrets.

Use separate per-run workspaces without moving active development worktrees.
Specify dependency installation, lockfile handling, toolchain selection,
cleanup, and cache keys. Bound concurrency, execution time, logs, artifacts,
and disk retention. Cleanup must preserve other runs and managed checkouts.
Keep repository credentials and test secrets on workers where possible.
Define output publication and access scope; bounded logs may still contain
sensitive data and must not be uploaded indiscriminately.

Browser/E2E jobs come later: they also need app lifecycle, service dependencies,
readiness, and artifact collection. Do not silently reuse a human's claimed
development server. Operator-hosted execution of unrelated customers' code
requires a separate isolation design and is outside the initial experiment.

## Disconnects, retries, and cancellation

Use idempotent submission, a stable run ID, and explicit attempt identities.
Persist enough state on both sides to reconcile after network loss, sleep, or
restart. Show queued, preparing, running, terminal, and uncertain execution
states with last-contact evidence; exact protocol enums remain to be specified.

Loss of contact does not prove failure or termination. Do not automatically
redispatch an uncertain attempt to another worker. Define recovery and a local
policy for accepted work when offline. Reject stale attempt updates without
losing their evidence. Idempotent submission is not an exactly-once execution
guarantee.

Cancellation requested and process exit confirmed are different events. The
worker confirms termination of its owned process tree before reporting
cancellation or releasing capacity. A restarted attempt cannot be reported as
completion of the original check.

## Delivery and verification

The [implementation slices and acceptance gates](knowledge/AGENTS.md) (Knowledge attachment `64ab7a29d6c4ae015d5cd794c58a8a68`)
expand this direction against baseline `d429eb9`: automatic worker-owned source
preparation, six delivery slices, early failure tests and explicit recovery rules.
Worker source updates do not update its own executable or move a dev checkout.

The [architecture and effort assessment](architecture-effort-assessment.md)
estimates a narrow remote-worker slice and identifies enabling refactors.
Re-estimate after actual execution and recovery evidence; its calendar range
is not a delivery commitment.

1. Specify request/run contracts and prove exact-commit execution with fixture
   repositories using the existing queue/process abstractions.
2. Connect one worker to a self-hosted control plane with scoped outbound
   communication. Expose submission and bounded status/detail reads through
   MCP, CLI, and web.
3. Perform the owner workflow from an actual existing LLM client: push a failing
   commit, obtain remote evidence, push a fix, and obtain a distinct passing
   result. Report actual client capabilities and manual steps.
4. Add optional knowledge links and a small reusable installation trial before
   commercial packaging or operator-owned execution infrastructure.

Fixtures cover branch movement while queued, missing commits, unauthorized
source/presets, worker unavailability, duplicate submission, disconnect during
execution, restart recovery, stale attempt reports, cancellation with surviving
descendants, setup failure, cache separation, bounded output, and safe cleanup.
Test recovery of durable run metadata and expose artifact expiration.

Keep fixture evidence separate from acceptance on the actual worker. For the
owner trial, retain the failed pushed commit's request ID, attempt ID, requested
and executed SHA, preset identity, result and bounded output. Push a correction
and retain a distinct passing result with the same evidence. Also exercise
disconnect, restart, duplicate submission and cancellation without duplicate
execution. A protocol fixture alone does not close this gate. The completed
Angular trial covers failed/fixed execution, disconnect, duplicate submission
and cancellation through an actual SDK client. Its cut outlasted the finite
test, so reconnect before completion remains unobserved. Restart recovery and
the existing interactive client remain separate acceptance work. Future trials
need explicit agreement on their target machine and operational setup;
implementation permission does not authorize deployment.

Success means trustworthy remote evidence without manual SSH or copying logs
into a conversation. Measure submission-to-result time, manual steps, failed
recoveries, resource usage, and repeat use. A phone-driven demo does not replace
failure-path verification. Use throwaway repos for development verification.

## Connect a worker (integration branch)

This is experimental. Try it with disposable data and state directories first.
Two installations take part:

- The **broker** holds the project, takes requests and keeps the results.
- The **worker** is a second Linux installation. It fetches the source and runs
  the presets.

Each keeps its own SQLite database and singleton lock. The worker connects out
to the broker. The broker never connects to the worker. Both controllers need
`start --remote-verification-config FILE`. `service install` does not accept
this option yet.

The examples use `/srv/wtc-broker`, `/srv/wtc-worker`, `broker.example.test`
and the address `192.0.2.10` as placeholders. Add your own `--data-dir` and
`--state-dir` to each command.

### Prepare the worker installation

1. Create a project with a registration for the repository, with the `none`
   launch preset. The presets the worker will run must be test presets of this
   registration. Note `registration.registrationId` in the output.

   ```bash
   worktree-control projects create --name Game --repository /srv/wtc-worker/game --preset none
   ```

2. Prepare an independent clone as the source cache, outside registered
   repositories. Configure a named remote there that has the commits to verify.
   Requests cannot supply repository URLs or filesystem paths.

   ```bash
   (umask 022 && git clone REPOSITORY_ADDRESS /srv/wtc-worker/sources/game)
   ```

3. Choose a workspace root for the per-run clones. It is created when missing.
   Keep its path short: `TMPDIR` of a test is 42 characters longer
   (`/.tmp-` and the attempt ID), and the path of a Unix socket may have 107
   characters on Linux. `/home/dev/w` leaves a test 53 characters after
   `TMPDIR/`, `/home/dev/worker-copies` leaves 41.

   The clone, the workspace root, the data directory and every directory above
   them must be real directories that neither the group nor others can write to,
   unless the sticky bit is set as on `/tmp`. The umask of a stock Ubuntu user
   is `002`, so a plain `git clone` or `mkdir` there fails this check. Correct
   it with `chmod go-w`.
4. Give the worker's own controller a credential. A first start in an
   interactive terminal prints its installation token. Before a start without a
   terminal, run `worktree-control auth token generate` and keep the output
   private, or [select another mode](authentication.md#modes).

### Choose the credential

The broker's authentication mode decides what the worker presents and how it is
registered.

| Broker mode | `worker.tokenFile` | Registration | Who else can submit |
| --- | --- | --- | --- |
| `open` | Omit it | Without `--account` | Anyone who reaches the broker's API or MCP |
| `token` | The broker's installation token | Without `--account` | Holders of the installation token |
| `better-auth` | A token of the agent account named at registration | `--account AGENT_ID` | Accounts with `tests:run` on the project: `operator` or a role above it |

The local operator can submit in every mode.

In `token` mode the worker machine holds a credential with full authority over
the broker. Use `better-auth` to give a worker only one account's rights. In
`open` mode anyone who reaches the worker listener can take and report work as
any registered worker, so the broker accepts an exposed listener only on an
explicit [acknowledgement](#configure-the-broker).

In `better-auth`, create the agent account, grant it `executor` on the project
and issue its token. `role grant` needs the current revision from `role list`.
[Issuing a token](authentication.md#manage-agent-tokens-integration-branch)
replaces the account's previous token and prints the new one once.

```bash
worktree-control account create agent
worktree-control role list BROKER_PROJECT_ID
worktree-control role grant BROKER_PROJECT_ID AGENT_ID executor --expected-revision REV
worktree-control account token-issue AGENT_ID --label "Build worker"
```

### Configure the broker

```json
{
  "version": 1,
  "listener": {
    "host": "192.0.2.10",
    "port": 8443,
    "keyFile": "/srv/wtc-broker/tls/worker.key",
    "certFile": "/srv/wtc-broker/tls/worker.crt"
  }
}
```

The listener requires TLS. `allowLoopbackHttpFixture: true` permits plain HTTP
only on `127.0.0.1` or `::1`, for fixtures. In `open` mode the controller
refuses to start with `worker_listener_open_mode_exposed` unless `host` is a
literal `127.0.0.0/8` or `::1` address; a name such as `localhost` counts as
exposed. `"acknowledgeOpenModeExposure": true` in `listener` accepts the
exposure. The controller then logs
`remote_verification.open_mode_exposure_acknowledged` at each start. The other
modes ignore the field.

```bash
worktree-control start --remote-verification-config /srv/wtc-broker/remote.json
```

Give the broker a disk space alarm. Routine work writes protected rows, such as
the last use of a credential. When the disk is full, the broker refuses requests
with `database_unavailable` and goes on by itself after you free some space. Do
that while it runs: a broker stopped during a full disk may open only after
[explicit recovery](authentication.md#after-an-unclean-stop-or-a-storage-failure),
which revokes every credential, grant and worker registration.

### Register the worker

Register on the broker, with its controller running. Use the broker's project
ID, which `worktree-control projects list` prints. The worker ID is your choice:
1 to 128 ASCII letters, digits, periods, underscores, colons or hyphens, starting
with a letter or digit. Give each worker installation an ID of its own: two that
run with the same ID can both execute one request. Name the presets this project
may request.

```bash
worktree-control worker register BROKER_PROJECT_ID --worker build-worker --name "Build worker" --preset node:test
```

In `better-auth` add `--account AGENT_ID`. Repeat `--preset` for more presets.

The project's workers view in the dashboard does the same. So do the
`worker_register` MCP tool and the
[`worker.register` operation](authorization-contract.md#remote-verification-and-the-worker-protocol-d3-12).
Registration needs installation `workers:manage`: an installation
administrator, the installation token, `open` mode or the local operator. A
signed-in administrator needs a fresh login. Agent accounts cannot register
workers.

Running the command again changes the name and this project's presets.
`--replace-executor` confirms another account, or the change of mode, for a
known worker. The unfinished work of the previous executor then becomes
uncertain.

| Refusal | What to do |
| --- | --- |
| `worker_account_required` | In `better-auth`, add `--account AGENT_ID`. |
| `worker_account_not_supported` | In `open` and `token` mode, omit `--account`. |
| `worker_account_unavailable` | Name an active agent account. |
| `worker_unavailable` | `--no-presets` names a worker without a registration, for example one that a fence recovery revoked. It has no access, so there is nothing to withdraw. |
| `worker_executor_differs` | The worker is registered for another account or mode. Check which, then add `--replace-executor`. |
| `project_archived` | Restore the project first. |
| `worker_project_limit`, `project_worker_limit`, `installation_worker_limit` | A worker serves at most 16 projects, a project has at most 16 workers, an installation at most 64 registered workers with a project. Revoked workers and workers without a project do not count. |

### Configure the worker

Let the shell read the credential into its file. Never pass it on a command line.
The file must be a regular file, not a symlink, owned by the user who runs the
worker's controller and readable by nobody else (mode `0600`). It holds the
token and nothing else; surrounding white space is ignored.

```bash
(umask 077 && read -rs token && printf %s "$token" > /srv/wtc-worker/credential)
```

```json
{
  "version": 1,
  "worker": {
    "workerId": "build-worker",
    "origin": "https://broker.example.test:8443",
    "tokenFile": "/srv/wtc-worker/credential",
    "workspaceRoot": "/srv/wtc-worker/workspaces",
    "mappings": [
      {
        "projectId": "BROKER_PROJECT_ID",
        "localProjectId": "WORKER_REGISTRATION_ID",
        "sourceCachePath": "/srv/wtc-worker/sources/game",
        "sourceRemote": "origin",
        "presetIds": ["node:test"]
      }
    ]
  }
}
```

- `workerId` and `projectId` match the registration on the broker.
  `localProjectId` is the registration ID on the worker.
- `origin` is the broker's worker listener, without a path. HTTPS is required,
  except for the loopback fixture (`allowLoopbackHttpFixture: true`). For a
  private certificate authority set `NODE_EXTRA_CA_CERTS` for the worker's
  controller.
- A worker takes 1 to 16 mappings of 1 to 16 presets. A request outside them
  fails as a setup failure, `local_mapping_forbidden`.
- A project whose `package.json` lists dependencies needs
  [`dependencySetup`](#worker-local-dependency-preparation) in its mapping.
  Without it the worker refuses to prepare the project
  (`dependency_setup_disabled`). `preparationTimeoutMs` is optional.

```bash
worktree-control start --host 127.0.0.1 --no-open --remote-verification-config /srv/wtc-worker/remote.json
```

Without `--host 127.0.0.1` the worker machine's own dashboard listens on every
address. A worker needs no inbound port.

When it starts, the worker checks its machine: Linux with a machine ID, the data
directory, the workspace root, every source clone and registration, and with
`dependencySetup` the Node and pnpm files and their versions. It prints each
problem with the path and the command that corrects it, and writes the same to
`logs/controller.log`. If no mapping could run a test, the controller does not
start, unless this worker still has saved results to send. Then it starts, sends
them and asks for no test, so requests wait at the broker until the correction
and a restart. If some mappings work, it starts, and requests for the others
fail with the same code. A controller that is also a broker always starts. The
worker protocol carries no such state, so the broker shows a worker that did not
start, or only sends results, as one without contact.

The controller refuses to start with an unusable credential file. It reads the
file again for every request, so replacing its content needs no restart.

### Check the worker and submit a check

`worktree-control projects status BROKER_PROJECT_ID` lists the project's
workers, and so does the project's workers view. `connected` means a contact
within the last 30 seconds. `ready: false` means the worker cannot take work of
the project: the project is archived, the installation changed between
`better-auth` and another mode since registration or, in `better-auth`, its
account is disabled or lacks `executor`. `ready` says nothing
about the worker's own state. A worker blocked by an
[unconfirmed cleanup](#offline-recovery-on-linux) still shows `ready: true`, and
its new requests end with `admission_failed`.

```bash
worktree-control remote-verification submit BROKER_PROJECT_ID --worker build-worker --commit FULL_COMMIT_SHA --preset node:test --idempotency-key KEY
worktree-control remote-verification list BROKER_PROJECT_ID --mine --worker build-worker
worktree-control remote-verification status REQUEST_ID
worktree-control remote-verification logs REQUEST_ID
worktree-control remote-verification cancel REQUEST_ID
```

Use a full 40 or 64 character commit ID. A repeated submission with the same
key and input returns the first answer while the controller retains it as a
success, with the same request ID and `phase: pending`. An unknown outcome is
answered differently, as described below. Read the current state with `status`. A correction uses a new
SHA and a new key. MCP clients use `remote_verification_submit`,
`remote_verification_list`, `remote_verification_get`, `remote_verification_get_logs` and
`remote_verification_cancel` on `/mcp/operations`.

`list` shows one project's requests, newest first, 20 at a time, with every
submitter's requests. `--mine` keeps your own, `--worker ID` those of one
worker. In `open` and `token` mode all
clients share the installation's identity, so `--mine` does not separate them.
It does not name the submitter. Pass `nextCursor` to `--cursor` for the next
page, with the same filters. Without `--succeeded`, paging reaches the whole
history.

`--succeeded` searches only the next 200 newest requests after the cursor that
match the project, `--worker` and `--mine`, and keeps the successes under an
active worker's current generation, with their dates. An empty answer, or no
next page, says nothing about older successes: for the complete history, leave
the flag out. A worker withdrawn and registered again may keep its generation,
so a success is not the same as the project's current registration, and it does
not show that the worker is set up correctly now.

**When you do not know whether a submission arrived**, look before you retry.
This applies after a lost answer, 503 `finalization_unconfirmed` or 409
`outcome_unknown` with `inspect_first`, and after
`previous_attempt_outcome_unknown`.

1. Run `list BROKER_PROJECT_ID --mine`.
2. Compare the time, the full SHA, the preset and the worker, and read a likely
   request with `status`.
3. If nothing matches, the submission may still be running. List again.

The list cannot tell which request belongs to your key, and two identical
submissions look alike. The same key may keep answering
`previous_attempt_outcome_unknown`. Submit with a new key only when you mean to
create a new request.

Submitting, listing and reading need `tests:run` on the project. A request can be
cancelled by its submitter, by an administrator and by the local operator, who
uses the CLI. Another account gets `not_submitter`. If the submitter loses
`tests:run`, a request the worker has not reported on is not delivered. It goes
on when the account gets the role back. A disabled account cannot be enabled
again, so an administrator should cancel what it left:
`worktree-control remote-verification cancel <request-id>`.

A submission is refused with `worker_unavailable` when the worker is not
registered for the project, with `preset_unavailable` when its registration
does not name the preset, and with `project_archived` for an archived project.

### Worker log codes

The worker's controller writes these lines to `logs/controller.log` in its state
directory. An exchange line appears when the state changes, not on every poll.
The codes carry no token, address or path, with one exception:
`remote_verification.worker_setup_problem` names the paths of this machine and
the command that corrects them. It stays in this file and on the terminal, and is
never sent to the broker. The terminal that started the worker shows the exchange
lines as sentences too, with the broker's address.

| Code | Meaning | What to do |
| --- | --- | --- |
| `remote_verification.worker_exchange_refused` | The broker refused the poll. The line has `status`, `category` and `reason`. | See the reasons below. |
| `remote_verification.worker_exchange_unreachable` | No valid answer from the broker. `reason: certificate_not_trusted` when the worker does not trust its certificate. | For a certificate of your own, start the worker with `NODE_EXTRA_CA_CERTS`. Otherwise check that the broker runs, `origin` and the network, and that both run the same release. |
| `remote_verification.worker_credential_unusable` | The credential file cannot be read or used. | Fix its type, owner, mode or content. |
| `remote_verification.worker_exchange_restored` | The broker answers again. | Nothing. |
| `remote_verification.worker_report_refused` | The broker refused a report. The line names the attempt and the reason, once per attempt and process. | See below. |
| `remote_verification.worker_assignment_not_accepted` | The worker did not store an assignment. The line names the attempt and the reason. | `worker_receipt_capacity_exhausted`: 1,000 receipts and none [can be replaced](#results-and-delivery). Recovery does not free a receipt; [prepare a new installation](#prepare-the-worker-installation) for this worker with new directories. Other reasons: check the worker ID and the worker's database. |
| `remote_verification.worker_setup_problem` | Something on this machine is set up wrong, found at the start or by a test. The line has `code`, and `path` and `correction` or `cause` and `exitCode`. | Follow `correction`. |
| `remote_verification.worker_setup_failed` | A test did not run. The line names the attempt and the reason that the result carries. | See [reasons of a failure](#reasons-of-a-failure). |
| `remote_verification.worker_git_failed` | A Git command failed while the worker prepared a checkout. The requester sees only `source_command_failed` and an empty log. The line names the attempt, the project, the step, the exit code and the `repository`: `source` is the clone in `sourceCachePath`, `workspace` the new checkout. | See [the steps](#a-failed-git-step). |
| `test_queue.admission_blocked` | This installation runs no new tests, because it cannot confirm that an earlier execution was cleaned up. | See [offline recovery](#offline-recovery-on-linux). |

| Reason of a refused poll | What to do |
| --- | --- |
| `credential_required` | Add `tokenFile`; the broker is not in `open` mode. |
| `credential_in_open_mode` | Remove `tokenFile`. |
| `credential_not_accepted_here` | The broker is in `token` mode. Use its installation token, not an account token or an old worker token. |
| `installation_token_in_account_mode` | Use the token of the worker's agent account. |
| `invalid_credential` | The token was revoked, replaced or has expired, or the account is disabled. Issue a new one. |
| `unrecognized_credential` | The file does not hold a token of a known form, for example a cut one or one with extra characters. Put the whole token there, and nothing else. |
| `credential_no_longer_valid` | The token stopped being valid during the request. Issue a new one. |
| `database_unavailable` | The broker cannot use its storage, for example because [its disk is full](authentication.md#after-an-unclean-stop-or-a-storage-failure). The token is still good; the worker goes on by itself when the broker answers again. |
| `worker_not_registered` | [Register the worker](#register-the-worker) again, with the account it now signs in with. |

A worker whose account lacks `executor` polls successfully and gets no work. It
logs nothing; the project status shows `ready: false`.

A refused report stays in the worker's database. The worker tries it again,
waiting longer after each definite refusal, up to five minutes. A restart tries
at once. The log line gives the status and reason:

- `404` `resource_not_found`: the account has no role left on the project.
- `403` `permission_denied`: the account lost `executor` and kept another role
  there.
- `403` `not_assigned`: the registration of the attempt was replaced.
- `409`, such as `report_conflict` or `stale_report`: the broker cannot accept
  this report for the attempt. Keep the reason and read the request's status
  before submitting again.

#### A failed Git step

| Step | What to check on the worker |
| --- | --- |
| `open_source`, `list_remotes`, `confirm_origin`, `clone` | The clone in `sourceCachePath` is damaged, for example after a loss of power, or cannot be read. Make a new clone at the same path; no restart is needed. |
| `fetch` | The network and the access to `sourceRemote`, then the clone as above. |
| `find_commit` | The commit is not in the source: push it, then submit again. If it is there, check the clone as above. |
| `checkout`, `inspect_workspace` | The free space and the access rights of `workspaceRoot`, then the clone as above. |

A worker with a damaged clone stays connected and `ready: true`; every request
fails until the clone is replaced.

### Stop or replace a worker

Withdraw a project by registering it without presets. In `better-auth` keep
`--account AGENT_ID`.

```bash
worktree-control worker register BROKER_PROJECT_ID --worker build-worker --name "Build worker" --no-presets
```

Pending requests for a withdrawn project or preset stay pending until it is
registered again or they are cancelled. A run already assigned can still report.

No operation deletes a worker. To stop its access, withdraw its projects and:

- in `better-auth`, revoke its token, disable its account or revoke its
  `executor` role;
- in `token` mode, [rotate the installation token](authentication.md#use-token-mode),
  which affects every client and cancels pending requests submitted with it;
- in `open` mode, close the listener or change the mode. Selecting another mode
  cancels the pending requests of the installation.

A [fence recovery](authentication.md#external-security-fence-and-protected-resume-p3b)
of the broker revokes every worker. Register each one again afterwards, once for
each of its projects: the first registration of a revoked worker keeps only the
project it names.

### After a crash or restart

- **Broker.** An execution that was not reported as finished shows
  `executionUncertain` until its worker reports again. An assignment without
  any report stays assigned and is delivered again, under all current checks.
- **Worker.** It reports the results it saved. A run whose process cleanup it
  cannot confirm becomes `uncertain` and blocks new tests on the worker. A test
  that an ordinary stop of the worker ended is `failed`, with `run_not_started` or
  `run_stopped_on_worker`; submit it again. After a
  reboot, start the controller, then use
  [offline recovery](#offline-recovery-on-linux) for what is still blocked.
- **Network loss.** Accepted work continues. Results and cancellation requests
  are exchanged after the connection returns.
- **Loss of power.** A leftover lock file can
  [refuse the start](authentication.md#a-start-refused-by-a-lock-file) of either
  controller.

### Upgrade an existing worker (integration branch)

Earlier releases provisioned each side from a file, with a worker token and
grants per principal. Protocol 2 replaces that protocol, so upgrade the broker
and the worker together.

The [explicit upgrade](authentication.md#the-explicit-upgrade-unreleased-integration-build),
run on each installation:

- revokes worker tokens, worker and principal grants and owner sessions, and
  cancels pending remote work;
- keeps the old requests. The plan gives every old remote project a project: the
  one a `bindings` decision names, otherwise a new one of its own. Its requests
  are readable with `tests:run` there, so grant roles on a new project before
  other accounts can read them;
- does not replay old idempotency keys: repeating an old submission creates a
  new request;
- keeps the worker's receipts. One with unconfirmed cleanup still blocks new
  tests until [recovery](#offline-recovery-on-linux).

To register the worker again:

1. Stop submitting and wait until the worker has finished its queue and
   delivered the results. Stop the worker's controller normally, with `Ctrl-C`
   or `SIGTERM`, never with `SIGKILL`. Then stop the broker's.
2. On each installation, run `upgrade inspect` and review the plan. A
   [`bindings` decision](authentication.md#upgrade-decisions) joins an old remote
   project with the project of its registration. Then run `upgrade apply`. The
   upgrade refuses an ID used by both an old remote project and a Knowledge
   project (`upgrade_mapping_collision`).
3. Start the broker. Find the project ID with `projects list`.
4. [Choose the credential](#choose-the-credential) for the broker's mode.
5. [Register the worker](#register-the-worker). The old worker ID can be used.
6. On the worker, replace the content of the token file, or remove `tokenFile`
   for an `open` broker. Set each `mappings[].projectId` to the broker's project
   ID. `localProjectId` stays.
7. Start the worker with the same option, and submit again the work that was
   cancelled.

The worker can log `remote_verification.worker_report_refused` for an attempt
from before the upgrade. The report stays in its database.

#### A worker that was killed with work waiting

An earlier release saved no recovery evidence for a request that still waited in
the worker's queue. If its controller was killed then, the receipt blocks all
tests on that installation for good: `inspect` shows `recovery_provenance_missing` with
`recoverable: false`, and `reconcile` refuses it. The way out is a new
installation for this worker:

1. Reboot the machine, so that no process of the old installation is left.
2. Do not start the old installation again. Keep its directories.
3. [Prepare the worker installation](#prepare-the-worker-installation) again,
   with a new data directory, state directory, source clone and workspace root.
4. Continue with step 4 above. Use the same worker ID, and set `localProjectId`
   to the new registration ID.

The broker keeps its projects and the old requests; the upgrade already
cancelled the unfinished ones. The worker's configuration and credential files
can be used again, with the new paths and registration ID. Nothing in the old
database moves: the worker's projects,
registrations and settings, its own token and mode, run history, and reports it
had not delivered.

### Results and delivery

Status distinguishes setup failure, execution failure and uncertainty. A worker
that reports an attempt as `uncertain` sends nothing more about it. The request
then stays `assigned` with `executionUncertain: true`, and neither `cancel` nor
recovery ends it; submit the work again with a new key.

The reported result includes requested/executed SHA, local run/attempt identity,
preset/environment fingerprints, source observations, exit and cleanup evidence.
Logs are the last uploaded tail, at most 200 lines of 2,000 characters, further
trimmed so the serialized report envelope stays within 512 KiB. Live
output and artifacts are not uploaded; an empty tail is not proof of no output.
Cancellation intent can be read while the worker is offline; confirmation waits
for owned-process cleanup. Terminal reports and acknowledgements survive
reopening the databases and are replayed without creating a new execution.

The worker polls every second and takes at most one assignment per poll. Each
tick makes at most three report-upload calls before polling again, rotating
among attempts so rejected reports cannot monopolize delivery. With the
transport's 15-second timeout, upload waits contribute at most 45 seconds
between polls regardless of backlog size. Polling, preparation and cleanup add
their own time; this is not an end-to-end cancellation deadline. Cancellation
pages also rotate, and each delivered assignment includes its own durable
cancellation intent.

A worker keeps at most 1,000 receipts. At that limit a new assignment replaces
the oldest receipt whose final report the broker acknowledged and whose process
cleanup is confirmed. A receipt with a recovery audit is never replaced. When no
receipt can go, for example because the broker refuses the reports of a replaced
registration, the worker accepts no new assignment and logs
`remote_verification.worker_assignment_not_accepted`; reports are still
delivered. Local run details remain protected from normal history pruning until
a durable receipt outcome preserves their completion evidence. This can retain
up to 1,000 additional run details while collection is delayed.

### Reasons of a failure

The `errorCode` of a result is one of a fixed list. It never holds a path, output
or a secret. `status REQUEST_ID --text` adds a sentence that says what to correct
and on which machine. The project's workers view lists all of them at the end of
the setup steps. The list is
[`remote-setup-failures.ts`](../src/shared/contracts/remote-setup-failures.ts).

The code stays a free identifier in the protocol and in the database. A broker of
an earlier build stores and answers codes it does not know, and a code of an
earlier worker is shown as it came.

A failed `pnpm install` is told apart by the last known error code that pnpm
printed, for example `ERR_PNPM_OUTDATED_LOCKFILE` as
`dependency_lockfile_outdated`, `ELIFECYCLE` as `dependency_script_failed` and
`ERR_PNPM_META_FETCH_FAIL` as `dependency_registry_unreachable`. Anything else
is `dependency_install_failed`. The output itself is not kept.

### Worker-local dependency preparation

Omitting `dependencySetup` preserves the dependency-free behavior. A mapping may
explicitly add this privileged local configuration; assignments cannot supply or
override any of its values:

```json
{
  "preparationTimeoutMs": 600000,
  "dependencySetup": {
    "kind": "pnpm",
    "nodeExecutable": "/opt/worker-tools/node/bin/node",
    "nodeVersion": "24.15.0",
    "pnpmEntryPoint": "/opt/worker-tools/pnpm/node_modules/pnpm/bin/pnpm.mjs",
    "pnpmVersion": "11.5.2",
    "scripts": "trusted-repository"
  }
}
```

These are illustrative local paths, not a toolchain installer. The worker must
already have the executable Node binary and pnpm's JavaScript entry point
`bin/pnpm.mjs`, which `npm install --prefix /opt/worker-tools/pnpm pnpm@11.5.2`
puts in place. Node reads that file, so it has to be readable and not
executable. A file that everybody can write to is refused. Node
must be at least 22 and match the configured exact version; pnpm must be an
exact version in the supported 11.1+ major-11 range and match both its reported
version and the committed `packageManager` pin. Missing or mismatched tools fail
preparation. No Corepack, global installation, package-manager switching or
repository-requested runtime download is allowed. Repositories declaring
`devEngines.runtime` or `engines.runtime` are refused in this slice. pnpm checks
engine compatibility with `engineStrict` enabled.

pnpm `configDependencies` plugins are unsupported in this slice. An offline,
frozen configuration probe with repository hooks disabled refuses configured
plugins as `dependency_config_plugins_unsupported` before verification. The
launcher also disables config-dependency bootstrap in nested invocations, so
it cannot install plugins before dispatching a verification script. Repository
pnpmfile hooks remain available under `trusted-repository`.

Every attempt starts from a fresh exact-SHA clone with no borrowed or committed
`node_modules`. A committed regular `pnpm-lock.yaml` with lockfile version 9.0
is mandatory. Installation uses `--frozen-lockfile`, includes development
dependencies, and does not fetch runtime entries. pnpm refuses an out-of-sync
lockfile rather than updating it. The worker also checks dependency metadata
hashes and complete Git source observations after setup and before execution;
tracked source/lockfile changes prevent execution. Normal registered-project
verification never installs dependencies automatically.

Both policies require a trusted repository and trusted pushers. With
`scripts: "ignore"`, pnpm skips installation lifecycle scripts, implicit
pre/post script hooks and pnpmfile hooks. Explicitly requested verification
scripts still execute, including scripts they delegate to with pnpm. With
`scripts: "trusted-repository"`, root lifecycle scripts, repository hooks and
build scripts allowed by the repository's pnpm policy can execute code. This
policy does not grant blanket permission to build every dependency. WinPath's
committed `allowBuilds` remains the dependency build policy. Neither option is a
sandbox: repository verification scripts still run with the worker account's
filesystem and network permissions. Secret-free preparation cannot install from
a registry that requires credentials under this contract.

Git fetch, setup and execution receive an explicit secret-free environment,
fresh attempt-owned HOME/TMP and XDG directories, and a private pnpm store/cache.
The private Node link and pnpm launcher precede fixed system directories in PATH.
No controller PATH, environment, SSH agent, user Git configuration or registry
credentials are copied. Inline auth/token/password settings in a root `.npmrc`
are refused.
Trusted source-cache Git configuration and committed repository configuration
remain executable inputs; do not put secrets in them. Setup stdout/stderr is
not published. Only [codes of a fixed list](#reasons-of-a-failure) are retained; normal test
output retains the existing bounded-tail contract.

The attempt-owned pnpm launcher applies the same explicit store/cache, engine,
script and hook settings during installation, verification and ordinary nested
pnpm calls, including the `npm_execpath` route. CLI settings prevent repository
YAML from overriding this worker policy. `verifyDepsBeforeRun` is disabled:
verification uses the dependencies prepared under the preparation deadline,
even if pnpm's freshness state is missing or stale. It must not run a second
implicit install during execution. Package-manager and runtime mismatch policy
is `error` for both top-level and nested calls, preventing implicit toolchain
downloads. Tool version discovery runs outside the checked-out repository so
it cannot load that repository's hooks. The launcher loads the pinned pnpm
entry point in the same Node process; process ownership and cancellation do
not gain another subprocess layer. This is configuration enforcement for
trusted repository scripts, which retain their account permissions and can
explicitly run other tools or commands.

The environment fingerprint includes setup policy, exact tool versions and
paths, Node binary and pnpm entry-point hashes, normalized launcher contents,
install/execution options, preparation budget and dependency metadata hashes.
Metadata includes `package.json`,
`pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc` and pnpmfile files; other tracked
inputs remain attributed to the exact source SHA. Attempt HOME/TMP paths are
normalized. This records the supplied toolchain, not a complete digest of every
file in its installed distribution or external service state.

### Preparation deadline and cleanup evidence

`preparationTimeoutMs` defaults to ten minutes and accepts one second through
thirty minutes. It starts when the existing finite queue admits preparation,
not while the job is waiting in that queue. It spans lifecycle/Git admission,
fetch, checkout, tool checks, installation and preflight source checks. The
preset's execution timeout starts separately with test execution. Git commands
also keep their shorter per-command bounds. Deadline/cancellation stops new
preparation steps and signals only freshly owned detached process groups,
including their remaining descendants after launcher exit.

Cancellation during lifecycle or Git admission removes/skips inert waiting
work. Active Git/setup commands are drained and their owned groups stopped
through the existing `OwnedProcessGroup` adapter. Cleanup can outlast the
preparation budget: TERM has a 3.5-second grace period, followed by KILL and a
one-second exit check, plus bounded process-inspection retries. The deadline is
a stop request, not permission to discard process ownership or a guaranteed
wall-clock response time for filesystem/kernel operations.

Preparation retains the same shared queue slot and workspace exclusion until
owned-process stop and workspace disposal are confirmed. Setup failures never
start the verification command. Durable reports distinguish policy/lock/tool
refusal, `dependency_install_failed`, `dependency_metadata_changed`,
`preparation_timeout` and `preparation_cancelled`, with termination and cleanup
evidence. Unconfirmed process or workspace cleanup produces `uncertain`, keeps
ownership/capacity and blocks new finite execution. It must not be called a
successful cancellation. Existing immutable receipt ordering, retry/ACK rules,
protected run history and at most three uploads per tick remain in force.

The added tests include isolated locked local dependencies with a real available
pnpm distribution, failing/fixed revisions, lock/tool refusals and controlled
fetch/install cancellation, timeout and cleanup failures. Further regressions
check both script policies, install counts, private store/cache settings,
stale-state nested pnpm execution and refusal of nested toolchain downloads.
Parent verification passed these regressions in the full `pnpm check` run:
1,558 Vitest tests across 136 files and 22 script tests, with lint and typecheck.
This historical evidence covers local fixtures. The later Angular trial at
`bb56f48` separately passed real cross-host frozen setup and failed/fixed checks;
its full managed check passed 1,606 Vitest tests and 62 script tests. See the
runbook for exact source attribution and run IDs.

After a restart, accepted work with unknown process cleanup blocks new finite
jobs in the worker installation, even if the remote configuration is omitted.
There is no automatic release. The recovery operation below can reconcile
one attempt with sufficient evidence; all other unresolved attempts retain the
block. Do not delete receipts or assume a PID/port proves process ownership.
Work for which the worker had not started a process yet does not block, even when
it waited in the test queue. It ends as `failed` with `run_not_started`; submit it
again. This does not cover a receipt that
[an earlier release left behind](#a-worker-that-was-killed-with-work-waiting).

### Offline recovery on Linux

The supported recovery evidence is a different kernel boot on the same Linux
host and the original installation. Same-boot uncertainty remains blocked even
if a launcher has exited, a saved PID has been reused, or no process can be seen
at that PID. Recovery never signals a saved process, retries an assignment or
changes its execution outcome. A reboot is an operator prerequisite, not an
action performed by this command. This fragment does not provide a same-boot
recovery procedure.

Start the worker's controller before you recover anything, with its remote
configuration. The start can finish an interrupted fence write, and it records
the results of runs whose cleanup the run history confirms. `inspect` does
neither. Right after a crash it can therefore refuse with
`security_fence_recovery_required`, or show `blocked: true` for an attempt that
a start would clear. Do not resume the fence for that refusal. Follow
[after an unclean stop](authentication.md#after-an-unclean-stop-or-a-storage-failure)
only if the start refuses too.

Recover only if that start logs `test_queue.admission_blocked`. Each
reconciliation excludes the attempt's source cache for good. While tests are
blocked, a request that the worker takes ends with `admission_failed`; submit it
again.

With the controller stopped, run the commands as the account that owns the
installation, with its normal data/state options. The controller lock is the
authority. No credential is read from the environment:

```bash
worktree-control remote-verification inspect
worktree-control remote-verification inspect --attempt-id ATTEMPT
worktree-control remote-verification reconcile --attempt-id ATTEMPT --operation-id OPERATION
```

`inspect` answers `{ "attempts": [...], "truncated": false }`, with one attempt
when `--attempt-id` names it and at most 100 otherwise. The attempts that can be
reconciled come first, then the other blocked ones. Each entry has the exact
attempt/run identity, the original cleanup/outcome, a `code`, the boot and
retained paths of validated provenance, and any saved audit. Its `blocked` field
conservatively describes receipt evidence without using retained local run
details to infer cleanup. It opens SQLite read-only, performs no migrations and
creates no recovery key or journal. SQLite may leave an empty `-wal` and a
`-shm` file beside the database; the next ordinary opening removes them when it
closes.

`reconcile` answers the audit. Both commands acquire the existing controller
and database singleton locks. A live controller refuses them with
`worker_recovery_offline_required`; another database owner causes refusal too.
A refusal is one JSON line on standard error with a fixed `reason`, and for
`reconcile` with the effect. No listener serves these operations, so no agent,
worker or installation token can recover or inspect. There is no `--yes` or
force-clear option.

Before the first Git, setup or test subprocess, the worker commits a local
recovery journal through its existing SQLite connection with FULL durability.
The journal records exact assignment/run identity, host and boot identity,
workspace-root and source-cache directory identities, and three previously
absent attempt slots for workspace, HOME and TMP. It precedes slot creation and
covers a crash between spawning and recording process details, including
remaining descendants after launcher death. A crash before this commit cannot
leave an unjournaled subprocess from this preparation path. Missing or ambiguous
journals still fail closed; they are never backfilled from saved PIDs.

The adapter reads the root-managed `/etc/machine-id` and kernel
`/proc/sys/kernel/random/boot_id`; neither comes from command arguments,
configuration or receipt assertions. A private random key beside the database
signs provenance and recovery audits. It is synchronized before work and bound
to the canonical database path and database/key device/inode identity. Copying
a receipt, database, or key to a different installation does not establish
recovery authority. Missing keys, modified signatures, unreadable probes,
different hosts, replaced roots/caches and symlinked paths cause refusal without
signals or deletion. This proof assumes native Linux host identity and kernel
boot semantics. Cloned machine identities, VM snapshot rollback and externally
fabricated procfs identities are outside this supported proof. A restore or
installation move does not preserve this recovery authority.

Reconciliation records process exit separately from filesystem disposition.
This fragment retains all artifact slots and the original source cache in place,
without traversing their contents or claiming removal. Some slots may already
be absent. The signed audit explicitly records `same-host-different-boot` and
`retained-excluded`, the local operator (`operator` / `local_lock`), operation
ID, observed boot and time. An audit that an owner session of an earlier release
signed stays valid, with its owner. No operation ID repeats or replaces it. An
older release does not recognize the operator's audit and keeps the attempt
blocked. It is local metadata alongside the receipt, outside report bodies and
acknowledgements. The original uncertain report stays uncertain, and the broker
continues to receive that immutable report. No result is upgraded to a pass.

Retained paths are permanently excluded from finite-job working directories
and worker preparation/cache selection. Checks run at enqueue and again before
preparation/execution, including startup without remote configuration. Symlink
aliases are refused. To run further remote checks, configure a new independent
worker-owned source clone at a different path; the original source cache may
contain interrupted Git state. New attempt slots can use the original workspace
root when they do not overlap retained paths. Do not repurpose the retained
paths. Removing artifacts, reclaiming audited receipts and releasing these
exclusions require a later maintenance design. These checks do not sandbox
trusted repository code or constrain unrelated programs running as the account.

Use the same operation ID to retry an identical recovery request. It returns the
saved audit, including after reopen or a lost response. Reusing the ID for
another attempt, or another operation ID for that attempt, is a conflict. The
audit and provenance are monotonic; stale report callbacks cannot erase them.
Failures before/during the transaction leave the attempt blocked. Recovery
performs no filesystem cleanup, so there is no deletion/save crash window or
partial cleanup to disguise. Missing local run history, a withdrawn or replaced
registration and omitted/changed remote configuration cannot select replacement paths or
erase another attempt's blocker. Receipt metadata scans retain the 1,000-record
cap; recovery and assignment metadata projections are also byte-bounded.

This implementation adds simulated boot-transition tests, ownership/path and
transaction regressions, and a subprocess crash fixture with a surviving finite
descendant. Parent verification exercised these checks on an isolated Linux VPS.
The full suite required focused rechecks after a crash-fixture synchronization
fix; an existing SQLite stress test also exceeded its five-second default on
the prior baseline and passed with a fifteen-second test budget. Exact results
and failed runs are retained in Knowledge. There was no clean single full-suite
pass on this VPS run. No machine restart was performed. Full controller
process-crash and actual reboot recovery acceptance remain open. Actual
cross-host Angular failing/fixed execution passed later at `bb56f48`, as
recorded above; it does not change the historical VPS run results.

## SaaS path and open decisions

Optional SaaS hosts knowledge and coordination/control services. Customers
supply execution hardware and model access initially. Self-hosting supports the
same remote checks. Hosted memory works without a worker, and verification
works before adopting memory. Operator-hosted runners are a separate possible
paid offering, not included in a small hosting fee by default.

Later [fleet adapters](agent-fleet-coordination-plan.md) may launch, wake, and
cancel supported agent sessions. Ownership of development/test processes does
not imply control of an external LLM client.

The experimental fragment makes initial choices for transport, access scopes,
trusted sources, fingerprints, registration and offline cancellation. Enrollment
of many workers, unattended credential rotation, retention maintenance and
same-boot recovery from unknown process ownership remain open. No provider,
price, remote-client compatibility, or deployment is agreed by this plan.
