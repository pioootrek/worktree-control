"use client";

import { beginTabCoordination, endTabCoordination } from "@/features/coordination/tab-coordination";
import { endInstallationDraftSession } from "@/features/knowledge/installation-draft-session";
import { describeSession, ProjectReadError, type SessionDescription } from "@/features/projects/project-reads-client";
import { START_RETRY_MS } from "@/lib/retry";
import { readStoredValue, removeStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { useCallback, useEffect, useRef, useState } from "react";
import { installationCredential, OPEN_ACCESS } from "./installation-session";
import type { SessionEnd, WorkspaceSession } from "./workspace-session";

const ACCESS_TOKEN_KEY = "token";
/**
 * The separate Knowledge and export schedule credentials of earlier versions, with the retry record of the latter. Both
 * families now use the session's own credential, so the values are never read or sent; they are only removed, on
 * restore and whenever the session ends.
 */
const OBSOLETE_KEYS = ["knowledge-token", "user-schedule-token", "user-schedule-request"];

/** Removes the obsolete credentials under both prefixes; a refused storage keeps nothing in memory either. */
function discardObsoleteCredentials(): void {
  for (const key of OBSOLETE_KEYS) {
    try { removeStoredValue(window.sessionStorage, key); } catch { /* Storage refused; nothing reads it. */ }
  }
}

interface InstallationSessionState {
  session: WorkspaceSession | null;
  /** The session's own token, or the open-mode marker; empty without a session. */
  token: string;
  /**
   * Grows whenever a session starts, ends or is refused, even when the next one uses the same token. The dashboard keys
   * and guards the dialogs of one session with it.
   */
  generation: number;
  /**
   * Why the sign-in form is shown; null with a session, and until the first probe decided. `unavailable`: the
   * installation could not say whether it asks for a credential, and is asked again by itself.
   */
  accessRequired: "missing" | "invalid" | "unavailable" | null;
}

/**
 * The installation's way into the workspace: the token of the link, of the tab's storage or typed, or open mode. A token
 * of another kind than the installation bearer is refused here and never sent.
 */
export function useInstallationSession() {
  const [state, setState] = useState<InstallationSessionState>({ session: null, token: "", generation: 0, accessRequired: null });
  const live = useRef<WorkspaceSession | null>(null);
  const generation = useRef(0);
  /**
   * Ends the installation session for everything this tab keeps beside the
   * installation credential: its Knowledge drafts, so none is offered to the
   * next session. The obsolete separate credentials are removed with them.
   * Called on sign-out, on a refused
   * credential (including a switch to open mode), on an explicit sign-in (typed
   * or from a link) and when the reload probe finds that the installation now
   * asks for a credential. A transient failure, an obsolete probe or a reload
   * that continues the session does not call it. The
   * credential-bound retry record `backup-request` is kept: it is replayed only
   * when its credential is presented again.
   *
   * The tab's coordination session ends with it, in memory and in tab storage,
   * so no later read of this tab presents it. Only an explicit sign-out passes
   * `close`, which starts a bounded close with the credential still in memory
   * and does not delay the sign-out.
   */
  const discardKept = useCallback((options?: { close?: boolean }) => {
    endTabCoordination(options);
    endInstallationDraftSession();
    discardObsoleteCredentials();
  }, []);

  /** Shows the sign-in form in place of the session. */
  const ask = useCallback((accessRequired: "missing" | "invalid") => {
    live.current = null;
    generation.current += 1;
    removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
    setState({ session: null, token: "", generation: generation.current, accessRequired });
  }, []);

  /** Starts a session for one token, or for the open-mode marker. */
  const start = useCallback(function begin(token: string, persist: boolean, described: SessionDescription | null = null): void {
    const credential = installationCredential(token);
    if (!credential) {
      ask("invalid");
      return;
    }
    if (persist) writeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY, token);
    generation.current += 1;
    const kind = credential.kind === "open" ? "open" : "installation";
    const session: WorkspaceSession = {
      kind, key: `installation:${generation.current}`, credential, described,
      coordination: () => beginTabCoordination(kind === "open" ? "open" : "token"),
      end(reason: SessionEnd) {
        if (live.current !== session) return;
        // The Knowledge drafts are not offered to whoever signs in next.
        discardKept(reason === "signOut" ? { close: true } : undefined);
        // A rotated or mistyped token cannot recover by retrying; ask for the current one.
        ask(reason === "signOut" || kind === "open" ? "missing" : "invalid");
        // The refused token is discarded, and the new session sends no credential.
        if (reason === "openMode" && kind !== "open") begin(OPEN_ACCESS, false);
      },
    };
    live.current = session;
    setState({ session, token, generation: generation.current, accessRequired: null });
  }, [ask, discardKept]);

  /**
   * Signs in with a typed installation token. The open-mode marker is not a
   * token. An explicit sign-in ends the previous installation session (its
   * Knowledge drafts); restoring the stored
   * token on reload does not.
   */
  const signIn = useCallback((value: string) => {
    const token = value.trim();
    if (!token) return;
    discardKept();
    start(token === OPEN_ACCESS ? "" : token, true);
  }, [discardKept, start]);

  const signOut = useCallback(() => live.current?.end("signOut"), []);

  useEffect(() => {
    const probe = new AbortController();
    let timer: number | undefined;
    // Open mode accepts a request without any credential; any other mode asks for a token.
    const look = () => {
      const started = generation.current;
      // An obsolete probe decides nothing: an unmount replaced it, or a token was typed meanwhile.
      const obsolete = () => probe.signal.aborted || generation.current !== started;
      void describeSession({ kind: "open" }, probe.signal).then((described) => {
        // The open-mode session of this tab continues.
        if (!obsolete()) start(OPEN_ACCESS, false, described);
      }).catch((cause: unknown) => {
        if (obsolete()) return;
        // A current 401: the installation asks for a credential, so the session this tab kept has ended.
        // Any other failure keeps drafts and stored credentials; the sign-in form does not offer them.
        const refused = cause instanceof ProjectReadError && cause.status === 401;
        if (refused) discardKept();
        setState(current => ({ ...current, accessRequired: refused ? "missing" : "unavailable" }));
        if (!refused) timer = window.setTimeout(() => { if (!obsolete()) look(); }, START_RETRY_MS);
      });
    };
    const bootstrap = window.setTimeout(() => {
      const fragment = new URLSearchParams(window.location.hash.slice(1));
      const linkedToken = fragment.get("token");
      const accessToken = linkedToken ?? readStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
      if (window.location.hash) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      // No session, continued or new, gets an obsolete credential back.
      discardObsoleteCredentials();
      // A token in the link is an explicit sign-in, like a typed one, even when it is empty or not a token:
      // the previous session ends before anything of it is restored, its stored installation token included.
      if (linkedToken !== null) {
        discardKept();
        removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
      }
      if (accessToken) {
        // A linked or stored value is external input like a typed one: the open-mode marker is not a token,
        // so it is refused locally, never persisted and never sent.
        const external = accessToken.trim();
        const token = external === OPEN_ACCESS ? "" : external;
        // A stored token restored on reload continues its session; a stored value the dashboard may not use ends it.
        if (linkedToken === null && !installationCredential(token)) discardKept();
        start(token, true);
        return;
      }
      look();
    }, 0);
    return () => {
      window.clearTimeout(bootstrap);
      window.clearTimeout(timer);
      probe.abort();
    };
  }, [discardKept, start]);

  return { ...state, signIn, signOut };
}
