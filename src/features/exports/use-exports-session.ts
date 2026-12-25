"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { LargeRequestPriority } from "@/features/projects/large-request-gate";
import { classifyMutationFailure, classifyReadFailure, IntentKeys, type FailureKind, type ReadFailure } from "@/features/projects/project-management-model";
import { ProjectReadError, userBackupOperation, type ProjectReadCredential, type UserBackupReadId } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import type { UserBackupInput, UserBackupMutationId } from "@/shared/contracts/user-backup-operations";
import type { UserBackupResult } from "@/shared/contracts/user-backup-results";
import { readFailureText, writeFailureText } from "./exports-model";

/** A failed request about exports, with fixed localized text only. */
export class ExportsFailure extends Error {
  /** The machine-readable code of the controller, null when none was released. */
  readonly reason: string | null;
  /** A read's failure kind. */
  readonly read: ReadFailure | null;
  /** A write's failure kind. */
  readonly write: FailureKind | null;
  constructor(message: string, { reason = null, read = null, write = null }: { reason?: string | null; read?: ReadFailure | null; write?: FailureKind | null } = {}) {
    super(message);
    this.name = "ExportsFailure";
    this.reason = reason;
    this.read = read;
    this.write = write;
  }
}

/** The outcome of the write is open: only the same input, sent again under its key, can settle it. */
export const unsettled = (failure: ExportsFailure): boolean => failure.write === "unknown" || failure.write === "committed";

/** The content of an export will not come by asking again: its file is gone, or the operator no longer allows it. */
export const refusedForGood = ({ reason }: ExportsFailure): boolean => reason === "user_export_not_found" || reason === "user_backup_policy";

/**
 * One session's requests about exports. `read` keeps nothing of its answer. `write` sends one mutation under one
 * idempotency key per input, held while its outcome is open. Both reject with an `ExportsFailure`; a lost login is
 * reported to the owner.
 */
export interface ExportsSession {
  /** `priority` orders the large reads of the page: `low` for one the user did not ask for. */
  read<N extends UserBackupReadId>(operation: N, input: object, signal?: AbortSignal, priority?: LargeRequestPriority): Promise<UserBackupResult<N>>;
  write<N extends UserBackupMutationId>(operation: N, input: UserBackupInput<N>): Promise<UserBackupResult<N>>;
}

interface Scope { credential: ProjectReadCredential; tab: TabCoordination; keys: IntentKeys }

export function useExportsSession({ credential, tab, onSessionLost }: {
  credential: ProjectReadCredential;
  tab: TabCoordination;
  onSessionLost: () => void;
}): ExportsSession {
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
    if (live.current !== owner) return new ExportsFailure(latest.current.t("registration.unavailable.sessionChanged"));
    if (kind !== "session") return null;
    latest.current.onSessionLost();
    return new ExportsFailure(latest.current.t("account.sessionLost"));
  }, []);

  return useMemo<ExportsSession>(() => ({
    async read(operation, input, signal, priority) {
      try {
        return await userBackupOperation(scope.credential, operation, input, { tab: scope.tab, ...(signal ? { signal } : {}), ...(priority ? { priority } : {}) });
      } catch (error) {
        if (signal?.aborted) throw error;
        const read = classifyReadFailure(error);
        const over = ended(scope, read);
        if (over || read === "session") throw over;
        const reason = error instanceof ProjectReadError ? error.reason : null;
        throw new ExportsFailure(readFailureText(read, reason, latest.current.t), { reason, read });
      }
    },
    async write(operation, input) {
      const idempotencyKey = scope.keys.keyFor(operation, input);
      try {
        const result = await userBackupOperation(scope.credential, operation, input, { idempotencyKey, tab: scope.tab });
        scope.keys.forget(operation, input);
        return result;
      } catch (error) {
        const { kind, reason } = scope.keys.failed(operation, input, classifyMutationFailure(error));
        const over = ended(scope, kind);
        if (over || kind === "session") throw over;
        throw new ExportsFailure(writeFailureText(kind, reason, latest.current.t), { reason, write: kind });
      }
    },
  }), [ended, scope]);
}
