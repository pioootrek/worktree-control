import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND, type OperatorProvenanceMethod } from "@/shared/contracts/operator-provenance";
import type { CurrentAuthority } from "./authentication-context";
import { OperationError } from "./errors";

/**
 * The one trusted author projection of the operations surface (S2-2): who a
 * write is attributed to, derived only from the authority of the admitted
 * phase, never from input. Every mounted mutation that records an author
 * uses it (at the baseline only `knowledge.create_thread`); a mutation moved
 * here later adopts it rather than mapping its actor again per transport.
 *
 * | Live authority | Principal | Method | Stored kinds accepted |
 * | --- | --- | --- | --- |
 * | human account | account ID | `provider_session` | `human` |
 * | agent account | account ID | `agent_token` | `agent` |
 * | installation, token mode | `installation` | `installation_token` | `installation` |
 * | installation, open mode | `installation` | `none` | `installation` |
 * | operator via the private unix listener | `operator` | `local_socket` | `operator` |
 * | operator under the offline controller lock | `operator` | `local_lock` | `operator` |
 *
 * The operator method follows the trusted boundary, and both the actor's
 * `via` and the phase's listener must name it: an operator authority on any
 * other listener, an installation in a mode without installation authority
 * and any unknown actor are `internal`/`author_unavailable`. An account that
 * presents the reserved operator ID is never that author: it is
 * `internal`/`author_unverified`, as is any author whose stored row the
 * caller then finds missing, inactive or of another kind.
 *
 * The result is attribution only. The reserved operator row holds no
 * credential, grant or role and mints no context; the operator's authority
 * still comes from the live socket or the held lock, rechecked by the runner
 * through the release.
 */
export type AuthorMethod = "provider_session" | "agent_token" | "installation_token" | "none" | OperatorProvenanceMethod;
export type AuthorKind = "human" | "agent" | "installation" | typeof OPERATOR_PRINCIPAL_KIND;

export interface TrustedAuthor {
  readonly principalId: string;
  readonly authenticationMethod: AuthorMethod;
  /** The stored principal kinds that verify this author; the caller compares the stored row before any effect. */
  readonly kinds: readonly AuthorKind[];
}

const corrupt = (reason: string) => new OperationError("internal", reason);
const author = (principalId: string, authenticationMethod: AuthorMethod, kinds: readonly AuthorKind[]): TrustedAuthor =>
  Object.freeze({ principalId, authenticationMethod, kinds: Object.freeze([...kinds]) });

/** The author of an admitted phase (see the table above). Throws `internal` when there is none. */
export function trustedAuthor(authority: CurrentAuthority): TrustedAuthor {
  const actor = authority.actor;
  switch (actor.kind) {
    case "human":
    case "agent":
      // No account holds the reserved ID (step 56 refuses the row); an account claiming it is unverified, never the operator.
      if (actor.accountId === OPERATOR_PRINCIPAL_ID) throw corrupt("author_unverified");
      return actor.kind === "human"
        // A stored `owner` (retired at schema 57) never verifies: it fails closed.
        ? author(actor.accountId, "provider_session", ["human"])
        : author(actor.accountId, "agent_token", ["agent"]);
    case "installation":
      if (authority.mode === "token") return author("installation", "installation_token", ["installation"]);
      if (authority.mode === "open") return author("installation", "none", ["installation"]);
      throw corrupt("author_unavailable");
    case "operator":
      if (actor.via === "unix" && authority.listener === "unix") return author(OPERATOR_PRINCIPAL_ID, "local_socket", [OPERATOR_PRINCIPAL_KIND]);
      if (actor.via === "offline" && authority.listener === "offline") return author(OPERATOR_PRINCIPAL_ID, "local_lock", [OPERATOR_PRINCIPAL_KIND]);
      throw corrupt("author_unavailable");
    default:
      throw corrupt("author_unavailable");
  }
}

/**
 * Verifies the stored `{ kind, status }` answer for an author before any
 * effect: active and of an accepted kind, or `internal`/`author_unverified`.
 */
export function verifyAuthorRow(author: TrustedAuthor, row: unknown): void {
  const field = (key: string): unknown => {
    if (typeof row !== "object" || row === null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(row, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  const kind = field("kind");
  if (field("status") !== "active" || typeof kind !== "string" || !(author.kinds as readonly string[]).includes(kind)) throw corrupt("author_unverified");
}
