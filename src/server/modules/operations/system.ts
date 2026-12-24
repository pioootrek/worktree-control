import {
  parseSystemInput, SYSTEM_INVALID_INPUT, type SystemInput, type SystemMutationId, type SystemOperationId,
} from "@/shared/contracts/system-operations";
import { decodeSystemResult, type SystemResult } from "@/shared/contracts/system-results";
import { claimSlotRef } from "./claim-address";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, EffectScope, IdleCommitScope, Lease, MutationOperation, PhaseScope, QueryOperation, ReadOperation } from "./operation";
import type { ReleaseContext } from "./release";
import { allOf, anyProject, claimHolderIfClaimed, installation, onProject, sameProject, type Requirement } from "./requirements";
import { resolveAllowingMissing } from "./resolver";
import { synchronous } from "./synchronous";
import type {
  CacheDeletionPreparation, GodotWebConfigurationPreparation, StorageRefreshPreparation, SystemOperationPorts, SystemReadGrants, SystemReadRequest,
  WorkRequester,
} from "./system-ports";

type LogsId = "runtime_logs.read";
type ReadId = Exclude<SystemReadRequest["operation"], LogsId>;
type QueryId = "diagnostics.mcp" | "directory.browse";
/** An answer that is not decoded yet, beside the request it must match. */
type Answer<N extends SystemOperationId> = { input: SystemInput<N>; raw: unknown };
type Read<N extends ReadId> = ReadOperation<SystemInput<N>, Answer<N>, SystemResult<N>>;
type Query<N extends QueryId> = QueryOperation<SystemInput<N>, Answer<N>, SystemResult<N>, SystemInput<N>>;
type Mutation<N extends SystemMutationId> = MutationOperation<SystemInput<N>, SystemResult<N>, SystemResult<N>>;
type Requested = { registrationId: string; expectedMappingVersion?: number };

export type SystemOperations = { readonly [N in ReadId]: Read<N> } & { readonly [N in QueryId]: Query<N> }
  & { readonly [N in SystemMutationId]: Mutation<N> }
  & { readonly [N in LogsId]: QueryOperation<SystemInput<N>, Answer<N>, SystemResult<N>, Answer<N>> };

const excludedListeners = Object.freeze(["worker", "offline"] as const);
const capacityKeys = ["enabled", "limit", "used", "available"] as const;
const registration = (input: { registrationId: string }) => ({ registration: { kind: "registration" as const, id: input.registrationId } });
const withSlot = (input: { registrationId: string }) => ({ ...registration(input), slot: claimSlotRef(input.registrationId) });
const none = () => ({});
const invalidResult = () => new OperationError("internal", "invalid_system_result");
const unavailable = (): never => { throw new OperationError("unavailable", "system_operations_unavailable"); };

function parse<N extends SystemOperationId>(id: N) {
  return (raw: unknown): SystemInput<N> => {
    try { return parseSystemInput(id, raw); } catch { throw new OperationError("invalid_request", SYSTEM_INVALID_INPUT); }
  };
}

function grantsOf(id: SystemReadRequest["operation"], release: ReleaseContext): SystemReadGrants {
  const resolved = release.resources.registration;
  return Object.freeze({
    logs: !!resolved && release.can("logs:read", resolved.projectId),
    config: !!resolved && release.can("config:read", resolved.projectId),
    holder: projectId => id === "capacity.read" && release.can("claims:manage", projectId),
  } satisfies SystemReadGrants);
}

/** Decode on every release, including retained receipts. Refuse an adapter that answered for another registration. */
function checked<N extends SystemOperationId>(id: N, raw: unknown, release: ReleaseContext): SystemResult<N> {
  const value = synchronous(raw, "system_not_synchronous");
  let decoded: SystemResult<N>;
  try { decoded = decodeSystemResult(id, value); } catch { throw invalidResult(); }
  const target: SystemResult<SystemOperationId> = decoded;
  if ("registrationId" in target && target.registrationId !== release.resources.registration.ref.id) throw invalidResult();
  return decoded;
}

/** The slots of projects in which this caller manages claims, on the holders' current registrations. */
function visibleHolders(value: SystemResult<"capacity.read">, scope: PhaseScope): SystemResult<"capacity.read"> {
  return { ...value, holders: value.holders.filter(({ registrationId }) => {
    const { holder } = resolveAllowingMissing(scope.resolver, { holder: registration({ registrationId }).registration }, new Set(["holder"]), { now: scope.now });
    return !!holder && scope.release.can("claims:manage", holder.projectId);
  }) };
}

function requireMapping(input: Requested, scope: PhaseScope): void {
  if (input.expectedMappingVersion !== undefined && scope.resources.registration.version !== input.expectedMappingVersion) {
    throw new OperationError("conflict", "mapping_version_conflict");
  }
}

function requester(scope: AdmittedCommitScope): WorkRequester {
  if (!scope.workDispatch) throw new OperationError("internal", "work_dispatch_unavailable");
  return Object.freeze({ by: durablePrincipal(scope.authority), recheck: scope.workDispatch.recheck });
}

/** A single-use preparation of one attempt, bound to its parsed input: another request or a retry never finds it. */
function preparations<I extends object, P extends Lease>(prepare: (input: I, signal: AbortSignal | undefined) => Promise<P>) {
  const held = new WeakMap<object, P>();
  return {
    async acquire(input: I, signal: AbortSignal | undefined): Promise<Lease> {
      const preparation = await prepare(input, signal);
      held.set(input, preparation);
      return { release() { held.delete(input); return preparation.release(); } };
    },
    take(input: I): P {
      const preparation = held.get(input);
      if (!preparation) throw new OperationError("internal", "preparation_missing");
      held.delete(input);
      return preparation;
    },
  };
}

/** D3-8a: storage, capacity, runtime logs, MCP diagnostics, directory browsing and Godot Web. */
export function createSystemOperations(configured: SystemOperationPorts | undefined): SystemOperations {
  const ports = () => configured ?? unavailable();

  function read<N extends ReadId>(id: N, requirement: Requirement, resources: Read<N>["resources"], publicKeys: Read<N>["publicKeys"]): Read<N> {
    return {
      id, kind: "read", excludedListeners, parse: parse(id), requirement: { require: requirement }, resources, publicKeys,
      read(input, scope) {
        const raw = synchronous(ports().read({ operation: id, input } as SystemReadRequest, grantsOf(id, scope.release)), "system_not_synchronous");
        return { input, raw: id === "capacity.read" ? visibleHolders(checked("capacity.read", raw, scope.release), scope) : raw };
      },
      project({ input, raw }, release) {
        const decoded = checked(id, raw, release);
        const value: SystemResult<ReadId> = decoded, request: SystemInput<ReadId> = input;
        if ("snapshots" in value) {
          // Without paths the read covers the selected worktree alone.
          const paths = "worktreePaths" in request ? request.worktreePaths : undefined;
          const answered = new Set(value.snapshots.map(snapshot => snapshot.worktreePath));
          if (value.snapshots.length !== (paths?.length ?? 1) || paths?.some(path => !answered.has(path))) throw invalidResult();
        }
        if ("export" in value) {
          const grants = grantsOf(id, release);
          if (!grants.config) delete value.config;
          if (!grants.logs && value.export?.lastFailure) delete value.export.lastFailure.message;
        }
        return decoded;
      },
    };
  }

  function query<N extends QueryId>(id: N, requirement: Requirement, publicKeys: Query<N>["publicKeys"],
    work: (input: SystemInput<N>, signal: AbortSignal) => Promise<unknown>): Query<N> {
    return {
      id, kind: "query", excludedListeners, parse: parse(id), requirement: { require: requirement }, resources: none, publicKeys,
      plan(input) { ports(); return input; },
      work: async (input, signal) => ({ input, raw: await work(input, signal) }),
      project({ input, raw }, release) {
        const decoded = checked(id, raw, release);
        const value: SystemResult<QueryId> = decoded;
        if ("files" in value && value.files.length > 0 && !("files" in input)) throw invalidResult();
        return decoded;
      },
    };
  }

  /**
   * One snapshot of the output, taken in the phase that authorized it and released under a fresh decision. A plain read
   * would be repeated before an MCP answer, and a server that prints meanwhile would make every answer a conflict.
   */
  const logs: SystemOperations[LogsId] = {
    id: "runtime_logs.read", kind: "query", excludedListeners, parse: parse("runtime_logs.read"),
    requirement: { require: onProject("logs:read", "registration") }, resources: registration, publicKeys: ["registrationId", "lines", "truncated"],
    plan(input, scope) {
      return { input, raw: synchronous(ports().read({ operation: "runtime_logs.read", input }, grantsOf("runtime_logs.read", scope.release)), "system_not_synchronous") };
    },
    work: async answer => answer,
    project({ input, raw }, release) {
      const value = checked("runtime_logs.read", raw, release);
      if (value.lines.length > input.limit) throw invalidResult();
      return value;
    },
  };

  const refreshes = preparations<SystemInput<"storage.refresh">, StorageRefreshPreparation>(
    async (input, signal) => ports().prepareStorageRefresh(parseSystemInput("storage.refresh", input), signal));
  const refresh: Mutation<"storage.refresh"> = {
    id: "storage.refresh", kind: "mutation", excludedListeners, retain: true, parse: parse("storage.refresh"),
    requirement: { require: onProject("storage:manage", "registration") }, resources: registration, acquire: refreshes.acquire,
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input: SystemInput<"storage.refresh">, scope: AdmittedCommitScope) {
        const prepared = refreshes.take(input);
        requireMapping(input, scope);
        const value = checked("storage.refresh", prepared.queue(requester(scope), scope.commit), scope.release);
        if (value.worktreePath !== input.worktreePath) throw invalidResult();
        return value;
      },
    },
    publicKeys: ["registrationId", "worktreePath", "outcome"],
    project: (value, release) => checked("storage.refresh", value, release),
  };

  const deletions = preparations<SystemInput<"storage.cache_delete">, CacheDeletionPreparation>(
    async (input, signal) => ports().prepareCacheDeletion(parseSystemInput("storage.cache_delete", input), signal));
  const deleteCache: Mutation<"storage.cache_delete"> = {
    id: "storage.cache_delete", kind: "mutation", excludedListeners, retain: true, parse: parse("storage.cache_delete"),
    // The slot is resolved without a holder predicate: the port refuses every claim that pins the worktree, the caller's own
    // too, and a claim that changes before the commit changes the resolution.
    requirement: { require: allOf(onProject("storage:manage", "registration"), sameProject("registration", "slot")) },
    resources: withSlot, acquire: deletions.acquire,
    effect: {
      mode: "idle", commitPoint: "declared",
      async run(input: SystemInput<"storage.cache_delete">, scope: IdleCommitScope) {
        const prepared = deletions.take(input);
        requireMapping(input, scope);
        const value = checked("storage.cache_delete", await prepared.remove(durablePrincipal(scope.authority), scope.commit), scope.release);
        if (value.worktreePath !== input.worktreePath) throw invalidResult();
        return value;
      },
    },
    publicKeys: ["registrationId", "worktreePath", "cache", "removed"],
    project: (value, release) => checked("storage.cache_delete", value, release),
  };

  const configurations = preparations<SystemInput<"godot_web.configure">, GodotWebConfigurationPreparation>(
    async (input, signal) => ports().prepareGodotWeb(parseSystemInput("godot_web.configure", input), signal));
  const configure: Mutation<"godot_web.configure"> = {
    id: "godot_web.configure", kind: "mutation", excludedListeners, retain: true, parse: parse("godot_web.configure"),
    requirement: { require: allOf(onProject("config:write", "registration"), claimHolderIfClaimed("slot"), sameProject("registration", "slot")) },
    resources: withSlot, acquire: configurations.acquire,
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input: SystemInput<"godot_web.configure">, scope: AdmittedCommitScope) {
        const prepared = configurations.take(input);
        requireMapping(input, scope);
        const value = checked("godot_web.configure", prepared.write(durablePrincipal(scope.authority), scope.release, scope.commit), scope.release);
        if (value.configured !== (input.config !== null)) throw invalidResult();
        return value;
      },
    },
    publicKeys: ["registrationId", "configured"],
    project: (value, release) => checked("godot_web.configure", value, release),
  };

  const rebuild: Mutation<"godot_web.rebuild"> = {
    id: "godot_web.rebuild", kind: "mutation", excludedListeners, retain: true, parse: parse("godot_web.rebuild"),
    requirement: { require: allOf(onProject("runtime:control", "registration"), claimHolderIfClaimed("slot"), sameProject("registration", "slot")) },
    resources: withSlot,
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input: SystemInput<"godot_web.rebuild">, scope: AdmittedCommitScope) {
        requireMapping(input, scope);
        return checked("godot_web.rebuild", ports().rebuildGodotWeb(input, requester(scope), scope.release, scope.commit), scope.release);
      },
    },
    publicKeys: ["registrationId", "outcome"],
    project: (value, release) => checked("godot_web.rebuild", value, release),
  };

  const setCapacity: Mutation<"capacity.set"> = {
    id: "capacity.set", kind: "mutation", excludedListeners, parse: parse("capacity.set"),
    requirement: { require: installation("capacity:write") }, resources: none,
    // A partial composition has no effect to enter. Fail before marking a write as started.
    effect: configured ? {
      mode: "admitted",
      run(input: SystemInput<"capacity.set">, scope: EffectScope) {
        const value = checked("capacity.set", configured.setCapacity(input, durablePrincipal(scope.authority)), scope.release);
        if (value.enabled !== input.enabled || value.limit !== input.limit) throw invalidResult();
        return value;
      },
    } : { mode: "admitted", commitPoint: "declared", run: unavailable },
    publicKeys: capacityKeys,
    project: (value, release) => checked("capacity.set", value, release),
  };

  return Object.freeze({
    "storage.read": read("storage.read", onProject("storage:read", "registration"), registration, ["registrationId", "snapshots", "detail"]),
    "storage.refresh": refresh,
    "storage.cache_delete": deleteCache,
    "capacity.read": read("capacity.read", anyProject("project:read"), none, [...capacityKeys, "holders"]),
    "capacity.detail_read": read("capacity.detail_read", installation("capacity:read"), none, [...capacityKeys, "holders", "holdersTruncated"]),
    "capacity.set": setCapacity,
    "runtime_logs.read": logs,
    "diagnostics.mcp": query("diagnostics.mcp", installation("diagnostics:read"), ["server", "listen", "status", "mcp", "statusWaits"],
      (_input, signal) => ports().diagnostics(signal)),
    "directory.browse": query("directory.browse", installation("projects:create"), ["root", "current", "parent", "directories", "files", "truncated"],
      (input, signal) => ports().browse(input, signal)),
    "godot_web.configure": configure,
    "godot_web.status": read("godot_web.status", onProject("project:read", "registration"), registration, ["registrationId", "configured", "export", "config"]),
    "godot_web.rebuild": rebuild,
  });
}
