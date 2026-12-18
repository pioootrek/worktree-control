import { describe, expect, it } from "vitest";
import { authenticationModes, listenerKinds, type AccountId, type AuthenticationMode, type ListenerKind } from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import type { Actor, CurrentAuthority } from "./authentication-context";
import { trustedAuthor, verifyAuthorRow, type TrustedAuthor } from "./author";
import { durablePrincipal } from "./decide";
import { A, createWorld, P } from "./operations-fixture";
import { decideForPrincipal } from "./principal";
import { onProject, type StoredPrincipal } from "./requirements";
import { copyPrincipal, resolveAll } from "./resolver";

/**
 * S2-2: the one trusted author projection. Attribution follows the admitted
 * authority and its listener only; the reserved operator author is never a
 * credential, a stored requester or a role, and the stored-principal decisions
 * and live durable-principal comparisons stay what they were.
 */
const authority = (actor: Actor, mode: AuthenticationMode, listener: ListenerKind): CurrentAuthority =>
  Object.freeze({ actor, mode, listener, evidence: null, coordinationSession: null });
const outcome = (call: () => TrustedAuthor): string | { principalId: string; method: string; kinds: readonly string[] } => {
  try { const author = call(); return { principalId: author.principalId, method: author.authenticationMethod, kinds: author.kinds }; }
  catch (error) { return `${(error as { category: string }).category}:${(error as { reason: string }).reason}`; }
};

describe("trusted author projection", () => {
  it("maps each admitted authority to its author and stored kinds", () => {
    for (const mode of authenticationModes) {
      expect(outcome(() => trustedAuthor(authority({ kind: "operator", via: "unix" }, mode, "unix"))), mode)
        .toEqual({ principalId: OPERATOR_PRINCIPAL_ID, method: "local_socket", kinds: ["operator"] });
      expect(outcome(() => trustedAuthor(authority({ kind: "operator", via: "offline" }, mode, "offline"))), mode)
        .toEqual({ principalId: OPERATOR_PRINCIPAL_ID, method: "local_lock", kinds: ["operator"] });
      expect(outcome(() => trustedAuthor(authority({ kind: "human", accountId: "ada" as AccountId }, mode, "api"))))
        .toEqual({ principalId: "ada", method: "provider_session", kinds: ["human"] });
      expect(outcome(() => trustedAuthor(authority({ kind: "agent", accountId: "bot" as AccountId }, mode, "mcp"))))
        .toEqual({ principalId: "bot", method: "agent_token", kinds: ["agent"] });
    }
    expect(outcome(() => trustedAuthor(authority({ kind: "installation" }, "token", "api")))).toEqual({ principalId: "installation", method: "installation_token", kinds: ["installation"] });
    expect(outcome(() => trustedAuthor(authority({ kind: "installation" }, "open", "mcp")))).toEqual({ principalId: "installation", method: "none", kinds: ["installation"] });
    expect(outcome(() => trustedAuthor(authority({ kind: "installation" }, "better-auth", "api")))).toBe("internal:author_unavailable");
  });

  it("takes the operator method only from a matching trusted boundary", () => {
    for (const mode of authenticationModes) for (const listener of listenerKinds) {
      const unix = outcome(() => trustedAuthor(authority({ kind: "operator", via: "unix" }, mode, listener)));
      const offline = outcome(() => trustedAuthor(authority({ kind: "operator", via: "offline" }, mode, listener)));
      expect(unix, `${mode} ${listener}`).toEqual(listener === "unix" ? expect.objectContaining({ method: "local_socket" }) : "internal:author_unavailable");
      expect(offline, `${mode} ${listener}`).toEqual(listener === "offline" ? expect.objectContaining({ method: "local_lock" }) : "internal:author_unavailable");
    }
    for (const actor of [{ kind: "operator" }, { kind: "operator", via: "socket" }, { kind: "root" }, { kind: "installation", via: "unix" }] as unknown as Actor[]) {
      expect(outcome(() => trustedAuthor(authority(actor, "better-auth", "unix"))), JSON.stringify(actor)).toBe("internal:author_unavailable");
    }
  });

  it("never lets an account present the reserved operator ID", () => {
    for (const kind of ["human", "agent"] as const) for (const mode of authenticationModes) {
      expect(outcome(() => trustedAuthor(authority({ kind, accountId: OPERATOR_PRINCIPAL_ID as AccountId }, mode, "api")))).toBe("internal:author_unverified");
    }
  });

  it("returns a frozen author that callers cannot widen", () => {
    const author = trustedAuthor(authority({ kind: "operator", via: "unix" }, "token", "unix"));
    expect(Object.isFrozen(author)).toBe(true);
    expect(Object.isFrozen(author.kinds)).toBe(true);
  });

  it("verifies the stored row: active and of an accepted kind, read from own data properties", () => {
    const operator = trustedAuthor(authority({ kind: "operator", via: "offline" }, "open", "offline"));
    expect(() => verifyAuthorRow(operator, { kind: "operator", status: "active" })).not.toThrow();
    const rows: unknown[] = [null, undefined, "operator", { kind: "operator", status: "revoked" }, { kind: "installation", status: "active" }, { kind: "agent", status: "active" },
      { status: "active" }, Object.create({ kind: "operator", status: "active" }), Object.defineProperty({ status: "active" }, "kind", { get: () => "operator", enumerable: true })];
    for (const row of rows) expect(() => verifyAuthorRow(operator, row)).toThrowError(expect.objectContaining({ category: "internal", reason: "author_unverified" }));
    const human = trustedAuthor(authority({ kind: "human", accountId: "olive" as AccountId }, "better-auth", "api"));
    expect(() => verifyAuthorRow(human, { kind: "human", status: "active" })).not.toThrow();
    // Owner principals are retired at schema 57: a stored owner row fails closed.
    expect(() => verifyAuthorRow(human, { kind: "owner", status: "active" })).toThrowError(expect.objectContaining({ category: "internal", reason: "author_unverified" }));
    expect(() => verifyAuthorRow(human, { kind: "human", status: "revoked" })).toThrow();
    expect(() => verifyAuthorRow(human, { kind: "operator", status: "active" })).toThrow();
  });
});

describe("provenance is not authority", () => {
  it("a history author or local method never becomes a trusted stored principal", () => {
    // A history row or imported author has the shape of neither: only the server records a stored principal.
    for (const value of [{ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_socket" }, { created_by: OPERATOR_PRINCIPAL_ID },
      { principal_id: OPERATOR_PRINCIPAL_ID, authentication_method: "local_lock" }, { kind: "local_socket" }, OPERATOR_PRINCIPAL_ID]) {
      expect(copyPrincipal(value), JSON.stringify(value)).toBeUndefined();
    }
    const fixture = createWorld();
    fixture.resolver.addProject(P("project-a"));
    const base = { resources: resolveAll(fixture.resolver, { project: { kind: "project", id: P("project-a") } }), grants: fixture.grants, now: fixture.clock.now,
      mode: "better-auth" as const, listener: "worker" as const, requirement: { require: onProject("tests:run", "project") } };
    expect(decideForPrincipal({ ...base, principal: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" } as unknown as StoredPrincipal }))
      .toEqual({ allowed: false, category: "forbidden", reason: "invalid_principal" });
    // An account named after the reserved author is only an account: it holds nothing here.
    expect(decideForPrincipal({ ...base, principal: { kind: "account", accountId: A(OPERATOR_PRINCIPAL_ID) } })).toMatchObject({ allowed: false, category: "not_found" });
    // Positive control: a trusted stored operator recorded from an admitted requester keeps its full authority.
    expect(decideForPrincipal({ ...base, principal: { kind: "operator" } })).toMatchObject({ allowed: true });
    expect(decideForPrincipal({ ...base, principal: { kind: "operator" }, requirement: { ...base.requirement, freshLogin: true } }))
      .toEqual({ allowed: false, category: "forbidden", reason: "fresh_login_unavailable" });
  });

  it("the live durable principal that request_submitter compares is unchanged by the author projection", () => {
    const table = authenticationModes.flatMap(mode => (["unix", "offline"] as const).map(via =>
      [mode, via, durablePrincipal(authority({ kind: "operator", via }, mode, via === "unix" ? "unix" : "offline")).kind]));
    expect(table).toEqual([
      ["open", "unix", "installation"], ["open", "offline", "installation"],
      ["token", "unix", "installation"], ["token", "offline", "installation"],
      ["better-auth", "unix", "operator"], ["better-auth", "offline", "operator"],
    ]);
    expect(durablePrincipal(authority({ kind: "agent", accountId: "bot" as AccountId }, "better-auth", "mcp"))).toEqual({ kind: "account", accountId: "bot" });
  });
});
