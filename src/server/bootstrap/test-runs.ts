import { isDeepStrictEqual } from "node:util";
import { accountId, projectId } from "@/shared/contracts/operations";
import type { TestRunInput } from "@/shared/contracts/test-run-operations";
import type { ControlService } from "../control-service";
import type { GitWorktreeReader } from "../git-worktrees";
import type { LogWriter } from "../log-writer";
import { resolveTestEnvironment, testProfileFor } from "../modules/environments";
import { OperationError, type IntentOrigin, type TestRunIdentity, type TestRunOperationPorts } from "../modules/operations";
import {
  projectTestPreset, TestQueueError, TestRunAdministration, VerificationHistoryService, type TestRunOwnershipEvidence,
} from "../modules/verification";
import type { SqliteStateStore } from "../sqlite-store";
import type { TestIntentOrigin, TestRunOrigin } from "../state-store";
import { ProjectTestCommandResolver } from "../test-command";
import type { TestJobManager } from "../test-job-manager";
import { claimAuditActor } from "./claims";
import { registrationHold } from "./runtime-lifecycle";
import {
  testQueueResult, testRunAdminStopResult, testRunComparisonResult, testRunFullStatus, testRunHistoryResult, testRunInspectResult,
  testRunLogsResult, testRunLookupResult, testRunMetricsResult, testRunReadResult, testRunSummaryResult,
} from "./test-run-projections";

interface TestRunOptions {
  jobs: TestJobManager;
  service: Pick<ControlService, "holdRegistration" | "statusWaitPool" | "worktreeUnderMaintenance">;
  git: Pick<GitWorktreeReader, "list" | "observe">;
  logs: Pick<LogWriter, "controller">;
  commands?: Pick<ProjectTestCommandResolver, "discover" | "resolve">;
}

const missing = () => new OperationError("not_found", "resource_not_found");
const conflict = (reason: string) => new OperationError("conflict", reason);

function queueFailure(error: unknown): never {
  if (!(error instanceof TestQueueError)) throw error;
  switch (error.code) {
    case "run_not_found": throw missing();
    case "not_originating_session": throw new OperationError("forbidden", error.code);
    case "queue_full": throw new OperationError("busy", error.code);
    case "queue_unavailable": throw new OperationError("unavailable", "test_queue_blocked");
    case "path_unavailable": throw conflict("worktree_unavailable");
    case "authorization_unavailable": throw new OperationError("unavailable", error.code);
    default: throw conflict(error.code);
  }
}

/** Git failures carry paths and output. Answer with a fixed reason; a read the caller ended is retryable. */
async function gitRead<T>(read: () => Promise<T>, signal: AbortSignal | undefined, reason: string): Promise<T> {
  try { return await read(); } catch {
    throw signal?.aborted ? new OperationError("unavailable", "request_cancelled", { retry: "retry" })
      : new OperationError("unavailable", reason);
  }
}

function storedProof(proof: TestIntentOrigin): IntentOrigin {
  return {
    ...proof,
    principal: proof.principal.kind === "account" ? { kind: "account", accountId: accountId(proof.principal.accountId) } : proof.principal,
    projectId: proof.projectId === null ? null : projectId(proof.projectId),
  };
}

/**
 * The runner decides the permission and binding. Check the concrete reservation, path and lifecycle at the effect.
 * The commit and the dispatch of a claimed run require the exact slot version. The dispatch of a run accepted without
 * a claim requires only that the slot is empty now.
 */
function checkReservation(store: SqliteStateStore, input: TestRunInput<"test_run.enqueue">, identity: TestRunIdentity, now: number,
  phase: "commit" | "dispatch") {
  if (identity.projectId !== null) {
    const parent = store.projectDirectoryReader().project(identity.projectId);
    if (!parent || parent.status !== "active") throw conflict("project_archived");
  }
  const slot = store.claimSlots().readSlot(input.registrationId, now);
  if (!slot || slot.registrationId !== input.registrationId) throw conflict("resource_changed");
  const exact = phase === "commit" || input.reservationId !== undefined;
  if (exact && slot.version !== identity.slotVersion) throw conflict("resource_changed");
  if (slot.legacyOccupied || (slot.claim && !isDeepStrictEqual(slot.claim.holder, identity.session))) {
    throw new OperationError("claim_held", "claim_held_by_another_session");
  }
  if (slot.claim?.claimId !== input.reservationId) throw conflict("reservation_mismatch");
  if (slot.claim && slot.claim.worktreePath !== input.worktreePath) throw conflict("claim_worktree_mismatch");
}

/** One finite-job owner and one registration hold, shared with runtime, cache maintenance and configuration. */
export function testRunPorts(store: SqliteStateStore, options: TestRunOptions): TestRunOperationPorts {
  const { jobs, service, git, logs } = options;
  const holdRegistration = registrationHold(service);
  const commands = options.commands ?? new ProjectTestCommandResolver();
  const history = new VerificationHistoryService(store);
  const admin = new TestRunAdministration({ jobs, audit: store, admission: store.admission,
    accountKind: id => {
      const kind = store.getPrincipal(id)?.kind;
      return kind === "human" || kind === "agent" ? kind : null;
    },
    log: (event, details) => logs.controller(event, details) });
  const epoch = service.statusWaitPool().epoch;
  const registration = (runId: string) => {
    const id = store.testRunRegistrationId(runId);
    if (!id) throw missing();
    return id;
  };
  const evidence = (runId: string) => {
    const found = jobs.administrativeEvidence(runId);
    if (!found || found.run.id !== runId) throw missing();
    return found;
  };
  // A run's project is its registration. Each status carries the shared wait epoch, so a restart changes every cursor.
  const source = (found: TestRunOwnershipEvidence) => ({ registrationId: found.run.projectId, run: found.run, evidence: found, epoch });
  const summary = (runId: string) => {
    const entry = store.getTestSummary(registration(runId), runId);
    if (!entry) throw missing();
    return entry;
  };

  return {
    resolveRun(runId) {
      const registrationId = store.testRunRegistrationId(runId);
      if (!registrationId) return null;
      const origin = store.getTestRunOrigin(runId);
      return { registrationId, runId, origin: origin?.session ?? null };
    },
    resolveIntent(address) {
      const { credential, originalKey } = address;
      const matches = store.findTestRunIntents(credential.credentialId, credential.generation, originalKey);
      const saved = matches.find(row => row.registrationId === address.registrationId && row.intent.worktree === address.worktreePath
        && row.intent.preset === address.presetId && isDeepStrictEqual(row.principal, address.principal)
        && isDeepStrictEqual(row.args, address.args ?? []));
      if (!saved) return null;
      const origin = storedProof(saved.intent);
      const proof = { origin, mappingVersion: saved.mappingVersion };
      if (matches.length !== 1) return { ...proof, result: testRunLookupResult("ambiguous") };
      const found = jobs.administrativeEvidence(saved.runId);
      if (!found || found.run.id !== saved.runId || found.run.projectId !== saved.registrationId
        || found.run.worktreePath !== origin.worktree || found.run.presetId !== origin.preset) {
        return { ...proof, result: testRunLookupResult("unavailable") };
      }
      return { ...proof, result: testRunLookupResult(testRunFullStatus(source(found))) };
    },
    async prepare(input, signal) {
      const { registrationId, worktreePath, presetId } = input;
      const hold = await holdRegistration(registrationId, signal);
      try {
        const repository = await store.admission.run(() => store.getProject(registrationId)?.repositoryPath, { signal });
        if (!repository) throw missing();
        const trees = await gitRead(() => git.list(repository), signal, "worktree_discovery_failed");
        const worktree = trees.find(tree => !tree.prunable && tree.path === worktreePath);
        if (!worktree) throw conflict("worktree_unavailable");
        const sourceObservation = await gitRead(() => git.observe(worktree.path, { signal }), signal, "source_observation_failed");
        return {
          release: () => hold.release(),
          enqueue(identity, commit) {
            checkReservation(store, input, identity, identity.now, "commit");
            // A cache deletion that began earlier excludes the run; a later one finds it in the queue.
            if (service.worktreeUnderMaintenance(worktree.path)) throw conflict("worktree_busy");
            const project = store.getProject(registrationId);
            if (!project || project.repositoryPath !== repository) throw conflict("resource_changed");
            // Refused before the preset is discovered; the job manager checks again.
            if (!jobs.acceptsRuns()) throw new OperationError("unavailable", "test_queue_blocked");
            let presets;
            try { presets = commands.discover(worktree.path); }
            catch { throw new OperationError("unavailable", "preset_discovery_unavailable"); }
            if (!presets.some(preset => preset.id === presetId)) throw new OperationError("not_found", "preset_not_found");
            let resolved;
            try { resolved = commands.resolve(worktree.path, presetId, input.args); }
            catch { throw new OperationError("invalid_request", "invalid_test_command"); }
            const command = { ...resolved, preset: projectTestPreset(project, resolved.preset) };
            const profile = testProfileFor(project, command.preset);
            if (!identity.fullAuthority && profile.policy.mode !== "clean") throw new OperationError("forbidden", "test_environment_forbidden");
            let environment;
            try { environment = resolveTestEnvironment({ project, worktree, profile }); }
            catch { throw conflict("test_environment_unavailable"); }
            const origin: TestRunOrigin = {
              registrationId, mappingVersion: identity.mappingVersion, projectId: identity.projectId,
              reservationId: input.reservationId ?? null, session: identity.session, principal: identity.principal,
              args: input.args ?? [], intent: identity.origin,
            };
            const actor = claimAuditActor(identity.principal);
            try {
              const run = jobs.enqueue({
                projectId: registrationId, worktree, command, environment, sourceObservation, actor,
                idempotencyKey: identity.idempotencyKey, origin,
                reauthorize(current, stored) {
                  if (!isDeepStrictEqual(stored, origin) || current.projectId !== registrationId
                    || current.worktreePath !== worktreePath || current.presetId !== presetId) throw conflict("resource_changed");
                  checkReservation(store, input, identity, identity.recheck().now, "dispatch");
                },
              }, commit);
              logs.controller("test_run.queued", { runId: run.id, registrationId, presetId, actor });
              return testRunFullStatus(source(evidence(run.id)));
            } catch (error) { return queueFailure(error); }
          },
        };
      } catch (error) {
        hold.release();
        throw error;
      }
    },
    cancel({ runId }, session, commit) {
      try { jobs.cancelIntent(runId, session, commit); } catch (error) { return queueFailure(error); }
      const cancelled = evidence(runId);
      logs.controller("test_run.cancelled", { runId, registrationId: cancelled.run.projectId });
      return testRunFullStatus(source(cancelled));
    },
    async adminStop(input, actor, requestId, commit, recheck) {
      const registrationId = await store.admission.run(() => {
        recheck();
        return evidence(input.runId).run.projectId;
      });
      await commit();
      const stopped = await admin.stopAuthorized({ ...input, requestId }, actor, recheck);
      return testRunAdminStopResult(registrationId, stopped);
    },
    setLimit({ limit, shortRunSlot }) {
      const queue = jobs.setLimit(limit, shortRunSlot);
      logs.controller("test_queue.updated", { limit, shortRunSlot: queue.shortRunSlot === true });
      return testQueueResult(queue, jobs.acceptsRuns());
    },
    read(request, grants) {
      switch (request.operation) {
        case "test_queue.read": return testQueueResult(jobs.status(), jobs.acceptsRuns());
        case "test_run.read": return testRunReadResult(source(evidence(request.input.runId)), request.input.compact);
        case "test_run.logs": return testRunLogsResult(evidence(request.input.runId).run.logs, request.input.limit);
        case "test_run.summary": return testRunSummaryResult(registration(request.input.runId), summary(request.input.runId));
        case "test_run.history_list": {
          const { registrationId, ...filters } = request.input;
          try { return testRunHistoryResult(registrationId, history.list({ ...filters, projectId: registrationId })); }
          catch (error) {
            if (error instanceof Error && error.message === "Invalid verification history cursor.") {
              throw new OperationError("invalid_request", "invalid_history_cursor");
            }
            throw error;
          }
        }
        case "test_run.metrics": {
          const { registrationId, ...filters } = request.input;
          return testRunMetricsResult(registrationId, history.metrics({ ...filters, projectId: registrationId }));
        }
        case "test_run.compare": {
          const { leftRunId, rightRunId } = request.input;
          return testRunComparisonResult(registration(leftRunId), registration(rightRunId),
            history.compareEntries(summary(leftRunId), summary(rightRunId)));
        }
        case "test_run.admin_inspect": {
          const { runId } = request.input;
          // An inspection reports a missing record as found=false. Audit rows are read only for runtime:administer.
          return testRunInspectResult(registration(runId), admin.inspectAdmitted(runId, grants.audit), grants);
        }
      }
    },
  };
}
