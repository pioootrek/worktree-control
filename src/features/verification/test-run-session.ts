"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { OperationCredential } from "@/features/operations/operation-client";
import { isKeyedTestRunMutation, testRunOperation, type DashboardTestRunMutationId, type DashboardTestRunReadId } from "@/features/projects/project-reads-client";
import { classifyMutationFailure, classifyReadFailure, IntentKeys, type ReadFailure } from "@/features/projects/project-management-model";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import type { TestRunResult } from "@/shared/contracts/test-run-results";
import { testReadFailureText, testWriteFailureText } from "./test-run-model";

/**
 * A failed test-run request, with fixed localized text only. `refresh` asks the caller to read the current state
 * before the user decides again (a refusal of a run that ended, an unknown outcome, a refusal of access). `reason` is
 * the refusal's machine-readable code, null when none was released; `read` is a read's failure kind.
 */
export class TestRunFailure extends Error {
  readonly refresh: boolean;
  readonly read: ReadFailure | null;
  readonly reason: string | null;
  constructor(message: string, refresh: boolean, read: ReadFailure | null = null, reason: string | null = null) {
    super(message);
    this.name = "TestRunFailure";
    this.refresh = refresh;
    this.read = read;
    this.reason = reason;
  }
}

/**
 * One session's test-run requests (D3-7), under the session's credential and the tab's coordination handle, which
 * originates every run it enqueues and alone may cancel it. `read` sends one read and keeps nothing. `write` sends an
 * enqueue or a cancellation with one idempotency key per intent (kept while an attempt's effect is open), or the
 * queue limit without one, shows its notice and asks the owner to read the runs again. Both reject with a `TestRunFailure`; a lost
 * login is reported to the owner. A request of a session that was replaced reports nothing and never changes the page.
 */
export interface TestRunSession {
  /** An opaque identity of the session: runs, output and drafts read under another one are discarded. */
  readonly owner: unknown;
  read<N extends DashboardTestRunReadId>(operation: N, input: object, signal?: AbortSignal): Promise<TestRunResult<N>>;
  /**
   * `intent` names the decision for its idempotency key instead of `input`. `success` is the notice, or the notice
   * for the answer when the answer itself says what happened (an administrative stop's outcome).
   */
  write<N extends DashboardTestRunMutationId>(operation: N, input: object, success: Notice<N>, intent?: object): Promise<TestRunResult<N>>;
}

export interface TestRunSessionOptions {
  credential: OperationCredential | null;
  tab: TabCoordination | null;
  notify: (message: string) => void;
  /** Runs or the queue changed (or may have): read them again. */
  onChanged: () => void;
  onSessionLost: () => void;
}

export type Notice<N extends DashboardTestRunMutationId> = string | ((result: TestRunResult<N>) => string);

interface Scope { credential: OperationCredential; tab: TabCoordination; keys: IntentKeys }

/**
 * What a success under a held key says instead of the caller's notice: the runner answers the same key with the run
 * it already holds, so the request was accepted once, by that attempt or this one, and no second run was added. The
 * key is then forgotten, so the next decision is a new run. A repeated cancellation says what a first one says.
 */
const REPEATED_NOTICE: Partial<Record<DashboardTestRunMutationId, TranslationKey>> = Object.freeze({ "test_run.enqueue": "tests.queuedAgainNotice" });

export function useTestRunSession({ credential, tab, notify, onChanged, onSessionLost }: TestRunSessionOptions): TestRunSession | null {
  const { t } = useI18n();
  const scope = useMemo<Scope | null>(() => (credential && tab ? { credential, tab, keys: new IntentKeys() } : null), [credential, tab]);
  const live = useRef<Scope | null>(null);
  const latest = useRef({ notify, onChanged, onSessionLost, t });
  useEffect(() => { latest.current = { notify, onChanged, onSessionLost, t }; }, [notify, onChanged, onSessionLost, t]);
  useEffect(() => {
    live.current = scope;
    return () => { if (live.current === scope) live.current = null; scope?.keys.clear(); };
  }, [scope]);

  const replaced = useCallback(() => new TestRunFailure(latest.current.t("registration.unavailable.sessionChanged"), false), []);

  const read = useCallback(async <N extends DashboardTestRunReadId>(owner: Scope, operation: N, input: object, signal?: AbortSignal) => {
    try {
      const result = await testRunOperation(owner.credential, operation, input, { tab: owner.tab, ...(signal ? { signal } : {}) });
      if (live.current !== owner) throw replaced();
      return result;
    } catch (error) {
      if (error instanceof TestRunFailure || signal?.aborted) throw error;
      if (live.current !== owner) throw replaced();
      const failure = classifyReadFailure(error);
      if (failure === "session") {
        latest.current.onSessionLost();
        throw new TestRunFailure(latest.current.t("account.sessionLost"), false);
      }
      throw new TestRunFailure(testReadFailureText(failure, latest.current.t), failure === "access", failure);
    }
  }, [replaced]);

  const write = useCallback(async <N extends DashboardTestRunMutationId>(owner: Scope, operation: N, input: object, success: Notice<N>, intent?: object) => {
    const identity = intent ?? input;
    // The queue limit is an absolute setting without a key: repeating it sets the same limit.
    const keyed = isKeyedTestRunMutation(operation);
    // A held key repeats an earlier attempt whose outcome is unknown: its success may be that attempt's answer.
    const repeated = keyed && owner.keys.held(operation, identity);
    const key = keyed ? owner.keys.keyFor(operation, identity) : undefined;
    let result: TestRunResult<N>;
    try {
      result = await testRunOperation(owner.credential, operation, input, { ...(key === undefined ? {} : { idempotencyKey: key }), tab: owner.tab });
    } catch (error) {
      const classified = classifyMutationFailure(error);
      const failure = keyed ? owner.keys.failed(operation, identity, classified) : classified;
      if (live.current !== owner) throw replaced();
      if (failure.kind === "session") {
        latest.current.onSessionLost();
        throw new TestRunFailure(latest.current.t("account.sessionLost"), false);
      }
      if (failure.refresh) latest.current.onChanged();
      throw new TestRunFailure(testWriteFailureText(failure.kind, failure.reason, latest.current.t), failure.refresh, null, failure.reason);
    }
    if (keyed) owner.keys.forget(operation, identity);
    if (live.current !== owner) throw replaced();
    const again = repeated ? REPEATED_NOTICE[operation] : undefined;
    latest.current.notify(again ? latest.current.t(again) : typeof success === "string" ? success : success(result));
    latest.current.onChanged();
    return result;
  }, [replaced]);

  return useMemo<TestRunSession | null>(() => scope && {
    owner: scope,
    read: (operation, input, signal) => read(scope, operation, input, signal),
    write: (operation, input, success, intent) => write(scope, operation, input, success, intent),
  }, [read, scope, write]);
}

/** The message of a failure for the panel that sent it: a `TestRunFailure`'s fixed text, otherwise a generic one. */
export function testRunFailureMessage(cause: unknown, fallback: string): string {
  return cause instanceof TestRunFailure ? cause.message : fallback;
}
