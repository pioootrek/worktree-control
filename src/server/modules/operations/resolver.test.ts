import { describe, expect, it } from "vitest";
import { OperationError } from "./errors";
import { credentialSession, InMemoryResolver, localOperatorSession, P } from "./operations-fixture";
import { copyRelation, copyResolution, resolveAll, sameRelation, sameResolution, type ResourceResolver } from "./resolver";
import type { ResolvedResources, ResourceRelation } from "./requirements";

const projectA = P("project-a");
const projectB = P("project-b");

const reason = (run: () => unknown) => {
  try { run(); return "resolved"; } catch (error) { return error instanceof OperationError ? `${error.category}:${error.reason}` : String(error); }
};

describe("resource resolution", () => {
  it("resolves each kind only in its own namespace", () => {
    const resolver = new InMemoryResolver().addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    expect(resolveAll(resolver, { r: { kind: "registration", id: "reg-1" } }).r.projectId).toBe(projectA);
    // A registration ID that equals a project ID is not a registration.
    expect(reason(() => resolveAll(resolver, { r: { kind: "registration", id: projectA } }))).toBe("not_found:resource_not_found");
    expect(reason(() => resolveAll(resolver, { r: { kind: "project", id: "reg-1" } }))).toBe("not_found:resource_not_found");
    expect(reason(() => resolveAll(resolver, { r: { kind: "profile", id: "reg-1" } }))).toBe("not_found:resource_not_found");
    expect(reason(() => resolveAll(resolver, { r: { kind: "tenant" as never, id: "x" } }))).toBe("invalid_request:unknown_resource_kind");
  });

  it("treats an adapter answer for another namespace or ID as not found, never as a fallback", () => {
    const wrong: ResourceResolver = {
      resolve: ref => ({ ref: { kind: "project", id: ref.id }, projectId: projectA, version: 1, relation: null }),
      listProjects: () => [projectA],
    };
    expect(reason(() => resolveAll(wrong, { r: { kind: "registration", id: "reg-1" } }))).toBe("not_found:resource_not_found");
    const otherId: ResourceResolver = {
      resolve: ref => ({ ref: { kind: ref.kind, id: "something-else" }, projectId: projectA, version: 1, relation: null }),
      listProjects: () => [projectA],
    };
    expect(reason(() => resolveAll(otherId, { r: { kind: "claim", id: "claim-1" } }))).toBe("not_found:resource_not_found");
  });

  it("detects a registration moved between resolution and recheck", () => {
    const resolver = new InMemoryResolver().addProject(projectA).addProject(projectB).put({ kind: "registration", id: "reg-1" }, projectA);
    const refs = { r: { kind: "registration" as const, id: "reg-1" } };
    const before = resolveAll(resolver, refs);
    expect(sameResolution(before, resolveAll(resolver, refs))).toBe(true);
    resolver.move(refs.r, projectB);
    const after = resolveAll(resolver, refs);
    expect(after.r.projectId).toBe(projectB);
    expect(sameResolution(before, after)).toBe(false);
    // Moving back still differs: the relation version changed.
    resolver.move(refs.r, projectA);
    expect(sameResolution(before, resolveAll(resolver, refs))).toBe(false);
    resolver.delete(refs.r);
    expect(reason(() => resolveAll(resolver, refs))).toBe("not_found:resource_not_found");
  });
});

describe("resource slots (decision Q)", () => {
  const resolver = () => new InMemoryResolver().addProject(projectA).addProject(projectB)
    .put({ kind: "registration", id: "reg-a" }, projectA).put({ kind: "registration", id: "reg-b" }, projectB);

  it("rejects a __proto__ slot, a prototype smuggled by a literal and any other invalid name", () => {
    const ref = { kind: "registration" as const, id: "reg-b" };
    const computed = { ["__proto__"]: ref, a: { kind: "registration" as const, id: "reg-a" } };
    expect(Object.keys(computed)).toContain("__proto__");
    const literal = { __proto__: ref, a: { kind: "registration" as const, id: "reg-a" } };
    for (const refs of [computed, literal, { "": ref }, { "1slot": ref }, { "bad-slot": ref }, { _hidden: ref }, { [Symbol("s")]: ref }]) {
      expect(reason(() => resolveAll(resolver(), refs as never))).toBe("internal:invalid_resource_slot");
    }
  });

  it("returns a frozen null-prototype record", () => {
    const resolved = resolveAll(resolver(), { a: { kind: "registration", id: "reg-a" } });
    expect(Object.getPrototypeOf(resolved)).toBeNull();
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.a)).toBe(true);
  });

  it("compares every slot, whatever its name, and copies stored records strictly", () => {
    const before = resolveAll(resolver(), { a: { kind: "registration", id: "reg-a" } });
    const extra = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(extra, "a", { value: before.a, enumerable: true });
    Object.defineProperty(extra, "__proto__", { value: before.a, enumerable: true });
    expect(sameResolution(before, extra as ResolvedResources)).toBe(false);
    expect(sameResolution(extra as ResolvedResources, before)).toBe(false);
    expect(sameResolution(before, resolveAll(resolver(), { a: { kind: "registration", id: "reg-a" } }))).toBe(true);
    expect(copyResolution(structuredClone(before))).toEqual(before);
    expect(copyResolution(extra)).toBeNull();
    expect(copyResolution({ a: { ...before.a, projectId: 5 } })).toBeNull();
  });
});

describe("three passes over references (decision X)", () => {
  const malformed = { kind: "tenant", id: "x" } as never;
  const missing = { kind: "registration" as const, id: "reg-missing" };
  const existing = { kind: "registration" as const, id: "reg-b" };
  const world = () => new InMemoryResolver().addProject(projectA).addProject(projectB)
    .put({ kind: "registration", id: "reg-a" }, projectA).put(existing, projectB);
  /** Every arrangement of two references: both slot assignments and both key insertion orders. */
  const arrangements = (left: unknown, right: unknown) => [
    { first: left, second: right }, { second: right, first: left },
    { first: right, second: left }, { second: left, first: right },
  ] as never[];

  it("rejects a malformed reference before any lookup, whether the other one exists or not", () => {
    for (const other of [missing, existing]) {
      for (const refs of arrangements(malformed, other)) {
        const resolver = world();
        expect(reason(() => resolveAll(resolver, refs))).toBe("invalid_request:unknown_resource_kind");
        expect(resolver.resolveCalls).toBe(0);
      }
    }
  });

  it("reports one syntax reason for several malformed references, whatever their order", () => {
    const badId = { kind: "registration", id: "" } as never;
    for (const refs of arrangements(badId, malformed)) expect(reason(() => resolveAll(world(), refs))).toBe("invalid_request:unknown_resource_kind");
    for (const refs of arrangements(badId, null)) expect(reason(() => resolveAll(world(), refs))).toBe("invalid_request:invalid_resource_reference");
  });

  it("resolves every reference before answering not_found, in every order", () => {
    for (const other of [missing, existing, { kind: "registration" as const, id: "reg-a" }]) {
      for (const refs of arrangements(missing, other)) {
        const resolver = world();
        expect(reason(() => resolveAll(resolver, refs))).toBe("not_found:resource_not_found");
        expect(resolver.resolveCalls).toBe(2);
      }
    }
  });

  it("lets a failing lookup win over a miss, whatever the order, without hiding it as not_found", () => {
    for (const other of [missing, existing]) {
      for (const failure of ["throws", "thenable"] as const) {
        for (const refs of arrangements({ kind: "registration", id: "reg-boom" }, other)) {
          const resolver = world();
          const resolve = resolver.resolve.bind(resolver);
          resolver.resolve = ref => {
            if (ref.id !== "reg-boom") return resolve(ref);
            if (failure === "throws") throw new Error("lookup failed /secret");
            return Promise.reject(new Error("late /secret")) as never;
          };
          const answer = reason(() => resolveAll(resolver, refs));
          expect(answer).toBe(failure === "throws" ? "Error: lookup failed /secret" : "internal:resolver_not_synchronous");
          expect(resolver.resolveCalls).toBe(1);
        }
      }
    }
  });
});

describe("session relations: complete references, copied and compared whole", () => {
  const mine = credentialSession("s-1", "agent_token", "c-1");
  /** The same session ID with one other fact changed each. */
  const nearMisses = [
    credentialSession("s-1", "agent_token", "c-1", { generation: 2 }),
    credentialSession("s-1", "agent_token", "c-1", { generation: Number.MAX_SAFE_INTEGER }),
    credentialSession("s-1", "agent_token", "c-1", { credentialGeneration: 0 }),
    credentialSession("s-1", "agent_token", "c-2"),
    credentialSession("s-1", "provider_session", "c-1"),
    localOperatorSession("s-1"),
  ];
  const relations = (session: typeof mine): ResourceRelation[] => [
    { kind: "claim", holder: session },
    { kind: "test_run", origin: session },
  ];

  it("copies each session relation as a fresh deeply frozen value", () => {
    for (const relation of [...relations(mine), ...relations(localOperatorSession("s-unix"))]) {
      const copy = copyRelation(relation)!;
      expect(copy).toEqual(relation);
      const session = copy.kind === "claim" ? copy.holder! : copy.kind === "test_run" ? copy.origin! : null;
      for (const value of [copy, session, session!.binding]) expect(Object.isFrozen(value)).toBe(true);
      expect(session).not.toBe(mine);
      expect(copyRelation(relation)).not.toBe(copy);
    }
  });

  it("knows a worker assignment by its executor alone", () => {
    const assigned = (accountId: string | null): ResourceRelation => ({ kind: "worker_attempt", assignee: { accountId: accountId as never } });
    for (const relation of [assigned(null), assigned("bot"), { kind: "worker_attempt", assignee: null } as const]) {
      const copy = copyRelation(relation)!;
      expect(copy).toEqual(relation);
      expect(Object.isFrozen(copy)).toBe(true);
      if (copy.kind === "worker_attempt" && copy.assignee) expect(Object.isFrozen(copy.assignee)).toBe(true);
    }
    expect(sameRelation(assigned("bot"), assigned("bot"))).toBe(true);
    expect(sameRelation(assigned(null), assigned("bot"))).toBe(false);
    expect(sameRelation(assigned("other"), assigned("bot"))).toBe(false);
    expect(sameRelation(assigned(null), { kind: "worker_attempt", assignee: null })).toBe(false);
  });

  it("equals only the same complete session: same ID with another generation or binding differs", () => {
    relations(mine).forEach((relation, index) => {
      expect(sameRelation(relation, relations(credentialSession("s-1", "agent_token", "c-1"))[index])).toBe(true);
      for (const other of nearMisses) expect(sameRelation(relation, relations(other)[index])).toBe(false);
    });
    expect(sameRelation({ kind: "claim", holder: null }, { kind: "claim", holder: mine })).toBe(false);
    expect(sameRelation({ kind: "test_run", origin: null }, { kind: "test_run", origin: null })).toBe(true);
  });

  it("keeps zero credential and policy generations valid, and equal only to themselves", () => {
    const zeroCredential = credentialSession("s-0", "agent_token", "c-1", { generation: 3, credentialGeneration: 0 });
    const zeroPolicy = localOperatorSession("s-unix", { generation: 3, policyGeneration: 0 });
    for (const session of [zeroCredential, zeroPolicy]) {
      relations(session).forEach((relation, index) => {
        expect(copyRelation(relation)).toEqual(relation);
        expect(sameRelation(relation, relations({ ...session, binding: { ...session.binding } })[index])).toBe(true);
      });
    }
    relations(zeroCredential).forEach((relation, index) => {
      expect(sameRelation(relation, relations(credentialSession("s-0", "agent_token", "c-1", { generation: 3 }))[index])).toBe(false);
    });
    relations(zeroPolicy).forEach((relation, index) => {
      expect(sameRelation(relation, relations(localOperatorSession("s-unix", { generation: 3, policyGeneration: 1 }))[index])).toBe(false);
    });
  });

  it("refuses a session generation of zero in a claim holder or run origin on both branches", () => {
    for (const session of [
      credentialSession("s-1", "agent_token", "c-1", { generation: 0 }),
      credentialSession("s-1", "agent_token", "c-1", { generation: 0, credentialGeneration: 0 }),
      localOperatorSession("s-unix", { generation: 0 }),
      { ...mine, generation: -0 },
    ]) {
      for (const relation of relations(session)) expect(copyRelation(relation)).toBeUndefined();
      // Never equal, not even to an identical malformed relation.
      relations(session).forEach((relation, index) => expect(sameRelation(relation, relations(session)[index])).toBe(false));
      const resolver: ResourceResolver = {
        resolve: ref => ({ ref: { ...ref }, projectId: projectA, version: 1, relation: { kind: "claim", holder: session } }),
        listProjects: () => [projectA],
      };
      expect(reason(() => resolveAll(resolver, { c: { kind: "claim", id: "claim-1" } }))).toBe("not_found:resource_not_found");
    }
  });

  it("refuses legacy and partial session shapes without a fallback", () => {
    const legacySession = { id: "s-1", generation: 1, credentialId: "c-1" };
    for (const relation of [
      { kind: "claim", holder: legacySession },
      { kind: "claim", holder: { ...mine, credentialId: "c-1" } },
      { kind: "claim", holder: { id: "s-1", binding: mine.binding } },
      { kind: "test_run", origin: { sessionId: "s-1", credentialId: "c-1" } },
      { kind: "test_run", origin: legacySession },
      { kind: "test_run" },
      { kind: "worker_attempt", assignee: { accountId: null, session: mine } },
      { kind: "worker_attempt", assignee: { accountId: null, sessionId: "s-1" } },
      { kind: "worker_attempt", assignee: { session: mine } },
      { kind: "worker_attempt", assignee: {} },
      { kind: "worker_attempt", assignee: { accountId: "" } },
      { kind: "worker_attempt" },
      { kind: "claim", holder: { ...mine, binding: { ...mine.binding, path: "operator_unix" } } },
      { kind: "claim", holder: { ...mine, binding: { ...localOperatorSession("s-1").binding, installationId: "abc" } } },
      { kind: "claim", holder: { ...mine, binding: { ...localOperatorSession("s-1").binding, via: "offline" } } },
      { kind: "claim", holder: { ...mine, binding: { ...localOperatorSession("s-1").binding, mode: "none" } } },
      { kind: "claim", holder: { ...mine, binding: { ...localOperatorSession("s-1").binding, policyGeneration: -1 } } },
    ]) expect(copyRelation(relation)).toBeUndefined();
  });

  it("refuses a resolved resource whose session relation is legacy, as not found", () => {
    const resolver: ResourceResolver = {
      resolve: ref => ({ ref: { ...ref }, projectId: projectA, version: 1, relation: { kind: "claim", holder: { id: "s-1", generation: 1, credentialId: "c-1" } } as never }),
      listProjects: () => [projectA],
    };
    expect(reason(() => resolveAll(resolver, { c: { kind: "claim", id: "claim-1" } }))).toBe("not_found:resource_not_found");
  });
});
