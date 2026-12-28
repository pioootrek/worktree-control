import { useCallback, useEffect, useRef, useState } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { OperationCredential } from "@/features/operations/operation-client";
import { describeSession, listAllProjects, projectRegistrations, type ProjectId, type ProjectStatusResult } from "@/features/projects/project-reads-client";
import { classifyReadFailure, type ManagementSnapshot, type ReadFailure } from "@/features/projects/project-management-model";

/**
 * The reads of the project management dialog, owned by one mounted dialog
 * session. A full load reads `session.describe`, then every `project.list`
 * page, then, for an open project, every registration in compact form, one
 * after the other; a detail load reads only the last part on the last
 * snapshot. Every list and registration read presents the dialog's tab
 * coordination, as the mutations do. There is no polling and no
 * subscription: the dialog reads when it opens, when the user asks and
 * after each mutation.
 *
 * A new load aborts the one in flight; an answer that arrives after it,
 * after unmounting or after a newer load started is ignored. A 401 ends the
 * session through `onSessionLost` and shows nothing of the answer. Another
 * failure keeps the last snapshot, which the dialog then marks stale; a
 * failed registration read is part of the snapshot (`detailFailure`).
 */

export interface ManagementReads {
  snapshot: ManagementSnapshot | null;
  /** The last load failed; `snapshot` is from an earlier load, if any. */
  failure: ReadFailure | null;
  loading: boolean;
}

export function useManagementReads(credential: OperationCredential, coordination: TabCoordination, onSessionLost: () => void) {
  const [state, setState] = useState<ManagementReads>({ snapshot: null, failure: null, loading: true });
  const last = useRef<ManagementSnapshot | null>(null);
  const generation = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const sessionLost = useRef(onSessionLost);

  useEffect(() => { sessionLost.current = onSessionLost; }, [onSessionLost]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
      inFlight.current?.abort();
    };
  }, []);

  /**
   * Reads again and resolves with the new snapshot, or null when the load
   * failed or was superseded. It sets no state before its first answer, so
   * an effect may start it; callers in event handlers use `refresh`.
   */
  const load = useCallback(async (target: ProjectId | null, scope: "all" | "detail" = "all"): Promise<ManagementSnapshot | null> => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const mine = ++generation.current;
    const current = () => mounted.current && generation.current === mine && !controller.signal.aborted;
    const { signal } = controller;
    try {
      const previous = last.current;
      let description = previous?.description, items = previous?.items;
      if (scope === "all" || description === undefined || items === undefined) {
        description = await describeSession(credential, signal);
        if (!current()) return null;
        items = await listAllProjects(credential, signal, coordination);
        if (!current()) return null;
      }
      let detail: ProjectStatusResult | null = null;
      let detailFailure: ReadFailure | null = null;
      if (target !== null) {
        try {
          detail = await projectRegistrations(credential, target, { compact: true, signal, tab: coordination });
        } catch (error) {
          if (!current()) return null;
          const failure = classifyReadFailure(error);
          if (failure === "session") throw error;
          detailFailure = failure;
        }
        if (!current()) return null;
      }
      const snapshot: ManagementSnapshot = { description, items, detailFor: target, detail, detailFailure };
      last.current = snapshot;
      setState({ snapshot, failure: null, loading: false });
      return snapshot;
    } catch (error) {
      if (!current()) return null;
      const failure = classifyReadFailure(error);
      if (failure === "session") {
        sessionLost.current();
        return null;
      }
      setState(previous => ({ snapshot: previous.snapshot, failure, loading: false }));
      return null;
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
    }
  }, [coordination, credential]);

  /** `load` for event handlers: shows the load as in progress at once. */
  const refresh = useCallback((target: ProjectId | null, scope: "all" | "detail" = "all") => {
    setState(previous => ({ ...previous, loading: true }));
    return load(target, scope);
  }, [load]);

  return { ...state, load, refresh };
}
