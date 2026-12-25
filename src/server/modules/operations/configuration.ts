import type { TestPreset } from "@/shared/contracts";
import {
  parseConfigurationInput, type ConfigurationInput, type ConfigurationMutationId, type ConfigurationOperationId, type ConfigurationRequest,
} from "@/shared/contracts/configuration-operations";
import { decodeConfigurationResult, type ConfigurationResult } from "@/shared/contracts/configuration-results";
import { joinDiscovery, WORKTREE_DISCOVERY_LIMITS, type Shared } from "./adapters/worktree-discovery";
import { claimSlotRef } from "./claim-address";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, Lease, MutationOperation, QueryOperation, ReadOperation, Receipt } from "./operation";
import { serializeRelease, type ReleaseContext } from "./release";
import { allOf, claimHolderIfClaimed, onProject, sameProject, type StoredPrincipal } from "./requirements";
import { synchronous } from "./synchronous";

type ReadId = Exclude<ConfigurationOperationId, ConfigurationMutationId | "test_preset.list">;
type MutationRequest = Extract<ConfigurationRequest, { operation: ConfigurationMutationId }>;
type Read<N extends ReadId> = ReadOperation<ConfigurationInput<N>, ConfigurationResult<N>, ConfigurationResult<N>>;
type Mutation<N extends ConfigurationMutationId> = MutationOperation<ConfigurationInput<N>, ConfigurationResult<N>, ConfigurationResult<N>>;
type Plan = ConfigurationInput<"test_preset.list"> & { repositoryPath: string };
type Discovery = Plan & { worktrees: readonly { worktreePath: string; presets: readonly TestPreset[] }[] };
type List = QueryOperation<ConfigurationInput<"test_preset.list">, Discovery, ConfigurationResult<"test_preset.list">, Plan>;

export type ConfigurationOperations = { readonly [N in ReadId]: Read<N> } & { readonly [N in ConfigurationMutationId]: Mutation<N> }
  & { readonly "test_preset.list": List };

/** A single-use write bound to the held registration and its discovered worktree. */
interface Preparation extends Lease {
  write(by: StoredPrincipal, release: ReleaseContext, commit: () => void): unknown;
}

export interface ConfigurationOperationPorts {
  read(request: ConfigurationRequest): unknown;
  prepare(request: MutationRequest, signal: AbortSignal | undefined): Promise<Preparation>;
  repositoryPath(registrationId: string): string;
  /** With `worktreePath`, only that worktree; an unknown path is a refusal, never an empty list. */
  discover(repositoryPath: string, signal: AbortSignal, worktreePath?: string): Promise<Discovery["worktrees"]>;
  /** Reads current assignments, timeouts, claim and environment eligibility in the release phase. */
  presets(discovery: Discovery, release: ReleaseContext, canRun: boolean): ConfigurationResult<"test_preset.list">;
}

const excludedListeners = Object.freeze(["worker", "offline"] as const);
const registration = (input: { registrationId: string }) => ({ kind: "registration" as const, id: input.registrationId });
const invalidResult = () => new OperationError("internal", "invalid_configuration_result");

function result<N extends ConfigurationOperationId>(id: N, raw: unknown, registrationId: string): ConfigurationResult<N> {
  const value = synchronous(raw, "configuration_not_synchronous");
  try {
    const decoded = decodeConfigurationResult(id, value);
    if (decoded.registrationId === registrationId) return decoded;
  } catch { /* Never propagate an adapter's result or decoder details. */ }
  throw invalidResult();
}

// The receipt grammar requires an alphanumeric first character. A colon cannot
// occur in an environment name, so the escape for a leading '_' is unambiguous.
function receipt(value: ConfigurationResult<ConfigurationMutationId>): Receipt {
  if (!("variableNames" in value)) throw invalidResult();
  return {
    registrationId: value.registrationId, revision: value.revision,
    ...(value.name === undefined ? {} : { name: value.name }),
    variableNames: value.variableNames.map(name => name.startsWith("_") ? `v:${name}` : name),
  };
}

function restored(value: Receipt): unknown {
  if (!Array.isArray(value.variableNames)) throw invalidResult();
  return { ...value, variableNames: value.variableNames.map((name: unknown) =>
    typeof name === "string" && name.startsWith("v:_") ? name.slice(2) : name) };
}

/** D3-6. Structure and values have independent decisions, including on replay. */
export function createConfigurationOperations(ports: ConfigurationOperationPorts): ConfigurationOperations {
  function read<N extends ReadId>(id: N, permission: "config:read" | "secrets:read", publicKeys: Read<N>["publicKeys"]): Read<N> {
    const operation: Read<N> = {
      id, kind: "read", excludedListeners, publicKeys,
      requirement: { require: onProject(permission, "registration") },
      parse: raw => parseConfigurationInput(id, raw),
      resources: input => ({ registration: registration(input) }),
      read(input) {
        const value = result(id, ports.read({ operation: id, input } as ConfigurationRequest), input.registrationId);
        if ("name" in input && (!("name" in value) || value.name !== input.name)) throw invalidResult();
        return value;
      },
      project: (value, release) => result(id, value, release.resources.registration.ref.id),
    };
    return Object.freeze(operation);
  }

  function mutation<N extends ConfigurationMutationId>(id: N, permission: "config:write" | "secrets:write" | "profiles:select",
    publicKeys: Mutation<N>["publicKeys"]): Mutation<N> {
    // The parsed input belongs to just this attempt. Concurrent requests and
    // retries cannot reuse its preparation or a released hold.
    const preparations = new WeakMap<object, Preparation>();
    const operation: Mutation<N> = {
      id, kind: "mutation", excludedListeners, publicKeys, retain: true,
      requirement: { require: allOf(onProject(permission, "registration"), claimHolderIfClaimed("slot"), sameProject("registration", "slot")) },
      parse: raw => parseConfigurationInput(id, raw),
      resources: input => ({ registration: registration(input), slot: claimSlotRef(input.registrationId) }),
      async acquire(input, signal) {
        const prepared = await ports.prepare({ operation: id, input } as MutationRequest, signal);
        preparations.set(input, prepared);
        return { release() { preparations.delete(input); prepared.release(); } };
      },
      effect: {
        mode: "admitted", commitPoint: "declared",
        run(input: ConfigurationInput<N>, scope: AdmittedCommitScope) {
          const prepared = preparations.get(input);
          if (!prepared) throw new OperationError("internal", "preparation_missing");
          preparations.delete(input);
          if (input.expectedMappingVersion !== undefined && scope.resources.registration.version !== input.expectedMappingVersion) {
            throw new OperationError("conflict", "mapping_version_conflict");
          }
          const value = result(id, prepared.write(durablePrincipal(scope.authority), scope.release, scope.commit), input.registrationId);
          if ("name" in value && "name" in input && value.name !== input.name) throw invalidResult();
          if ("values" in input) {
            const values = input.values;
            if (!("variableNames" in value) || value.variableNames.length !== Object.keys(values).length
              || value.variableNames.some(name => !Object.hasOwn(values, name))) throw invalidResult();
          }
          return value;
        },
      },
      project: (value, release) => result(id, value, release.resources.registration.ref.id),
    };
    if (permission === "secrets:write") {
      operation.secret = { receipt, projectReceipt: (value, release) => result(id, restored(value), release.resources.registration.ref.id) };
    }
    return Object.freeze(operation);
  }

  const pending = new Map<string, Shared<Discovery["worktrees"]>>();
  const list: List = {
    id: "test_preset.list", kind: "query", excludedListeners, publicKeys: ["registrationId", "worktrees"],
    requirement: { require: onProject("tests:read", "registration") },
    parse: raw => parseConfigurationInput("test_preset.list", raw),
    resources: input => ({ registration: registration(input) }),
    plan: input => ({ ...input, repositoryPath: ports.repositoryPath(input.registrationId) }),
    async work(plan, signal) {
      // Share only discovery, never the caller's eligibility or timeouts.
      const { repositoryPath, worktreePath } = plan;
      const key = JSON.stringify([repositoryPath, worktreePath]);
      if (!pending.has(key) && pending.size >= WORKTREE_DISCOVERY_LIMITS.maxRepositories) {
        throw new OperationError("busy", "discovery_capacity", { retry: "retry" });
      }
      const worktrees = await joinDiscovery(pending, key, shared => ports.discover(repositoryPath, shared, worktreePath), signal);
      return { ...plan, worktrees };
    },
    project(discovery, release) {
      const current = release.resources.registration;
      const projected = ports.presets(discovery, release, release.can("tests:run", current.projectId));
      const value = serializeRelease(synchronous(projected, "configuration_not_synchronous"));
      if (Buffer.byteLength(JSON.stringify(value)) > 64 * 1024) throw new OperationError("payload_too_large", "discovery_limit");
      return result("test_preset.list", value, current.ref.id);
    },
  };
  return Object.freeze({
    "config.read": read("config.read", "config:read", [
      "registrationId", "revision", "launchPreset", "executable", "args", "tlsMode", "tlsKeyPath", "tlsCertPath", "tlsCaPath",
      "variableNames", "selectedEnvironmentProfile", "environmentProfiles", "testEnvironmentProfiles", "testPresetProfiles", "testPresetTimeouts", "vaultEntries",
    ]),
    "config.environment_values_read": read("config.environment_values_read", "secrets:read", ["registrationId", "revision", "values"]),
    "config.tls_set": mutation("config.tls_set", "config:write", ["registrationId", "revision"]),
    "config.environment_structure_set": mutation("config.environment_structure_set", "config:write", ["registrationId", "revision"]),
    "config.environment_values_set": mutation("config.environment_values_set", "secrets:write", ["registrationId", "revision", "name", "variableNames"]),
    "profile.list": read("profile.list", "config:read", ["registrationId", "revision", "selectedEnvironmentProfile", "environmentProfiles"]),
    "profile.values_read": read("profile.values_read", "secrets:read", ["registrationId", "revision", "name", "values"]),
    "profile.structure_save": mutation("profile.structure_save", "config:write", ["registrationId", "revision", "name"]),
    "profile.values_set": mutation("profile.values_set", "secrets:write", ["registrationId", "revision", "name", "variableNames"]),
    "profile.delete": mutation("profile.delete", "config:write", ["registrationId", "revision", "name"]),
    "profile.select": mutation("profile.select", "profiles:select", ["registrationId", "revision", "name"]),
    "preset.timeout_set": mutation("preset.timeout_set", "config:write", ["registrationId", "revision"]),
    "test_profile.list": read("test_profile.list", "config:read", ["registrationId", "revision", "testEnvironmentProfiles", "testPresetProfiles"]),
    "test_profile.values_read": read("test_profile.values_read", "secrets:read", ["registrationId", "revision", "name", "values"]),
    "test_profile.structure_save": mutation("test_profile.structure_save", "config:write", ["registrationId", "revision", "name"]),
    "test_profile.values_set": mutation("test_profile.values_set", "secrets:write", ["registrationId", "revision", "name", "variableNames"]),
    "test_profile.delete": mutation("test_profile.delete", "config:write", ["registrationId", "revision", "name"]),
    "test_preset.assign_profile": mutation("test_preset.assign_profile", "config:write", ["registrationId", "revision"]),
    "test_preset.list": Object.freeze(list),
  });
}
