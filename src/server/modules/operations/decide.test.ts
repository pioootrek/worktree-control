import { describe, expect, it } from "vitest";
import { FRESH_LOGIN_WINDOW_MS } from "@/shared/contracts/operations";
import type { Actor, CoordinationSessionRef, CurrentAuthority, ProviderEvidence } from "./authentication-context";
import { decide, freshLoginState } from "./decide";
import { A, credentialSession, InMemoryGrants, localOperatorSession, P } from "./operations-fixture";
import {
  allOf, authenticated, claimHolder, installation, onProject, runOriginatingSession, workerAssignment,
  type OperationRequirement, type ResolvedResource, type ResourceRelation,
} from "./requirements";

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const alice = A("alice");
const bot = A("bot");
const projectA = P("project-a");
const projectB = P("project-b");
const mySession: CoordinationSessionRef = credentialSession("s-1", "agent_token", "c-1");
const otherSession: CoordinationSessionRef = credentialSession("s-2", "agent_token", "c-2");
/** The same session ID as `mySession`, differing in one other fact each: none of them is the caller's session. */
const nearMisses: readonly [string, CoordinationSessionRef][] = [
  ["session generation", credentialSession("s-1", "agent_token", "c-1", { generation: 2 })],
  ["binding path", credentialSession("s-1", "installation_token", "c-1")],
  ["binding credential", credentialSession("s-1", "agent_token", "c-2")],
  ["binding generation", credentialSession("s-1", "agent_token", "c-1", { credentialGeneration: 2 })],
  ["binding kind", localOperatorSession("s-1")],
];
const unixSession = localOperatorSession("s-unix");
/** Another unix operator session, or the same ID under different local-operator facts. */
const otherUnixSessions: readonly [string, CoordinationSessionRef][] = [
  ["another session", localOperatorSession("s-unix-2")],
  ["session generation", localOperatorSession("s-unix", { generation: 2 })],
  ["installation", localOperatorSession("s-unix", { installationId: "b".repeat(64) })],
  ["mode", localOperatorSession("s-unix", { mode: "token" })],
  ["policy generation", localOperatorSession("s-unix", { policyGeneration: 1 })],
  ["credential binding", credentialSession("s-unix", "installation_token", "c-1")],
];

function authority(actor: Actor, extra: { evidence?: ProviderEvidence | null; session?: CoordinationSessionRef | null } = {}): CurrentAuthority {
  return { actor, mode: "better-auth", listener: "api", evidence: extra.evidence ?? null, coordinationSession: extra.session === undefined ? mySession : extra.session };
}
const human = (evidence: ProviderEvidence | null = { authenticatedAt: NOW - 1_000 }) => authority({ kind: "human", accountId: alice }, { evidence });
const agent = () => authority({ kind: "agent", accountId: bot });
const installationActor = () => authority({ kind: "installation" });
const operatorActor = () => authority({ kind: "operator", via: "unix" });

function resource(kind: ResolvedResource["ref"]["kind"], id: string, projectId = projectA, relation: ResourceRelation | null = null): ResolvedResource {
  return { ref: { kind, id }, projectId, version: 1, relation };
}
function grants() {
  return new InMemoryGrants().account(alice, "human").account(bot, "agent");
}
const check = (who: CurrentAuthority, requirement: OperationRequirement, resources: Record<string, ResolvedResource>, g = grants(), now = NOW) =>
  decide({ authority: who, requirement, resources, grants: g, now });
const verdict = (decision: ReturnType<typeof decide>) => decision.allowed ? "allowed" : `${decision.category}:${decision.reason}`;

describe("fresh login", () => {
  const freshOnly: OperationRequirement = { require: authenticated(), freshLogin: true };
  it.each<[string, number, string]>([
    ["at the moment of login", 0, "allowed"],
    ["one millisecond before the window closes", FRESH_LOGIN_WINDOW_MS - 1, "allowed"],
    ["exactly at the window", FRESH_LOGIN_WINDOW_MS, "login_stale:fresh_login_required"],
    ["after the window", FRESH_LOGIN_WINDOW_MS + 1, "login_stale:fresh_login_required"],
    ["with evidence from the future (negative skew)", -1, "login_stale:fresh_login_required"],
  ])("%s", (_name, age, result) => {
    expect(verdict(check(human({ authenticatedAt: NOW - age }), freshOnly, {}))).toBe(result);
  });

  it("denies missing or malformed evidence", () => {
    expect(verdict(check(human(null), freshOnly, {}))).toBe("login_stale:fresh_login_required");
    expect(verdict(check(human({ authenticatedAt: Number.NaN }), freshOnly, {}))).toBe("login_stale:fresh_login_required");
    expect(verdict(check(human(), freshOnly, {}, grants(), Number.NaN))).toBe("login_stale:fresh_login_required");
  });

  it("exempts full authority and is unavailable to agents", () => {
    expect(verdict(check(installationActor(), freshOnly, {}))).toBe("allowed");
    expect(verdict(check(operatorActor(), freshOnly, {}))).toBe("allowed");
    expect(verdict(check(agent(), freshOnly, {}))).toBe("forbidden:fresh_login_unavailable");
    expect(freshLoginState(installationActor(), NOW)).toBe("exempt");
    expect(freshLoginState(agent(), NOW)).toBe("unavailable");
  });

  it("does not let freshness replace a permission", () => {
    const requirement: OperationRequirement = { require: installation("accounts:manage"), agents: false, freshLogin: true };
    expect(verdict(check(human(), requirement, {}))).toBe("forbidden:permission_denied");
    const admin = grants().grant({ accountId: alice, role: "admin", scope: { kind: "installation" } });
    expect(verdict(check(human(), requirement, {}, admin))).toBe("allowed");
    expect(verdict(check(human({ authenticatedAt: NOW - FRESH_LOGIN_WINDOW_MS }), requirement, {}, admin))).toBe("login_stale:fresh_login_required");
  });
});

describe("decision", () => {
  it("lets an account with zero roles pass only `authenticated`", () => {
    expect(verdict(check(human(), { require: authenticated() }, {}))).toBe("allowed");
    expect(verdict(check(agent(), { require: authenticated() }, {}))).toBe("allowed");
    expect(verdict(check(human(), { require: onProject("project:read", "p") }, { p: resource("project", projectA) }))).toBe("not_found:resource_not_found");
  });

  it("returns not_found for invisible and forbidden for visible resources", () => {
    const g = grants().grant({ accountId: alice, role: "reader", scope: { kind: "project", projectId: projectA } });
    const requirement = { require: onProject("runtime:control", "p") };
    expect(verdict(check(human(), requirement, { p: resource("project", projectA) }, g))).toBe("forbidden:permission_denied");
    expect(verdict(check(human(), requirement, { p: resource("project", projectB, projectB) }, g))).toBe("not_found:resource_not_found");
    expect(verdict(check(human(), requirement, {}, g))).toBe("not_found:resource_not_found");
  });

  it("makes a project visible through any active role there, without granting any permission (decision M)", () => {
    // An agent holding only executor sees the project, may execute, and may not read.
    const executorOnly = grants().grant({ accountId: bot, role: "executor", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(agent(), { require: onProject("worker:execute", "p") }, { p: resource("project", projectA) }, executorOnly))).toBe("allowed");
    expect(verdict(check(agent(), { require: onProject("tests:read", "p") }, { p: resource("test_run", "r", projectA) }, executorOnly))).toBe("forbidden:permission_denied");
    expect(verdict(check(agent(), { require: onProject("project:read", "p") }, { p: resource("project", projectA) }, executorOnly))).toBe("forbidden:permission_denied");
    // A human holding only secrets: visible, cannot read.
    const secretsOnly = grants().grant({ accountId: alice, role: "secrets", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(human(), { require: onProject("project:read", "p") }, { p: resource("project", projectA) }, secretsOnly))).toBe("forbidden:permission_denied");
    expect(verdict(check(human(), { require: onProject("secrets:read", "p") }, { p: resource("vault_entry", "v", projectA) }, secretsOnly))).toBe("allowed");
    // Another project stays invisible: not_found, not forbidden.
    expect(verdict(check(agent(), { require: onProject("worker:execute", "p") }, { p: resource("project", projectB, projectB) }, executorOnly))).toBe("not_found:resource_not_found");
    // admin sees every project; a role that fails re-validation gives no visibility.
    const admin = grants().grant({ accountId: alice, role: "admin", scope: { kind: "installation" } });
    expect(verdict(check(human(), { require: onProject("secrets:read", "p") }, { p: resource("project", projectB, projectB) }, admin))).toBe("forbidden:permission_denied");
    const invalid = grants().grant({ accountId: alice, role: "executor", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(human(), { require: onProject("project:read", "p") }, { p: resource("project", projectA) }, invalid))).toBe("not_found:resource_not_found");
  });

  it("refuses agents on human-only operations whatever their grants, and lets full authority through", () => {
    const requirement: OperationRequirement = { require: authenticated(), agents: false };
    expect(verdict(check(agent(), requirement, {}))).toBe("forbidden:human_only");
    expect(verdict(check(human(), requirement, {}))).toBe("allowed");
    expect(verdict(check(installationActor(), requirement, {}))).toBe("allowed");
  });

  it("requires a conjunction on two resources for a move between projects", () => {
    const move: OperationRequirement = { require: allOf(onProject("project:manage", "source"), onProject("project:manage", "destination")), agents: false };
    const resources = { source: resource("registration", "reg-1", projectA), destination: resource("project", projectB, projectB) };
    const onlySource = grants().grant({ accountId: alice, role: "maintainer", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(human(), move, resources, onlySource))).toBe("not_found:resource_not_found");
    onlySource.grant({ accountId: alice, role: "reader", scope: { kind: "project", projectId: projectB } });
    expect(verdict(check(human(), move, resources, onlySource))).toBe("forbidden:permission_denied");
    onlySource.grant({ accountId: alice, role: "maintainer", scope: { kind: "project", projectId: projectB } });
    expect(verdict(check(human(), move, resources, onlySource))).toBe("allowed");
    // Conjunction of two permissions on one resource, e.g. project export.
    const exportRequirement = { require: allOf(onProject("knowledge:export", "p"), onProject("attachments:read", "p")) };
    const reader = grants().grant({ accountId: alice, role: "reader", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(human(), exportRequirement, { p: resource("project", projectA) }, reader))).toBe("forbidden:permission_denied");
  });

  it("protects foreign claims even from full authority", () => {
    const claim = (holder: CoordinationSessionRef | null) => ({ c: resource("claim", "claim-1", projectA, { kind: "claim", holder }) });
    const requirement = { require: allOf(onProject("runtime:control", "c"), claimHolder("c")) };
    const operatorGrants = grants().grant({ accountId: alice, role: "operator", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(human(), requirement, claim(mySession), operatorGrants))).toBe("allowed");
    expect(verdict(check(human(), requirement, claim(otherSession), operatorGrants))).toBe("claim_held:claim_held_by_another_session");
    expect(verdict(check(human(), requirement, claim({ ...mySession, generation: 2 }), operatorGrants))).toBe("claim_held:claim_held_by_another_session");
    for (const [, holder] of nearMisses) expect(verdict(check(human(), requirement, claim(holder), operatorGrants))).toBe("claim_held:claim_held_by_another_session");
    expect(verdict(check(human(), requirement, claim(null), operatorGrants))).toBe("conflict:claim_not_held");
    expect(verdict(check(installationActor(), requirement, claim(otherSession)))).toBe("claim_held:claim_held_by_another_session");
    expect(verdict(check(authority({ kind: "installation" }, { session: null }), requirement, claim(mySession)))).toBe("claim_held:claim_held_by_another_session");
    // Without project:read the predicate failure must not reveal the claim.
    expect(verdict(check(human(), { require: claimHolder("c") }, claim(otherSession)))).toBe("not_found:resource_not_found");
  });

  it("allows ordinary cancel only from the originating session", () => {
    const run = (origin: CoordinationSessionRef | null) => ({ r: resource("test_run", "run-1", projectA, { kind: "test_run", origin }) });
    const requirement = { require: allOf(onProject("tests:run", "r"), runOriginatingSession("r")) };
    expect(verdict(check(installationActor(), requirement, run(mySession)))).toBe("allowed");
    expect(verdict(check(installationActor(), requirement, run(otherSession)))).toBe("forbidden:not_originating_session");
    for (const [, origin] of nearMisses) expect(verdict(check(installationActor(), requirement, run(origin)))).toBe("forbidden:not_originating_session");
    expect(verdict(check(installationActor(), requirement, run(null)))).toBe("forbidden:not_originating_session");
    expect(verdict(check(authority({ kind: "installation" }, { session: null }), requirement, run(mySession)))).toBe("forbidden:not_originating_session");
  });

  it("binds worker reports to the exact assignment", () => {
    const attempt = (assignee: { accountId: typeof bot | null; session: CoordinationSessionRef } | null) =>
      ({ a: resource("worker_attempt", "attempt-1", projectA, { kind: "worker_attempt", assignee }) });
    const requirement = { require: allOf(onProject("worker:execute", "a"), workerAssignment("a")) };
    const executor = grants().grant({ accountId: bot, role: "executor", scope: { kind: "project", projectId: projectA } })
      .grant({ accountId: bot, role: "reader", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(agent(), requirement, attempt({ accountId: bot, session: mySession }), executor))).toBe("allowed");
    expect(verdict(check(agent(), requirement, attempt({ accountId: A("other-bot"), session: mySession }), executor))).toBe("forbidden:not_assigned");
    expect(verdict(check(agent(), requirement, attempt({ accountId: null, session: mySession }), executor))).toBe("forbidden:not_assigned");
    expect(verdict(check(agent(), requirement, attempt({ accountId: bot, session: otherSession }), executor))).toBe("forbidden:not_assigned");
    for (const [, session] of nearMisses) expect(verdict(check(agent(), requirement, attempt({ accountId: bot, session }), executor))).toBe("forbidden:not_assigned");
    expect(verdict(check(installationActor(), requirement, attempt({ accountId: null, session: mySession })))).toBe("allowed");
    expect(verdict(check(installationActor(), requirement, attempt({ accountId: null, session: otherSession })))).toBe("forbidden:not_assigned");
    // Full authority holds only an assignment of no account, even with its own session.
    expect(verdict(check(installationActor(), requirement, attempt({ accountId: bot, session: mySession })))).toBe("forbidden:not_assigned");
    expect(verdict(check(authority({ kind: "installation" }, { session: null }), requirement, attempt({ accountId: null, session: mySession })))).toBe("forbidden:not_assigned");
    // Without executor on the attempt's project the agent is refused before the predicate.
    const readerOnly = grants().grant({ accountId: bot, role: "reader", scope: { kind: "project", projectId: projectA } });
    expect(verdict(check(agent(), requirement, attempt({ accountId: bot, session: mySession }), readerOnly))).toBe("forbidden:permission_denied");
  });

  it("gives the online unix operator ownership of its own local-operator session only", () => {
    const unix = authority({ kind: "operator", via: "unix" }, { session: unixSession });
    const claim = (holder: CoordinationSessionRef | null) => ({ c: resource("claim", "claim-1", projectA, { kind: "claim", holder }) });
    const run = (origin: CoordinationSessionRef | null) => ({ r: resource("test_run", "run-1", projectA, { kind: "test_run", origin }) });
    const attempt = (session: CoordinationSessionRef) =>
      ({ a: resource("worker_attempt", "attempt-1", projectA, { kind: "worker_attempt", assignee: { accountId: null, session } }) });
    const holder = { require: allOf(onProject("runtime:control", "c"), claimHolder("c")) };
    const cancel = { require: allOf(onProject("tests:run", "r"), runOriginatingSession("r")) };
    const report = { require: allOf(onProject("worker:execute", "a"), workerAssignment("a")) };
    expect(verdict(check(unix, holder, claim(localOperatorSession("s-unix"))))).toBe("allowed");
    expect(verdict(check(unix, cancel, run(localOperatorSession("s-unix"))))).toBe("allowed");
    expect(verdict(check(unix, report, attempt(localOperatorSession("s-unix"))))).toBe("allowed");
    for (const [, other] of otherUnixSessions) {
      expect(verdict(check(unix, holder, claim(other)))).toBe("claim_held:claim_held_by_another_session");
      expect(verdict(check(unix, cancel, run(other)))).toBe("forbidden:not_originating_session");
      expect(verdict(check(unix, report, attempt(other)))).toBe("forbidden:not_assigned");
    }
    // Full authority with a credential-bound session or no session owns no local-operator session.
    expect(verdict(check(operatorActor(), holder, claim(unixSession)))).toBe("claim_held:claim_held_by_another_session");
    expect(verdict(check(authority({ kind: "operator", via: "unix" }, { session: null }), holder, claim(unixSession)))).toBe("claim_held:claim_held_by_another_session");
  });

  it("denies every ownership predicate to a malformed caller session, even against an identical malformed owner", () => {
    const claim = (holder: CoordinationSessionRef | null) => ({ c: resource("claim", "claim-1", projectA, { kind: "claim", holder }) });
    const run = (origin: CoordinationSessionRef | null) => ({ r: resource("test_run", "run-1", projectA, { kind: "test_run", origin }) });
    const attempt = (accountId: typeof bot | null, session: CoordinationSessionRef) =>
      ({ a: resource("worker_attempt", "attempt-1", projectA, { kind: "worker_attempt", assignee: { accountId, session } }) });
    const holder = { require: allOf(onProject("runtime:control", "c"), claimHolder("c")) };
    const cancel = { require: allOf(onProject("tests:run", "r"), runOriginatingSession("r")) };
    const report = { require: allOf(onProject("worker:execute", "a"), workerAssignment("a")) };
    const executor = grants().grant({ accountId: bot, role: "executor", scope: { kind: "project", projectId: projectA } })
      .grant({ accountId: bot, role: "operator", scope: { kind: "project", projectId: projectA } });
    for (const forged of [
      credentialSession("s-1", "agent_token", "c-1", { generation: 0 }),
      credentialSession("s-1", "agent_token", "c-1", { generation: 0, credentialGeneration: 0 }),
      localOperatorSession("s-unix", { generation: 0 }),
    ]) {
      const caller = forged.binding.kind === "local_operator"
        ? authority({ kind: "operator", via: "unix" }, { session: forged }) : authority({ kind: "agent", accountId: bot }, { session: forged });
      const accountId = forged.binding.kind === "local_operator" ? null : bot;
      // A positive control first: the same facts at generation one are the caller's own under a valid session.
      const valid = { ...forged, generation: 1 };
      const validCaller = { ...caller, coordinationSession: valid };
      expect(verdict(check(validCaller, holder, claim(valid), executor))).toBe("allowed");
      expect(verdict(check(validCaller, cancel, run(valid), executor))).toBe("allowed");
      expect(verdict(check(validCaller, report, attempt(accountId, valid), executor))).toBe("allowed");
      for (const owner of [forged, { ...forged, binding: { ...forged.binding } }, valid]) {
        expect(verdict(check(caller, holder, claim(owner), executor))).toBe("claim_held:claim_held_by_another_session");
        expect(verdict(check(caller, cancel, run(owner), executor))).toBe("forbidden:not_originating_session");
        expect(verdict(check(caller, report, attempt(accountId, owner), executor))).toBe("forbidden:not_assigned");
      }
    }
  });

  it("lets zero credential and policy generations own their own sessions, under any positive session generation", () => {
    const claim = (holder: CoordinationSessionRef | null) => ({ c: resource("claim", "claim-1", projectA, { kind: "claim", holder }) });
    const holder = { require: allOf(onProject("runtime:control", "c"), claimHolder("c")) };
    const operatorGrants = grants().grant({ accountId: bot, role: "operator", scope: { kind: "project", projectId: projectA } });
    for (const generation of [1, 2, Number.MAX_SAFE_INTEGER]) {
      const zeroCredential = credentialSession("s-0", "agent_token", "c-1", { generation, credentialGeneration: 0 });
      const zeroPolicy = localOperatorSession("s-unix", { generation, policyGeneration: 0 });
      const agentCaller = authority({ kind: "agent", accountId: bot }, { session: zeroCredential });
      const unixCaller = authority({ kind: "operator", via: "unix" }, { session: zeroPolicy });
      expect(verdict(check(agentCaller, holder, claim({ ...zeroCredential, binding: { ...zeroCredential.binding } }), operatorGrants))).toBe("allowed");
      expect(verdict(check(unixCaller, holder, claim({ ...zeroPolicy, binding: { ...zeroPolicy.binding } })))).toBe("allowed");
      // A differing valid session generation is another session.
      expect(verdict(check(agentCaller, holder, claim({ ...zeroCredential, generation: generation === 1 ? 2 : 1 }), operatorGrants)))
        .toBe("claim_held:claim_held_by_another_session");
      expect(verdict(check(unixCaller, holder, claim({ ...zeroPolicy, generation: generation === 1 ? 2 : 1 }))))
        .toBe("claim_held:claim_held_by_another_session");
      expect(verdict(check(agentCaller, holder, claim(credentialSession("s-0", "agent_token", "c-1", { generation })), operatorGrants)))
        .toBe("claim_held:claim_held_by_another_session");
      expect(verdict(check(unixCaller, holder, claim(localOperatorSession("s-unix", { generation, policyGeneration: 1 })))))
        .toBe("claim_held:claim_held_by_another_session");
    }
  });

  it("refuses a predicate on a resource of the wrong kind", () => {
    expect(verdict(check(installationActor(), { require: claimHolder("p") }, { p: resource("project", projectA) }))).toBe("forbidden:relation_unavailable");
  });
});

describe("masking comes first", () => {
  const readerOnA = () => grants()
    .grant({ accountId: alice, role: "reader", scope: { kind: "project", projectId: projectA } })
    .grant({ accountId: bot, role: "reader", scope: { kind: "project", projectId: projectA } });
  const visible = { p: resource("registration", "reg-a", projectA) };
  const invisible = { p: resource("registration", "reg-b", projectB) };
  const missing = {};

  it("is identical for missing and invisible resources under agents: false", () => {
    const requirement: OperationRequirement = { require: onProject("runtime:control", "p"), agents: false };
    expect(verdict(check(agent(), requirement, invisible, readerOnA()))).toBe("not_found:resource_not_found");
    expect(verdict(check(agent(), requirement, missing, readerOnA()))).toBe("not_found:resource_not_found");
    expect(verdict(check(agent(), requirement, visible, readerOnA()))).toBe("forbidden:human_only");
  });

  it("is identical for missing and invisible resources under fresh login", () => {
    const requirement: OperationRequirement = { require: onProject("project:read", "p"), freshLogin: true };
    const stale = human({ authenticatedAt: NOW - FRESH_LOGIN_WINDOW_MS });
    expect(verdict(check(stale, requirement, invisible, readerOnA()))).toBe("not_found:resource_not_found");
    expect(verdict(check(stale, requirement, missing, readerOnA()))).toBe("not_found:resource_not_found");
    expect(verdict(check(stale, requirement, visible, readerOnA()))).toBe("login_stale:fresh_login_required");
    expect(verdict(check(agent(), requirement, invisible, readerOnA()))).toBe("not_found:resource_not_found");
    expect(verdict(check(agent(), requirement, visible, readerOnA()))).toBe("forbidden:fresh_login_unavailable");
  });

  it("does not depend on the order of conjunction branches", () => {
    const resources = { a: resource("registration", "reg-a", projectA), b: resource("registration", "reg-b", projectB) };
    const withoutB = { a: resources.a };
    for (const order of [["a", "b"], ["b", "a"]] as const) {
      const requirement: OperationRequirement = { require: allOf(onProject("runtime:control", order[0]), onProject("runtime:control", order[1])) };
      // a is visible but forbidden; b is invisible or missing: always the same not_found.
      expect(verdict(check(human(), requirement, resources, readerOnA()))).toBe("not_found:resource_not_found");
      expect(verdict(check(human(), requirement, withoutB, readerOnA()))).toBe("not_found:resource_not_found");
    }
    // A referenced resource that no branch names is masked too.
    expect(verdict(check(human(), { require: onProject("project:read", "a") }, resources, readerOnA()))).toBe("not_found:resource_not_found");
  });

  it("masks predicates the same way", () => {
    const claim = (projectId: typeof projectA) => ({ c: resource("claim", "claim-1", projectId, { kind: "claim", holder: otherSession }) });
    const requirement = { require: claimHolder("c") };
    expect(verdict(check(human(), requirement, claim(projectB), readerOnA()))).toBe("not_found:resource_not_found");
    expect(verdict(check(human(), requirement, {}, readerOnA()))).toBe("not_found:resource_not_found");
    expect(verdict(check(human(), requirement, claim(projectA), readerOnA()))).toBe("claim_held:claim_held_by_another_session");
  });
});

describe("decisions are fresh frozen values (decision P)", () => {
  it("lets no holder of a denial change a later decision", () => {
    const first = check(agent(), { require: onProject("project:read", "p") }, {});
    expect(first).toEqual({ allowed: false, category: "not_found", reason: "resource_not_found" });
    expect(Object.isFrozen(first)).toBe(true);
    Reflect.set(first, "allowed", true);
    Reflect.set(first, "category", "conflict");
    const second = check(agent(), { require: onProject("project:read", "p") }, {});
    expect(second).not.toBe(first);
    expect(second).toEqual({ allowed: false, category: "not_found", reason: "resource_not_found" });
  });

  it("hands out a fresh frozen decision and permission sets on every allowed call", () => {
    const first = check(installationActor(), { require: authenticated() }, {});
    const second = check(installationActor(), { require: authenticated() }, {});
    if (!first.allowed || !second.allowed) throw new Error("expected allowed");
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.permissions).not.toBe(second.permissions);
    expect(first.permissions.installation).not.toBe(second.permissions.installation);
    expect(() => (first.permissions.everyProject as unknown as Set<string>).add("x")).toThrow(TypeError);
    expect(() => Set.prototype.clear.call(first.permissions.installation)).toThrow(TypeError);
    expect(second.permissions.installation.has("accounts:manage")).toBe(true);
  });
});

describe("resource slots (decision Q)", () => {
  it("fails closed on a malformed resources record instead of skipping a slot", () => {
    const readerOnA = grants().grant({ accountId: alice, role: "reader", scope: { kind: "project", projectId: projectA } });
    const invisible = resource("registration", "reg-b", projectB);
    const withProtoSlot = Object.assign(Object.create(null) as Record<string, ResolvedResource>, { p: resource("project", projectA) });
    Object.defineProperty(withProtoSlot, "__proto__", { value: invisible, enumerable: true });
    const inherited = Object.assign(Object.create({ hidden: invisible }) as Record<string, ResolvedResource>, { p: resource("project", projectA) });
    for (const resources of [withProtoSlot, inherited]) {
      expect(verdict(check(human(), { require: onProject("project:read", "p") }, resources, readerOnA))).toBe("not_found:resource_not_found");
    }
    expect(verdict(check(human(), { require: onProject("project:read", "p") }, { p: resource("project", projectA) }, readerOnA))).toBe("allowed");
  });
});
