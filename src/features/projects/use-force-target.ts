"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { forceTargetStale, type ForceTarget, type RegistrationView } from "@/features/projects/registry-claims";

/** What a forced-release confirmation needs from the registration's controls. */
export interface ForceTargetControls {
  view: RegistrationView;
  owner: unknown;
  prepareForce: () => Promise<ForceTarget>;
}

/**
 * Where the target of a forced release stands while its confirmation is open:
 * - `idle` nothing was asked for; `loading` the claim is being read; `failed` it could not be read;
 * - `ready` the claim the human is shown, exactly the one a confirmation sends;
 * - `changed` it was ready, but the session, the claim, its pin or the mapping moved since: it is never sent, and the human
 *   reads it again (a new target, a new confirmation).
 */
export type ForceTargetPhase = "idle" | "loading" | "ready" | "failed" | "changed";

export interface ForceTargetState {
  phase: ForceTargetPhase;
  /** The captured target, only while `ready`. */
  target: ForceTarget | null;
  /** Reads the target now (when the confirmation opens, and again on a human's reload). */
  prepare: () => void;
  /** Forgets the target (the confirmation closed); an answer still on its way is ignored. */
  reset: () => void;
}

type Read = { status: "idle" | "loading" | "failed" } | { status: "ready"; target: ForceTarget };

export function useForceTarget(controls: ForceTargetControls): ForceTargetState {
  const latest = useRef(controls);
  useEffect(() => { latest.current = controls; }, [controls]);
  const [state, setState] = useState<Read>({ status: "idle" });
  const ticket = useRef(0);
  useEffect(() => () => { ticket.current += 1; }, []);

  const prepare = useCallback(() => {
    const mine = ++ticket.current;
    setState({ status: "loading" });
    latest.current.prepareForce().then(
      target => { if (ticket.current === mine) setState({ status: "ready", target }); },
      () => { if (ticket.current === mine) setState({ status: "failed" }); },
    );
  }, []);
  const reset = useCallback(() => { ticket.current += 1; setState({ status: "idle" }); }, []);

  if (state.status === "ready") {
    const stale = controls.owner !== state.target.owner || forceTargetStale(controls.view, state.target);
    return { phase: stale ? "changed" : "ready", target: stale ? null : state.target, prepare, reset };
  }
  return { phase: state.status, target: null, prepare, reset };
}
