"use client";

import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { useI18n } from "@/i18n/provider";
import { ForceReleaseDialog, ForceStopDialog } from "./confirm-dialog";
import type { ReserveAction, RuntimeAction } from "./registration-actions";
import type { ForceTarget } from "./registry-claims";
import type { RegistrationControls } from "./use-registration-actions";
import { useForceTarget } from "./use-force-target";
import { worktreeActions, type WorktreeAction, type WorktreeActionId } from "./worktree-actions";
import { serverAddress } from "./worktree-server";

export interface WorktreeTarget { registrationId: string; path: string }

type SentAction = RuntimeAction | ReserveAction;
type ConfirmedAction = "switch" | "restart" | "stop" | "force-stop" | "force-release";
interface PendingAction { id: SentAction; path: string }

/** The one way to act on a worktree, whether from its row, the strip or the palette. */
export interface WorktreeActionHost {
  /** What the target offers now; nothing for a registration that is not listed. */
  actionsOf: (target: WorktreeTarget) => WorktreeAction[];
  /**
   * Does what a person chose from `actionsOf`: at once, or after the confirmation it needs. An action that is not
   * available any more does nothing. Focus returns to `origin` when the confirmation closes.
   */
  run: (id: WorktreeActionId, target: WorktreeTarget, origin: HTMLElement | null) => void;
  /** Sends an action its caller has confirmed. `force` is the exact claim a forced release confirmed. */
  send: (id: SentAction, target: WorktreeTarget, force?: ForceTarget) => Promise<void>;
  pendingOf: (registrationId: string) => PendingAction | null;
}

const RESERVE_ACTIONS: ReadonlySet<string> = new Set<ReserveAction>(["acquire", "renew", "release", "force-release"]);
/** An action on the claim, which leaves the server as it is. */
export const isReserve = (id: SentAction): id is ReserveAction => RESERVE_ACTIONS.has(id);
const NOTHING_PENDING: ReadonlyMap<string, PendingAction> = new Map();

const HostContext = createContext<WorktreeActionHost | null>(null);

export function useWorktreeActionHost(): WorktreeActionHost {
  const host = useContext(HostContext);
  if (!host) throw new Error("useWorktreeActionHost must be used inside WorktreeActionProvider");
  return host;
}

/** The branch of a tree, or its path while it was not discovered. */
export function worktreeName(snapshot: Pick<ConfiguredSnapshot, "worktrees">, path: string): string {
  const worktree = snapshot.worktrees.find(entry => entry.path === path);
  return worktree ? worktree.branch ?? "detached HEAD" : path;
}

const PLACES = "[data-worktree-row], [data-registration-strip]";
const usable = (element: Element | null | undefined): element is HTMLElement =>
  element instanceof HTMLElement && element.isConnected && !element.matches(":disabled") && element.getClientRects().length > 0;

/** `place` is the row or strip the origin stood in: the origin itself may be disabled or gone once its action was sent. */
function returnFocus(origin: HTMLElement | null, place: Element | null) {
  const focused = document.activeElement;
  // A dialog discarded with its view leaves focus where the next view put it.
  if (focused && focused !== document.body && !focused.closest('[role="alertdialog"]')) return;
  const inPlace = place?.matches("[data-registration-strip]") ? place : place?.querySelector("button:not(:disabled)");
  const target = [origin, inPlace].find(usable)
    ?? ["[data-registration-strip]", "[data-view-search]", '[data-worktree-overview] input[type="search"]'].map(selector => document.querySelector(selector)).find(usable);
  target?.focus();
}

interface Confirmation {
  sequence: number;
  open: boolean;
  id: ConfirmedAction;
  target: WorktreeTarget;
  origin: HTMLElement | null;
  place: Element | null;
  /** The tree was discovered when the question was asked. */
  listed: boolean;
}

const lists = ({ worktrees }: ConfiguredSnapshot, path: string) => worktrees.some(worktree => worktree.path === path);

export function WorktreeActionProvider({ snapshots, controlsFor, access, aggregate, setError, children }: {
  /** Every listed registration, also those the open view does not show. */
  snapshots: readonly ConfiguredSnapshot[];
  controlsFor: (registrationId: string, name: string) => RegistrationControls;
  access: SessionAccess;
  /** Several registrations are shown, so a failure names its own. */
  aggregate: boolean;
  setError: (message: string | null) => void;
  children: ReactNode;
}) {
  const [pending, setPending] = useState(NOTHING_PENDING);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

  const find = useCallback(({ registrationId, path }: WorktreeTarget) => {
    const snapshot = snapshots.find(({ project }) => project.id === registrationId);
    if (!snapshot) return null;
    const controls = controlsFor(registrationId, snapshot.project.name);
    // The server or the claim may name a tree no discovery has listed yet.
    const worktree = snapshot.worktrees.find(entry => entry.path === path) ?? { path, prunable: false };
    const busy = pending.has(registrationId) || snapshot.runtime.phase === "starting" || snapshot.runtime.phase === "stopping";
    return { snapshot, controls, actions: worktreeActions({ snapshot, worktree, view: controls.view, access, busy, ready: controls.ready }) };
  }, [access, controlsFor, pending, snapshots]);

  const latest = useRef({ find, aggregate, setError });
  useEffect(() => { latest.current = { find, aggregate, setError }; }, [aggregate, find, setError]);

  const send = useCallback(async (id: SentAction, target: WorktreeTarget, force?: ForceTarget) => {
    const found = latest.current.find(target);
    if (!found) return;
    const { registrationId, path } = target;
    setPending(current => new Map(current).set(registrationId, { id, path }));
    try {
      if (isReserve(id)) await found.controls.reserve(id, path, force);
      else await found.controls.operate(id, path);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      latest.current.setError(latest.current.aggregate ? `${found.snapshot.project.name}: ${message}` : message);
    } finally {
      setPending(current => { const next = new Map(current); next.delete(registrationId); return next; });
    }
  }, []);

  const run = useCallback((id: WorktreeActionId, target: WorktreeTarget, origin: HTMLElement | null) => {
    const found = latest.current.find(target);
    if (!found || found.actions.find(action => action.id === id)?.disabled !== false) return;
    switch (id) {
      case "open": {
        const url = serverAddress(found.snapshot, window.location.origin);
        if (url) window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      case "start": case "acquire": case "renew": case "release":
        void send(id, target);
        return;
      case "force-stop":
        // The confirmation names the holder, which the registry's list may not carry.
        void found.controls.load();
        break;
    }
    setConfirmation(current => ({ sequence: (current?.sequence ?? 0) + 1, open: true, id, target, origin, place: origin?.closest(PLACES) ?? null, listed: lists(found.snapshot, target.path) }));
  }, [send]);

  const host = useMemo<WorktreeActionHost>(() => ({
    actionsOf: target => find(target)?.actions ?? [],
    run, send,
    pendingOf: registrationId => pending.get(registrationId) ?? null,
  }), [find, pending, run, send]);

  const asked = confirmation && find(confirmation.target);
  return (
    <HostContext.Provider value={host}>
      {children}
      {confirmation && asked && (
        <ActionConfirmation
          key={confirmation.sequence}
          confirmation={confirmation}
          snapshot={asked.snapshot}
          controls={asked.controls}
          // The worktree may have changed, or left the list, under the open confirmation.
          available={asked.actions.find(action => action.id === confirmation.id)?.disabled === false
            && (!confirmation.listed || lists(asked.snapshot, confirmation.target.path))}
          onClose={() => setConfirmation(current => (current?.sequence === confirmation.sequence ? { ...current, open: false } : current))}
          onConfirm={force => void send(confirmation.id, confirmation.target, force)}
        />
      )}
    </HostContext.Provider>
  );
}

function ActionConfirmation({ confirmation, snapshot, controls, available, onClose, onConfirm }: {
  confirmation: Confirmation;
  snapshot: ConfiguredSnapshot;
  controls: RegistrationControls;
  available: boolean;
  onClose: () => void;
  onConfirm: (force?: ForceTarget) => void;
}) {
  const { t } = useI18n();
  const { id, open, target, origin, place } = confirmation;
  const { project, runtime } = snapshot;
  const confirmButton = useRef<HTMLButtonElement>(null);
  const force = useForceTarget(controls);
  const { prepare } = force;
  useEffect(() => { if (id === "force-release") prepare(); }, [id, prepare]);

  const branch = worktreeName(snapshot, target.path);
  const name = `${project.name} · ${branch}`;
  const shared = {
    open, name, disabled: !available,
    onOpenChange: (next: boolean) => { if (!next) { force.reset(); onClose(); } },
    onCloseAutoFocus: (event: Event) => { event.preventDefault(); returnFocus(origin, place); },
  };

  if (id === "force-release") {
    return <ForceReleaseDialog {...shared} target={force} onReload={prepare} onConfirm={() => { if (force.target) onConfirm(force.target); }} />;
  }
  if (id === "force-stop") return <ForceStopDialog {...shared} holderKind={controls.view.holderKind} onConfirm={() => onConfirm()} />;

  // A detached tree is told apart by its path.
  const from = snapshot.worktrees.find(({ path }) => path === runtime.worktreePath)?.branch ?? runtime.worktreePath ?? "—";
  return (
    <AlertDialog open={open} onOpenChange={shared.onOpenChange}>
      {/* Enter confirms a restart; a stop and a switch start on Cancel, so they need a deliberate second step. */}
      <AlertDialogContent onCloseAutoFocus={shared.onCloseAutoFocus}
        onOpenAutoFocus={id === "restart" ? event => { event.preventDefault(); confirmButton.current?.focus(); } : undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{id === "switch" ? t("row.switchTitle", { branch }) : t(`row.${id}`)}</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            {id === "switch" ? t("row.switchDescription", { from, to: branch, port: project.port }) : t(`accountControls.confirm.${id}`, { name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction ref={confirmButton} disabled={!available} onClick={() => onConfirm()}>{t(`row.${id}`)}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
