import type { KnowledgeOperationsMutationContext } from "./contracts";

/**
 * What the operations runner lends one Knowledge content call. The runner has
 * already authorized the project, resolved the records and verified the
 * author; this module applies the service invariants and writes.
 *
 * A write calls `commit` exactly once, with its complete candidate result
 * (`{ value }`), after every validation, foreign-reference and revision check
 * and before its single store call. The runner projects and byte-checks the
 * candidate, then declares the commit point. A refusal never reaches
 * `commit`. Reads never call it.
 */
export interface KnowledgeContentScope {
  /** The phase clock as an ISO-8601 string; used for every new timestamp. */
  readonly now: string;
  /** A new record ID (`randomUUID` in production). */
  id(): string;
  /** The verified author, recorded verbatim as `createdBy` and history provenance. Required by every write. */
  readonly actor?: KnowledgeOperationsMutationContext["actor"];
  /** Declares the commit point with the complete candidate result. */
  commit(candidate: object): void;
}
