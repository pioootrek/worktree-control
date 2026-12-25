import {
  parseTestRunInput, TEST_RUN_INVALID_INPUT, type TestRunInput, type TestRunMutationId, type TestRunOperationId,
} from "@/shared/contracts/test-run-operations";
import { decodeTestRunResult, type TestRunResult } from "@/shared/contracts/test-run-results";
import { claimSlotRef } from "./claim-address";
import { durablePrincipal, intentOriginDigest } from "./decide";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, IdleCommitScope, MutationOperation, QueryOperation, ReadOperation, StreamOperation } from "./operation";
import { canonicalJson, type ReleaseContext } from "./release";
import {
  allOf, anyProject, claimHolderIfClaimed, installation, intentOrigin, onProject, runOriginatingSession, sameProject,
  type Requirement,
} from "./requirements";
import { copyRelation, sameRelation } from "./resolver";
import { synchronous } from "./synchronous";
import type { TestRunIdentity, TestRunInspectionGrants, TestRunOperationPorts, TestRunPreparation } from "./test-run-ports";
import { callerBinding, openSource, wakeups, type ProjectWaitPool } from "./wait-source";

type ReadId = Parameters<TestRunOperationPorts["read"]>[0]["operation"];
// ProjectedOperation uses keyof for its allowlist. Include the keys of every variant of the two discriminated results.
type Keys<T> = T extends unknown ? keyof T : never;
type Public<T> = T & Partial<Record<Keys<T>, unknown>>;
type Read<N extends ReadId> = ReadOperation<TestRunInput<N>, { input: TestRunInput<N>; raw: unknown }, Public<TestRunResult<N>>>;
type Mutation<N extends TestRunMutationId> = MutationOperation<TestRunInput<N>, TestRunResult<N>, TestRunResult<N>>;
type LookupInput = TestRunInput<"test_run.lookup_intent">;
type Lookup = QueryOperation<LookupInput, LookupInput, Public<TestRunResult<"test_run.lookup_intent">>, LookupInput>;
type WaitInput = TestRunInput<"test_run.wait">;
type Wait = StreamOperation<WaitInput, WaitInput, TestRunResult<"test_run.wait">>;

export type TestRunOperations = { readonly [N in ReadId]: Read<N> } & { readonly [N in TestRunMutationId]: Mutation<N> }
  & { readonly "test_run.lookup_intent": Lookup; readonly "test_run.wait": Wait };

const statusKeys = ["view", "runId", "registrationId", "worktreePath", "presetId", "phase", "queuePosition", "queuedAt", "startedAt",
  "finishedAt", "exitCode", "errorCode", "releaseSafe", "cursor", "signal", "source"] as const;
const queueKeys = ["limit", "shortRunSlot", "running", "shortRunning", "queued", "available", "admissionAvailable"] as const;
const stopKeys = ["requestId", "runId", "registrationId", "action", "outcome", "reason", "nextStep", "waitedMs", "before", "after", "durableRecord"] as const;
const lookupKeys = ["outcome", "status", "releaseSafe"] as const;
const excludedListeners = Object.freeze(["worker", "offline"] as const);
const registration = (input: { registrationId: string }) => ({ registration: { kind: "registration" as const, id: input.registrationId } });
const run = (input: { runId: string }) => ({ run: { kind: "test_run" as const, id: input.runId } });
const readRun = onProject("tests:read", "run");
const readRegistration = onProject("tests:read", "registration");
const noInspection = Object.freeze({ holder: false, config: false, logs: false, audit: false });
const invalidResult = () => new OperationError("internal", "invalid_test_run_result");
const unavailable = (): never => { throw new OperationError("unavailable", "test_runs_unavailable"); };

function parse<N extends TestRunOperationId>(id: N) {
  return (raw: unknown): TestRunInput<N> => {
    try { return parseTestRunInput(id, raw); } catch { throw new OperationError("invalid_request", TEST_RUN_INVALID_INPUT); }
  };
}

function result<N extends TestRunOperationId>(id: N, raw: unknown): TestRunResult<N> {
  const value = synchronous(raw, "test_run_not_synchronous");
  try { return decodeTestRunResult(id, value); } catch { throw invalidResult(); }
}

function inspect(release: ReleaseContext): TestRunInspectionGrants {
  const project = release.resources.run.projectId;
  return Object.freeze({
    holder: release.can("claims:manage", project), config: release.can("config:read", project),
    logs: release.can("logs:read", project), audit: release.can("runtime:administer", project),
  });
}

/** Decode on every release, including retained receipts. Refuse an adapter that answered for another target. */
function checked<N extends TestRunOperationId>(id: N, raw: unknown, release: ReleaseContext): TestRunResult<N> {
  const decoded = result(id, raw);
  const value: TestRunResult<TestRunOperationId> = decoded;
  const { registration, run, left, right } = release.resources;
  if (run && "runId" in value && value.runId !== run.ref.id) throw invalidResult();
  if (registration && "registrationId" in value && value.registrationId !== registration.ref.id) throw invalidResult();
  if ("summary" in value && value.summary.runId !== run.ref.id) throw invalidResult();
  if ("left" in value && (value.left.summary.runId !== left.ref.id || value.right.summary.runId !== right.ref.id)) throw invalidResult();
  if ("selection" in value && value.selection.filter.registrationId !== registration.ref.id) throw invalidResult();
  if ("items" in value && value.items.some(item => item.summary.registrationId !== registration.ref.id)) throw invalidResult();
  if ("ownership" in value) {
    if (value.run && value.run.runId !== run.ref.id) throw invalidResult();
    const grants = inspect(release);
    if (!grants.audit) delete value.audit;
    if (value.run) {
      if (!grants.holder) delete value.run.requesterKind;
      if (!grants.config) delete value.run.command;
      if (!grants.logs) delete value.run.error;
    }
  }
  return decoded;
}

function identity(input: TestRunInput<"test_run.enqueue">, scope: AdmittedCommitScope): TestRunIdentity {
  const { registration, slot } = scope.resources;
  const session = scope.authority.coordinationSession;
  if (!session || !scope.workDispatch) throw new OperationError("internal", "test_dispatch_unavailable");
  if (input.expectedMappingVersion !== undefined && registration.version !== input.expectedMappingVersion) {
    throw new OperationError("conflict", "mapping_version_conflict");
  }
  const principal = durablePrincipal(scope.authority);
  const binding = session.binding;
  const credential = binding.kind === "credential" ? Object.freeze({ credentialId: binding.credentialId, generation: binding.generation }) : null;
  const { idempotencyKey, recheck } = scope.workDispatch;
  const proof = credential && idempotencyKey ? {
    principal, credentialId: credential.credentialId, credentialGeneration: credential.generation, projectId: registration.projectId,
    worktree: input.worktreePath, preset: input.presetId, key: idempotencyKey,
  } : null;
  return Object.freeze({
    principal, credential, session, projectId: registration.projectId, now: scope.now, mappingVersion: registration.version,
    slotVersion: slot.version, fullAuthority: scope.release.fullAuthority, idempotencyKey, recheck,
    origin: proof && Object.freeze({ ...proof, digestVersion: 1, digest: intentOriginDigest(1, proof) }),
  });
}

/** D3-7. The job owner holds the lifecycle lease for preparation and writes on the controller's single admission. */
export function createTestRunOperations(configured: TestRunOperationPorts | undefined, pool: ProjectWaitPool): TestRunOperations {
  const ports = () => configured ?? unavailable();
  const preparations = new WeakMap<object, TestRunPreparation>();
  const enqueue: Mutation<"test_run.enqueue"> = {
    id: "test_run.enqueue", kind: "mutation", excludedListeners, retain: true, parse: parse("test_run.enqueue"),
    requirement: { liveSession: true, require: allOf(onProject("tests:run", "registration"), claimHolderIfClaimed("slot"), sameProject("registration", "slot")) },
    resources: input => ({ ...registration(input), slot: claimSlotRef(input.registrationId) }),
    async acquire(input, signal) {
      // Give the adapter a separate copy. Its preparation cannot change the authorized input or the stored origin.
      const preparation = await ports().prepare(parseTestRunInput("test_run.enqueue", input), signal);
      preparations.set(input, preparation);
      return { release() { preparations.delete(input); return preparation.release(); } };
    },
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input: TestRunInput<"test_run.enqueue">, scope: AdmittedCommitScope) {
        const preparation = preparations.get(input);
        if (!preparation) throw new OperationError("internal", "preparation_missing");
        preparations.delete(input);
        const value = checked("test_run.enqueue", preparation.enqueue(identity(input, scope), scope.commit), scope.release);
        if (value.presetId !== input.presetId || value.worktreePath !== input.worktreePath) throw invalidResult();
        return value;
      },
    },
    publicKeys: statusKeys,
    project: (value, release) => checked("test_run.enqueue", value, release),
  };
  const cancel: Mutation<"test_run.cancel"> = {
    id: "test_run.cancel", kind: "mutation", excludedListeners, retain: true, parse: parse("test_run.cancel"),
    requirement: { liveSession: true, require: allOf(onProject("tests:run", "run"), runOriginatingSession("run")) },
    resources: run,
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input: TestRunInput<"test_run.cancel">, scope: AdmittedCommitScope) {
        const session = scope.authority.coordinationSession;
        if (!session) throw new OperationError("unauthenticated", "coordination_session_required");
        return checked("test_run.cancel", ports().cancel(input, session, scope.commit), scope.release);
      },
    },
    publicKeys: statusKeys,
    project: (value, release) => checked("test_run.cancel", value, release),
  };
  const stop: Mutation<"test_run.admin_stop"> = {
    id: "test_run.admin_stop", kind: "mutation", excludedListeners, retain: true, parse: parse("test_run.admin_stop"),
    requirement: { require: onProject("runtime:administer", "run") }, resources: run,
    effect: {
      mode: "idle", commitPoint: "declared",
      async run(input: TestRunInput<"test_run.admin_stop">, scope: IdleCommitScope) {
        if (!scope.adminRequestId) throw new OperationError("internal", "admin_request_id_missing");
        const stopped = await ports().adminStop(input, durablePrincipal(scope.authority), scope.adminRequestId, scope.commit, scope.decideNow);
        const value = checked("test_run.admin_stop", stopped, scope.release);
        if (value.requestId !== scope.adminRequestId) throw invalidResult();
        return value;
      },
    },
    publicKeys: stopKeys,
    project: (value, release) => checked("test_run.admin_stop", value, release),
  };
  const set: Mutation<"test_queue.set"> = {
    id: "test_queue.set", kind: "mutation", excludedListeners, parse: parse("test_queue.set"),
    requirement: { require: installation("settings:write") }, resources: () => ({}),
    // A partial composition has no effect to enter. Fail before marking a write as started.
    effect: configured ? { mode: "admitted", run: (input: TestRunInput<"test_queue.set">) => result("test_queue.set", configured.setLimit(input)) }
      : { mode: "admitted", commitPoint: "declared", run: unavailable },
    publicKeys: queueKeys,
    project: value => result("test_queue.set", value),
  };
  const lookup: Lookup = {
    id: "test_run.lookup_intent", kind: "query", excludedListeners, parse: parse("test_run.lookup_intent"),
    requirement: { require: allOf(onProject("tests:run", "registration"), intentOrigin("intent"), sameProject("registration", "intent")) },
    resources: input => ({ ...registration(input), intent: { kind: "test_intent", id: canonicalJson(input) } }),
    plan: input => input,
    // Carry only the request between admissions. Read cleanup evidence at the release decision, including after staging.
    work: async input => input,
    publicKeys: lookupKeys,
    project(input, release) {
      const { relation, version } = release.resources.intent;
      if (relation?.kind !== "test_intent") throw invalidResult();
      const { principal, credentialId, credentialGeneration } = relation.origin;
      const saved = synchronous(ports().resolveIntent({ ...input, principal, credential: { credentialId, generation: credentialGeneration } }),
        "test_run_not_synchronous");
      const proof = saved && copyRelation({ kind: "test_intent", origin: saved.origin });
      if (!saved || !proof || saved.mappingVersion !== version || !sameRelation(relation, proof)) {
        throw new OperationError("not_found", "resource_not_found");
      }
      const value = result("test_run.lookup_intent", saved.result);
      if (value.outcome === "found" && (value.status.registrationId !== input.registrationId || value.status.presetId !== input.presetId
        || value.status.worktreePath !== input.worktreePath)) throw invalidResult();
      return value;
    },
  };
  function read<N extends ReadId>(id: N, requirement: Requirement, resources: Read<N>["resources"], publicKeys: Read<N>["publicKeys"]): Read<N> {
    return {
      id, kind: "read", excludedListeners, parse: parse(id), requirement: { require: requirement }, resources, publicKeys,
      read(input, scope) {
        const grants = id === "test_run.admin_inspect" ? inspect(scope.release) : noInspection;
        const request = { operation: id, input } as Parameters<TestRunOperationPorts["read"]>[0];
        return { input, raw: synchronous(ports().read(request, grants), "test_run_not_synchronous") };
      },
      project({ input, raw }, release) {
        const value = checked(id, raw, release);
        if ("compact" in input && "view" in value && input.compact !== (value.view === "compact")) throw invalidResult();
        if ("limit" in input && ("lines" in value && value.lines.length > input.limit || "items" in value && value.items.length > input.limit)) {
          throw invalidResult();
        }
        return value;
      },
    };
  }

  function observe(input: WaitInput, release: ReleaseContext): TestRunResult<"test_run.wait"> {
    const raw = ports().read({ operation: "test_run.read", input: { runId: input.runId, compact: true } }, noInspection);
    const status = checked("test_run.read", raw, release);
    if (status.view !== "compact") throw invalidResult();
    return { status, changed: input.cursor !== status.cursor };
  }
  const wait: Wait = {
    id: "test_run.wait", kind: "stream", excludedListeners, parse: parse("test_run.wait"),
    requirement: { require: readRun }, resources: run, publicKeys: ["changed", "status"],
    open(input, scope) {
      // The NUL prefix cannot occur in a project ID. Use the same caller key to share the per-session limit.
      const source = openSource(pool, `\u0000test_run:${input.runId}`, callerBinding(scope.authority));
      return wakeups(source, Object.freeze({ ...input }));
    },
    projectEvent(input, release) {
      const value = observe(input, release);
      return value.changed ? value : null;
    },
    wait: {
      maxWaiters: 16, timeoutMs: input => input.timeoutMs,
      answer: (input, scope) => observe(input, scope.release),
    },
  };
  return Object.freeze({
    "test_run.enqueue": enqueue,
    "test_run.cancel": cancel,
    "test_run.admin_stop": stop,
    "test_run.lookup_intent": lookup,
    "test_run.wait": wait,
    "test_run.read": read("test_run.read", readRun, run, statusKeys),
    "test_run.logs": read("test_run.logs", allOf(readRun, onProject("logs:read", "run")), run, ["lines", "truncated"]),
    "test_run.summary": read("test_run.summary", readRun, run, ["summary", "detailAvailable"]),
    "test_run.history_list": read("test_run.history_list", readRegistration, registration, ["items", "nextCursor", "order", "selection", "coverage"]),
    "test_run.metrics": read("test_run.metrics", readRegistration, registration,
      ["selection", "processOutcomes", "sourceAttributions", "populations", "method", "resources", "coverage"]),
    "test_run.compare": read("test_run.compare", allOf(onProject("tests:read", "left"), onProject("tests:read", "right")),
      input => ({ left: { kind: "test_run", id: input.leftRunId }, right: { kind: "test_run", id: input.rightRunId } }),
      ["left", "right", "differences", "timings", "populations", "caveats", "resources"]),
    "test_run.admin_inspect": read("test_run.admin_inspect", readRun, run,
      ["runId", "registrationId", "found", "run", "ownership", "durableRecord", "resolution", "audit"]),
    "test_queue.read": read("test_queue.read", anyProject("project:read"), () => ({}), queueKeys),
    "test_queue.set": set,
  });
}
