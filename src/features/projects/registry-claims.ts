import type { ActorKind, ClaimRelation, ProjectListItem } from "@/shared/contracts/operations";
import { claimWorktreePathOf, type ClaimedRegistration, type ClaimedRegistrationStatus, type OwnClaim } from "./project-reads-client";

/**
 * What the dashboard knows about the claim of each registration it shows, from the registry alone
 * (D3-4/D3-5): never from the aggregate's retired `reservation`.
 *
 * - `relation` is the registry's `claim` for the presenting coordination session: `own` only for a bound
 *   read, `other` for a claim of any other session, a legacy holder included;
 * - `claimWorktreePath` is the worktree an active claim pins, from the summary: never a guess from the selected
 *   or running worktree, so it is null when the controller did not release it;
 * - `own` is the caller's own claim from a detail `project.status` (ID, pin and expiry);
 * - `forceClaimId` is the exact claim a human may force to release, from the same detail;
 * - `holderKind` is who holds it, for wording only.
 *
 * A claim protects the managed server of the registration; it grants nothing. Every field the controller did
 * not release stays null, and an action that needs one (renew, release, force release) is then unavailable.
 */
export interface RegistrationView {
  registrationId: string;
  relation: ClaimRelation;
  /** The registration's observed mapping version, sent as `expectedMappingVersion` so a changed mapping refuses. */
  mappingVersion: number | null;
  /** The worktree the claim pins, when the controller released it. */
  claimWorktreePath: string | null;
  own: OwnClaim | null;
  forceClaimId: string | null;
  holderKind: HolderKind | null;
  /** The parent project is archived: its claims may be released but never acquired or renewed. */
  archived: boolean;
}

/** Who holds a claim, as the detail form names it. */
export type HolderKind = ActorKind;

export type RegistrationViews = ReadonlyMap<string, RegistrationView>;
export const NO_VIEWS: RegistrationViews = new Map();

/** The view of a registration the registry did not list: no claim, nothing known. */
export function emptyView(registrationId: string): RegistrationView {
  return { registrationId, relation: "none", mappingVersion: null, claimWorktreePath: null, own: null, forceClaimId: null, holderKind: null, archived: false };
}

export function viewOf(views: RegistrationViews, registrationId: string): RegistrationView {
  return views.get(registrationId) ?? emptyView(registrationId);
}

/**
 * The views of every listed registration. `details` are the detail entries read for the projects with a claim,
 * by registration ID. A parentless registration has no status, so its list entry carries the claim fields itself.
 * A source counts only when it states the same relation as the list entry, so a claim that changed between the
 * two reads is never mixed.
 */
export function registrationViews(items: readonly ProjectListItem[], details: ReadonlyMap<string, ClaimedRegistrationStatus> = new Map()): Map<string, RegistrationView> {
  const views = new Map<string, RegistrationView>();
  for (const item of items) {
    for (const registration of item.registrations) {
      const listed = registration as ClaimedRegistration;
      const detail = details.get(registration.registrationId);
      const source: ClaimedRegistration | ClaimedRegistrationStatus = detail !== undefined && detail.claim === registration.claim ? detail : listed;
      const relation = registration.claim;
      views.set(registration.registrationId, {
        registrationId: registration.registrationId,
        relation,
        mappingVersion: registration.mappingVersion,
        claimWorktreePath: relation === "none" ? null : source.ownClaim?.worktreePath ?? claimWorktreePathOf(registration),
        own: relation === "own" ? source.ownClaim ?? null : null,
        forceClaimId: relation === "other" ? source.forceReleaseClaimId ?? null : null,
        holderKind: relation === "none" ? null : holderKindOf(source),
        archived: item.status === "archived",
      });
    }
  }
  return views;
}

function holderKindOf(source: ClaimedRegistration | ClaimedRegistrationStatus): HolderKind | null {
  return "claimHolder" in source && source.claimHolder ? source.claimHolder.kind : null;
}

/**
 * What a detail read adds to a view: the claim relation it describes, the registration's mapping version at the
 * time, and the fields only a detail carries.
 */
export interface ClaimDetail {
  relation: ClaimRelation;
  mappingVersion: number | null;
  own: OwnClaim | null;
  forceClaimId: string | null;
  holderKind: HolderKind | null;
  claimWorktreePath: string | null;
}

export function claimDetailOf(detail: ClaimedRegistrationStatus): ClaimDetail {
  return {
    relation: detail.claim,
    mappingVersion: detail.mappingVersion,
    own: detail.ownClaim ?? null,
    forceClaimId: detail.forceReleaseClaimId ?? null,
    holderKind: holderKindOf(detail),
    claimWorktreePath: detail.ownClaim?.worktreePath ?? detail.claimWorktreePath ?? null,
  };
}

/**
 * Whether a detail read can still describe the claim the view shows. A detail is a snapshot of one moment: it agrees
 * only while it states the same relation and does not contradict anything the registry now says (the pinned worktree,
 * the mapping version, the claim's own ID or the force target). A claim replaced by a successor of the same relation,
 * a moved pin or a remapped registration makes it disagree, and it is then never mixed into the view.
 */
export function detailAgrees(view: RegistrationView, detail: ClaimDetail): boolean {
  if (view.relation === "none" || detail.relation !== view.relation) return false;
  if (view.claimWorktreePath !== null && detail.claimWorktreePath !== null && view.claimWorktreePath !== detail.claimWorktreePath) return false;
  if (view.mappingVersion !== null && detail.mappingVersion !== null && view.mappingVersion !== detail.mappingVersion) return false;
  if (view.own !== null && detail.own !== null && view.own.claimId !== detail.own.claimId) return false;
  if (view.forceClaimId !== null && detail.forceClaimId !== null && view.forceClaimId !== detail.forceClaimId) return false;
  return true;
}

/** The own claim from the registry and a detail of the same claim: the registry's fields, with the later expiry. */
function mergedOwn(registry: OwnClaim | null, detail: OwnClaim | null): OwnClaim | null {
  if (registry === null) return detail;
  if (detail === null || detail.claimId !== registry.claimId) return registry;
  return Date.parse(detail.expiresAt) > Date.parse(registry.expiresAt) ? { ...registry, expiresAt: detail.expiresAt } : registry;
}

/**
 * The view with what a detail read adds (own claim, force target, holder kind, pin), when the detail still agrees with
 * the registry. What the registry itself states always wins; the detail only fills what the list did not carry (and
 * lends a later expiry to the same own claim, which a renewal this page made moved ahead of the registry).
 */
export function applyDetail(view: RegistrationView, detail: ClaimDetail | undefined): RegistrationView {
  if (detail === undefined || !detailAgrees(view, detail)) return view;
  return {
    ...view,
    claimWorktreePath: view.claimWorktreePath ?? detail.claimWorktreePath,
    own: view.relation === "own" ? mergedOwn(view.own, detail.own) : null,
    forceClaimId: view.relation === "other" ? view.forceClaimId ?? detail.forceClaimId : null,
    holderKind: view.holderKind ?? detail.holderKind,
  };
}

/** The details that still agree with the registry's views; the others are forgotten, never revived. */
export function agreeingDetails(views: RegistrationViews, details: ReadonlyMap<string, ClaimDetail>): ReadonlyMap<string, ClaimDetail> {
  let kept: Map<string, ClaimDetail> | null = null;
  for (const [id, detail] of details) {
    const view = views.get(id);
    if (view !== undefined && detailAgrees(view, detail)) continue;
    kept ??= new Map(details);
    kept.delete(id);
  }
  return kept ?? details;
}

/**
 * The exact claim a human is about to force-release, as it was read when the confirmation opened: the claim's ID, the
 * pin and the mapping version of the registration at that moment, and the session that read it. Nothing the target
 * names is re-read or replaced when the human confirms.
 */
export interface ForceTarget {
  /** The session (an opaque identity) the target was read under. */
  owner: unknown;
  claimId: string;
  claimWorktreePath: string | null;
  mappingVersion: number | null;
  holderKind: HolderKind | null;
}

/**
 * Whether what the human confirmed no longer matches the registry: the claim is not another session's any more, a
 * force target the registry now names differs, or the pin or the mapping moved. A stale target is never sent.
 */
export function forceTargetStale(view: RegistrationView, target: ForceTarget): boolean {
  if (view.relation !== "other") return true;
  if (view.forceClaimId !== null && view.forceClaimId !== target.claimId) return true;
  if (view.claimWorktreePath !== null && target.claimWorktreePath !== null && view.claimWorktreePath !== target.claimWorktreePath) return true;
  if (view.mappingVersion !== null && target.mappingVersion !== null && view.mappingVersion !== target.mappingVersion) return true;
  return false;
}

/** Another session holds the claim: runtime changes and a second claim are refused until it ends or a human breaks it. */
export const claimedByOther = (view: RegistrationView) => view.relation === "other";

/** This session holds a claim it can name, so it can renew or release it. */
export const ownedClaim = (view: RegistrationView): OwnClaim | null => (view.relation === "own" ? view.own : null);

/** Whether `path` is the worktree the claim pins; false when the pin was not released. */
export const claimPins = (view: RegistrationView, path: string): boolean => view.relation !== "none" && view.claimWorktreePath === path;
