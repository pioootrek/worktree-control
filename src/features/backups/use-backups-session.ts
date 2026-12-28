"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { LargeRequestPriority } from "@/features/projects/large-request-gate";
import { classifyMutationFailure, classifyReadFailure, type ReadFailure } from "@/features/projects/project-management-model";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { backupOperation } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import type { BackupInput } from "@/shared/contracts/backup-operations";
import type { BackupResult } from "@/shared/contracts/backup-results";
import { contactOf, type Contact } from "./contact";
import { readFailureText, writeFailureText } from "./backup-texts";

type ReadId = "backup.overview" | "backup.preview" | "backup.status" | "backup.remote_status";
type WriteId = "backup.create" | "backup.restore" | "backup.remote_reupload" | "backup.remote_retry";

/** A failed request about the backups, with fixed localized text only. */
export class BackupsFailure extends Error {
  /** The machine-readable code of the controller, null when none was released. */
  readonly reason: string | null;
  /** A read's failure kind. */
  readonly read: ReadFailure | null;
  /** The outcome of the write is open: the controller may have accepted it. */
  readonly open: boolean;
  /** What it tells of the controller. */
  readonly contact: Contact;
  constructor(message: string, { reason = null, read = null, open = false, contact = "unclear" }: { reason?: string | null; read?: ReadFailure | null; open?: boolean; contact?: Contact } = {}) {
    super(message);
    this.name = "BackupsFailure";
    this.reason = reason;
    this.read = read;
    this.open = open;
    this.contact = contact;
  }
}

/**
 * One session's requests about the backups; both reject with a `BackupsFailure`, and a lost login is reported to the
 * owner. The caller keeps the key of a write: the same one only while the outcome is open, a new one for a new decision.
 */
export interface BackupsSession {
  /** `priority` orders the large reads of the page: `low` for one the user did not ask for. */
  read<N extends ReadId>(operation: N, input: object, signal?: AbortSignal, priority?: LargeRequestPriority): Promise<BackupResult<N>>;
  write<N extends WriteId>(operation: N, input: BackupInput<N>, idempotencyKey: string): Promise<BackupResult<N>>;
}

interface Scope { credential: OperationCredential; tab: TabCoordination }

export function useBackupsSession({ credential, tab, onSessionLost }: {
  credential: OperationCredential;
  tab: TabCoordination;
  onSessionLost: () => void;
}): BackupsSession {
  const { t } = useI18n();
  const scope = useMemo<Scope>(() => ({ credential, tab }), [credential, tab]);
  const live = useRef<Scope | null>(null);
  const latest = useRef({ onSessionLost, t });
  useEffect(() => { latest.current = { onSessionLost, t }; }, [onSessionLost, t]);
  useEffect(() => {
    live.current = scope;
    return () => { if (live.current === scope) live.current = null; };
  }, [scope]);

  /** The failure of a request whose session is gone. Only the session on screen is reported to the owner. */
  const lost = useCallback((owner: Scope, open: boolean) => {
    if (live.current === owner) latest.current.onSessionLost();
    return new BackupsFailure(latest.current.t("account.sessionLost"), { open });
  }, []);

  return useMemo<BackupsSession>(() => ({
    async read(operation, input, signal, priority) {
      try {
        return await backupOperation(scope.credential, operation, input, { tab: scope.tab, ...(signal ? { signal } : {}), ...(priority ? { priority } : {}) });
      } catch (error) {
        if (signal?.aborted) throw error;
        const read = classifyReadFailure(error);
        if (read === "session") throw lost(scope, false);
        const reason = error instanceof OperationError ? error.reason : null;
        throw new BackupsFailure(readFailureText(read, reason, latest.current.t), { reason, read, contact: contactOf(error) });
      }
    },
    async write(operation, input, idempotencyKey) {
      try {
        return await backupOperation(scope.credential, operation, input, { idempotencyKey, tab: scope.tab });
      } catch (error) {
        const { kind, reason, keepKey } = classifyMutationFailure(error);
        if (kind === "session") throw lost(scope, keepKey);
        throw new BackupsFailure(writeFailureText(kind, reason, keepKey, latest.current.t), { reason, open: keepKey, contact: contactOf(error) });
      }
    },
  }), [lost, scope]);
}
