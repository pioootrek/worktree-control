"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { readForceTarget } from "@/features/projects/force-target";
import { IntentKeys } from "@/features/projects/project-management-model";
import type { OperationCredential } from "@/features/operations/operation-client";
import type { ClaimedRegistrationStatus } from "@/features/projects/project-reads-client";
import {
  failureEndsSession, failureMessage, failureNeedsRefresh, operateRegistration, reserveRegistration, ActionUnavailable,
  type ReserveAction, type RuntimeAction,
} from "@/features/projects/registration-actions";
import {
  agreeingDetails, applyDetail, claimDetailOf, forceTargetStale, viewOf,
  type ClaimDetail, type ForceTarget, type RegistrationView, type RegistrationViews,
} from "@/features/projects/registry-claims";
import { useI18n } from "@/i18n/provider";

/**
 * What a card, a worktree row or an account registration needs to act on one registration: the registry's view of
 * its claim and the ways to read more of it and to write. The writes reject with the user's localized, fixed text and
 * resolve once the controller's receipt was checked; the success notice and the registry's re-read happen here.
 */
export interface RegistrationControls {
  view: RegistrationView;
  /** The session can send (its credential and the tab's coordination handle exist). */
  ready: boolean;
  /** The session these controls act under, as an opaque identity: a target read under another one is never sent. */
  owner: unknown;
  /** Reads the claim's detail (holder) for what is shown when the registry's list does not carry it. Never rejects. */
  load: () => Promise<void>;
  /**
   * Reads, once, the exact claim of another session that a forced release would break, for the confirmation that
   * names it. Rejects when it cannot be read or does not agree with the registry; the target is never read again or
   * replaced afterwards.
   */
  prepareForce: () => Promise<ForceTarget>;
  /** `target` is required for `force-release`: exactly the claim the human confirmed. */
  reserve: (action: ReserveAction, worktreePath: string, target?: ForceTarget) => Promise<void>;
  operate: (action: RuntimeAction, worktreePath: string) => Promise<void>;
}

export interface RegistrationActionsOptions {
  credential: OperationCredential | null;
  tab: TabCoordination | null;
  /** The registry's views of the registrations shown; read at the moment an action is sent. */
  views: RegistrationViews;
  /** Shows a success notice. */
  notify: (message: string) => void;
  /** The registration's claim or runtime changed (or may have): read it again. */
  onChanged: (registrationId: string) => void;
  /** The login is gone. */
  onSessionLost: () => void;
  /**
   * Reads the detail entry of one registration on demand, or resolves null when it has none to read (a registration
   * of no project carries its claim fields in the list). Nothing is read ahead: a claim's ID is fetched when an
   * action or a display needs it.
   */
  resolveDetail?: (registrationId: string, signal?: AbortSignal) => Promise<ClaimedRegistrationStatus | null>;
}

export interface RegistrationActions {
  controlsFor: (registrationId: string, name: string) => RegistrationControls;
  /**
   * Renews the registration's own claim without a notice, for the renewal that follows the user's work. Rejects with
   * the failure itself (never the localized text), so the caller can tell whether the renewal can still succeed.
   */
  renewOwn: (registrationId: string) => Promise<void>;
}

const NO_DETAILS: ReadonlyMap<string, ClaimDetail> = new Map();

/** What one session of the hook is: its credentials, its intent keys, and the identity that ends with it. */
interface Scope { credential: OperationCredential; tab: TabCoordination; keys: IntentKeys }

export function useRegistrationActions({ credential, tab, views, notify, onChanged, onSessionLost, resolveDetail }: RegistrationActionsOptions): RegistrationActions {
  const { t } = useI18n();
  // One key per user intent, kept for as long as the session: a held key reaches an identical retry.
  const scope = useMemo<Scope | null>(() => (credential && tab ? { credential, tab, keys: new IntentKeys() } : null), [credential, tab]);
  // The scope that is live now, with the signal that ends its reads. A scope that was replaced (or unmounted) never
  // changes the page again: no notice, no refresh, no sign-out, no detail kept.
  const live = useRef<{ scope: Scope | null; controller: AbortController } | null>(null);
  const isCurrent = useCallback((owner: Scope | null) => owner !== null && live.current?.scope === owner, []);
  // What was read about claims on demand, by registration: state for what is shown, a mirror for the actions that read it
  // right after. It belongs to the scope that read it, and only what still agrees with the registry is kept.
  const [kept, setKept] = useState<{ owner: Scope | null; details: ReadonlyMap<string, ClaimDetail> }>({ owner: null, details: NO_DETAILS });
  const held = kept.owner === scope ? kept.details : NO_DETAILS;
  const shown = useMemo(() => agreeingDetails(views, held), [views, held]);
  if (kept.owner !== scope || shown !== kept.details) setKept({ owner: scope, details: shown });
  const details = useRef<ReadonlyMap<string, ClaimDetail>>(NO_DETAILS);
  const latest = useRef({ views, notify, onChanged, onSessionLost, resolveDetail });
  // The user's own operations in flight: the automatic renewal waits for them instead of competing.
  const userWork = useRef(0);
  const idleWaiters = useRef<(() => void)[]>([]);
  useEffect(() => { latest.current = { views, notify, onChanged, onSessionLost, resolveDetail }; }, [views, notify, onChanged, onSessionLost, resolveDetail]);
  useEffect(() => { details.current = shown; }, [shown]);
  useEffect(() => {
    const controller = new AbortController();
    live.current = { scope, controller };
    details.current = NO_DETAILS;
    return () => {
      controller.abort();
      live.current = null;
      userWork.current = 0;
      for (const resolve of idleWaiters.current.splice(0)) resolve();
    };
  }, [scope]);

  const keep = useCallback((owner: Scope, registrationId: string, detail: ClaimDetail | null) => {
    if (!isCurrent(owner)) return;
    const next = new Map(details.current);
    if (detail === null) next.delete(registrationId); else next.set(registrationId, detail);
    details.current = next;
    setKept({ owner, details: next });
  }, [isCurrent]);

  const viewNow = useCallback((registrationId: string) => applyDetail(viewOf(latest.current.views, registrationId), details.current.get(registrationId)), []);

  /** Counts a user operation while it runs, so the renewal does not compete with it. */
  const working = useCallback(async <T>(work: () => Promise<T>): Promise<T> => {
    userWork.current += 1;
    try { return await work(); } finally {
      userWork.current = Math.max(0, userWork.current - 1);
      if (userWork.current === 0) for (const resolve of idleWaiters.current.splice(0)) resolve();
    }
  }, []);
  const whenIdle = useCallback(() => (userWork.current === 0 ? Promise.resolve() : new Promise<void>(resolve => { idleWaiters.current.push(resolve); })), []);

  /**
   * Reads the detail of one registration now and keeps it, when the registry can give one; null when it has none (a
   * registration of no project carries its claim fields in the list). A scope that ended while it was read is refused.
   */
  const read = useCallback(async (owner: Scope, registrationId: string): Promise<ClaimDetail | null> => {
    const resolve = latest.current.resolveDetail;
    if (!resolve) return null;
    const detail = await resolve(registrationId, live.current?.controller.signal);
    if (!isCurrent(owner)) throw new ActionUnavailable("session_changed");
    if (detail === null) return null;
    const parsed = claimDetailOf(detail);
    keep(owner, registrationId, parsed);
    return parsed;
  }, [isCurrent, keep]);

  /** The view a renewal or a release needs: with the own claim's ID, read on demand when the list did not carry it. */
  const viewFor = useCallback(async (owner: Scope, registrationId: string, action: ReserveAction | RuntimeAction): Promise<RegistrationView> => {
    let view = viewNow(registrationId);
    if ((action === "renew" || action === "release") && view.relation === "own" && view.own === null) {
      await read(owner, registrationId);
      view = viewNow(registrationId);
    }
    return view;
  }, [read, viewNow]);

  /**
   * The exact claim of another session a forced release would break, read once for the confirmation. A parentless
   * registration's list entry carries it; any other one's detail does. It must agree with the registry as it is
   * when the read ends, or it is refused and the human reads it again.
   */
  const prepareForce = useCallback((owner: Scope | null, registrationId: string): Promise<ForceTarget> => {
    if (owner === null) return Promise.reject(new Error(t("dashboard.sessionPending")));
    return working(() => readForceTarget({
      owner, registry: () => viewOf(latest.current.views, registrationId), read: () => read(owner, registrationId),
    }));
  }, [read, t, working]);

  /** The registration's claim changed by what was just done: what was read about it is stale. */
  const forget = useCallback((owner: Scope, registrationId: string) => { if (details.current.has(registrationId)) keep(owner, registrationId, null); }, [keep]);

  const run = useCallback((owner: Scope, registrationId: string, send: () => Promise<void>, success: string) => working(async () => {
    try {
      await send();
    } catch (error) {
      // A session that was replaced meanwhile is not told about it: not signed out, nothing refreshed on its behalf.
      if (!isCurrent(owner)) throw new Error(t("registration.unavailable.sessionChanged"));
      forget(owner, registrationId);
      if (failureEndsSession(error)) latest.current.onSessionLost();
      // An unsent action (the registry changed under the dialog) and an unconfirmed one both read the registry again.
      else if (failureNeedsRefresh(error) || error instanceof ActionUnavailable) latest.current.onChanged(registrationId);
      throw new Error(failureMessage(error, t) ?? t("account.sessionLost"));
    }
    if (!isCurrent(owner)) return;
    forget(owner, registrationId);
    latest.current.notify(success);
    latest.current.onChanged(registrationId);
  }), [forget, isCurrent, t, working]);

  const renewOwn = useCallback(async (registrationId: string) => {
    if (!scope) throw new ActionUnavailable("claim_unknown");
    // The user's own operations go first; the renewal starts when none is running.
    await whenIdle();
    if (!isCurrent(scope)) throw new ActionUnavailable("session_changed");
    try {
      const view = await viewFor(scope, registrationId, "renew");
      const result = await reserveRegistration(scope, scope.keys, view, "renew", "");
      // The registry's expiry is out of date from now on; keep the new one for this page.
      if ("expiresAt" in result && view.own) {
        keep(scope, registrationId, {
          relation: "own", mappingVersion: view.mappingVersion, own: { ...view.own, expiresAt: result.expiresAt }, forceClaimId: null,
          holderKind: view.holderKind, claimWorktreePath: view.claimWorktreePath,
        });
      }
    } catch (error) {
      if (isCurrent(scope)) {
        if (failureEndsSession(error)) latest.current.onSessionLost();
        else if (failureNeedsRefresh(error) || error instanceof ActionUnavailable) latest.current.onChanged(registrationId);
      }
      throw error;
    }
  }, [isCurrent, keep, scope, viewFor, whenIdle]);

  /** Controls for one registration, bound to the registry's view as it is when an action is sent. */
  const controlsFor = useCallback((registrationId: string, name: string): RegistrationControls => {
    const unavailable = () => { throw new Error(t("dashboard.sessionPending")); };
    return {
      view: applyDetail(viewOf(views, registrationId), shown.get(registrationId)),
      ready: scope !== null,
      owner: scope,
      load: async () => { if (scope) try { await read(scope, registrationId); } catch { /* the display only misses what was not read; an action reads again and reports */ } },
      prepareForce: () => prepareForce(scope, registrationId),
      reserve: async (action, worktreePath, target) => {
        if (!scope) return unavailable();
        const success = action === "acquire" ? t("project.reserved", { name }) : action === "renew" ? t("registration.renewed", { name }) : t("project.released", { name });
        await run(scope, registrationId, async () => {
          if (action === "force-release") {
            // Exactly the claim the human confirmed: never re-read, never replaced by whatever the registry names now.
            if (!target) throw new ActionUnavailable("claim_unknown");
            if (target.owner !== scope || !isCurrent(scope)) throw new ActionUnavailable("session_changed");
            const registry = viewNow(registrationId);
            if (forceTargetStale(registry, target)) throw new ActionUnavailable("claim_changed");
            await reserveRegistration(scope, scope.keys, { ...registry, forceClaimId: target.claimId }, action, worktreePath);
            return;
          }
          await reserveRegistration(scope, scope.keys, await viewFor(scope, registrationId, action), action, worktreePath);
        }, success);
      },
      operate: async (action, worktreePath) => {
        if (!scope) return unavailable();
        const success = action === "force-stop" ? t("registration.forceStopped", { name }) : t("project.operationDone", { name, operation: t(`operation.${action}`) });
        await run(scope, registrationId, () => operateRegistration(scope, scope.keys, viewNow(registrationId), action, worktreePath), success);
      },
    };
  }, [isCurrent, prepareForce, read, run, scope, shown, t, views, viewFor, viewNow]);

  return { controlsFor, renewOwn };
}
