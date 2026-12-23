import { describe, expect, it } from "vitest";
import type { TranslationKey } from "@/i18n/messages";
import { ActionFailure, ActionUnavailable, RuntimeFailed, claimRequest, failureEndsSession, failureMessage, failureNeedsRefresh, failureStopsRenewal, runtimeRequest } from "./registration-actions";
import { emptyView, type RegistrationView } from "./registry-claims";

const view = (patch: Partial<RegistrationView>): RegistrationView => ({ ...emptyView("r1"), mappingVersion: 7, ...patch });
const own = { claimId: "c1", worktreePath: "/wt/a", expiresAt: "2026-12-22T10:00:00.000Z" };
const t = (key: TranslationKey) => key;
const unavailable = (run: () => unknown): string => {
  try { run(); } catch (error) { if (error instanceof ActionUnavailable) return error.reason; throw error; }
  return "sent";
};

describe("claim requests", () => {
  it("acquires only an unclaimed registration, for a named worktree, with the observed mapping version", () => {
    expect(claimRequest(view({}), "acquire", "/wt/a")).toEqual({
      operation: "claim.acquire", input: { registrationId: "r1", worktreePath: "/wt/a", expectedMappingVersion: 7 },
    });
    expect(claimRequest(view({ mappingVersion: null }), "acquire", "/wt/a").input).toEqual({ registrationId: "r1", worktreePath: "/wt/a" });
    expect(unavailable(() => claimRequest(view({ relation: "own", own }), "acquire", "/wt/a"))).toBe("claim_exists");
    expect(unavailable(() => claimRequest(view({}), "acquire", ""))).toBe("worktree_required");
  });

  it("renews and releases only the claim the session can name", () => {
    expect(claimRequest(view({ relation: "own", own }), "renew", "")).toEqual({ operation: "claim.renew", input: { registrationId: "r1", claimId: "c1" } });
    expect(claimRequest(view({ relation: "own", own }), "release", "")).toEqual({ operation: "claim.release", input: { registrationId: "r1", claimId: "c1" } });
    expect(unavailable(() => claimRequest(view({ relation: "own" }), "renew", ""))).toBe("claim_unknown");
    expect(unavailable(() => claimRequest(view({ relation: "other" }), "release", ""))).toBe("claim_not_own");
    expect(unavailable(() => claimRequest(view({}), "renew", ""))).toBe("claim_not_own");
  });

  it("forces the release of exactly the claim another session holds", () => {
    expect(claimRequest(view({ relation: "other", forceClaimId: "c2" }), "force-release", "")).toEqual({
      operation: "claim.force_release", input: { registrationId: "r1", claimId: "c2" },
    });
    expect(unavailable(() => claimRequest(view({ relation: "other" }), "force-release", ""))).toBe("claim_unknown");
    expect(unavailable(() => claimRequest(view({ relation: "own", own }), "force-release", ""))).toBe("claim_not_other");
  });
});

describe("runtime requests", () => {
  it("names the worktree for start and switch only", () => {
    expect(runtimeRequest(view({}), "start", "/wt/a")).toEqual({ operation: "runtime.start", input: { registrationId: "r1", worktreePath: "/wt/a", expectedMappingVersion: 7 } });
    expect(runtimeRequest(view({}), "switch", "/wt/b").operation).toBe("runtime.switch");
    expect(runtimeRequest(view({}), "stop", "/wt/a")).toEqual({ operation: "runtime.stop", input: { registrationId: "r1", expectedMappingVersion: 7 } });
    expect(runtimeRequest(view({ mappingVersion: null }), "restart", "")).toEqual({ operation: "runtime.restart", input: { registrationId: "r1" } });
    expect(unavailable(() => runtimeRequest(view({}), "start", ""))).toBe("worktree_required");
    expect(unavailable(() => runtimeRequest(view({}), "switch", ""))).toBe("worktree_required");
  });
});

describe("force stop and archived projects", () => {
  it("force-stops by registration alone, separately from a forced release", () => {
    expect(runtimeRequest(view({ relation: "other" }), "force-stop", "/wt/a")).toEqual({ operation: "runtime.force_stop", input: { registrationId: "r1", expectedMappingVersion: 7 } });
    expect(runtimeRequest(view({ relation: "other", forceClaimId: "c2" }), "force-stop", "").operation).not.toBe(
      claimRequest(view({ relation: "other", forceClaimId: "c2" }), "force-release", "").operation);
  });

  it("acquires and renews nothing on an archived project, but still releases", () => {
    expect(unavailable(() => claimRequest(view({ archived: true }), "acquire", "/wt/a"))).toBe("archived");
    expect(unavailable(() => claimRequest(view({ archived: true, relation: "own", own }), "renew", ""))).toBe("archived");
    expect(claimRequest(view({ archived: true, relation: "own", own }), "release", "").operation).toBe("claim.release");
    expect(claimRequest(view({ archived: true, relation: "other", forceClaimId: "c2" }), "force-release", "").operation).toBe("claim.force_release");
  });

  it("explains a confirmation that no longer matches, without a request", () => {
    expect(failureMessage(new ActionUnavailable("claim_changed"), t)).toBe("registration.unavailable.claimChanged");
    expect(failureMessage(new ActionUnavailable("session_changed"), t)).toBe("registration.unavailable.sessionChanged");
  });

  it("stops the automatic renewal only for a failure that cannot pass", () => {
    const failure = (kind: "session" | "access" | "freshLogin" | "conflict" | "invalid" | "busy" | "unreachable") =>
      new ActionFailure({ kind, reason: null, keepKey: false, refresh: false } as never);
    for (const kind of ["session", "access", "freshLogin", "conflict", "invalid"] as const) expect(failureStopsRenewal(failure(kind))).toBe(true);
    for (const kind of ["busy", "unreachable"] as const) expect(failureStopsRenewal(failure(kind))).toBe(false);
    expect(failureStopsRenewal(new ActionUnavailable("archived"))).toBe(true);
    expect(failureStopsRenewal(new ActionUnavailable("session_changed"))).toBe(false);
    expect(failureStopsRenewal(new Error("network"))).toBe(false);
  });
});

describe("failure presentation", () => {
  it("explains an unsent action without a request", () => {
    expect(failureMessage(new ActionUnavailable("claim_exists"), t)).toBe("registration.unavailable.claimExists");
    expect(failureMessage(new ActionUnavailable("worktree_required"), t)).toBe("registration.unavailable.worktree");
  });

  it("explains a runtime that did not finish by its safe code alone", () => {
    expect(failureMessage(new RuntimeFailed("launch_failed"), t)).toBe("registration.runtimeFailed registration.reason.launchFailed");
    expect(failureMessage(new RuntimeFailed("something_new"), t)).toBe("registration.runtimeFailed");
    expect(failureMessage(new RuntimeFailed(null), t)).toBe("registration.runtimeFailed");
    expect(failureNeedsRefresh(new RuntimeFailed(null))).toBe(true);
  });

  it("ends the session on a lost login and shows no text for it", () => {
    const failure = new ActionFailure({ kind: "session", reason: null, keepKey: false, refresh: false });
    expect(failureEndsSession(failure)).toBe(true);
    expect(failureMessage(failure, t)).toBeNull();
    expect(failureEndsSession(new RuntimeFailed(null))).toBe(false);
  });
});
