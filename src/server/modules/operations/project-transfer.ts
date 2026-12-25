import {
  decodeProjectTransferResult, parseProjectTransferInput, TRANSFER_INVALID_INPUT,
  type ProjectTransferId, type ProjectTransferInput, type ProjectTransferResult,
} from "@/shared/contracts/project-transfer";
import { trustedAuthor, verifyAuthorRow } from "./author";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, MutationOperation } from "./operation";
import type { PreparedProjectTransfer, ProjectTransferPorts, ProjectTransferRequest } from "./project-transfer-ports";
import { allOf, installation, onProject } from "./requirements";
import { synchronous } from "./synchronous";

type Mutation<N extends ProjectTransferId> = MutationOperation<ProjectTransferInput<N>, ProjectTransferResult<N>, ProjectTransferResult<N>>;
export type ProjectTransferOperations = { readonly [N in ProjectTransferId]: Mutation<N> };

/** The input is a path on the controller's host, so only its operator's two surfaces have these operations. */
const excludedListeners = Object.freeze(["api", "mcp", "worker"] as const);
const invalidResult = () => new OperationError("internal", "invalid_project_transfer_result");
const unavailable = (): never => { throw new OperationError("unavailable", "transfer_unavailable"); };

/** Decoded on every release, replays included. */
function checked<N extends ProjectTransferId>(id: N, raw: unknown, projectId: string | undefined): ProjectTransferResult<N> {
  const value = synchronous(raw, "project_transfer_not_synchronous");
  let result: ProjectTransferResult<N>;
  try { result = decodeProjectTransferResult(id, value); } catch { throw invalidResult(); }
  if (projectId !== undefined && result.projectId !== projectId) throw invalidResult();
  return result;
}

/**
 * D3-10b, decision 7. `acquire` reads, checks and writes files outside
 * admission. The admitted effect then only repeats the destination's checks,
 * calls `commit`, for which the runner decides once more, and makes the
 * result visible: a rename or one transaction. So a grant revoked while
 * files were copied, or a caller who left, stops the transfer without a
 * trace, and no other request waits for a disk.
 */
export function createProjectTransferOperations(configured: ProjectTransferPorts | undefined): ProjectTransferOperations {
  const ports = () => configured ?? unavailable();

  function transfer<N extends ProjectTransferId>(id: N, definition: Pick<Mutation<N>, "requirement" | "publicKeys" | "resources">): Mutation<N> {
    const preparations = new WeakMap<object, PreparedProjectTransfer>();
    return Object.freeze<Mutation<N>>({
      ...definition, id, kind: "mutation", excludedListeners, retain: true,
      parse(raw) {
        try { return parseProjectTransferInput(id, raw); } catch { throw new OperationError("invalid_request", TRANSFER_INVALID_INPUT); }
      },
      async acquire(input, signal) {
        const prepared = await ports().prepare({ operation: id, input } as ProjectTransferRequest, signal);
        preparations.set(input, prepared);
        return { release() { preparations.delete(input); prepared.release(); } };
      },
      effect: {
        mode: "admitted", commitPoint: "declared",
        run(input: ProjectTransferInput<N>, scope: AdmittedCommitScope) {
          const prepared = preparations.get(input);
          if (!prepared) throw new OperationError("internal", "preparation_missing");
          preparations.delete(input);
          const author = trustedAuthor(scope.authority);
          verifyAuthorRow(author, ports().principal(author.principalId));
          const value = prepared.complete({ author, at: new Date(scope.now).toISOString(), commit: scope.commit });
          return checked(id, value, "projectId" in input ? input.projectId : undefined);
        },
      },
      finalize(_input, outcome) { if (outcome.ok) ports().changed(id, outcome.value.projectId); },
      project: (value, release) => checked(id, value, Object.values(release.resources)[0]?.ref.id),
    });
  }

  return Object.freeze({
    "knowledge.project_export": transfer("knowledge.project_export", {
      publicKeys: ["projectId", "format", "counts", "bytes"],
      requirement: { require: allOf(onProject("knowledge:export", "project"), onProject("attachments:read", "project")) },
      resources: ({ projectId }) => ({ project: { kind: "project", id: projectId } }),
    }),
    "knowledge.project_import": transfer("knowledge.project_import", {
      publicKeys: ["projectId", "format", "counts", "bytes", "added", "present"],
      requirement: { require: onProject("knowledge:import", "destination") },
      resources: ({ projectId }) => ({ destination: { kind: "project", id: projectId } }),
    }),
    "project.create_from_import": transfer("project.create_from_import", {
      publicKeys: ["projectId", "format", "counts", "bytes"],
      requirement: { require: installation("projects:create") },
      resources: () => ({}),
    }),
  });
}
