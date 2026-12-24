import type { TestRunPrincipal } from "@/server/state-store";
import { TestQueueError, type RegistryTestJobs } from "./registry-jobs";
import { admitWithRetry, type DatabaseAdmission } from "@/server/database-admission";
import type { TestRun } from "@/shared/contracts";
import {
  administrativeStopAction, nextStep, resolveRun, type AdministrativeStopAction, type RunResolutionReason,
  type RunPersistenceState, type RunResolutionState, type TestRunOwnershipEvidence,
} from "./run-ownership";

/** The OS account of an audit row written by the admin socket before D3-7. New rows name an `actor` instead. */
export interface AdministrativeOperator {
  kind: "local-admin-socket";
  uid: number | null;
  user: string | null;
}

export interface TestRunAdministrationAuditEntry {
  event: "test_run.admin_stop_requested" | "test_run.admin_stop_result";
  requestId: string;
  runId: string;
  projectId: string | null;
  operator: AdministrativeOperator | null;
  /** Absent only from rows that predate D3-7. */
  actor?: TestRunPrincipal;
  reason: string;
  action?: StopAction;
  outcome?: RunResolutionState;
  outcomeReason?: RunResolutionReason | "stop_request_failed";
  phaseBefore?: TestRun["phase"] | null;
  /** Live phase and cleanup held by the owner after the wait. */
  phaseAfter?: TestRun["phase"] | null;
  cleanupAfter?: string | null;
  /** The committed record after the wait and the state of the run's newest write. */
  durablePhaseAfter?: TestRun["phase"] | null;
  persistenceAfter?: RunPersistenceState | null;
}

export interface TestRunAdministrationRecord extends Omit<TestRunAdministrationAuditEntry, "operator"> {
  at: string;
  operator: AdministrativeOperator | null;
}

/** Append-only controller audit; written with the same single store connection. */
export interface TestRunAdministrationAudit {
  recordTestRunAdministration(entry: TestRunAdministrationAuditEntry): void;
  listTestRunAdministration(runId: string, limit: number): TestRunAdministrationRecord[];
}

const MAX_WAIT_MS = 120_000;
const POLL_MS = 100;
const MAX_POLL_MS = 500;
const AUDIT_READ_LIMIT = 10;
/** `claimAuditActor` of an account; runs of the registry store it since D3-7. */
const ACCOUNT_ACTOR = "account:";

/** `undetermined`: the owner timed out or failed without returning its decision; an effect may have started. */
export type StopAction = AdministrativeStopAction | "undetermined";

export interface TestRunInspection {
  version: 1;
  runId: string;
  found: boolean;
  run: RunProjection | null;
  ownership: OwnershipProjection | null;
  durableRecord: DurableProjection | null;
  resolution: { state: RunResolutionState; reason: RunResolutionReason; nextStep: string; stopEffect: AdministrativeStopAction };
  audit: TestRunAdministrationRecord[];
}

export interface TestRunStopResult {
  version: 1;
  requestId: string;
  runId: string;
  action: StopAction;
  outcome: RunResolutionState;
  reason: RunResolutionReason | "stop_request_failed";
  nextStep: string;
  waitedMs: number;
  before: { phase: TestRun["phase"]; cleanup: string | null } | null;
  /** Newest state held by the owner; see `durableRecord` for what is committed. */
  run: RunProjection | null;
  durableRecord: DurableProjection | null;
}

type RunProjection = ReturnType<typeof runProjection>;
type OwnershipProjection = ReturnType<typeof ownershipProjection>;
type DurableProjection = ReturnType<typeof durableProjection>;

export interface TestRunAdministrationDependencies {
  jobs: Pick<RegistryTestJobs, "administrativeEvidence" | "administrativeStopAdmitted">;
  audit: TestRunAdministrationAudit;
  admission: DatabaseAdmission;
  /** The stored kind of an account, read under the caller's admission. Actor strings name an account without its kind. */
  accountKind?(accountId: string): "human" | "agent" | null;
  log?(event: string, details: Record<string, unknown>): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

export interface AuthorizedTestStop {
  /** Outside admission after the registry commit. Rechecks in the same admission as audit and stop. */
  stopAuthorized(input: { runId: string; reason: string; waitMs: number; requestId: string },
    actor: TestRunPrincipal, recheck: () => void): Promise<TestRunStopResult>;
}

/** Internal projections only. The operation must gate command, error, audit and holder fields at release. */
export class TestRunAdministration implements AuthorizedTestStop {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly dependencies: TestRunAdministrationDependencies) {
    this.now = dependencies.now ?? (() => performance.now());
    this.sleep = dependencies.sleep ?? (ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); }));
  }

  private requesterKind(actor: string): ReturnType<typeof requesterKind> {
    if (!actor.startsWith(ACCOUNT_ACTOR)) return requesterKind(actor);
    return this.dependencies.accountKind?.(actor.slice(ACCOUNT_ACTOR.length)) ?? "other";
  }

  /** The caller holds admission. A missing record is reported, never treated as quiescence. */
  inspectAdmitted(runId: string, includeAudit: boolean): TestRunInspection {
    const evidence = this.dependencies.jobs.administrativeEvidence(runId);
    const records = includeAudit ? this.dependencies.audit.listTestRunAdministration(runId, AUDIT_READ_LIMIT) : [];
    return this.inspection(runId, evidence, records);
  }

  async stopAuthorized(input: Parameters<AuthorizedTestStop["stopAuthorized"]>[0], actor: TestRunPrincipal, recheck: () => void): Promise<TestRunStopResult> {
    const { jobs, audit, admission } = this.dependencies;
    const waitMs = Math.min(Math.max(0, Math.trunc(input.waitMs)), MAX_WAIT_MS);
    const started = this.now();
    const deadline = started + waitMs;
    const base = { requestId: input.requestId, runId: input.runId, operator: null, actor, reason: input.reason };
    // Authorize, audit and apply the owner's decision in one synchronous gate.
    // Once the effect starts, even a failed checkpoint can mean a stop was sent.
    const { before, action, failure } = await admission.run(() => {
      recheck();
      const before = jobs.administrativeEvidence(input.runId);
      if (!before) throw new TestQueueError("run_not_found");
      audit.recordTestRunAdministration({ ...base, event: "test_run.admin_stop_requested", projectId: before.run.projectId,
        phaseBefore: before.run.phase });
      try {
        const action: StopAction = jobs.administrativeStopAdmitted(input.runId).action;
        return { before, action, failure: null };
      } catch (error) {
        return { before, action: "undetermined" as const, failure: error ?? new Error("Stop failed.") };
      }
    });
    let latest = await this.evidence(input.runId);
    for (let delay = POLL_MS; !failure && resolveRun(latest).state === "pending" && this.now() < deadline; delay = Math.min(delay * 2, MAX_POLL_MS)) {
      await this.sleep(Math.min(delay, Math.max(1, deadline - this.now())));
      latest = await this.evidence(input.runId);
    }
    const resolution = resolveRun(latest);
    const outcome: RunResolutionState = failure ? "unresolved" : resolution.state;
    const reason = failure ? "stop_request_failed" as const : resolution.reason;
    const result: TestRunStopResult = {
      version: 1,
      requestId: input.requestId,
      runId: input.runId,
      action,
      outcome,
      reason,
      nextStep: failure
        ? `The controller refused or failed the stop request (${failureMessage(failure)}). Inspect run ${input.runId} with test_run.admin_inspect before retrying.`
        : nextStep(resolution.reason, input.runId),
      waitedMs: Math.max(0, Math.round(this.now() - started)),
      before: { phase: before.run.phase, cleanup: before.run.telemetry?.cleanup ?? null },
      run: latest ? runProjection(latest.run) : null,
      durableRecord: latest ? durableProjection(latest) : null,
    };
    await admitWithRetry(admission, () => audit.recordTestRunAdministration({
      ...base, event: "test_run.admin_stop_result", projectId: before.run.projectId,
      action, outcome, outcomeReason: reason, phaseBefore: before.run.phase,
      phaseAfter: latest?.run.phase ?? null, cleanupAfter: latest?.run.telemetry?.cleanup ?? null,
      durablePhaseAfter: latest?.durable?.phase ?? null, persistenceAfter: latest?.persistence ?? null,
    }), { reserved: true, deadlineMs: 10_000 });
    this.dependencies.log?.("test_run.admin_stop", { runId: input.runId, requestId: input.requestId, action, outcome, reason });
    return result;
  }

  private evidence(runId: string): Promise<TestRunOwnershipEvidence | null> {
    return admitWithRetry(this.dependencies.admission, () => this.dependencies.jobs.administrativeEvidence(runId), { reserved: true, deadlineMs: 10_000 });
  }

  private inspection(runId: string, evidence: TestRunOwnershipEvidence | null, records: TestRunAdministrationRecord[]): TestRunInspection {
    const resolution = resolveRun(evidence);
    return {
      version: 1,
      runId,
      found: evidence !== null,
      run: evidence ? { ...runProjection(evidence.run), requesterKind: this.requesterKind(evidence.run.actor) } : null,
      ownership: evidence ? ownershipProjection(evidence) : null,
      durableRecord: evidence ? durableProjection(evidence) : null,
      resolution: {
        ...resolution,
        nextStep: nextStep(resolution.reason, runId),
        // Mirrors the owner's decision; a real stop re-decides atomically.
        stopEffect: evidence ? administrativeStopAction(evidence) : "none",
      },
      audit: records,
    };
  }
}

const bounded = (value: string, limit: number) => value.length > limit ? `${value.slice(0, limit)}…` : value;

function failureMessage(error: unknown): string {
  return bounded(error instanceof Error ? error.message : String(error), 300);
}

/** Coarse requester class only; raw actors can carry MCP session or principal identifiers. */
export function requesterKind(actor: string): "installation" | "human" | "agent" | "remote_worker" | "controller" | "other" {
  if (actor === "installation" || actor === "operator" || actor === "local-user") return "installation";
  if (actor.startsWith("human:")) return "human";
  if (actor.startsWith("agent:")) return "agent";
  if (actor.startsWith("remote-worker:")) return "remote_worker";
  if (actor.startsWith("worktree-control:")) return "controller";
  return "other";
}

/** Allowlisted run fields: no log tail, environment values, requester or session identifiers. */
function runProjection(run: TestRun) {
  const telemetry = run.telemetry;
  return {
    id: run.id,
    projectId: run.projectId,
    worktreePath: run.worktreePath,
    worktreeHead: run.worktreeHead,
    presetId: run.presetId,
    presetName: run.presetName,
    requesterKind: requesterKind(run.actor),
    phase: run.phase,
    queuedAt: run.queuedAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    exitCode: run.exitCode,
    signal: run.signal,
    error: run.error === null ? null : bounded(run.error, 500),
    command: { executable: bounded(run.executable, 500), args: run.args.slice(0, 32).map(arg => bounded(arg, 500)), cwd: run.cwd },
    telemetry: telemetry ? {
      availability: telemetry.availability,
      termination: telemetry.termination,
      cleanup: telemetry.cleanup,
      spawnedAt: telemetry.spawnedAt,
      exitedAt: telemetry.exitedAt,
      stopRequestedAt: telemetry.stopRequestedAt,
      cleanupFinishedAt: telemetry.cleanupFinishedAt,
      finalizedAt: telemetry.finalizedAt,
      recoveredAt: telemetry.recoveredAt,
    } : null,
    source: {
      attribution: run.source.attribution,
      processOutcome: run.source.processOutcome,
      reasonCodes: run.source.reasonCodes.slice(0, 12),
    },
  };
}

/** What the store has committed for the run, apart from the owner's newest in-memory state. */
function durableProjection(evidence: TestRunOwnershipEvidence) {
  const durable = evidence.durable;
  return {
    write: evidence.persistence,
    phase: durable?.phase ?? null,
    cleanup: durable?.telemetry?.cleanup ?? null,
    finalizedAt: durable?.telemetry?.finalizedAt ?? null,
  };
}

function ownershipProjection(evidence: TestRunOwnershipEvidence) {
  return {
    processGroup: evidence.ownedProcess ? (evidence.ownedProcess.exited ? "owned_exited" : "owned_live") : "not_owned",
    stopping: evidence.ownedProcess?.stopping ?? false,
    preparing: evidence.preparing,
    preparationActive: evidence.preparationActive,
    preparationCleanupUnconfirmed: evidence.preparationCleanupUnconfirmed,
    finalizing: evidence.finalizing,
    queueClosed: evidence.queueClosed,
    admissionBlockReason: evidence.admissionBlockReason,
  } as const;
}
