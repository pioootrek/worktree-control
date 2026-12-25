import {
  parseVaultInput, VAULT_INVALID_DOTENV, VAULT_INVALID_INPUT, type VaultInput, type VaultOperationId,
} from "@/shared/contracts/vault-operations";
import { decodeVaultResult, type VaultResult } from "@/shared/contracts/vault-results";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, MutationOperation, ReadOperation, Receipt } from "./operation";
import type { ReleaseContext } from "./release";
import { installation, onProject } from "./requirements";
import { synchronous } from "./synchronous";
import type { VaultOperationPorts, VaultReadRequest, VaultWriteRequest } from "./vault-ports";

type ReadId = VaultReadRequest["operation"];
type WriteId = VaultWriteRequest["operation"];
type Read<N extends ReadId> = ReadOperation<VaultInput<N>, VaultResult<N>, VaultResult<N>>;
type Mutation<N extends VaultOperationId> = MutationOperation<VaultInput<N>, VaultResult<N>, VaultResult<N>>;

export type VaultOperations = { readonly [N in ReadId]: Read<N> } & { readonly [N in WriteId | "vault.recover_key"]: Mutation<N> };

const excludedListeners = Object.freeze(["worker", "offline"] as const);
const registration = (input: { registrationId: string }) => ({ registration: { kind: "registration" as const, id: input.registrationId } });
const invalidResult = () => new OperationError("internal", "invalid_vault_result");
const unavailable = (): never => { throw new OperationError("unavailable", "vault_operations_unavailable"); };

function parse<N extends VaultOperationId>(id: N) {
  return (raw: unknown): VaultInput<N> => {
    try { return parseVaultInput(id, raw); } catch (error) {
      const dotenv = error instanceof Error && error.message === VAULT_INVALID_DOTENV;
      throw new OperationError("invalid_request", dotenv ? VAULT_INVALID_DOTENV : VAULT_INVALID_INPUT);
    }
  };
}

/** Decoded on every release, replays included. An adapter's result never reaches an error. */
function checked<N extends VaultOperationId>(id: N, raw: unknown): VaultResult<N> {
  const value = synchronous(raw, "vault_not_synchronous");
  try { return decodeVaultResult(id, value); } catch { throw invalidResult(); }
}

function released<N extends ReadId | WriteId>(id: N, raw: unknown, release: ReleaseContext): VaultResult<N> {
  const value = checked(id, raw);
  if (value.registrationId !== release.resources.registration.ref.id) throw invalidResult();
  return value;
}

/**
 * D3-9. Access follows the registration's current parent project alone: the
 * Vault holds no permission of its own. `vault.read` is the one operation that
 * releases values. The two value writes retain an ID, a name and a revision.
 */
export function createVaultOperations(configured: VaultOperationPorts | undefined): VaultOperations {
  const ports = () => configured ?? unavailable();

  function read<N extends ReadId>(id: N, permission: "secrets:read" | "roles:manage", publicKeys: Read<N>["publicKeys"]): Read<N> {
    return Object.freeze<Read<N>>({
      id, kind: "read", excludedListeners, publicKeys, parse: parse(id), resources: registration,
      requirement: { require: onProject(permission, "registration") },
      read(input) {
        const value = checked(id, ports().read({ operation: id, input } as VaultReadRequest));
        if ("entryId" in input && (!("entryId" in value) || value.entryId !== input.entryId)) throw invalidResult();
        return value;
      },
      project: (value, release) => released(id, value, release),
    });
  }

  function write<N extends WriteId>(id: N): Mutation<N> {
    return Object.freeze<Mutation<N>>({
      id, kind: "mutation", excludedListeners, retain: true, parse: parse(id), resources: registration,
      publicKeys: ["registrationId", "entryId", "name", "revision"],
      requirement: { require: onProject("secrets:write", "registration") },
      effect: {
        mode: "admitted", commitPoint: "declared",
        run(input: VaultInput<N>, scope: AdmittedCommitScope) {
          const request = { operation: id, input } as VaultWriteRequest;
          if (request.input.expectedMappingVersion !== undefined && scope.resources.registration.version !== request.input.expectedMappingVersion) {
            throw new OperationError("conflict", "mapping_version_conflict");
          }
          const value = released(id, ports().write(request, durablePrincipal(scope.authority), scope.release, scope.commit), scope.release);
          if (request.operation === "vault.update" ? value.entryId !== request.input.entryId || value.revision !== request.input.expectedRevision + 1
            : value.name !== request.input.name || value.revision !== 1) throw invalidResult();
          return value;
        },
      },
      project: (value, release) => released(id, value, release),
      secret: {
        receipt: ({ registrationId, entryId, name, revision }): Receipt => ({ registrationId, entryId, name, revision }),
        projectReceipt: (value, release) => released(id, value, release),
      },
    });
  }

  const recoverKey: Mutation<"vault.recover_key"> = {
    id: "vault.recover_key", kind: "mutation", excludedListeners, retain: true, parse: parse("vault.recover_key"), resources: () => ({}),
    publicKeys: ["recovered", "current", "unreadable"],
    requirement: { require: installation("vault:recover"), agents: false, freshLogin: true },
    effect: {
      mode: "admitted", commitPoint: "declared",
      run: (input: VaultInput<"vault.recover_key">, scope: AdmittedCommitScope) =>
        checked("vault.recover_key", ports().recoverKey(input, durablePrincipal(scope.authority), scope.commit)),
    },
    project: value => checked("vault.recover_key", value),
  };

  return Object.freeze({
    "vault.import": write("vault.import"),
    "vault.update": write("vault.update"),
    "vault.list": read("vault.list", "secrets:read", ["registrationId", "entries"]),
    "vault.read": read("vault.read", "secrets:read", ["registrationId", "entryId", "name", "revision", "createdAt", "updatedAt", "values"]),
    "vault.audit": read("vault.audit", "roles:manage", ["registrationId", "events"]),
    "vault.recover_key": Object.freeze(recoverKey),
  });
}
