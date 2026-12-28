"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { OperationCredential } from "@/features/operations/operation-client";
import { configurationOperation } from "@/features/projects/project-reads-client";
import { classifyMutationFailure, classifyReadFailure, IntentKeys, type ReadFailure } from "@/features/projects/project-management-model";
import { readFailureText, writeFailureText, type ConfigurationAccess } from "@/features/configuration/configuration-model";
import { useI18n } from "@/i18n/provider";
import type { ConfigurationMutationId, ConfigurationOperationId } from "@/shared/contracts/configuration-operations";
import type { ConfigurationResult } from "@/shared/contracts/configuration-results";

export type ConfigurationReadId = Exclude<ConfigurationOperationId, ConfigurationMutationId>;

/**
 * A failed configuration request, with fixed localized text only. `refresh` asks the caller to read the current
 * state before the user decides again (a conflict, an unknown outcome, a refusal of access). `reason` is a refused
 * write's machine-readable code (such as `revision_conflict`), null when none was released.
 */
export class ConfigurationFailure extends Error {
  readonly refresh: boolean;
  readonly read: ReadFailure | null;
  readonly reason: string | null;
  constructor(message: string, refresh: boolean, read: ReadFailure | null = null, reason: string | null = null) {
    super(message);
    this.name = "ConfigurationFailure";
    this.refresh = refresh;
    this.read = read;
    this.reason = reason;
  }
}

/** Whether a failure is the controller's refusal of a write decided on a revision that is no longer current. */
export const revisionConflict = (cause: unknown): boolean => cause instanceof ConfigurationFailure && cause.reason === "revision_conflict";

/**
 * One session's configuration requests (D3-6), under the session's credential and the tab's coordination handle.
 * `read` sends one of the seven reads and keeps nothing: a values read's literals reach only its caller. `write`
 * sends one mutation with one idempotency key per intent (kept while an attempt's effect is open), then shows its
 * notice and asks the owner to read the registry again. Both reject with a `ConfigurationFailure`; a lost login is
 * reported to the owner and rejects with the lost-session text. A request of a session that was replaced reports
 * nothing and never changes the page.
 */
export interface ConfigurationSession {
  /** An opaque identity of the session: drafts and values read under another one are discarded. */
  readonly owner: unknown;
  read<N extends ConfigurationReadId>(operation: N, input: object, signal?: AbortSignal): Promise<ConfigurationResult<N>>;
  /**
   * `intent` names the decision for its idempotency key instead of `input`. A values write passes one
   * (`nextValuesDraft`), so the key an unconfirmed attempt holds never keeps a literal.
   */
  write<N extends ConfigurationMutationId>(operation: N, input: object, success: string, intent?: object): Promise<ConfigurationResult<N>>;
}

export interface ConfigurationSessionOptions {
  credential: OperationCredential | null;
  tab: TabCoordination | null;
  notify: (message: string) => void;
  /** Configuration changed (or may have): read it again. Never restarts anything. */
  onChanged: (registrationId: string) => void;
  onSessionLost: () => void;
}

interface Scope { credential: OperationCredential; tab: TabCoordination; keys: IntentKeys }

export function useConfigurationSession({ credential, tab, notify, onChanged, onSessionLost }: ConfigurationSessionOptions): ConfigurationSession | null {
  const { t } = useI18n();
  const scope = useMemo<Scope | null>(() => (credential && tab ? { credential, tab, keys: new IntentKeys() } : null), [credential, tab]);
  const live = useRef<Scope | null>(null);
  const latest = useRef({ notify, onChanged, onSessionLost, t });
  useEffect(() => { latest.current = { notify, onChanged, onSessionLost, t }; }, [notify, onChanged, onSessionLost, t]);
  useEffect(() => {
    live.current = scope;
    return () => { if (live.current === scope) live.current = null; scope?.keys.clear(); };
  }, [scope]);

  const replaced = useCallback(() => new ConfigurationFailure(latest.current.t("registration.unavailable.sessionChanged"), false), []);

  const read = useCallback(async <N extends ConfigurationReadId>(owner: Scope, operation: N, input: object, signal?: AbortSignal) => {
    try {
      const result = await configurationOperation(owner.credential, operation, input, { tab: owner.tab, ...(signal ? { signal } : {}) });
      if (live.current !== owner) throw replaced();
      return result;
    } catch (error) {
      if (error instanceof ConfigurationFailure || signal?.aborted) throw error;
      if (live.current !== owner) throw replaced();
      const failure = classifyReadFailure(error);
      if (failure === "session") {
        latest.current.onSessionLost();
        throw new ConfigurationFailure(latest.current.t("account.sessionLost"), false);
      }
      throw new ConfigurationFailure(readFailureText(failure, latest.current.t), failure === "access", failure);
    }
  }, [replaced]);

  const write = useCallback(async <N extends ConfigurationMutationId>(owner: Scope, operation: N, input: object, success: string, intent?: object) => {
    // Only the intent's identity reaches the key map: for a values write that is a draft identity, never a literal.
    const identity = intent ?? input;
    const key = owner.keys.keyFor(operation, identity);
    let result: ConfigurationResult<N>;
    try {
      result = await configurationOperation(owner.credential, operation, input, { idempotencyKey: key, tab: owner.tab });
    } catch (error) {
      const failure = owner.keys.failed(operation, identity, classifyMutationFailure(error));
      if (live.current !== owner) throw replaced();
      if (failure.kind === "session") {
        latest.current.onSessionLost();
        throw new ConfigurationFailure(latest.current.t("account.sessionLost"), false);
      }
      if (failure.refresh) latest.current.onChanged((input as { registrationId: string }).registrationId);
      throw new ConfigurationFailure(writeFailureText(failure.kind, failure.reason, latest.current.t), failure.refresh, null, failure.reason);
    }
    owner.keys.forget(operation, identity);
    if (live.current !== owner) throw replaced();
    latest.current.notify(success);
    latest.current.onChanged((input as { registrationId: string }).registrationId);
    return result;
  }, [replaced]);

  return useMemo<ConfigurationSession | null>(() => scope && {
    owner: scope,
    read: (operation, input, signal) => read(scope, operation, input, signal),
    write: (operation, input, success, intent) => write(scope, operation, input, success, intent),
  }, [read, scope, write]);
}

/**
 * What a dashboard view hands its configuration controls: the session that sends, the hints for the controls, and
 * each registration's mapping version as the registry shows it (null when unknown or unstamped).
 */
export interface ConfigurationControls {
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  mappingVersion: (registrationId: string) => number | null;
}
