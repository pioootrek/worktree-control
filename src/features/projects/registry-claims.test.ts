import { describe, expect, it } from "vitest";
import type { ProjectListItem } from "@/shared/contracts/operations";
import type { ClaimedRegistrationStatus } from "./project-reads-client";
import { applyDetail, claimDetailOf, claimPins, claimedByOther, emptyView, ownedClaim, registrationViews, viewOf } from "./registry-claims";

const registration = (id: string, claim: "none" | "own" | "other", extra: Record<string, unknown> = {}) => ({
  registrationId: id, name: id, port: 3000, phase: "stopped", worktreePath: null, claim, mappingVersion: 4, ...extra,
});
const item = (registrations: unknown[], projectId: string | null = "p1"): ProjectListItem => ({
  projectId, name: "Project", status: projectId === null ? null : "active", registrations, registrationsTruncated: false,
} as unknown as ProjectListItem);
const detail = (id: string, claim: "none" | "own" | "other", extra: Record<string, unknown> = {}) =>
  registration(id, claim, { selectedWorktreePath: null, startedAt: null, ...extra }) as unknown as ClaimedRegistrationStatus;

describe("registration views", () => {
  it("shows no claim and nothing else for an unclaimed or unknown registration", () => {
    const views = registrationViews([item([registration("r1", "none", { claimWorktreePath: "/stale" })])]);
    expect(viewOf(views, "r1")).toMatchObject({ relation: "none", claimWorktreePath: null, own: null, forceClaimId: null, holderKind: null, mappingVersion: 4 });
    expect(viewOf(views, "missing")).toEqual(emptyView("missing"));
  });

  it("takes the pin from the summary alone and never guesses it from the selected path", () => {
    const pinned = registrationViews([item([registration("r1", "other", { claimWorktreePath: "/wt/a" }), registration("r2", "other")])]);
    expect(viewOf(pinned, "r1").claimWorktreePath).toBe("/wt/a");
    expect(viewOf(pinned, "r2").claimWorktreePath).toBeNull();
    expect(claimPins(viewOf(pinned, "r1"), "/wt/a")).toBe(true);
    expect(claimPins(viewOf(pinned, "r1"), "/wt/b")).toBe(false);
    expect(claimPins(viewOf(pinned, "r2"), "/wt/a")).toBe(false);
  });

  it("reads the own claim, the force-release claim and the holder from the detail of the same relation", () => {
    const own = { claimId: "c1", worktreePath: "/wt/a", expiresAt: "2026-12-22T10:00:00.000Z" };
    const views = registrationViews(
      [item([registration("r1", "own", { claimWorktreePath: "/wt/a" }), registration("r2", "other", { claimWorktreePath: "/wt/b" })])],
      new Map([
        ["r1", detail("r1", "own", { ownClaim: own, claimHolder: { kind: "agent", accountId: null } })],
        ["r2", detail("r2", "other", { forceReleaseClaimId: "c2", claimHolder: { kind: "operator", accountId: null } })],
      ]),
    );
    expect(viewOf(views, "r1")).toMatchObject({ relation: "own", own, forceClaimId: null, holderKind: "agent", claimWorktreePath: "/wt/a" });
    expect(ownedClaim(viewOf(views, "r1"))).toEqual(own);
    expect(viewOf(views, "r2")).toMatchObject({ relation: "other", own: null, forceClaimId: "c2", holderKind: "operator" });
    expect(claimedByOther(viewOf(views, "r2"))).toBe(true);
    expect(claimedByOther(viewOf(views, "r1"))).toBe(false);
  });

  it("ignores a detail whose relation changed since the list, so two reads are never mixed", () => {
    const views = registrationViews(
      [item([registration("r1", "other")])],
      new Map([["r1", detail("r1", "own", { ownClaim: { claimId: "c1", worktreePath: "/wt/a", expiresAt: "2026-12-22T10:00:00.000Z" } })]]),
    );
    expect(viewOf(views, "r1")).toMatchObject({ relation: "other", own: null, forceClaimId: null });
  });

  it("reads a parentless registration's claim fields from its list entry", () => {
    const own = { claimId: "c9", worktreePath: "/wt/z", expiresAt: "2026-12-22T10:00:00.000Z" };
    const views = registrationViews([item([registration("r1", "own", { ownClaim: own }), registration("r2", "other", { forceReleaseClaimId: "c8" })], null)]);
    expect(viewOf(views, "r1")).toMatchObject({ own, claimWorktreePath: "/wt/z" });
    expect(viewOf(views, "r2")).toMatchObject({ forceClaimId: "c8", own: null });
  });

  it("offers no own claim to a view that is not own", () => {
    const views = registrationViews([item([registration("r1", "other")])]);
    expect(ownedClaim(viewOf(views, "r1"))).toBeNull();
  });
});

describe("archived projects and claim details", () => {
  it("marks the views of an archived project", () => {
    const archived = { ...item([registration("r1", "own")]), status: "archived" } as ProjectListItem;
    expect(viewOf(registrationViews([archived]), "r1").archived).toBe(true);
    expect(viewOf(registrationViews([item([registration("r1", "own")])]), "r1").archived).toBe(false);
  });

  it("adds a detail's fields only when it states the view's own relation", () => {
    const own = { claimId: "c9", worktreePath: "/wt/z", expiresAt: "2026-12-22T10:00:00.000Z" };
    const view = viewOf(registrationViews([item([registration("r1", "own")])]), "r1");
    expect(view.own).toBeNull();
    expect(applyDetail(view, claimDetailOf(detail("r1", "own", { ownClaim: own, claimHolder: { kind: "human", accountId: null } })))).toMatchObject({ own, claimWorktreePath: "/wt/z", holderKind: "human" });
    expect(applyDetail(view, claimDetailOf(detail("r1", "other", { forceReleaseClaimId: "c8" })))).toBe(view);
    expect(applyDetail(view, undefined)).toBe(view);
    const none = viewOf(registrationViews([item([registration("r2", "none")])]), "r2");
    expect(applyDetail(none, claimDetailOf(detail("r2", "own", { ownClaim: own })))).toBe(none);
  });

  it("names the holder kind of another session's claim from its detail", () => {
    const view = viewOf(registrationViews([item([registration("r1", "other")])]), "r1");
    const applied = applyDetail(view, claimDetailOf(detail("r1", "other", { forceReleaseClaimId: "c8", claimHolder: { kind: "operator", accountId: null } })));
    expect(applied).toMatchObject({ forceClaimId: "c8", holderKind: "operator" });
  });
});
