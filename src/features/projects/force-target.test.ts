import { describe, expect, it } from "vitest";
import type { ProjectListItem } from "@/shared/contracts/operations";
import { readForceTarget } from "./force-target";
import { ActionUnavailable } from "./registration-actions";
import { claimDetailOf, registrationViews, viewOf, type ClaimDetail, type RegistrationView } from "./registry-claims";
import type { ClaimedRegistrationStatus } from "./project-reads-client";

const entry = (extra: Record<string, unknown> = {}, claim: "none" | "own" | "other" = "other") => ({
  registrationId: "r1", name: "r1", port: 3000, phase: "running", worktreePath: "/wt/a", claim, mappingVersion: 4, claimWorktreePath: "/wt/a", ...extra,
});
const viewFrom = (extra: Record<string, unknown> = {}, claim: "none" | "own" | "other" = "other", projectId: string | null = "p1"): RegistrationView =>
  viewOf(registrationViews([{ projectId, name: "P", status: "active", registrations: [entry(extra, claim)], registrationsTruncated: false } as unknown as ProjectListItem]), "r1");
const detailOf = (extra: Record<string, unknown> = {}): ClaimDetail =>
  claimDetailOf({ ...entry(extra), selectedWorktreePath: null, startedAt: null, managedServer: true } as unknown as ClaimedRegistrationStatus);
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(ActionUnavailable);
  return (error as ActionUnavailable).reason;
};

describe("readForceTarget", () => {
  it("captures the exact claim, pin, mapping and holder of the detail read", async () => {
    const target = await readForceTarget({
      owner: "s1", registry: () => viewFrom(), read: async () => detailOf({ forceReleaseClaimId: "c1", claimHolder: { kind: "operator", accountId: null } }),
    });
    expect(target).toEqual({ owner: "s1", claimId: "c1", claimWorktreePath: "/wt/a", mappingVersion: 4, holderKind: "operator" });
  });

  it("takes a parentless registration's target from the registry's list entry, without a read", async () => {
    const target = await readForceTarget({ owner: "s1", registry: () => viewFrom({ forceReleaseClaimId: "c9" }, "other", null), read: async () => null });
    expect(target.claimId).toBe("c9");
  });

  it("refuses a claim the registry does not hold for another session, before and after the read", async () => {
    expect(await refusal(readForceTarget({ owner: "s", registry: () => viewFrom({}, "own"), read: async () => detailOf({ forceReleaseClaimId: "c1" }) }))).toBe("claim_not_other");
    let released = false;
    const reason = await refusal(readForceTarget({
      owner: "s", registry: () => (released ? viewFrom({}, "none") : viewFrom()), read: async () => { released = true; return detailOf({ forceReleaseClaimId: "c1" }); },
    }));
    expect(reason).toBe("claim_changed");
  });

  it("refuses a delayed read that finished after the registry moved the pin or named a successor", async () => {
    let pin = "/wt/a";
    expect(await refusal(readForceTarget({
      owner: "s", registry: () => viewFrom({ claimWorktreePath: pin }), read: async () => { pin = "/wt/b"; return detailOf({ forceReleaseClaimId: "old" }); },
    }))).toBe("claim_changed");
    let listed: string | null = null;
    expect(await refusal(readForceTarget({
      owner: "s", registry: () => viewFrom(listed === null ? {} : { forceReleaseClaimId: listed }, "other", null),
      read: async () => { listed = "successor"; return detailOf({ forceReleaseClaimId: "old" }); },
    }))).toBe("claim_changed");
  });

  it("is unavailable when the controller named no claim to release", async () => {
    expect(await refusal(readForceTarget({ owner: "s", registry: () => viewFrom(), read: async () => detailOf() }))).toBe("claim_unknown");
    expect(await refusal(readForceTarget({ owner: "s", registry: () => viewFrom({}, "other", null), read: async () => null }))).toBe("claim_unknown");
  });

  it("does not hide a failed read", async () => {
    await expect(readForceTarget({ owner: "s", registry: () => viewFrom(), read: async () => { throw new Error("network"); } })).rejects.toThrow("network");
  });
});
