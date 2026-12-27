"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ViewEmpty } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, Ban, Copy, KeyRound, LoaderCircle, Plus, RefreshCw, ShieldCheck, ShieldMinus } from "lucide-react";
import type { OperationCredential, OperationError } from "@/features/operations/operation-client";
import {
  DEFAULT_TOKEN_LABEL, TOKEN_LABEL_MAX, deliversToken, isForbidden, isLastAdmin, isLoginStale, isRequestInProgress, isResourceHidden,
  isRevisionConflict, isTokenNotFound, isUnauthenticated, localInstant, mayHaveTakenEffect, newIntentKey, tokenLabelProblem, tookEffect,
  type AccountDetail, type AccountDisableResult, type AccountId, type AccountKind,
  type AccountProviderReceipt, type AccountTokenIssueInput, type AccountTokenReceipt, type AccountTokenRevokeResult, type AccountTokenSummary, type ProjectId,
  type RecoveryFactors, type RoleChangeResult, type RoleRevision,
} from "./account-admin-client";
import {
  AccountDetailPanel, AccountList, AdminRefusal, AttemptError, describeRoleChangeError, describeTokenError, focusable, formatInstant,
} from "./account-admin-views";
import { AccountsNotEnabled } from "./accounts-not-enabled";
import { ProviderCredentialActions, ProviderCredentialDialog, type ProviderAction } from "./provider-credential";
import { useAccountAdministration, type AccountAdministration as Administration } from "./use-account-administration";

/**
 * The open token dialog of the open agent account, by a number unique to each
 * opening: an issue (which replaces any active token) or the revocation of one
 * exact token captured from the detail when the dialog opened.
 */
type TokenDialog =
  | { opening: number; action: "issue"; accountId: AccountId; replacing: boolean }
  | { opening: number; action: "revoke"; accountId: AccountId; token: AccountTokenSummary };
type TokenDialogRequest = TokenDialog extends infer D ? D extends TokenDialog ? Omit<D, "opening"> : never : never;
/** The open sign-in dialog of the open human account, by a number unique to each opening. */
interface ProviderDialog { opening: number; action: ProviderAction; accountId: AccountId }

/**
 * The Accounts view of every session: a paged list, an explicit detail, and
 * what an installation administrator may change. Where the controller answers
 * that accounts are not enabled, it explains them instead of offering controls.
 * Authority is the server's: the view renders what each answer proves and
 * never infers rights from the session. Leaving the view or changing the
 * session remounts it, which cancels reads and discards late answers. A
 * refusal from any answer, or a restart after one, also drops the notices
 * naming accounts, closes the create dialog and cancels pending mutations, so
 * nothing private or privileged outlives the authority that showed it.
 * The same applies to the token dialogs: a refusal, a restart, another
 * selection, Back or leaving the view closes them, and with them any issued
 * token still on screen, and to the sign-in dialog of a human account (set up
 * or recover), which takes any typed password with it.
 */
export function AccountAdministration({ credential, currentAccountId, onSessionLost, onReauthenticate, onManageProject }: {
  credential: OperationCredential;
  /** The signed-in account, whose disabling ends this session; null for a session of the installation itself. */
  currentAccountId: string | null;
  /**
   * The session's credential stopped being valid. The optional notice key is shown
   * on the sign-in screen: a confirmed self-disable, or one whose outcome is
   * unknown because the session ended before the answer; or a session that a
   * recovery of one's own account ended.
   */
  onSessionLost: (notice?: "accountAdmin.selfDisabled" | "accountAdmin.selfDisableUncertain" | "accountAdmin.provider.selfRecovered"
    | "accountAdmin.provider.selfRecoverUncertain" | "account.sessionLost") => void;
  /** Start the global sign-out so the user can sign in again for a fresh login. */
  onReauthenticate: () => void;
  /** Open the role management of one project named in an account's roles. */
  onManageProject?: (projectId: ProjectId) => void;
}) {
  const { t } = useI18n();
  const [notice, setNotice] = useState<string | null>(null);
  /** Accounts whose last disable in this view left provider sessions behind. */
  const [remaining, setRemaining] = useState<ReadonlySet<string>>(new Set());
  const listHeading = useRef<HTMLHeadingElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const focusDetail = useRef<AccountId | null>(null);
  const returnTo = useRef<AccountId | null>(null);
  /** The open create dialog, by a number unique to each opening; a late close of an earlier one never closes a later one. */
  const [creating, setCreating] = useState<number | null>(null);
  const openings = useRef(0);
  const [tokenDialog, setTokenDialog] = useState<TokenDialog | null>(null);
  /** The control that opened the token dialog: the issue button or one token's revoke button. */
  const tokenTrigger = useRef<HTMLElement | null>(null);
  const [providerDialog, setProviderDialog] = useState<ProviderDialog | null>(null);
  /** The control that opened the sign-in dialog. */
  const providerTrigger = useRef<HTMLElement | null>(null);
  /**
   * What this view's own mutation proved before the refusal of its release
   * ended the epoch: `selfRevoked` when it was this session's own
   * administrator revocation and the refusal states the effect committed,
   * `saved` for any other change whose refusal states that. Neither names an
   * account, so it outlives the refusal it explains; a restart clears it. A
   * released result is never one: it proves access at that moment, and a
   * later refusal has its own cause.
   */
  const [lostAfterSave, setLostAfterSave] = useState<"selfRevoked" | "saved" | null>(null);
  /** The persistent heading of this view: focus lands here when a dialog or its control did not survive. */
  const heading = useRef<HTMLHeadingElement>(null);
  /** The session ended: the sign-in screen owns focus from now on. */
  const signInOwnsFocus = useRef(false);
  /**
   * The page was hidden while this session's own recovery was running or had
   * an outcome never learned: it may have committed and ended the session
   * while the page was stored. One use: the first re-read of the restored page
   * consumes it, and a lost session that re-read meets is reported as that
   * recovery's unknown outcome. A refusal or restart clears it. It holds no
   * account, key or password, and lives only in this mounted view.
   */
  const selfRecoveryUnknown = useRef(false);
  const lost = useCallback(() => { signInOwnsFocus.current = true; onSessionLost(); }, [onSessionLost]);
  // Called synchronously with every refusal and restart: private transient state goes with the rows.
  const reset = useCallback(() => {
    setNotice(null);
    setRemaining(new Set());
    setCreating(null);
    setTokenDialog(null);
    tokenTrigger.current = null;
    setProviderDialog(null);
    providerTrigger.current = null;
    focusDetail.current = null;
    returnTo.current = null;
    selfRecoveryUnknown.current = false;
  }, []);
  const admin = useAccountAdministration({ credential, onUnauthenticated: lost, onAuthorityReset: reset });

  const { access, list, detail } = admin;
  const allowed = access === "allowed";
  const reload = () => { setLostAfterSave(null); signInOwnsFocus.current = false; admin.reload(); };
  /** While access is not known, the controls are announced only to a session of an account: any other one may never get them. */
  const offers = allowed || (access !== "disabled" && currentAccountId !== null);
  /** A list that could not be read is read again from here, whoever asked. */
  const refreshes = offers || (access === "pending" && list.phase === "failed");
  const refusal = access === "denied" || access === "disabled" || access === "unauthenticated" ? access : null;

  /**
   * Return focus after a dialog closed: to the first candidate that is still
   * present, visible and enabled, else to this view's heading. Never while
   * the sign-in screen owns focus.
   */
  const restoreFocus = useCallback((...candidates: Array<HTMLElement | null | undefined>) => {
    if (signInOwnsFocus.current) return;
    (candidates.find(focusable) ?? heading.current)?.focus();
  }, []);
  // Losing authority removes the rows and controls; focus that went with them lands on the heading, never on the page body.
  const previousAccess = useRef(access);
  useEffect(() => {
    const before = previousAccess.current;
    previousAccess.current = access;
    if (before !== "allowed" || !refusal || refusal === "unauthenticated" || signInOwnsFocus.current) return;
    const active = document.activeElement;
    if (active === document.body || !focusable(active)) heading.current?.focus();
  }, [access, refusal]);

  // Explicit selection moves focus to the detail heading once it renders; refreshes never move focus.
  useEffect(() => {
    if (detail && focusDetail.current === detail.accountId) {
      focusDetail.current = null;
      detailHeading.current?.focus();
    }
  }, [detail]);
  // Back returns to the originating row when it is still listed, else to the list heading.
  useEffect(() => {
    if (detail || !returnTo.current) return;
    const id = returnTo.current;
    returnTo.current = null;
    const row = [...document.querySelectorAll<HTMLButtonElement>("[data-account-row]")].find(element => element.dataset.accountRow === id);
    (row ?? listHeading.current)?.focus();
  }, [detail]);

  const select = (accountId: AccountId) => {
    setNotice(null); setTokenDialog(null); setProviderDialog(null); focusDetail.current = accountId; admin.select(accountId);
  };
  const back = () => { setTokenDialog(null); setProviderDialog(null); returnTo.current = detail?.accountId ?? null; admin.closeDetail(); };

  const created = (accountId: AccountId) => {
    setNotice(t("accountAdmin.create.done", { id: accountId }));
    admin.settle(accountId);
  };
  const disabled = (result: AccountDisableResult) => {
    const values = { id: result.account.accountId, tokens: result.revokedTokens, sessions: result.reclaimedSessions };
    setNotice([
      t(result.changed ? "accountAdmin.disable.done" : "accountAdmin.disable.unchanged", values),
      result.sessionsRemaining ? t("accountAdmin.disable.remaining") : "",
    ].filter(Boolean).join(" "));
    setRemaining(current => {
      const next = new Set(current);
      if (result.sessionsRemaining) next.add(result.account.accountId); else next.delete(result.account.accountId);
      return next;
    });
    admin.settle(result.account.accountId);
  };
  const openToken = (dialog: TokenDialogRequest, trigger: HTMLElement) => {
    setNotice(null);
    openings.current += 1;
    tokenTrigger.current = trigger;
    setTokenDialog({ ...dialog, opening: openings.current } as TokenDialog);
  };
  const closeToken = (opening: number) => setTokenDialog(current => (current?.opening === opening ? null : current));
  /**
   * The user closed a token dialog. After an attempt whose outcome this view
   * never learned, the shown token metadata may be stale: re-read it, without
   * sending any mutation and only while authority still holds.
   */
  const abandonToken = (opening: number, unresolved: boolean) => {
    closeToken(opening);
    if (unresolved && !signInOwnsFocus.current) admin.revalidate();
  };
  /** This session's own recovery ended it: `confirmed` only for a validated receipt or an answer stating the commit. */
  const selfRecoveryEnded = useCallback((confirmed: boolean) => {
    // Otherwise the sign-in screen says the outcome is unknown, which is neither a success nor an ordinary expiry.
    signInOwnsFocus.current = true;
    onSessionLost(confirmed ? "accountAdmin.provider.selfRecovered" : "accountAdmin.provider.selfRecoverUncertain");
  }, [onSessionLost]);
  // A page restored from history may show metadata older than an attempt dropped when it was hidden: re-read it, reads
  // only, and never on a fresh load. After this session's own recovery was abandoned with an unknown outcome, a lost
  // session met by this re-read may be that recovery's commit; the hint is consumed here whatever the re-read meets.
  const { revalidate } = admin;
  useEffect(() => {
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const recovering = selfRecoveryUnknown.current;
      selfRecoveryUnknown.current = false;
      if (signInOwnsFocus.current) return;
      revalidate(recovering ? { onUnauthenticated: () => selfRecoveryEnded(false) } : undefined);
    };
    window.addEventListener("pageshow", show);
    return () => window.removeEventListener("pageshow", show);
  }, [revalidate, selfRecoveryEnded]);
  // The notice names only the account and token IDs, never the token.
  const tokenIssued = (receipt: AccountTokenReceipt, delivered: boolean) => {
    setNotice(t(delivered ? "accountAdmin.tokenIssue.issued" : "accountAdmin.tokenIssue.receiptNotice", { id: receipt.accountId, tokenId: receipt.tokenId }));
    admin.settle(receipt.accountId);
  };
  const tokenRevoked = (result: AccountTokenRevokeResult) => {
    setNotice(t(result.changed ? "accountAdmin.tokenRevoke.done" : "accountAdmin.tokenRevoke.unchanged", { id: result.accountId, tokenId: result.tokenId }));
    admin.settle(result.accountId);
  };
  const openProvider = (action: ProviderAction, accountId: AccountId, trigger: HTMLElement) => {
    setNotice(null);
    openings.current += 1;
    providerTrigger.current = trigger;
    setProviderDialog({ opening: openings.current, action, accountId });
  };
  /**
   * As for a token dialog: closing after an attempt whose outcome was never
   * learned re-reads the account, reads only. After a recovery of one's own
   * account, a lost session met by that re-read may be the recovery's own
   * commit: the sign-in screen says the outcome is unknown, never that the
   * password changed. Any other read reports a lost session as usual.
   */
  const closeProvider = (opening: number, unresolved: boolean, recoveringSelf: boolean) => {
    setProviderDialog(current => (current?.opening === opening ? null : current));
    if (!unresolved || signInOwnsFocus.current) return;
    admin.revalidate(recoveringSelf ? { onUnauthenticated: () => selfRecoveryEnded(false) } : undefined);
  };
  /**
   * The page was hidden: the dialog already emptied its passwords and abandoned any running attempt. Nothing is sent
   * or read now; the restored page re-reads. Only this session's own recovery leaves the hint, and only when an attempt
   * was running or its outcome was never learned: another account's recovery, a setup or no attempt leave none.
   */
  const hideProvider = (opening: number, outcomeUnknown: boolean, recoveringSelf: boolean) => {
    setProviderDialog(current => (current?.opening === opening ? null : current));
    if (outcomeUnknown && recoveringSelf) selfRecoveryUnknown.current = true;
  };
  // The notice names the account only: never the email, the name or the password.
  const providerDone = (action: ProviderAction, receipt: AccountProviderReceipt, factors: RecoveryFactors | null) => {
    setNotice(t(action === "enroll" ? "accountAdmin.provider.enrolled" : factors === "reset" ? "accountAdmin.provider.recoveredReset" : "accountAdmin.provider.recovered",
      { id: receipt.accountId }));
    admin.settle(receipt.accountId);
  };
  const adminChanged = (result: RoleChangeResult) => {
    const key = result.granted
      ? (result.changed ? "accountAdmin.admin.granted" : "accountAdmin.admin.grantedUnchanged")
      : (result.changed ? "accountAdmin.admin.revoked" : "accountAdmin.admin.revokedUnchanged");
    setNotice(t(key, { id: result.accountId }));
    admin.settle(result.accountId);
  };

  return (
    <section aria-labelledby="accounts-heading" className="grid gap-5" data-account-administration>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <h2 id="accounts-heading" ref={heading} tabIndex={-1} className="text-lg font-semibold outline-none" data-accounts-focus>{t("accountAdmin.title")}</h2>
          {access !== "disabled" && <p className="max-w-prose text-sm text-muted-foreground">{t("accountAdmin.intro")}{currentAccountId !== null && ` ${t("accountAdmin.introOwn")}`}</p>}
        </div>
        {refreshes && <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={refusal ? reload : admin.refresh} disabled={access === "pending" && list.phase === "loading"}>
            <RefreshCw aria-hidden />{t("accountAdmin.refresh")}
          </Button>
          {offers && <Button ref={createTrigger} type="button" onClick={() => { setNotice(null); openings.current += 1; setCreating(openings.current); }} disabled={!allowed}
            aria-describedby={allowed ? undefined : "accounts-create-unavailable"}>
            <Plus aria-hidden />{t("accountAdmin.create.open")}
          </Button>}
        </div>}
        {offers && !allowed && <p id="accounts-create-unavailable" className="w-full text-xs text-muted-foreground">{t(access === "pending" ? "accountAdmin.create.pending" : "accountAdmin.create.unavailable")}</p>}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true" className="empty:hidden">
        {allowed && notice && <Alert variant="success" role="presentation" data-account-notice><AlertDescription className="break-words">{notice}</AlertDescription></Alert>}
      </div>
      {refusal === "disabled" ? <AccountsNotEnabled access={credential.kind} /> : refusal ? (
        <AdminRefusal access={refusal} onRetry={reload}>
          {lostAfterSave && (
            <span className="max-w-prose font-medium" data-saved-before-loss={lostAfterSave}>
              {t(lostAfterSave === "selfRevoked" ? "accountAdmin.admin.selfRevoked" : "accountRoles.savedBeforeLoss")}
            </span>
          )}
        </AdminRefusal>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
          <AccountList
            ref={listHeading}
            className={detail ? "hidden lg:grid" : undefined}
            list={list}
            selectedId={detail?.accountId ?? null}
            hasPrevious={admin.hasPrevious}
            hasNext={admin.hasNext}
            onSelect={select}
            onPrevious={() => { setNotice(null); admin.previousPage(); }}
            onNext={() => { setNotice(null); admin.nextPage(); }}
          />
          {detail ? (
            <AccountDetailPanel
              ref={detailHeading}
              detail={detail}
              isSelf={detail.accountId === currentAccountId}
              onBack={back}
              backClassName="lg:hidden"
              onManageProject={onManageProject}
              onRevokeToken={detail.account?.kind === "agent" ? (token, trigger) => openToken({ action: "revoke", accountId: detail.accountId, token }, trigger) : undefined}
              tokenActions={detail.account?.kind === "agent" ? (
                <AgentTokenActions account={detail.account}
                  onIssue={(replacing, trigger) => openToken({ action: "issue", accountId: detail.accountId, replacing }, trigger)} />
              ) : null}
              actions={detail.account ? (
                <>
                  <ProviderCredentialActions account={detail.account} isSelf={detail.account.accountId === currentAccountId}
                    onOpen={(action, trigger) => openProvider(action, detail.accountId, trigger)} />
                  <AdminRoleControl
                    key={`admin:${detail.account.accountId}`}
                    account={detail.account}
                    isSelf={detail.account.accountId === currentAccountId}
                    admin={admin}
                    returnFocus={trigger => restoreFocus(trigger, detailHeading.current)}
                    onChanged={adminChanged}
                    onSavedBeforeLoss={self => setLostAfterSave(self ? "selfRevoked" : "saved")}
                    onReauthenticate={onReauthenticate}
                  />
                  {(detail.account.status === "active" || remaining.has(detail.account.accountId)) && (
                    <DisableAccount
                      key={detail.account.accountId}
                      account={detail.account}
                      isSelf={detail.account.accountId === currentAccountId}
                      admin={admin}
                      returnFocus={trigger => restoreFocus(trigger, detailHeading.current)}
                      onDisabled={disabled}
                      onSelfDisabled={confirmed => {
                        signInOwnsFocus.current = true;
                        onSessionLost(confirmed ? "accountAdmin.selfDisabled" : "accountAdmin.selfDisableUncertain");
                      }}
                      onReauthenticate={onReauthenticate}
                    />
                  )}
                </>
              ) : null}
            />
          ) : (
            <div className="hidden lg:block"><ViewEmpty title={t("accountAdmin.detail.choose")} /></div>
          )}
        </div>
      )}
      {allowed && creating !== null && (
        <CreateAccountDialog
          key={creating}
          admin={admin}
          onClose={() => { const opening = creating; setCreating(current => (current === opening ? null : current)); }}
          returnFocus={() => restoreFocus(createTrigger.current)}
          onCreated={created}
          onReauthenticate={onReauthenticate}
        />
      )}
      {/* Only while authority holds and the same account is open: anything else unmounts it, and its token with it. */}
      {allowed && tokenDialog && detail?.accountId === tokenDialog.accountId && (tokenDialog.action === "issue" ? (
        <IssueTokenDialog
          key={tokenDialog.opening}
          accountId={tokenDialog.accountId}
          replacing={tokenDialog.replacing}
          admin={admin}
          onClose={unresolved => abandonToken(tokenDialog.opening, unresolved)}
          returnFocus={() => restoreFocus(tokenTrigger.current, detailHeading.current)}
          onIssued={tokenIssued}
          onSavedBeforeLoss={() => setLostAfterSave("saved")}
          onReauthenticate={onReauthenticate}
        />
      ) : (
        <RevokeTokenDialog
          key={tokenDialog.opening}
          accountId={tokenDialog.accountId}
          token={tokenDialog.token}
          admin={admin}
          onClose={unresolved => abandonToken(tokenDialog.opening, unresolved)}
          // A completed revocation re-reads the detail, which removes the token's revoke button.
          returnFocus={completed => restoreFocus(completed ? null : tokenTrigger.current, detailHeading.current)}
          onRevoked={tokenRevoked}
          onSavedBeforeLoss={() => setLostAfterSave("saved")}
          onReauthenticate={onReauthenticate}
        />
      ))}
      {/* Only while authority holds and the same account is open: anything else unmounts it, and any typed password with it. */}
      {allowed && providerDialog && detail?.accountId === providerDialog.accountId && (
        <ProviderCredentialDialog
          key={providerDialog.opening}
          action={providerDialog.action}
          accountId={providerDialog.accountId}
          isSelf={providerDialog.accountId === currentAccountId}
          admin={admin}
          onClose={unresolved => closeProvider(providerDialog.opening, unresolved,
            providerDialog.action === "recover" && providerDialog.accountId === currentAccountId)}
          onHidden={outcomeUnknown => hideProvider(providerDialog.opening, outcomeUnknown,
            providerDialog.action === "recover" && providerDialog.accountId === currentAccountId)}
          returnFocus={() => restoreFocus(providerTrigger.current, detailHeading.current)}
          onDone={providerDone}
          onSelfRecovered={selfRecoveryEnded}
          onSavedBeforeLoss={() => setLostAfterSave("saved")}
          onReauthenticate={onReauthenticate}
        />
      )}
    </section>
  );
}

/**
 * Create one empty account. One intent key per opened dialog and kind: an
 * explicit retry after an unknown outcome reuses it, so the server replays
 * instead of creating twice. Changing the kind is a different intent.
 */
function CreateAccountDialog({ admin, onClose, returnFocus, onCreated, onReauthenticate }: {
  admin: Administration;
  onClose: () => void;
  returnFocus: () => void;
  onCreated: (accountId: AccountId) => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const [kind, setKind] = useState<AccountKind>("human");
  const [key, setKey] = useState(newIntentKey);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<OperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  const group = useId();
  /** An answer that arrives after this dialog closed (a refusal, a reset or leaving the view) is never applied. */
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const choose = (next: AccountKind) => {
    if (next === kind || pending) return;
    setKind(next); setKey(newIntentKey()); setError(null); setAttempted(false);
  };
  const submit = async () => {
    if (pending) return;
    setPending(true); setError(null);
    const result = await admin.mutate((operations, signal) => operations.create({ kind }, key, signal));
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") { onClose(); onCreated(result.value.account.accountId); return; }
    if (result.outcome === "refused" || result.outcome === "discarded") { onClose(); return; }
    setAttempted(true);
    setError(result.error);
  };
  const uncertain = attempted && mayHaveTakenEffect(error);

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent closeLabel={t("common.close")} className="sm:max-w-lg" onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle>{t("accountAdmin.create.title")}</DialogTitle>
          <DialogDescription>{t("accountAdmin.create.description")}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
          <fieldset className="grid gap-2" disabled={pending}>
            <legend className="mb-1 text-sm font-medium">{t("accountAdmin.create.kind")}</legend>
            {(["human", "agent"] as const).map(option => (
              <label key={option} className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 text-sm has-[:checked]:border-primary has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50">
                <input type="radio" name={group} value={option} checked={kind === option} onChange={() => choose(option)} className="mt-1" aria-describedby={`${group}-${option}`} />
                <span className="grid gap-0.5">
                  <span className="font-medium">{t(`accountAdmin.kind.${option}`)}</span>
                  <span id={`${group}-${option}`} className="text-xs text-muted-foreground">{t(`accountAdmin.create.${option}Help`)}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {error && <AttemptError error={error} onReauthenticate={onReauthenticate} />}
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="outline" disabled={pending}>{t("common.cancel")}</Button></DialogClose>
            <Button type="submit" disabled={pending}>
              {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Plus aria-hidden />}
              {t(uncertain ? "accountAdmin.retrySame" : "accountAdmin.create.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Disable the selected account after an explicit confirmation naming its
 * exact ID. The request is bound to the ID captured when the dialog opened,
 * never to a later selection. One key per opened dialog; an explicit retry of
 * an uncertain attempt reuses it, and a further cleanup uses a new one.
 */
function DisableAccount({ account, isSelf, admin, returnFocus, onDisabled, onSelfDisabled, onReauthenticate }: {
  account: AccountDetail;
  isSelf: boolean;
  admin: Administration;
  /** Focus the trigger when given and still usable, else the nearest surviving heading. */
  returnFocus: (trigger: HTMLElement | null) => void;
  onDisabled: (result: AccountDisableResult) => void;
  /** This session's own account: `confirmed` only when the answer proves the disable took effect. */
  onSelfDisabled: (confirmed: boolean) => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<AccountId>(account.accountId);
  const [key, setKey] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<OperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  /** A completed disable re-reads the detail, which removes this trigger; focus then belongs on the detail heading. */
  const completed = useRef(false);
  const inputId = useId();
  const cleanup = account.status === "disabled";
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const openDialog = () => {
    completed.current = false;
    setTarget(account.accountId); setKey(newIntentKey()); setTyped(""); setError(null); setAttempted(false); setOpen(true);
  };
  const submit = async () => {
    if (pending || !key || typed !== target) return;
    setPending(true); setError(null);
    const result = await admin.mutate(
      (operations, signal) => operations.disable(target, key, signal),
      // A self-disable can commit and then lose this session before the answer is released. A lost session with an
      // unknown effect also ends here, as an uncertain outcome; a mere permission refusal does so only when the
      // effect is stated, otherwise it is an ordinary refusal of an unchanged session.
      cause => isSelf && ((isUnauthenticated(cause) && mayHaveTakenEffect(cause)) || (isForbidden(cause) && tookEffect(cause))),
    );
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") {
      completed.current = true;
      setOpen(false);
      // A released result names this account as disabled: the session ended with it.
      if (isSelf) { onSelfDisabled(true); return; }
      onDisabled(result.value);
      return;
    }
    if (result.outcome === "intercepted") { onSelfDisabled(tookEffect(result.error)); return; }
    if (result.outcome === "refused" || result.outcome === "discarded") { setOpen(false); return; }
    setAttempted(true);
    setError(result.error);
  };
  const uncertain = attempted && mayHaveTakenEffect(error);

  return (
    <div className="grid gap-2 border-t border-border pt-4">
      <p className="max-w-prose text-xs text-muted-foreground">{t(cleanup ? "accountAdmin.disable.cleanupHelp" : "accountAdmin.disable.help")}</p>
      <Button ref={trigger} type="button" variant="destructive" className="w-fit" onClick={openDialog}>
        <Ban aria-hidden />{t(cleanup ? "accountAdmin.disable.continue" : "accountAdmin.disable.open")}
      </Button>
      <AlertDialog open={open} onOpenChange={next => { if (!next && !pending) setOpen(false); }}>
        <AlertDialogContent onCloseAutoFocus={event => {
          event.preventDefault();
          // The trigger disappears once the account is disabled, and with the detail after a refusal.
          returnFocus(completed.current ? null : trigger.current);
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("accountAdmin.disable.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("accountAdmin.disable.permanent")}</AlertDialogDescription>
          </AlertDialogHeader>
          <form className="grid gap-3 text-sm" onSubmit={event => { event.preventDefault(); void submit(); }}>
            <div className="grid gap-1">
              <span className="text-muted-foreground">{t("accountAdmin.disable.target")}</span>
              <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs" data-disable-target>{target}</code>
            </div>
            <ul className="grid list-disc gap-1 pl-5 text-muted-foreground">
              <li>{t("accountAdmin.disable.effects")}</li>
              <li>{t("accountAdmin.disable.lastAdmin")}</li>
            </ul>
            {isSelf && (
              <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{t("accountAdmin.disable.self")}</AlertDescription></Alert>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor={inputId}>{t("accountAdmin.disable.confirmLabel")}</Label>
              <Input id={inputId} value={typed} autoComplete="off" spellCheck={false} disabled={pending} onChange={event => setTyped(event.target.value)} />
            </div>
            {error && <AttemptError error={error} onReauthenticate={onReauthenticate} />}
            <AlertDialogFooter>
              <AlertDialogCancel type="button" disabled={pending}>{t("common.cancel")}</AlertDialogCancel>
              <Button type="submit" variant="destructive" disabled={pending || typed !== target}>
                {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Ban aria-hidden />}
                {t(uncertain ? "accountAdmin.retrySame" : "accountAdmin.disable.submit")}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * Grant or revoke the installation `admin` role of the open account after a
 * confirmation that names its exact ID. The request is bound to the ID, the
 * direction and the `adminRevision` captured when the dialog opened, never to
 * a later read. One key per opened dialog; only an explicit retry of that same
 * request reuses it. A revision conflict changes nothing: the user refreshes
 * the detail and decides again in a new dialog. The last active administrator
 * cannot lose the role here (only the local operator can). Revoking one's own
 * role with another administrator left commits, and the server then refuses
 * to release the answer: only that refusal, when it states the effect
 * committed, confirms the self-revocation. Such a refusal of any other change
 * says only that it was saved. A released change is reported like any other:
 * it proves the caller still had access when it was released.
 */
function AdminRoleControl({ account, isSelf, admin, returnFocus, onChanged, onSavedBeforeLoss, onReauthenticate }: {
  account: AccountDetail;
  isSelf: boolean;
  admin: Administration;
  /** Focus the trigger when given and still usable, else the nearest surviving heading. */
  returnFocus: (trigger: HTMLElement | null) => void;
  /** A released result, reported as saved: it proves the caller still had access when it was released. */
  onChanged: (result: RoleChangeResult) => void;
  /**
   * This control's own change committed and the release of its answer was
   * refused (403 or 404 stating the effect committed); `self` when it revoked
   * this session's own role. The refusal already unmounted this control.
   */
  onSavedBeforeLoss: (self: boolean) => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const holds = account.roles.installation.includes("admin");
  const [request, setRequest] = useState<{ accountId: AccountId; expectedRevision: RoleRevision; grant: boolean; key: string } | null>(null);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<OperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const completed = useRef(false);
  const inputId = useId();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // Only an active human can be given the role; a holder can always lose it.
  const grantable = !holds && account.kind === "human" && account.status === "active";
  if (!holds && !grantable) {
    return account.kind === "agent"
      ? <p className="border-t border-border pt-4 text-xs text-muted-foreground" data-admin-role-note>{t("accountAdmin.admin.humanOnly")}</p>
      : null;
  }

  const openDialog = () => {
    completed.current = false;
    setRequest({ accountId: account.accountId, expectedRevision: account.adminRevision, grant: !holds, key: newIntentKey() });
    setTyped(""); setError(null); setAttempted(false);
  };
  const close = () => setRequest(null);
  const submit = async () => {
    if (!request || pending || typed !== request.accountId) return;
    setPending(true); setError(null);
    const input = { accountId: request.accountId, expectedRevision: request.expectedRevision };
    const result = await admin.mutate((operations, signal) => (request.grant
      ? operations.grantAdmin(input, request.key, signal)
      : operations.revokeAdmin(input, request.key, signal)));
    // The refusal cleared the detail and unmounted this control; the surface keeps the confirmation. Only this attempt's
    // own refusal stating a committed effect counts: never a discarded answer, an unknown outcome or one that did not start.
    if (result.outcome === "refused" && (isForbidden(result.error) || isResourceHidden(result.error)) && tookEffect(result.error)) {
      onSavedBeforeLoss(isSelf && !request.grant);
    }
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") {
      completed.current = true;
      close();
      onChanged(result.value);
      return;
    }
    if (result.outcome === "refused" || result.outcome === "discarded") { close(); return; }
    setAttempted(true);
    setError(result.error);
  };
  const conflictRefresh = () => { completed.current = true; close(); admin.refresh(); };
  const uncertain = attempted && mayHaveTakenEffect(error);
  const grant = request?.grant ?? !holds;

  return (
    <div className="grid gap-2 border-t border-border pt-4" data-admin-role>
      <h4 className="text-sm font-semibold">{t("accountAdmin.admin.heading")}</h4>
      <p className="max-w-prose text-xs text-muted-foreground">{t("accountAdmin.admin.help")}</p>
      <Button ref={trigger} type="button" variant={holds ? "outline" : "secondary"} className="w-fit" onClick={openDialog}>
        {holds ? <ShieldMinus aria-hidden /> : <ShieldCheck aria-hidden />}{t(holds ? "accountAdmin.admin.revoke" : "accountAdmin.admin.grant")}
      </Button>
      <AlertDialog open={request !== null} onOpenChange={next => { if (!next && !pending) close(); }}>
        <AlertDialogContent onCloseAutoFocus={event => {
          event.preventDefault();
          returnFocus(completed.current ? null : trigger.current);
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t(grant ? "accountAdmin.admin.grantTitle" : "accountAdmin.admin.revokeTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t(grant ? "accountAdmin.admin.grantEffects" : "accountAdmin.admin.revokeEffects")}</AlertDialogDescription>
          </AlertDialogHeader>
          {request && (
            <form className="grid gap-3 text-sm" onSubmit={event => { event.preventDefault(); void submit(); }}>
              <div className="grid gap-1">
                <span className="text-muted-foreground">{t("accountRoles.target.account")}</span>
                <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs" data-admin-role-target>{request.accountId}</code>
              </div>
              {!grant && <p className="text-muted-foreground">{t("accountAdmin.admin.lastAdminRule")}</p>}
              {isSelf && !grant && (
                <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{t("accountAdmin.admin.self")}</AlertDescription></Alert>
              )}
              <div className="grid gap-1.5">
                <Label htmlFor={inputId}>{t("accountRoles.confirmLabel")}</Label>
                <Input id={inputId} value={typed} autoComplete="off" spellCheck={false} disabled={pending} onChange={event => setTyped(event.target.value)} />
              </div>
              {error && (
                <AttemptError error={error} onReauthenticate={onReauthenticate} onConflictRefresh={conflictRefresh}
                  message={isLastAdmin(error) ? t("accountAdmin.admin.lastAdmin")
                    : error?.reason === "invalid_role_recipient" ? t("accountAdmin.admin.humanOnly") : describeRoleChangeError(t, error)} />
              )}
              <AlertDialogFooter>
                <AlertDialogCancel type="button" disabled={pending}>{t("common.cancel")}</AlertDialogCancel>
                <Button type="submit" variant={grant ? "default" : "destructive"} disabled={pending || typed !== request.accountId || isRevisionConflict(error)}>
                  {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : grant ? <ShieldCheck aria-hidden /> : <ShieldMinus aria-hidden />}
                  {t(uncertain ? "accountAdmin.retrySame" : grant ? "accountAdmin.admin.grantSubmit" : "accountAdmin.admin.revokeSubmit")}
                </Button>
              </AlertDialogFooter>
            </form>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Above the tokens of an agent: the issue (or replacement) trigger, or why an account cannot be given one. */
function AgentTokenActions({ account, onIssue }: {
  account: AccountDetail;
  /** `replacing` when the detail shows an active token; the dialog says either way that any active token is replaced. */
  onIssue: (replacing: boolean, trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  const replacing = account.tokens.some(token => token.status === "active");
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" data-token-issue>
      {account.status === "active" ? (
        <>
          <Button type="button" variant="secondary" onClick={event => onIssue(replacing, event.currentTarget)}>
            <KeyRound aria-hidden />{t(replacing ? "accountAdmin.tokenIssue.replace" : "accountAdmin.tokenIssue.open")}
          </Button>
          <p className="min-w-0 max-w-prose grow basis-56 text-xs text-muted-foreground">{t("accountAdmin.tokenIssue.help")}</p>
        </>
      ) : (
        <p className="max-w-prose text-xs text-muted-foreground" data-token-issue-note>{t("accountAdmin.tokenIssue.disabled")}</p>
      )}
    </div>
  );
}

/** What one issue answer delivered: the token, once, or only the receipt of an earlier delivery (`token: null`). */
interface IssueOutcome { receipt: AccountTokenReceipt; token: string | null }
const sameIssueInput = (left: AccountTokenIssueInput, right: AccountTokenIssueInput) =>
  left.accountId === right.accountId && left.label === right.label && left.expiresAt === right.expiresAt;

/**
 * Issue the agent token of one account, replacing its active one, after an
 * explicit confirmation. The request is bound to the account captured when
 * the dialog opened. One intent key per opened dialog and set of fields:
 * changing the label or the expiry is a different intent with a new key, and
 * only an explicit retry of an uncertain attempt reuses the key, with the
 * exact input first sent under it (never recomputed from the fields, so a
 * passed expiry or another time zone cannot change it). While the controller
 * retains the result such a retry returns at most the receipt; if the first
 * request never reached it, or its record expired, the retry issues a token
 * and replaces whichever one is active then. An answer that the same request
 * is still running keeps that exact input and key for the retry. The dialog
 * also offers a deliberate new replacement (a new key, the fields checked
 * again). The same retry is no longer offered once the controller can never
 * answer it with the original outcome: it no longer knows that outcome, or it
 * refused the retry itself (a passed expiry, a disabled account, a key
 * conflict). Only the new replacement remains, and nothing then says the
 * original attempt had no effect.
 *
 * Closing the dialog after an attempt whose outcome it never learned re-reads
 * the account, so its token metadata shows what happened. A change committed
 * before the refusal of its answer is reported, after the refusal, only as
 * saved, without the account, the token ID or the token.
 *
 * The delivered token lives only in this component's state, shown in one
 * transient success view: never in a URL, storage, a notice, a log or the
 * clipboard unless the user copies it. Closing the dialog, a refusal or
 * restart, another selection, leaving the view and hiding the page (so a
 * restored history entry cannot show it again) unmount it with the token. An
 * answer that arrives after that is discarded.
 */
function IssueTokenDialog({ accountId, replacing, admin, onClose, returnFocus, onIssued, onSavedBeforeLoss, onReauthenticate }: {
  accountId: AccountId;
  replacing: boolean;
  admin: Administration;
  /** `unresolved` when the user closed it after an attempt whose outcome it never learned; never for a refusal or a discarded answer. */
  onClose: (unresolved: boolean) => void;
  returnFocus: () => void;
  /** A released answer: `delivered` when it carried the token. Never given the token. */
  onIssued: (receipt: AccountTokenReceipt, delivered: boolean) => void;
  /** This dialog's own issue committed and the release of its answer was refused (403 or 404 stating the effect committed). */
  onSavedBeforeLoss: () => void;
  onReauthenticate: () => void;
}) {
  const { t, locale } = useI18n();
  const [label, setLabel] = useState("");
  const [expiry, setExpiry] = useState("");
  const [expiryInvalid, setExpiryInvalid] = useState(false);
  const [key, setKey] = useState(newIntentKey);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<OperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [outcome, setOutcome] = useState<IssueOutcome | null>(null);
  /**
   * The exact input last sent under `key`; `uncertain` when an attempt with it
   * may have taken effect or is still running, and `retryable` when the same
   * request can still be answered with that outcome. While both hold,
   * submitting is the explicit retry of that input; while only `uncertain`
   * holds, a deliberate new replacement is the one way on. Any edit or new
   * replacement drops it with the key.
   */
  const [sent, setSent] = useState<{ input: AccountTokenIssueInput; uncertain: boolean; retryable: boolean } | null>(null);
  /** A token may be active when the next request runs: one was shown at opening, or an attempt here may have issued one. */
  const [replaces, setReplaces] = useState(replacing);
  const [copy, setCopy] = useState<"copied" | "failed" | null>(null);
  const ids = useId();
  /** An attempt in this dialog may have taken effect and no released answer followed it: closing re-reads the account. */
  const unresolved = useRef(false);
  const replacementButton = useRef<HTMLButtonElement>(null);
  /** Focus the new replacement once it is the only way on: the submit button that held focus is gone. */
  const focusReplacement = useRef(false);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const labelInput = useRef<HTMLInputElement>(null);
  const expiryInput = useRef<HTMLInputElement>(null);
  /** Focus the form's first field once the form is back after a result or an uncertain attempt. */
  const focusForm = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);

  // A hidden page may be kept for Back and Forward: drop the token (and the dialog) before it is stored.
  useEffect(() => {
    const hide = () => flushSync(() => { setOutcome(null); closeRef.current(false); });
    window.addEventListener("pagehide", hide);
    return () => window.removeEventListener("pagehide", hide);
  }, []);
  useEffect(() => {
    if (outcome) { resultHeading.current?.focus(); return; }
    if (focusForm.current) { focusForm.current = false; labelInput.current?.focus(); return; }
    if (focusReplacement.current) { focusReplacement.current = false; replacementButton.current?.focus(); }
  }, [outcome, attempted, sent]);

  const labelProblem = tokenLabelProblem(label);
  const uncertain = attempted && mayHaveTakenEffect(error);
  /** Submitting retries the input already sent under this key: an attempt with it may have taken effect. */
  const retrying = sent?.uncertain === true && sent.retryable;
  /** The same request can no longer be answered with its original outcome: only a deliberate new replacement remains. */
  const stranded = sent?.uncertain === true && !sent.retryable;
  /** Any change of a field is a new intent: a new key, and no earlier attempt to retry. */
  const edit = (apply: () => void) => {
    if (pending) return;
    apply();
    setKey(newIntentKey()); setSent(null); setError(null); setAttempted(false); setExpiryInvalid(false);
  };
  /** A deliberate new replacement: a new key, the same fields checked again, sent only when the user submits again. */
  const newReplacement = () => {
    if (pending) return;
    focusForm.current = true;
    setOutcome(null); setCopy(null); setKey(newIntentKey()); setSent(null); setError(null); setAttempted(false);
  };
  const close = () => { setOutcome(null); onClose(unresolved.current); };

  const submit = async () => {
    if (pending || outcome || labelProblem || stranded) return;
    let input: AccountTokenIssueInput;
    let requestKey = key;
    const retry = retrying && sent ? sent.input : null;
    if (retry) {
      // The explicit retry: exactly what was sent, so a retained receipt can still answer it. A date being typed in the
      // field is not part of it and does not block it.
      input = retry;
    } else {
      // A partly typed date reads as an empty value: it is never taken for "no expiry", nor for the field left unchanged.
      if (expiryInput.current?.validity.badInput) { setExpiryInvalid(true); expiryInput.current.focus(); return; }
      const trimmed = label.trim();
      let expiresAt: string | undefined;
      if (expiry) {
        const instant = localInstant(expiry);
        if (!instant || Date.parse(instant) <= Date.now()) { setExpiryInvalid(true); expiryInput.current?.focus(); return; }
        expiresAt = instant;
      }
      input = { accountId, ...(trimmed ? { label: trimmed } : {}), ...(expiresAt ? { expiresAt } : {}) };
      // One key never carries two inputs: the same fields can give another instant after a time zone change.
      if (sent && !sameIssueInput(sent.input, input)) { requestKey = newIntentKey(); setKey(requestKey); }
    }
    const request = input;
    setPending(true); setError(null);
    const result = await admin.mutate((operations, signal) => (retry
      ? operations.retryTokenIssue(request, requestKey, signal)
      : operations.issueToken(request, requestKey, signal)));
    // The refusal cleared the detail and unmounted this dialog; the surface keeps the confirmation. Only this attempt's own
    // refusal stating a committed effect counts: never a discarded answer, an unknown outcome or one that did not start.
    if (result.outcome === "refused" && (isForbidden(result.error) || isResourceHidden(result.error)) && tookEffect(result.error)) onSavedBeforeLoss();
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") {
      const receipt: AccountTokenReceipt = { accountId: result.value.accountId, tokenId: result.value.tokenId, expiresAt: result.value.expiresAt };
      const token = deliversToken(result.value) ? result.value.token : null;
      unresolved.current = false;
      setSent(null); setReplaces(true);
      setOutcome({ receipt, token });
      onIssued(receipt, token !== null);
      return;
    }
    if (result.outcome === "refused" || result.outcome === "discarded") { onClose(false); return; }
    const failure = result.error;
    // The same key is still running: its outcome is open, and only that exact request can learn it.
    const running = isRequestInProgress(failure);
    const mayHave = running || mayHaveTakenEffect(failure);
    const uncertainNow = retry !== null || mayHave;
    // The controller no longer knows the original outcome, or refused this retry itself: asking again gets the same answer.
    const retryable = uncertainNow && failure?.reason !== "previous_attempt_outcome_unknown"
      && (failure === null || mayHave || failure.retry === "retry" || failure.retry === "reauthenticate");
    setSent({ input: request, uncertain: uncertainNow, retryable });
    if (uncertainNow) { unresolved.current = true; setReplaces(true); }
    if (uncertainNow && !retryable) focusReplacement.current = true;
    setAttempted(true);
    setError(failure);
  };
  const copyToken = async () => {
    const token = outcome?.token;
    if (!token) return;
    try {
      if (typeof navigator.clipboard?.writeText !== "function") throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(token);
      if (alive.current) setCopy("copied");
    } catch {
      if (alive.current) setCopy("failed");
    }
  };
  const message = !error ? undefined
    : stranded ? (error.reason === "previous_attempt_outcome_unknown" ? t("accountAdmin.tokenIssue.previousUnknown")
      : t("accountAdmin.tokenIssue.retryRefused", { reason: error.reason }))
    : isRequestInProgress(error) ? t("accountAdmin.tokenIssue.inProgress")
    : isLoginStale(error) || error.reason === "idempotency_conflict" ? undefined
    : uncertain ? t("accountAdmin.tokenIssue.uncertain") : describeTokenError(t, error);
  const expiryText = (expiresAt: string | null | undefined) => (expiresAt
    ? t("accountAdmin.token.expires", { at: formatInstant(locale, expiresAt) }) : t("accountAdmin.token.noExpiry"));
  const metadata = (receipt: AccountTokenReceipt) => (
    <p className="grid gap-0.5 text-xs text-muted-foreground">
      <span className="break-all font-mono" data-token-result-id>{t("accountAdmin.token.id", { id: receipt.tokenId })}</span>
      <span>{expiryText(receipt.expiresAt)}</span>
    </p>
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
      <DialogContent closeLabel={t("common.close")} className="sm:max-w-lg" data-token-issue-dialog
        onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}
        // A click beside the dialog must not throw away a token shown once; Escape, Close and Done still close it.
        onInteractOutside={event => { if (outcome?.token) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{t("accountAdmin.tokenIssue.title")}</DialogTitle>
          <DialogDescription>{t("accountAdmin.tokenIssue.description")}</DialogDescription>
        </DialogHeader>
        {outcome?.token ? (
          <div className="grid gap-3" data-token-secret-view>
            <h3 ref={resultHeading} tabIndex={-1} className="text-base font-semibold outline-none">{t("accountAdmin.tokenIssue.secretHeading")}</h3>
            <Alert variant="warning" role="note">
              <AlertTriangle aria-hidden />
              <AlertDescription className="max-w-prose">{t("accountAdmin.tokenIssue.secretHelp")}</AlertDescription>
            </Alert>
            <div className="grid gap-1.5">
              <Label htmlFor={`${ids}-secret`}>{t("accountAdmin.tokenIssue.secretLabel", { id: outcome.receipt.accountId })}</Label>
              {/* Read-only text the user selects and copies; nothing selects or copies it on its own. */}
              <textarea id={`${ids}-secret`} readOnly rows={3} value={outcome.token} data-token-secret
                autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
                className="w-full min-w-0 resize-none break-all rounded-lg border border-input bg-muted px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50" />
            </div>
            <Button type="button" size="lg" className="w-full" onClick={() => { void copyToken(); }}><Copy aria-hidden />{t("accountAdmin.tokenIssue.copy")}</Button>
            <p role="status" aria-live="polite" className="text-xs empty:hidden" data-token-copy={copy ?? undefined}>
              {copy && t(copy === "copied" ? "accountAdmin.tokenIssue.copied" : "accountAdmin.tokenIssue.copyFailed")}
            </p>
            {metadata(outcome.receipt)}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>{t("accountAdmin.tokenIssue.finish")}</Button>
            </DialogFooter>
          </div>
        ) : outcome ? (
          <div className="grid gap-3" data-token-receipt-view>
            <h3 ref={resultHeading} tabIndex={-1} className="text-base font-semibold outline-none">{t("accountAdmin.tokenIssue.receiptTitle")}</h3>
            <p className="max-w-prose text-sm text-muted-foreground">{t("accountAdmin.tokenIssue.receiptHelp")}</p>
            {metadata(outcome.receipt)}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>{t("common.close")}</Button>
              <Button type="button" onClick={newReplacement}><KeyRound aria-hidden />{t("accountAdmin.tokenIssue.newReplacement")}</Button>
            </DialogFooter>
          </div>
        ) : (
          <form className="grid gap-4 text-sm" onSubmit={event => { event.preventDefault(); void submit(); }} noValidate>
            <div className="grid gap-1">
              <span className="text-muted-foreground">{t("accountAdmin.tokenIssue.target")}</span>
              <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs" data-token-issue-target>{accountId}</code>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${ids}-label`}>{t("accountAdmin.tokenIssue.label")}</Label>
              <Input ref={labelInput} id={`${ids}-label`} value={label} placeholder={DEFAULT_TOKEN_LABEL} autoComplete="off" spellCheck={false} disabled={pending}
                aria-invalid={labelProblem ? true : undefined}
                aria-describedby={`${ids}-label-help${labelProblem ? ` ${ids}-label-problem` : ""}`}
                onChange={event => { const value = event.target.value; edit(() => setLabel(value)); }} />
              <p id={`${ids}-label-help`} className="text-xs text-muted-foreground">
                {t("accountAdmin.tokenIssue.labelHelp", { max: TOKEN_LABEL_MAX, fallback: DEFAULT_TOKEN_LABEL })}
              </p>
              {labelProblem && (
                <p id={`${ids}-label-problem`} className="text-xs text-destructive" data-token-label-problem={labelProblem}>
                  {t(labelProblem === "length" ? "accountAdmin.tokenIssue.labelLength" : "accountAdmin.tokenIssue.labelControl", { max: TOKEN_LABEL_MAX })}
                </p>
              )}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${ids}-expiry`}>{t("accountAdmin.tokenIssue.expiry")}</Label>
              <Input ref={expiryInput} id={`${ids}-expiry`} type="datetime-local" value={expiry} disabled={pending} className="w-fit max-w-full"
                aria-invalid={expiryInvalid ? true : undefined}
                aria-describedby={`${ids}-expiry-help${expiryInvalid ? ` ${ids}-expiry-problem` : ""}`}
                onChange={event => { const value = event.target.value; edit(() => setExpiry(value)); }} />
              <p id={`${ids}-expiry-help`} className="text-xs text-muted-foreground">{t("accountAdmin.tokenIssue.expiryHelp")}</p>
              {expiryInvalid && <p id={`${ids}-expiry-problem`} className="text-xs text-destructive" data-token-expiry-problem>{t("accountAdmin.tokenIssue.expiryInvalid")}</p>}
            </div>
            {error && <AttemptError error={error} onReauthenticate={onReauthenticate} message={message} />}
            {/* The fields may now read otherwise (a passed expiry, another time zone): this is what a retry sends. */}
            {retrying && sent && (
              <div className="grid gap-0.5 text-xs text-muted-foreground" data-token-retry-request>
                <p className="max-w-prose">{t("accountAdmin.tokenIssue.retryExact")}</p>
                <p className="break-words">{t("accountAdmin.tokenIssue.retryLabel", { label: sent.input.label ?? DEFAULT_TOKEN_LABEL })}</p>
                <p>{expiryText(sent.input.expiresAt)}</p>
              </div>
            )}
            <DialogFooter>
              <DialogClose asChild><Button type="button" variant="outline" disabled={pending}>{t("common.cancel")}</Button></DialogClose>
              {sent?.uncertain && (
                <Button ref={replacementButton} type="button" variant={stranded ? "default" : "outline"} disabled={pending} onClick={newReplacement}>
                  <KeyRound aria-hidden />{t("accountAdmin.tokenIssue.newReplacement")}
                </Button>
              )}
              {!stranded && (
                <Button type="submit" disabled={pending || labelProblem !== null}>
                  {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <KeyRound aria-hidden />}
                  {t(retrying ? "accountAdmin.retrySame" : replaces ? "accountAdmin.tokenIssue.replace" : "accountAdmin.tokenIssue.open")}
                </Button>
              )}
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Revoke one exact token of the open agent account after an explicit
 * confirmation naming its ID and label, as captured when the dialog opened:
 * never "the active token" at the time of sending. One key per opened dialog;
 * only an explicit retry of an uncertain or still running attempt reuses it,
 * and none is offered once the controller no longer knows the outcome of the
 * first one. `changed: false` reports a token that was already revoked.
 * Closing the dialog after an attempt whose outcome it never learned re-reads
 * the account. A revocation committed before the refusal of its answer is
 * reported, after the refusal, only as saved: it may have been a no-op.
 */
function RevokeTokenDialog({ accountId, token, admin, onClose, returnFocus, onRevoked, onSavedBeforeLoss, onReauthenticate }: {
  accountId: AccountId;
  token: AccountTokenSummary;
  admin: Administration;
  /** `unresolved` when the user closed it after an attempt whose outcome it never learned; never for a refusal or a discarded answer. */
  onClose: (unresolved: boolean) => void;
  /** `completed` when the revocation was released: its button is about to disappear with the re-read. */
  returnFocus: (completed: boolean) => void;
  onRevoked: (result: AccountTokenRevokeResult) => void;
  /** This dialog's own revocation committed and the release of its answer was refused (403 or 404 stating the effect committed). */
  onSavedBeforeLoss: () => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const [key] = useState(newIntentKey);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<OperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  const completed = useRef(false);
  /** An attempt in this dialog may have taken effect and no released answer followed it: closing re-reads the account. */
  const unresolved = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** The controller no longer knows the first attempt's outcome: the same key can never learn it. */
  const lostOutcome = error?.reason === "previous_attempt_outcome_unknown";
  const cancelButton = useRef<HTMLButtonElement>(null);
  // The submit button that held focus is disabled for good: Cancel, which re-reads the account, is the way on.
  useEffect(() => { if (lostOutcome) cancelButton.current?.focus(); }, [lostOutcome]);
  const submit = async () => {
    if (pending || isTokenNotFound(error) || lostOutcome) return;
    setPending(true); setError(null);
    const result = await admin.mutate((operations, signal) => operations.revokeToken({ accountId, tokenId: token.tokenId }, key, signal));
    // As for the admin role: only this attempt's own refusal stating a committed effect, reported without the token or account.
    if (result.outcome === "refused" && (isForbidden(result.error) || isResourceHidden(result.error)) && tookEffect(result.error)) onSavedBeforeLoss();
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") { completed.current = true; unresolved.current = false; onClose(false); onRevoked(result.value); return; }
    if (result.outcome === "refused" || result.outcome === "discarded") { onClose(false); return; }
    if (isRequestInProgress(result.error) || mayHaveTakenEffect(result.error)) unresolved.current = true;
    setAttempted(true);
    setError(result.error);
  };
  const uncertain = attempted && (mayHaveTakenEffect(error) || isRequestInProgress(error));

  return (
    <AlertDialog open onOpenChange={next => { if (!next && !pending) onClose(unresolved.current); }}>
      <AlertDialogContent data-token-revoke-dialog onCloseAutoFocus={event => { event.preventDefault(); returnFocus(completed.current); }}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("accountAdmin.tokenRevoke.title")}</AlertDialogTitle>
          <AlertDialogDescription>{t("accountAdmin.tokenRevoke.description")}</AlertDialogDescription>
        </AlertDialogHeader>
        <form className="grid gap-3 text-sm" onSubmit={event => { event.preventDefault(); void submit(); }}>
          <div className="grid gap-1">
            <span className="text-muted-foreground">{t("accountAdmin.tokenRevoke.target")}</span>
            <span className="min-w-0 break-words font-medium">{token.label || t("accountAdmin.token.noLabel")}</span>
            <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs" data-token-revoke-target>{token.tokenId}</code>
          </div>
          <div className="grid gap-1">
            <span className="text-muted-foreground">{t("accountRoles.target.account")}</span>
            <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs">{accountId}</code>
          </div>
          {error && (
            <AttemptError error={error} onReauthenticate={onReauthenticate}
              message={lostOutcome ? t("accountAdmin.tokenRevoke.previousUnknown")
                : isLoginStale(error) || isRequestInProgress(error) ? undefined : describeTokenError(t, error)} />
          )}
          <AlertDialogFooter>
            <AlertDialogCancel ref={cancelButton} type="button" disabled={pending}>{t("common.cancel")}</AlertDialogCancel>
            <Button type="submit" variant="destructive" disabled={pending || isTokenNotFound(error) || lostOutcome}>
              {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Ban aria-hidden />}
              {t(uncertain ? "accountAdmin.retrySame" : "accountAdmin.tokenRevoke.submit")}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
