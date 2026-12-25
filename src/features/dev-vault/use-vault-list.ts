"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { VaultResult } from "@/shared/contracts/vault-results";
import { VaultFailure, type VaultSession } from "./use-vault-session";

/** The Vault reads whose answer holds no value, so the page may keep it. */
type ListId = "vault.list" | "vault.audit";

interface State<N extends ListId> { value: VaultResult<N> | null; receivedAt: number; failure: VaultFailure | null }

export interface VaultList<N extends ListId> extends State<N> {
  loading: boolean;
  refresh: () => void;
}

/**
 * Reads the entries or the history of one registration when `revision` changes and on `refresh`: one read at a time,
 * and once more for what changed meanwhile. A failure keeps what was read, as stale, unless access itself was refused.
 */
export function useVaultList<N extends ListId>(session: VaultSession, operation: N, registrationId: string, enabled: boolean, revision: unknown): VaultList<N> {
  const [state, setState] = useState<State<N>>({ value: null, receivedAt: 0, failure: null });
  const [loading, setLoading] = useState(enabled);
  const reader = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let busy = false;
    let again = false;
    const read = async () => {
      again = busy;
      if (busy) return;
      busy = true;
      setLoading(true);
      do {
        again = false;
        try {
          const value = await session.read(operation, { registrationId }, controller.signal);
          if (controller.signal.aborted) return;
          setState({ value, receivedAt: Date.now(), failure: null });
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (!(cause instanceof VaultFailure)) throw cause;
          setState(current => ({ ...current, value: cause.read === "access" ? null : current.value, failure: cause }));
        }
      } while (again);
      busy = false;
      setLoading(false);
    };
    reader.current = () => void read();
    return () => { controller.abort(); reader.current = null; };
  }, [enabled, operation, registrationId, session]);

  useEffect(() => { reader.current?.(); }, [enabled, operation, registrationId, revision, session]);

  return { ...state, loading, refresh: useCallback(() => reader.current?.(), []) };
}
