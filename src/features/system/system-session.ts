"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { isKeyedSystemMutation, systemOperation, type SystemReadId } from "@/features/projects/project-reads-client";
import { classifyMutationFailure, classifyReadFailure, IntentKeys, type ReadFailure } from "@/features/projects/project-management-model";
import { useI18n } from "@/i18n/provider";
import type { SystemMutationId } from "@/shared/contracts/system-operations";
import type { SystemResult } from "@/shared/contracts/system-results";
import { systemReadFailureText, systemWriteFailureText } from "./system-model";

/**
 * A failed system request, with fixed localized text only. `refresh` asks the caller to read the current state before
 * the user decides again. `reason` is a refused write's machine-readable code, null when none was released; `read` is
 * a read's failure kind.
 */
export class SystemFailure extends Error {
  readonly refresh: boolean;
  readonly read: ReadFailure | null;
  readonly reason: string | null;
  constructor(message: string, refresh: boolean, read: ReadFailure | null = null, reason: string | null = null) {
    super(message);
    this.name = "SystemFailure";
    this.refresh = refresh;
    this.read = read;
    this.reason = reason;
  }
}

/**
 * One session's system requests (D3-8a), under the session's credential and the tab's coordination handle. `read`
 * sends one read and keeps nothing. `write` sends one mutation with one idempotency key per intent (kept while an
 * attempt's effect is open), or the server limit without one, shows its notice and tells the owner what changed. Both
 * reject with a `SystemFailure`; a lost login is reported to the owner. A request of a session that was replaced
 * reports nothing and never changes the page.
 */
export interface SystemSession {
  /** An opaque identity of the session: state read under another one is discarded. */
  readonly owner: unknown;
  read<N extends SystemReadId>(operation: N, input: object, signal?: AbortSignal): Promise<SystemResult<N>>;
  /** `success` is the notice, or the notice for the answer when the answer itself says what happened. */
  write<N extends SystemMutationId>(operation: N, input: object, success: Notice<N>): Promise<SystemResult<N>>;
}

export type Notice<N extends SystemMutationId> = string | ((result: SystemResult<N>) => string);

export interface SystemSessionOptions {
  credential: OperationCredential | null;
  tab: TabCoordination | null;
  notify: (message: string) => void;
  /** The operation changed state (or may have): read it again. `registrationId` is null for the server limit. */
  onChanged: (operation: SystemMutationId, registrationId: string | null) => void;
  onSessionLost: () => void;
}

interface Scope { credential: OperationCredential; tab: TabCoordination; keys: IntentKeys }

const registrationOf = (input: object): string | null => "registrationId" in input && typeof input.registrationId === "string" ? input.registrationId : null;

export function useSystemSession({ credential, tab, notify, onChanged, onSessionLost }: SystemSessionOptions): SystemSession | null {
  const { t } = useI18n();
  const scope = useMemo<Scope | null>(() => (credential && tab ? { credential, tab, keys: new IntentKeys() } : null), [credential, tab]);
  const live = useRef<Scope | null>(null);
  const latest = useRef({ notify, onChanged, onSessionLost, t });
  useEffect(() => { latest.current = { notify, onChanged, onSessionLost, t }; }, [notify, onChanged, onSessionLost, t]);
  useEffect(() => {
    live.current = scope;
    return () => { if (live.current === scope) live.current = null; scope?.keys.clear(); };
  }, [scope]);

  const replaced = useCallback(() => new SystemFailure(latest.current.t("registration.unavailable.sessionChanged"), false), []);

  const read = useCallback(async <N extends SystemReadId>(owner: Scope, operation: N, input: object, signal?: AbortSignal) => {
    try {
      const result = await systemOperation(owner.credential, operation, input, { tab: owner.tab, ...(signal ? { signal } : {}) });
      if (live.current !== owner) throw replaced();
      return result;
    } catch (error) {
      if (error instanceof SystemFailure || signal?.aborted) throw error;
      if (live.current !== owner) throw replaced();
      const failure = classifyReadFailure(error);
      if (failure === "session") {
        latest.current.onSessionLost();
        throw new SystemFailure(latest.current.t("account.sessionLost"), false);
      }
      const reason = error instanceof OperationError ? error.reason : null;
      throw new SystemFailure(systemReadFailureText(failure, reason, latest.current.t), failure === "access", failure);
    }
  }, [replaced]);

  const write = useCallback(async <N extends SystemMutationId>(owner: Scope, operation: N, input: object, success: Notice<N>) => {
    const keyed = isKeyedSystemMutation(operation);
    const key = keyed ? owner.keys.keyFor(operation, input) : undefined;
    let result: SystemResult<N>;
    try {
      result = await systemOperation(owner.credential, operation, input, { ...(key === undefined ? {} : { idempotencyKey: key }), tab: owner.tab });
    } catch (error) {
      const classified = classifyMutationFailure(error);
      const failure = keyed ? owner.keys.failed(operation, input, classified) : classified;
      if (live.current !== owner) throw replaced();
      if (failure.kind === "session") {
        latest.current.onSessionLost();
        throw new SystemFailure(latest.current.t("account.sessionLost"), false);
      }
      if (failure.refresh) latest.current.onChanged(operation, registrationOf(input));
      throw new SystemFailure(systemWriteFailureText(failure.kind, failure.reason, latest.current.t), failure.refresh, null, failure.reason);
    }
    if (keyed) owner.keys.forget(operation, input);
    if (live.current !== owner) throw replaced();
    latest.current.notify(typeof success === "string" ? success : success(result));
    latest.current.onChanged(operation, registrationOf(input));
    return result;
  }, [replaced]);

  return useMemo<SystemSession | null>(() => scope && {
    owner: scope,
    read: (operation, input, signal) => read(scope, operation, input, signal),
    write: (operation, input, success) => write(scope, operation, input, success),
  }, [read, scope, write]);
}

/** The message of a failure for the panel that sent it: a `SystemFailure`'s fixed text, otherwise a generic one. */
export function systemFailureMessage(cause: unknown, fallback: string): string {
  return cause instanceof SystemFailure ? cause.message : fallback;
}
