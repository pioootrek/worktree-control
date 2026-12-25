import type { ProjectTransferId, ProjectTransferInput } from "@/shared/contracts/project-transfer";
import type { TrustedAuthor } from "./author";

export type ProjectTransferRequest = { [N in ProjectTransferId]: { operation: N; input: ProjectTransferInput<N> } }[ProjectTransferId];

/** The files are read, checked and written; what is left takes one synchronous step. */
export interface PreparedProjectTransfer {
  /** The last checks, `commit` once, then the rename or the transaction. */
  complete(scope: { author: TrustedAuthor; at: string; commit(): void }): unknown;
  /** Removes an export that never got its final name. Never throws. */
  release(): void;
}

/** D3-10b. Every port refuses with an `OperationError` whose reason is a fixed code, never a path or anything of a bundle. */
export interface ProjectTransferPorts {
  /** The stored `{ kind, status }` of a principal, inside the admitted phase. */
  principal(id: string): unknown;
  /** Runs outside admission and gives the event loop its turns; the abort of `signal` ends it. */
  prepare(request: ProjectTransferRequest, signal: AbortSignal | undefined): Promise<PreparedProjectTransfer>;
  /** Called once after a fresh success. Total. */
  changed(operation: ProjectTransferId, projectId: string): void;
}
