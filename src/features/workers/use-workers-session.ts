"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { classifyMutationFailure, classifyReadFailure, READ_FAILURE_KEYS, type FailureKind, type ReadFailure } from "@/features/projects/project-management-model";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { cancelRemoteRequest, projectWorkers, registerWorker, remoteRequests } from "@/features/projects/project-reads-client";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import type { ProjectWorker, RemoteResult } from "@/shared/contracts/remote-results";
import type { RequestSearch } from "./request-model";
import type { RegisterInput } from "./worker-model";
import { cancellationFailureText, registrationFailureText } from "./worker-texts";

/** A failed request about the workers, with fixed localized text only. */
export class WorkersFailure extends Error {
  /** The machine-readable code of the controller, null when none was released. */
  readonly reason: string | null;
  readonly read: ReadFailure | null;
  readonly write: FailureKind | null;
  /** The controller may have carried the write out: only the same key can settle it. */
  readonly open: boolean;
  constructor(message: string, { reason = null, read = null, write = null, open = false }: { reason?: string | null; read?: ReadFailure | null; write?: FailureKind | null; open?: boolean } = {}) {
    super(message);
    this.name = "WorkersFailure";
    this.reason = reason;
    this.read = read;
    this.write = write;
    this.open = open;
  }
}

/** One session's requests about the workers of a project; all reject with a `WorkersFailure`, and a lost login is reported to the owner. */
export interface WorkersSession {
  /** Null when the session may not see the workers. */
  list(projectId: string, signal: AbortSignal): Promise<ProjectWorker[] | null>;
  /** The caller keeps the key while the outcome is open. */
  register(input: RegisterInput, idempotencyKey: string): Promise<RemoteResult<"worker.register">>;
  /** One page of the tests sent to the project's workers. */
  requests(search: RequestSearch, signal: AbortSignal): Promise<RemoteResult<"remote_verification.list">>;
  /** The caller keeps the key while the outcome is open. */
  cancel(requestId: string, idempotencyKey: string): Promise<RemoteResult<"remote_verification.cancel">>;
}

interface Scope { credential: OperationCredential; tab: TabCoordination }

export function useWorkersSession({ credential, tab, onSessionLost }: { credential: OperationCredential; tab: TabCoordination; onSessionLost: () => void }): WorkersSession {
  const { t } = useI18n();
  const scope = useMemo<Scope>(() => ({ credential, tab }), [credential, tab]);
  const live = useRef<Scope | null>(null);
  const latest = useRef({ onSessionLost, t });
  useEffect(() => { latest.current = { onSessionLost, t }; }, [onSessionLost, t]);
  useEffect(() => {
    live.current = scope;
    return () => { if (live.current === scope) live.current = null; };
  }, [scope]);
  /** Only the session on screen is reported to the owner. */
  const lost = useCallback((owner: Scope, open: boolean) => {
    if (live.current === owner) latest.current.onSessionLost();
    return new WorkersFailure(latest.current.t("account.sessionLost"), { open, write: "session" });
  }, []);

  return useMemo<WorkersSession>(() => {
    const unread = (error: unknown, failed: TranslationKey) => {
      const read = classifyReadFailure(error);
      if (read === "session") return lost(scope, false);
      return new WorkersFailure(latest.current.t(read === "failed" ? failed : READ_FAILURE_KEYS[read]), { reason: error instanceof OperationError ? error.reason : null, read });
    };
    return {
      async list(projectId, signal) {
        try {
          return await projectWorkers(scope.credential, projectId, signal, scope.tab);
        } catch (error) {
          throw signal.aborted ? error : unread(error, READ_FAILURE_KEYS.failed);
        }
      },
      async register(input, idempotencyKey) {
        try {
          return await registerWorker(scope.credential, input, { idempotencyKey, tab: scope.tab });
        } catch (error) {
          const { kind, reason, keepKey } = classifyMutationFailure(error);
          if (kind === "session") throw lost(scope, keepKey);
          throw new WorkersFailure(registrationFailureText(kind, reason, latest.current.t), { reason, write: kind, open: keepKey });
        }
      },
      async requests(search, signal) {
        try {
          return await remoteRequests(scope.credential, search, signal, scope.tab);
        } catch (error) {
          throw signal.aborted ? error : unread(error, "workers.requests.readFailed");
        }
      },
      async cancel(requestId, idempotencyKey) {
        try {
          return await cancelRemoteRequest(scope.credential, requestId, { idempotencyKey, tab: scope.tab });
        } catch (error) {
          const { kind, reason, keepKey } = classifyMutationFailure(error);
          if (kind === "session") throw lost(scope, keepKey);
          throw new WorkersFailure(cancellationFailureText(kind, reason, latest.current.t), { reason, write: kind, open: keepKey });
        }
      },
    };
  }, [lost, scope]);
}
