"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  accountOperations, isAbort, isAccountsDisabled, isForbidden, isOperationError, isResourceHidden, isUnauthenticated,
  type AccountAdminCredential, type AccountOperationError, type AccountOperations, type ProjectId, type RoleListResult,
} from "./account-admin-client";
import type { AccountMutationResult, AdminAccess } from "./use-account-administration";

/**
 * What the last answer proved about this project's roles: the account
 * administration states plus `hidden`, a project that is missing or not
 * visible to the caller (`not_found`, never told apart). A maintainer whose
 * only role on the project is gone gets `hidden`, not `denied`.
 */
export type RolesAccess = AdminAccess | "hidden";

export interface RoleListView {
  phase: "loading" | "ready" | "failed";
  /**
   * The current page as released, with the project's role revision it was
   * read at; null before the first page or after a refusal. A page kept after
   * a transient failure is stale.
   */
  page: RoleListResult | null;
  error: AccountOperationError | null;
  /** Zero-based page index in this result set. */
  index: number;
  stale: boolean;
  /**
   * The project's roles changed between two pages of this result set: rows on
   * different pages were read at different revisions. A refresh from the
   * first page gives one consistent view.
   */
  drifted: boolean;
}

const unexpected = (cause: unknown): AccountOperationError | null => (isOperationError(cause) ? cause : null);

/**
 * Role state of one project for one credential: the paged `role.list` and the
 * project role mutations. It needs only `roles:manage` on the project, never
 * `account.list`, so a project maintainer can use it. Mount it under a key of
 * the credential's identity and the project: a new account or project
 * remounts it, which aborts every request and drops every row.
 *
 * As in account administration, a refusal from any request ends the epoch:
 * rows go, pending reads and mutations are aborted and their answers are
 * discarded, even after a later re-admission. A project that stopped being
 * visible is such a refusal: a 404 from a read, from a mutation or from the
 * release of a committed mutation fails closed like a 403. Only an unknown
 * recipient (`account_not_found`) stays with the grant that named it. A
 * mutation is refused before it is sent unless the epoch holds a released
 * answer, so writes stay blocked until a read proves access again. Reads run
 * on mount and on explicit user actions only; nothing retries and nothing
 * polls.
 */
export function useProjectRoles({ credential, projectId, onUnauthenticated, onAuthorityReset, onPageReleased }: {
  credential: AccountAdminCredential;
  projectId: ProjectId;
  onUnauthenticated?: (cause: AccountOperationError) => void;
  /** Called synchronously with every refusal and restart, so the surface drops its notices and dialogs with the rows. */
  onAuthorityReset?: () => void;
  /**
   * Called synchronously with every released page this epoch accepts. Each
   * read, `settle` included, supersedes the one before it, and a superseded,
   * aborted or late read never calls this: after the surface notes something
   * and re-reads, a call proves access since then.
   */
  onPageReleased?: () => void;
}) {
  const operations = useMemo<AccountOperations>(() => accountOperations(credential), [credential]);
  const [access, setAccess] = useState<RolesAccess>("pending");
  const [refusal, setRefusal] = useState<AccountOperationError | null>(null);
  const [list, setList] = useState<RoleListView>({ phase: "loading", page: null, error: null, index: 0, stale: false, drifted: false });
  /** `cursors[i]` opens page i; page 0 has none. */
  const cursors = useRef<Array<string | null>>([null]);
  /** The revision each page of this result set was read at. */
  const revisions = useRef<string[]>([]);
  const index = useRef(0);
  const epoch = useRef(0);
  const listAbort = useRef<AbortController | null>(null);
  const mutationAbort = useRef(new Set<AbortController>());
  const allowedRef = useRef(false);
  const lostReported = useRef(false);
  const unauthenticated = useRef(onUnauthenticated);
  useEffect(() => { unauthenticated.current = onUnauthenticated; }, [onUnauthenticated]);
  const authorityReset = useRef(onAuthorityReset);
  useEffect(() => { authorityReset.current = onAuthorityReset; }, [onAuthorityReset]);
  const pageReleased = useRef(onPageReleased);
  useEffect(() => { pageReleased.current = onPageReleased; }, [onPageReleased]);

  const endEpoch = useCallback(() => {
    epoch.current += 1;
    listAbort.current?.abort(); listAbort.current = null;
    for (const controller of mutationAbort.current) controller.abort();
    mutationAbort.current.clear();
    cursors.current = [null]; revisions.current = []; index.current = 0;
  }, []);

  const refuse = useCallback((cause: unknown): boolean => {
    let next: RolesAccess | null = null;
    if (isUnauthenticated(cause)) next = "unauthenticated";
    else if (isAccountsDisabled(cause)) next = "disabled";
    else if (isForbidden(cause)) next = "denied";
    else if (isResourceHidden(cause)) next = "hidden";
    if (!next) return false;
    endEpoch();
    allowedRef.current = false;
    authorityReset.current?.();
    setAccess(next);
    setRefusal(cause as AccountOperationError);
    setList({ phase: "failed", page: null, error: null, index: 0, stale: false, drifted: false });
    if (next === "unauthenticated" && !lostReported.current) {
      lostReported.current = true;
      unauthenticated.current?.(cause as AccountOperationError);
    }
    return true;
  }, [endEpoch]);

  const loadPage = useCallback(async (target: number, options: { keepRows: boolean }) => {
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    const started = epoch.current;
    index.current = target;
    setList(current => ({
      ...current, phase: "loading", index: target, error: null, stale: false,
      page: options.keepRows ? current.page : null,
    }));
    try {
      const result = await operations.roles({ projectId, cursor: cursors.current[target] ?? null }, controller.signal);
      if (controller.signal.aborted || epoch.current !== started) return;
      cursors.current = [...cursors.current.slice(0, target + 1), result.nextCursor];
      revisions.current = [...revisions.current.slice(0, target), result.revision];
      allowedRef.current = true;
      pageReleased.current?.();
      setAccess("allowed");
      setRefusal(null);
      setList({
        phase: "ready", page: result, error: null, index: target, stale: false,
        drifted: revisions.current.some(revision => revision !== result.revision),
      });
    } catch (cause) {
      if (isAbort(cause) || controller.signal.aborted || epoch.current !== started) return;
      if (refuse(cause)) return;
      setList(current => ({ ...current, phase: "failed", error: unexpected(cause), stale: current.page !== null }));
    } finally {
      if (listAbort.current === controller) listAbort.current = null;
    }
  }, [operations, projectId, refuse]);

  useEffect(() => {
    const mutations = mutationAbort.current;
    let mounted = true;
    void Promise.resolve().then(() => { if (mounted) void loadPage(0, { keepRows: false }); });
    return () => {
      mounted = false;
      epoch.current += 1;
      listAbort.current?.abort();
      for (const controller of mutations) controller.abort();
      mutations.clear();
    };
  }, [loadPage]);

  /** Explicit refresh of the current page, keeping the rows until the answer. */
  const refresh = useCallback(() => { void loadPage(index.current, { keepRows: true }); }, [loadPage]);
  /** Start over from the first page: after a refusal, a revision conflict or pages read at different revisions. */
  const reload = useCallback(() => {
    endEpoch();
    allowedRef.current = false;
    authorityReset.current?.();
    lostReported.current = false;
    setAccess("pending");
    setRefusal(null);
    setList({ phase: "loading", page: null, error: null, index: 0, stale: false, drifted: false });
    void loadPage(0, { keepRows: false });
  }, [endEpoch, loadPage]);
  /** The first page again, as a new result set: drops the drift between pages without re-proving access. */
  const firstPage = useCallback(() => {
    cursors.current = [null]; revisions.current = [];
    void loadPage(0, { keepRows: false });
  }, [loadPage]);
  const nextPage = useCallback(() => {
    if (cursors.current[index.current + 1]) void loadPage(index.current + 1, { keepRows: false });
  }, [loadPage]);
  const previousPage = useCallback(() => {
    if (index.current > 0) void loadPage(index.current - 1, { keepRows: false });
  }, [loadPage]);

  /** One mutation attempt bound to this epoch; see `useAccountAdministration().mutate`. */
  const mutate = useCallback(async <T,>(run: (operations: AccountOperations, signal: AbortSignal) => Promise<T>): Promise<AccountMutationResult<T>> => {
    if (!allowedRef.current) return { outcome: "discarded" };
    const controller = new AbortController();
    mutationAbort.current.add(controller);
    const started = epoch.current;
    try {
      const value = await run(operations, controller.signal);
      if (controller.signal.aborted || epoch.current !== started) return { outcome: "discarded" };
      return { outcome: "done", value };
    } catch (cause) {
      if (isAbort(cause) || controller.signal.aborted || epoch.current !== started) return { outcome: "discarded" };
      if (refuse(cause)) return { outcome: "refused", error: unexpected(cause) };
      return { outcome: "failed", error: unexpected(cause) };
    } finally {
      mutationAbort.current.delete(controller);
    }
  }, [operations, refuse]);

  /**
   * Re-read the current page after this view's own change. Pages are never
   * cached (each move re-reads), so only the drift notice depends on earlier
   * revisions: when every page was read at the revision the change was
   * decided on, the change itself is not drift.
   */
  const settle = useCallback((change: { expectedRevision: string; revision: string }) => {
    if (revisions.current.every(revision => revision === change.expectedRevision)) {
      revisions.current = revisions.current.map(() => change.revision);
    }
    void loadPage(index.current, { keepRows: true });
  }, [loadPage]);

  return {
    access, refusal, list,
    hasPrevious: list.index > 0,
    hasNext: (list.page?.nextCursor ?? null) !== null,
    refresh, reload, firstPage, nextPage, previousPage, mutate, settle,
  };
}
export type ProjectRoles = ReturnType<typeof useProjectRoles>;
