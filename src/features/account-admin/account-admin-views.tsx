"use client";

import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import { CopyButton } from "@/components/copy-button";
import { FilterSelect } from "@/components/filter-select";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import { ViewSearch } from "@/features/commands";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { AlertTriangle, ArrowLeft, ChevronLeft, ChevronRight, LogOut, RefreshCw, Settings2 } from "lucide-react";
import type { OperationError } from "@/features/operations/operation-client";
import {
  ACCOUNT_TOKENS_LIMIT, isAccountNotFound, isLastAdmin, isLoginStale, isRequestInProgress, isRevisionConflict, isRevocableTokenId, isTokenNotFound,
  mayHaveTakenEffect, recipientAccepts, toAccountId,
  type AccountDetail, type AccountId, type AccountSummary, type AccountTokenSummary, type ProjectId, type ProjectRole,
} from "./account-admin-client";
import { NO_ACCOUNT_FILTER, filterAccounts, liveTokens, tokenState, type AccountFilter } from "./account-admin-model";
import type { AccountDetailView, AccountListView, AdminAccess } from "./use-account-administration";
import type { RolesAccess } from "./use-project-roles";

type T = ReturnType<typeof useI18n>["t"];

/** A localized description of one failure; the reason code stays visible for anything without a dedicated message. */
export function describeAdminError(t: T, error: OperationError | null): string {
  if (!error) return t("accountAdmin.error.unavailable");
  if (isLastAdmin(error)) return t("accountAdmin.error.lastAdmin");
  if (isLoginStale(error)) return t("accountAdmin.error.loginStale");
  if (isRevisionConflict(error)) return t("accountRoles.conflict");
  if (isRequestInProgress(error)) return t("accountAdmin.error.inProgress");
  if (error.reason === "idempotency_conflict") return t("accountAdmin.error.keyConflict");
  if (mayHaveTakenEffect(error)) return t("accountAdmin.error.outcomeUnknown");
  if (isAccountNotFound(error)) return t("accountAdmin.error.notFound");
  if (error.category === "rate_limited") return t("accountAdmin.error.rateLimited");
  if (error.category === "unavailable" || error.category === "busy" || error.reason === "transport_failed") return t("accountAdmin.error.unavailable");
  return t("accountAdmin.error.failed", { reason: error.reason });
}

/**
 * A refused role change in words, or undefined for the shared descriptions:
 * a recipient whose kind cannot hold the role, a disabled recipient, an
 * archived project, the grant limit, or another invalid request. Each of
 * these was refused before any effect.
 */
export function describeRoleChangeError(t: T, error: OperationError | null): string | undefined {
  switch (error?.reason) {
    case "invalid_role_recipient": return t("accountRoles.error.recipient");
    case "account_disabled": return t("accountRoles.error.accountDisabled");
    case "project_archived": return t("accountRoles.error.projectArchived");
    case "role_limit_reached": return t("accountRoles.error.limit");
  }
  if (error?.category === "invalid_request") return t("accountRoles.error.invalid", { reason: error.reason });
  return undefined;
}

/**
 * A refused token issue or revocation in words, or undefined for the shared
 * descriptions. Each of these was refused before any effect.
 */
export function describeTokenError(t: T, error: OperationError | null): string | undefined {
  if (isTokenNotFound(error)) return t("accountAdmin.tokenRevoke.error.notFound");
  switch (error?.reason) {
    case "invalid_token_recipient": return t("accountAdmin.tokenIssue.error.recipient");
    case "account_disabled": return t("accountAdmin.tokenIssue.error.disabled");
    case "invalid_token_expiry": return t("accountAdmin.tokenIssue.error.expiry");
    case "invalid_token_label": return t("accountAdmin.tokenIssue.error.label");
  }
  if (error?.category === "invalid_request") return t("accountRoles.error.invalid", { reason: error.reason });
  return undefined;
}

export function formatInstant(locale: string, value: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

export const roleName = (t: T, role: ProjectRole) => t(`accountRoles.role.${role}`);

/** The browser's clock, for what an expiry makes of a token while the page stays open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** How many tokens of an agent work now, in words. */
function liveTokensText(t: T, account: AccountSummary, now: number): string {
  const { count, more } = liveTokens(account, now);
  return t(more ? "accountAdmin.rowTokensTruncated" : "accountAdmin.rowTokens", { count });
}

function enrollmentText(t: T, account: AccountSummary): string {
  if (account.kind === "agent") return t("accountAdmin.enrollment.agent");
  return t(`accountAdmin.enrollment.${account.enrollment ?? "absent"}`);
}

export function StatusBadge({ status }: { status: AccountSummary["status"] }) {
  const { t } = useI18n();
  return <Badge variant={status === "active" ? "secondary" : "outline"}>{t(`accountAdmin.status.${status}`)}</Badge>;
}

/**
 * A refusal that cleared the rows: roles disabled by mode, access denied by
 * authority, a rejected credential or, for project roles, a project that is
 * missing or not visible. `scope` picks the account or the project-role
 * wording; `children` adds context that names no other account.
 */
export function AdminRefusal(props: (
  | { scope?: "accountAdmin"; access: Exclude<AdminAccess, "pending" | "allowed" | "disabled"> }
  | { scope: "accountRoles"; access: Exclude<RolesAccess, "pending" | "allowed"> }
) & { onRetry: () => void; children?: ReactNode }) {
  const { t } = useI18n();
  const { access, onRetry, children } = props;
  const [title, message] = props.scope === "accountRoles"
    ? [t(`accountRoles.refusal.${props.access}.title`), t(`accountRoles.refusal.${props.access}`)]
    : [t(`accountAdmin.refusal.${props.access}.title`), t(`accountAdmin.refusal.${props.access}`)];
  const disabled = access === "disabled";
  return (
    <Alert variant={disabled ? "default" : "destructive"} data-account-refusal={access}>
      <AlertTriangle aria-hidden />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="grid gap-2">
        {children}
        <span className="max-w-prose">{message}</span>
        <span><Button type="button" variant="outline" size="sm" onClick={onRetry}><RefreshCw aria-hidden />{t("accountAdmin.refusal.retry")}</Button></span>
      </AlertDescription>
    </Alert>
  );
}

/**
 * Whether focus can land on this element now: still in the document, enabled,
 * outside any inert subtree and rendered (a control of a hidden layout column
 * is not). Used to return focus after a dialog closed without sending it to a
 * control that disappeared or was disabled with the authority that showed it.
 */
export function focusable(element: Element | null | undefined): element is HTMLElement {
  if (!(element instanceof HTMLElement) || !element.isConnected) return false;
  if (element.matches(":disabled") || element.closest("[inert]") !== null) return false;
  return typeof element.checkVisibility === "function" ? element.checkVisibility() : true;
}

/** Guidance for a stale login: the change needs a sign-in from the last ten minutes. */
export function FreshLoginHint({ onReauthenticate }: { onReauthenticate: () => void }) {
  const { t } = useI18n();
  return <Button type="button" variant="outline" size="sm" onClick={onReauthenticate}><LogOut aria-hidden />{t("accountAdmin.reauthenticate")}</Button>;
}

/**
 * The failure of one mutation attempt inside its dialog. A stale login offers
 * the explicit fresh sign-in; a revision conflict offers an explicit refresh
 * when the caller gives one. `message` overrides the generic description.
 */
export function AttemptError({ error, onReauthenticate, onConflictRefresh, message }: {
  error: OperationError | null;
  onReauthenticate: () => void;
  onConflictRefresh?: () => void;
  message?: string;
}) {
  const { t } = useI18n();
  return (
    <Alert variant="destructive" role="alert">
      <AlertTriangle aria-hidden />
      <AlertDescription className="grid gap-2">
        <span>{message ?? describeAdminError(t, error)}</span>
        {isLoginStale(error) && <span><FreshLoginHint onReauthenticate={onReauthenticate} /></span>}
        {isRevisionConflict(error) && onConflictRefresh && (
          <span><Button type="button" variant="outline" size="sm" onClick={onConflictRefresh}><RefreshCw aria-hidden />{t("accountRoles.conflictRefresh")}</Button></span>
        )}
      </AlertDescription>
    </Alert>
  );
}

/**
 * The current page of accounts, with a search and filters over that page only:
 * the controller has no search, so an account on another page is opened by its
 * exact ID. Each row is a native button; selection only opens a detail, it
 * never mutates.
 */
export const AccountList = forwardRef<HTMLHeadingElement, {
  list: AccountListView;
  selectedId: AccountId | null;
  hasPrevious: boolean;
  hasNext: boolean;
  onSelect: (accountId: AccountId) => void;
  onPrevious: () => void;
  onNext: () => void;
  className?: string;
}>(function AccountList({ list, selectedId, hasPrevious, hasNext, onSelect, onPrevious, onNext, className }, heading) {
  const { t } = useI18n();
  const now = useNow();
  const [filter, setFilter] = useState<AccountFilter>(NO_ACCOUNT_FILTER);
  const search = useRef<HTMLInputElement>(null);
  const loading = list.phase === "loading";
  const paged = hasPrevious || hasNext;
  const shown = list.items && filterAccounts(list.items, filter);
  const exactId = toAccountId(filter.query.trim());
  return (
    <section aria-labelledby="account-list-heading" className={cn("grid min-w-0 content-start gap-3", className)} data-account-list>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="account-list-heading" ref={heading} tabIndex={-1} className="text-sm font-semibold outline-none">{t("accountAdmin.listHeading")}</h3>
        {paged && <span className="text-xs text-muted-foreground">{t("accountAdmin.page", { page: list.page + 1 })}</span>}
      </div>
      {list.items && list.items.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <ViewSearch ref={search} aria-label={t("accountAdmin.search")} placeholder={t("accountAdmin.searchHint")} value={filter.query}
            autoComplete="off" spellCheck={false} className="min-w-0 flex-1 basis-48"
            onChange={event => setFilter({ ...filter, query: event.target.value })} />
          <FilterSelect label={t("accountAdmin.detail.kind")} value={filter.kind}
            options={[["all", t("accountAdmin.filter.all")], ["human", t("accountAdmin.kind.human")], ["agent", t("accountAdmin.kind.agent")]]}
            onChange={value => setFilter({ ...filter, kind: value as AccountFilter["kind"] })} />
          <FilterSelect label={t("accountAdmin.detail.status")} value={filter.status}
            options={[["all", t("accountAdmin.filter.all")], ["active", t("accountAdmin.status.active")], ["disabled", t("accountAdmin.status.disabled")]]}
            onChange={value => setFilter({ ...filter, status: value as AccountFilter["status"] })} />
        </div>
      )}
      {loading && !list.items && <ViewLoading shape="table" label={t("accountAdmin.loading")} />}
      {list.error && (
        <Alert variant="destructive">
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-1">
            <span>{describeAdminError(t, list.error)}</span>
            {list.stale && <span>{t("accountAdmin.stale")}</span>}
          </AlertDescription>
        </Alert>
      )}
      {list.items && list.items.length === 0 && <ViewEmpty title={t(list.page === 0 ? "accountAdmin.empty" : "accountAdmin.emptyPage")} />}
      {list.items && list.items.length > 0 && shown?.length === 0 && (
        <ViewEmpty
          title={t(paged ? "accountAdmin.noMatchPage" : "accountAdmin.noMatch")}
          description={exactId && t("accountAdmin.openExactHelp")}
          action={(
            <>
              {exactId && <Button type="button" size="sm" onClick={() => onSelect(exactId)}>{t("accountAdmin.openExact")}</Button>}
              <Button type="button" variant="outline" size="sm" onClick={() => { setFilter(NO_ACCOUNT_FILTER); search.current?.focus(); }}>{t("accountAdmin.clearFilters")}</Button>
            </>
          )}
        />
      )}
      {shown && shown.length > 0 && (
        <ul className="divide-y overflow-hidden rounded-lg border" aria-labelledby="account-list-heading" aria-busy={loading || undefined}>
          {shown.map(account => (
            <li key={account.accountId}>
              <button
                type="button"
                data-account-row={account.accountId}
                aria-current={account.accountId === selectedId ? "true" : undefined}
                onClick={() => onSelect(account.accountId)}
                className={cn(
                  "grid w-full gap-0.5 border-l-2 border-transparent px-3 py-2 text-left text-sm outline-none transition-colors duration-150 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
                  account.accountId === selectedId && "border-primary bg-primary/5",
                )}
              >
                <span className="break-all font-mono text-xs font-medium">{account.accountId}</span>
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>{t(`accountAdmin.kind.${account.kind}`)}</span>
                  <StatusBadge status={account.status} />
                  <span>{account.kind === "agent" ? liveTokensText(t, account, now) : enrollmentText(t, account)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {paged && (
        <nav aria-label={t("accountAdmin.pagination")} className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!hasPrevious || loading} onClick={onPrevious}><ChevronLeft aria-hidden />{t("accountAdmin.previousPage")}</Button>
          <Button type="button" variant="outline" size="sm" disabled={!hasNext || loading} onClick={onNext}>{t("accountAdmin.nextPage")}<ChevronRight aria-hidden /></Button>
        </nav>
      )}
    </section>
  );
});

/**
 * A stored role that this account's kind cannot hold (an agent's `admin` or
 * `maintainer`, a human's `executor`) gives it no permissions. It is shown so
 * it can be revoked, marked in words, never as authority.
 */
export function IneffectiveRole({ data }: { data: string }) {
  const { t } = useI18n();
  return <span className="text-xs text-muted-foreground" data-role-ineffective={data}>{t("accountRoles.ineffective")}</span>;
}

function Roles({ account, onManageProject }: { account: AccountDetail; onManageProject?: (projectId: ProjectId) => void }) {
  const { t } = useI18n();
  return (
    <>
      <dt className="text-muted-foreground">{t("accountAdmin.detail.installationRole")}</dt>
      <dd>{account.roles.installation.includes("admin") ? (
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium">{t("accountAdmin.detail.installationAdmin")}</span>
          {!recipientAccepts("admin", account.kind) && <IneffectiveRole data="admin" />}
        </span>
      ) : t("accountAdmin.detail.none")}</dd>
      <dt className="text-muted-foreground">{t("accountAdmin.detail.projectRoles")}</dt>
      <dd className="min-w-0">
        {account.roles.projects.length === 0 ? t("accountAdmin.detail.none") : (
          <ul className="grid gap-1.5" data-account-project-roles>
            {account.roles.projects.map(entry => (
              <li key={entry.projectId} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="break-all font-mono text-xs">{entry.projectId}</span>
                {entry.roles.map(role => (
                  <span key={role} className="flex items-center gap-1">
                    <Badge variant="outline">{role === "admin" ? t("accountAdmin.detail.installationAdmin") : roleName(t, role)}</Badge>
                    {!recipientAccepts(role, account.kind) && <IneffectiveRole data={`${entry.projectId}:${role}`} />}
                  </span>
                ))}
                {onManageProject && (
                  <Button type="button" variant="ghost" size="sm" className="h-7 px-2" onClick={() => onManageProject(entry.projectId)}
                    aria-label={t("accountAdmin.detail.manageRoles", { id: entry.projectId })}>
                    <Settings2 aria-hidden />{t("accountAdmin.detail.manage")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </dd>
    </>
  );
}

/**
 * The released token metadata. With `onRevoke` (account-mode administration
 * only) each active token offers its own revocation, bound to its exact ID;
 * without it the list is read-only.
 */
function Tokens({ account, now, onRevoke }: {
  account: AccountDetail;
  now: number;
  onRevoke?: (token: AccountTokenSummary, trigger: HTMLButtonElement) => void;
}) {
  const { t, locale } = useI18n();
  if (account.tokens.length === 0) return <p className="text-sm text-muted-foreground">{t("accountAdmin.tokens.none")}</p>;
  return (
    <div className="grid min-w-0 gap-2">
      <ul className="divide-y rounded-lg border" data-account-tokens>
        {account.tokens.map(token => {
          const state = tokenState(token, now);
          return (
            <li key={token.tokenId} className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1.5 px-3 py-2 text-sm">
              <div className="grid min-w-0 grow basis-56 gap-0.5">
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="min-w-0 wrap-anywhere font-medium">{token.label || t("accountAdmin.token.noLabel")}</span>
                  <Badge variant={state === "active" ? "secondary" : "outline"}>{t(`accountAdmin.token.status.${state}`)}</Badge>
                </span>
                <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  <span className="min-w-0 break-all font-mono">{t("accountAdmin.token.id", { id: token.tokenId })}</span>
                  <CopyButton value={token.tokenId} label={t("accountAdmin.token.copyId", { id: token.tokenId })} />
                </span>
                <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                  <span>{t("accountAdmin.token.created", { at: formatInstant(locale, token.createdAt) })}</span>
                  <span>{token.expiresAt
                    ? t(state === "expired" ? "accountAdmin.token.expired" : "accountAdmin.token.expires", { at: formatInstant(locale, token.expiresAt) })
                    : t("accountAdmin.token.noExpiry")}</span>
                  {token.revokedAt && <span>{t("accountAdmin.token.revoked", { at: formatInstant(locale, token.revokedAt) })}</span>}
                </span>
              </div>
              {onRevoke && token.status === "active" && isRevocableTokenId(token.tokenId) && (
                <Button type="button" variant="outline" size="sm" data-token-revoke={token.tokenId}
                  aria-label={t("accountAdmin.tokenRevoke.openNamed", { id: token.tokenId })}
                  onClick={event => onRevoke(token, event.currentTarget)}>
                  {t("accountAdmin.tokenRevoke.open")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {account.tokensTruncated && <p className="text-xs text-muted-foreground">{t("accountAdmin.tokens.truncated", { limit: ACCOUNT_TOKENS_LIMIT })}</p>}
    </div>
  );
}

/**
 * The explicitly selected account: who it is, what it may do and which of its
 * tokens work, then its actions. Without the callbacks and actions it is
 * read-only.
 */
export const AccountDetailPanel = forwardRef<HTMLHeadingElement, {
  detail: AccountDetailView;
  isSelf: boolean;
  onBack: () => void;
  /** Shown only where the back control is needed: always in a stacked layout, otherwise on small screens. */
  backClassName?: string;
  /** Stands above the tokens of an agent; absent where tokens are read-only. */
  tokenActions?: ReactNode;
  actions?: ReactNode;
  /** Opens the project's role management; absent where roles are read-only. */
  onManageProject?: (projectId: ProjectId) => void;
  /** Opens the revocation of one active token; absent where tokens are read-only. */
  onRevokeToken?: (token: AccountTokenSummary, trigger: HTMLButtonElement) => void;
  className?: string;
}>(function AccountDetailPanel({ detail, isSelf, onBack, backClassName, tokenActions, actions, onManageProject, onRevokeToken, className }, heading) {
  const { t } = useI18n();
  const now = useNow();
  const account = detail.account;
  return (
    <section aria-labelledby="account-detail-heading" className={cn("grid min-w-0 content-start gap-4", className)} data-account-detail={detail.accountId}>
      <div className="grid gap-1.5">
        <Button type="button" variant="ghost" size="sm" className={cn("w-fit", backClassName)} onClick={onBack}><ArrowLeft aria-hidden />{t("accountAdmin.back")}</Button>
        <div className="flex min-w-0 items-start gap-1">
          <h3 id="account-detail-heading" ref={heading} tabIndex={-1} className="min-w-0 break-all text-base font-semibold outline-none">
            {t("accountAdmin.detailHeading", { id: detail.accountId })}
          </h3>
          <CopyButton value={detail.accountId} label={t("accountAdmin.copyId")} />
        </div>
        {(account || isSelf) && (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            {account && <><span>{t(`accountAdmin.kind.${account.kind}`)}</span><StatusBadge status={account.status} /></>}
            {isSelf && <span>{t("accountAdmin.detail.self")}</span>}
          </p>
        )}
      </div>
      {detail.phase === "loading" && !account && <ViewLoading shape="text" label={t("accountAdmin.detail.loading")} />}
      {detail.phase === "missing" && <Alert><AlertTriangle aria-hidden /><AlertDescription>{t("accountAdmin.detail.missing")}</AlertDescription></Alert>}
      {detail.phase === "failed" && (
        <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription className="grid gap-1">
          <span>{describeAdminError(t, detail.error)}</span>
          {account && <span>{t("accountAdmin.stale")}</span>}
        </AlertDescription></Alert>
      )}
      {account && (
        <>
          {account.status === "disabled" && <p className="max-w-prose text-sm">{t("accountAdmin.detail.retained")}</p>}
          <dl className="grid min-w-0 gap-x-4 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">{t("accountAdmin.detail.enrollment")}</dt><dd>{enrollmentText(t, account)}</dd>
            <Roles account={account} onManageProject={onManageProject} />
          </dl>
          {account.kind === "agent" && (
            <section aria-labelledby="account-tokens-heading" className="grid min-w-0 gap-2 border-t pt-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <h4 id="account-tokens-heading" className="text-sm font-semibold">{t("accountAdmin.tokens.heading")}</h4>
                <span className="text-xs text-muted-foreground">{liveTokensText(t, account, now)}</span>
              </div>
              {tokenActions}
              <Tokens account={account} now={now} onRevoke={onRevokeToken} />
            </section>
          )}
          {actions}
        </>
      )}
    </section>
  );
});
