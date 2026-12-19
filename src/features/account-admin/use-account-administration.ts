"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  accountOperations, isAbort, isAccountNotFound, isAccountsDisabled, isForbidden, isOperationError, isUnauthenticated,
  type AccountAdminCredential, type AccountDetail, type AccountId, type AccountOperationError, type AccountOperations, type AccountSummary,
} from "./account-admin-client";

/**
 * What the last answer proved about account administration for this credential:
 * `pending` before any answer, `allowed` after a released result, `disabled`
 * in open and token installations, `denied` for a current-authority refusal,
 * `unauthenticated` when the credential stopped being valid. Every refusal
 * clears the private rows; nothing is inferred from the caller's kind.
 */
export type AdminAccess = "pending" | "allowed" | "disabled" | "denied" | "unauthenticated";

export interface AccountListView {
  phase: "loading" | "ready" | "failed";
  /** Rows of the current page; null before the first page or after a refusal. Rows kept on a transient failure are stale. */
  items: AccountSummary[] | null;
  nextCursor: string | null;
  /** The failure of the latest read of this page; with `items` the rows shown are stale. */
  error: AccountOperationError | null;
  /** Zero-based page index in this result set. */
  page: number;
  stale: boolean;
}

/** Handles this credential's loss for one read only, in place of the surface's `onUnauthenticated`. */
type LostHandler = (cause: AccountOperationError) => void;

export interface AccountDetailView {
  accountId: AccountId;
  phase: "loading" | "ready" | "failed" | "missing";
  account: AccountDetail | null;
  error: AccountOperationError | null;
}

/**
 * The settled outcome of one mutation attempt. Each outcome is its own member,
 * so a comparison on `outcome` narrows to exactly the fields it carries:
 * `discarded` carries nothing; `refused`, `failed` and `intercepted` carry the
 * typed operation error when the cause was one. A `refused` attempt is the
 * one whose own answer ended the epoch: its error may state that the effect
 * committed before the release was refused (a self-revocation).
 */
export type AccountMutationResult<T> =
  | { outcome: "done"; value: T }
  | { outcome: "refused"; error: AccountOperationError | null }
  | { outcome: "discarded" }
  | { outcome: "failed"; error: AccountOperationError | null }
  | { outcome: "intercepted"; error: AccountOperationError | null };

const unexpected = (cause: unknown): AccountOperationError | null => (isOperationError(cause) ? cause : null);

/**
 * Session-scoped state of one administration surface. Mount it under a key
 * of the credential's identity (the account session generation or the
 * installation token): a new identity remounts it, which aborts every
 * request and drops every row. A newer read of the same kind aborts the older
 * one, and an `epoch` discards any answer that arrives after a refusal, a
 * reset or unmount. A refusal from any request, including a late read that
 * races a mutation, also aborts every pending mutation: its answer is
 * discarded, never applied after the refusal or after a later reload. It adds
 * no subscription and no timer; reads run on mount and on explicit user
 * actions only.
 */
export function useAccountAdministration({ credential, onUnauthenticated, onAuthorityReset }: {
  credential: AccountAdminCredential;
  /** The credential was refused as invalid. Called once per epoch; the surface decides what that means for its session. */
  onUnauthenticated?: (cause: AccountOperationError) => void;
  /**
   * Every earlier answer stopped proving authority: a refusal arrived or the
   * user restarted after one. Called synchronously before the next render, so
   * the surface drops its own private transient state (notices naming
   * accounts, open dialogs) together with the rows.
   */
  onAuthorityReset?: () => void;
}) {
  const operations = useMemo<AccountOperations>(() => accountOperations(credential), [credential]);
  const [access, setAccess] = useState<AdminAccess>("pending");
  const [refusal, setRefusal] = useState<AccountOperationError | null>(null);
  const [list, setList] = useState<AccountListView>({ phase: "loading", items: null, nextCursor: null, error: null, page: 0, stale: false });
  const [detail, setDetail] = useState<AccountDetailView | null>(null);
  /** Cursors of the pages before the current one; `cursors[i]` opens page i. Page 0 has no cursor. */
  const cursors = useRef<Array<string | null>>([null]);
  const page = useRef(0);
  const epoch = useRef(0);
  const listAbort = useRef<AbortController | null>(null);
  const detailAbort = useRef<AbortController | null>(null);
  /**
   * The lost-credential handler of the list and detail reads in flight, when
   * a revalidation gave them one: a revalidation that supersedes them keeps it
   * (see `revalidate`). Cleared when that read settles or is superseded.
   */
  const listLost = useRef<LostHandler | null>(null);
  const detailLost = useRef<LostHandler | null>(null);
  const mutationAbort = useRef(new Set<AbortController>());
  /** The account whose detail is open; reads and refreshes follow it, never the list selection alone. */
  const detailTarget = useRef<AccountId | null>(null);
  const lostReported = useRef(false);
  /** Whether the current epoch holds a released answer; read synchronously when a mutation starts. */
  const allowedRef = useRef(false);
  const unauthenticated = useRef(onUnauthenticated);
  useEffect(() => { unauthenticated.current = onUnauthenticated; }, [onUnauthenticated]);
  const authorityReset = useRef(onAuthorityReset);
  useEffect(() => { authorityReset.current = onAuthorityReset; }, [onAuthorityReset]);

  /** End the epoch: cancel every read and every pending mutation; their answers are discarded. */
  const endEpoch = useCallback(() => {
    epoch.current += 1;
    listAbort.current?.abort(); listAbort.current = null; listLost.current = null;
    detailAbort.current?.abort(); detailAbort.current = null; detailLost.current = null;
    for (const controller of mutationAbort.current) controller.abort();
    mutationAbort.current.clear();
    cursors.current = [null]; page.current = 0; detailTarget.current = null;
  }, []);

  /**
   * Apply a refusal from any request: clear the private rows, cancel pending
   * reads and start a new epoch so no late answer can repopulate them.
   * Returns false for an ordinary failure that the caller reports in place.
   * `onLost`, given by the read that met the refusal, reports a lost
   * credential in place of `onUnauthenticated`; still once per epoch.
   */
  const refuse = useCallback((cause: unknown, onLost?: LostHandler): boolean => {
    let next: AdminAccess | null = null;
    if (isUnauthenticated(cause)) next = "unauthenticated";
    else if (isAccountsDisabled(cause)) next = "disabled";
    else if (isForbidden(cause)) next = "denied";
    if (!next) return false;
    endEpoch();
    allowedRef.current = false;
    authorityReset.current?.();
    setAccess(next);
    setRefusal(cause as AccountOperationError);
    setList({ phase: "failed", items: null, nextCursor: null, error: null, page: 0, stale: false });
    setDetail(null);
    if (next === "unauthenticated" && !lostReported.current) {
      lostReported.current = true;
      (onLost ?? unauthenticated.current)?.(cause as AccountOperationError);
    }
    return true;
  }, [endEpoch]);

  const loadPage = useCallback(async (index: number, options: { keepRows: boolean; onLost?: LostHandler }) => {
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    listLost.current = options.onLost ?? null;
    const started = epoch.current;
    page.current = index;
    setList(current => ({
      phase: "loading", page: index, error: null, stale: false,
      // A passive or explicit refresh keeps the visible rows until the answer; a page change starts empty at the top.
      items: options.keepRows ? current.items : null,
      nextCursor: options.keepRows ? current.nextCursor : null,
    }));
    try {
      const result = await operations.list({ cursor: cursors.current[index] ?? null }, controller.signal);
      if (controller.signal.aborted || epoch.current !== started) return;
      cursors.current = [...cursors.current.slice(0, index + 1), result.nextCursor];
      allowedRef.current = true;
      setAccess("allowed");
      setRefusal(null);
      setList({ phase: "ready", items: result.items, nextCursor: result.nextCursor, error: null, page: index, stale: false });
    } catch (cause) {
      if (isAbort(cause) || controller.signal.aborted || epoch.current !== started) return;
      if (refuse(cause, options.onLost)) return;
      setList(current => ({ ...current, phase: "failed", error: unexpected(cause), stale: current.items !== null }));
    } finally {
      if (listAbort.current === controller) { listAbort.current = null; listLost.current = null; }
    }
  }, [operations, refuse]);

  const loadDetail = useCallback(async (accountId: AccountId, options: { keepAccount: boolean; onLost?: LostHandler }) => {
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    detailLost.current = options.onLost ?? null;
    detailTarget.current = accountId;
    const started = epoch.current;
    setDetail(current => ({
      accountId, phase: "loading", error: null,
      account: options.keepAccount && current?.accountId === accountId ? current.account : null,
    }));
    try {
      const { account } = await operations.get(accountId, controller.signal);
      if (controller.signal.aborted || epoch.current !== started) return;
      allowedRef.current = true;
      setAccess("allowed");
      setDetail({ accountId, phase: "ready", account, error: null });
    } catch (cause) {
      if (isAbort(cause) || controller.signal.aborted || epoch.current !== started) return;
      if (refuse(cause, options.onLost)) return;
      if (isAccountNotFound(cause)) { setDetail({ accountId, phase: "missing", account: null, error: unexpected(cause) }); return; }
      setDetail(current => ({ accountId, phase: "failed", account: current?.accountId === accountId ? current.account : null, error: unexpected(cause) }));
    } finally {
      if (detailAbort.current === controller) { detailAbort.current = null; detailLost.current = null; }
    }
  }, [operations, refuse]);

  useEffect(() => {
    const mutations = mutationAbort.current;
    let mounted = true;
    // Deferred past the effect body: the first read only renders asynchronous updates.
    void Promise.resolve().then(() => { if (mounted) void loadPage(0, { keepRows: false }); });
    return () => {
      mounted = false;
      epoch.current += 1;
      listAbort.current?.abort();
      detailAbort.current?.abort();
      for (const controller of mutations) controller.abort();
      mutations.clear();
    };
  }, [loadPage]);

  /** Re-read the current page and the open detail, keeping the user's position; `onLost` covers these two reads only. */
  const reread = useCallback((onLost?: LostHandler) => {
    void loadPage(page.current, { keepRows: true, onLost });
    if (detailTarget.current) void loadDetail(detailTarget.current, { keepAccount: true, onLost });
  }, [loadDetail, loadPage]);
  /** Explicit refresh: the current page and the open detail, keeping the user's position. */
  const refresh = useCallback(() => { reread(); }, [reread]);
  /**
   * Re-read the current page and the open detail only while this epoch still
   * holds a released answer: after a refusal, a reset or unmount it sends
   * nothing, so a lost authority stays lost until an explicit reload. It only
   * reads; the surface calls it when a mutation it can no longer follow was
   * abandoned (a cancelled unresolved attempt, a page restored from history).
   * `onUnauthenticated` reports a lost credential met by these reads only, in
   * place of the surface's handler: what that loss means can depend on the
   * abandoned mutation. A revalidation without its own handler that
   * supersedes one still in flight keeps that one's: its reads answer the
   * question the abandoned mutation left open, even when the earlier reads
   * crossed a page hidden and restored. Any other later or newer read reports
   * to the surface again.
   */
  const revalidate = useCallback((options?: { onUnauthenticated?: LostHandler }) => {
    if (allowedRef.current) reread(options?.onUnauthenticated ?? listLost.current ?? detailLost.current ?? undefined);
  }, [reread]);
  /** Retry after a refusal: the access state is re-proven by a fresh first page. */
  const reload = useCallback(() => {
    endEpoch();
    allowedRef.current = false;
    authorityReset.current?.();
    lostReported.current = false;
    setAccess("pending");
    setRefusal(null);
    setDetail(null);
    void loadPage(0, { keepRows: false });
  }, [endEpoch, loadPage]);
  const nextPage = useCallback(() => {
    if (cursors.current[page.current + 1]) void loadPage(page.current + 1, { keepRows: false });
  }, [loadPage]);
  const previousPage = useCallback(() => {
    if (page.current > 0) void loadPage(page.current - 1, { keepRows: false });
  }, [loadPage]);
  const select = useCallback((accountId: AccountId) => { void loadDetail(accountId, { keepAccount: false }); }, [loadDetail]);
  const closeDetail = useCallback(() => {
    detailAbort.current?.abort(); detailAbort.current = null; detailLost.current = null; detailTarget.current = null;
    setDetail(null);
  }, []);

  /**
   * Run one mutation attempt bound to this epoch. It is cancelled by unmount
   * (identity change or leaving the surface) and by any refusal or reload;
   * its answer is then discarded, never applied to a later epoch or identity.
   * A mutation is refused before it is sent when the epoch already lost its
   * authority. The caller's `signal` abandons this one attempt alone (its
   * page was hidden): the request is aborted and its answer discarded like
   * any other, without ending the epoch and without sending anything.
   */
  const mutate = useCallback(async <T,>(
    run: (operations: AccountOperations, signal: AbortSignal) => Promise<T>,
    /** A failure the caller handles before the generic refusal rules, such as a committed self-disable; it ends this epoch. */
    intercept?: (cause: unknown) => boolean,
    options?: { signal?: AbortSignal },
  ): Promise<AccountMutationResult<T>> => {
    if (!allowedRef.current || options?.signal?.aborted) return { outcome: "discarded" };
    const controller = new AbortController();
    const abandon = () => controller.abort();
    options?.signal?.addEventListener("abort", abandon, { once: true });
    mutationAbort.current.add(controller);
    const started = epoch.current;
    try {
      const value = await run(operations, controller.signal);
      if (controller.signal.aborted || epoch.current !== started) return { outcome: "discarded" };
      return { outcome: "done", value };
    } catch (cause) {
      if (isAbort(cause) || controller.signal.aborted || epoch.current !== started) return { outcome: "discarded" };
      if (intercept?.(cause)) {
        endEpoch();
        // The caller ends the session with it: no later read or mutation of this epoch's authority is sent.
        allowedRef.current = false;
        return { outcome: "intercepted", error: unexpected(cause) };
      }
      if (refuse(cause)) return { outcome: "refused", error: unexpected(cause) };
      return { outcome: "failed", error: unexpected(cause) };
    } finally {
      mutationAbort.current.delete(controller);
      options?.signal?.removeEventListener("abort", abandon);
    }
  }, [endEpoch, operations, refuse]);

  /** Re-read what a mutation touched: the current page and the target's detail. */
  const settle = useCallback((accountId: AccountId | null) => {
    void loadPage(page.current, { keepRows: true });
    if (accountId) void loadDetail(accountId, { keepAccount: true });
  }, [loadDetail, loadPage]);

  return {
    access, refusal, list, detail,
    hasPrevious: list.page > 0,
    hasNext: list.nextCursor !== null,
    refresh, revalidate, reload, nextPage, previousPage, select, closeDetail, mutate, settle,
  };
}
export type AccountAdministration = ReturnType<typeof useAccountAdministration>;
