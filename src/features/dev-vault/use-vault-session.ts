"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { classifyMutationFailure, classifyReadFailure, IntentKeys, type FailureKind, type ReadFailure } from "@/features/projects/project-management-model";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { vaultOperation, type VaultReadId } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import type { VaultMutationId } from "@/shared/contracts/vault-operations";
import type { VaultResult } from "@/shared/contracts/vault-results";
import { vaultReadFailureText, vaultWriteFailureText } from "./vault-model";

/** A failed Vault request, with fixed localized text only: never a name or a value of the request. */
export class VaultFailure extends Error {
  /** The machine-readable code of the controller, null when none was released. */
  readonly reason: string | null;
  /** A read's failure kind. */
  readonly read: ReadFailure | null;
  /** A write's failure kind. */
  readonly write: FailureKind | null;
  constructor(message: string, { reason = null, read = null, write = null }: { reason?: string | null; read?: ReadFailure | null; write?: FailureKind | null } = {}) {
    super(message);
    this.name = "VaultFailure";
    this.reason = reason;
    this.read = read;
    this.write = write;
  }
}

/**
 * One session's Vault requests. `read` sends one read and keeps nothing of its answer. `write` sends one mutation under
 * one idempotency key per `attempt`: the caller names what it sends by an identity that changes with every edit, so no
 * value is kept to recognize a repeated attempt. Both reject with a `VaultFailure`; a lost login is reported to the owner.
 */
export interface VaultSession {
  read<N extends VaultReadId>(operation: N, input: object, signal?: AbortSignal): Promise<VaultResult<N>>;
  write<N extends VaultMutationId>(operation: N, input: object, attempt: string): Promise<VaultResult<N>>;
}

interface Scope { credential: OperationCredential; tab: TabCoordination; keys: IntentKeys }

export function useVaultSession({ credential, tab, onSessionLost }: {
  credential: OperationCredential;
  tab: TabCoordination;
  onSessionLost: () => void;
}): VaultSession {
  const { t } = useI18n();
  const scope = useMemo<Scope>(() => ({ credential, tab, keys: new IntentKeys() }), [credential, tab]);
  const live = useRef<Scope | null>(null);
  const latest = useRef({ onSessionLost, t });
  useEffect(() => { latest.current = { onSessionLost, t }; }, [onSessionLost, t]);
  useEffect(() => {
    live.current = scope;
    return () => { if (live.current === scope) live.current = null; scope.keys.clear(); };
  }, [scope]);

  /** The failure of a request whose session is gone, or null while it still stands. */
  const ended = useCallback((owner: Scope, kind: string) => {
    if (live.current !== owner) return new VaultFailure(latest.current.t("registration.unavailable.sessionChanged"));
    if (kind !== "session") return null;
    latest.current.onSessionLost();
    return new VaultFailure(latest.current.t("account.sessionLost"));
  }, []);

  return useMemo<VaultSession>(() => ({
    async read(operation, input, signal) {
      try {
        return await vaultOperation(scope.credential, operation, input, { tab: scope.tab, ...(signal ? { signal } : {}) });
      } catch (error) {
        if (signal?.aborted) throw error;
        const read = classifyReadFailure(error);
        const over = ended(scope, read);
        if (over || read === "session") throw over;
        const reason = error instanceof OperationError ? error.reason : null;
        throw new VaultFailure(vaultReadFailureText(read, reason, latest.current.t), { reason, read });
      }
    },
    async write(operation, input, attempt) {
      const intent = { attempt };
      const idempotencyKey = scope.keys.keyFor(operation, intent);
      try {
        const result = await vaultOperation(scope.credential, operation, input, { idempotencyKey, tab: scope.tab });
        scope.keys.forget(operation, intent);
        return result;
      } catch (error) {
        const { kind, reason } = scope.keys.failed(operation, intent, classifyMutationFailure(error));
        const over = ended(scope, kind);
        if (over || kind === "session") throw over;
        throw new VaultFailure(vaultWriteFailureText(kind, reason, latest.current.t), { reason, write: kind });
      }
    },
  }), [ended, scope]);
}

let attempts = 0;
/** The identity of what the user is about to send. */
export const nextAttempt = (): string => `attempt-${++attempts}`;
