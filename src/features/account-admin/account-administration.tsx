"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, Ban, LoaderCircle, Plus, RefreshCw, ShieldCheck, ShieldMinus } from "lucide-react";
import {
  isForbidden, isLastAdmin, isResourceHidden, isRevisionConflict, isUnauthenticated, mayHaveTakenEffect, newIntentKey, tookEffect,
  type AccountAdminCredential, type AccountDetail, type AccountDisableResult, type AccountId, type AccountKind, type AccountOperationError,
  type ProjectId, type RoleChangeResult, type RoleRevision,
} from "./account-admin-client";
import { AccountDetailPanel, AccountList, AdminRefusal, AttemptError, describeRoleChangeError, focusable } from "./account-admin-views";
import { useAccountAdministration, type AccountAdministration as Administration } from "./use-account-administration";

/** Account mode authenticates only with the same-origin HttpOnly session cookie. */
const SESSION_CREDENTIAL: AccountAdminCredential = Object.freeze({ kind: "session" });

/**
 * The Accounts view of the account-mode dashboard: a paged list, an explicit
 * detail, and the two mutations an installation administrator may perform.
 * Authority is the server's: the view renders what each answer proves and
 * never infers rights from the session. Leaving the view or changing the
 * session remounts it, which cancels reads and discards late answers. A
 * refusal from any answer, or a restart after one, also drops the notices
 * naming accounts, closes the create dialog and cancels pending mutations, so
 * nothing private or privileged outlives the authority that showed it.
 */
export function AccountAdministration({ currentAccountId, onSessionLost, onReauthenticate, onManageProject }: {
  /** The signed-in account; disabling it ends this session. */
  currentAccountId: string;
  /**
   * The session cookie stopped being valid. The optional notice key is shown
   * on the sign-in screen: a confirmed self-disable, or one whose outcome is
   * unknown because the session ended before the answer.
   */
  onSessionLost: (notice?: "accountAdmin.selfDisabled" | "accountAdmin.selfDisableUncertain") => void;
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
  const lost = useCallback(() => { signInOwnsFocus.current = true; onSessionLost(); }, [onSessionLost]);
  // Called synchronously with every refusal and restart: private transient state goes with the rows.
  const reset = useCallback(() => {
    setNotice(null);
    setRemaining(new Set());
    setCreating(null);
    focusDetail.current = null;
    returnTo.current = null;
  }, []);
  const admin = useAccountAdministration({ credential: SESSION_CREDENTIAL, onUnauthenticated: lost, onAuthorityReset: reset });

  const { access, list, detail } = admin;
  const allowed = access === "allowed";
  const reload = () => { setLostAfterSave(null); signInOwnsFocus.current = false; admin.reload(); };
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

  const select = (accountId: AccountId) => { setNotice(null); focusDetail.current = accountId; admin.select(accountId); };
  const back = () => { returnTo.current = detail?.accountId ?? null; admin.closeDetail(); };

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
          <p className="max-w-prose text-sm text-muted-foreground">{t("accountAdmin.intro")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={refusal ? reload : admin.refresh} disabled={access === "pending" && list.phase === "loading"}>
            <RefreshCw aria-hidden />{t("accountAdmin.refresh")}
          </Button>
          <Button ref={createTrigger} type="button" onClick={() => { setNotice(null); openings.current += 1; setCreating(openings.current); }} disabled={!allowed}
            aria-describedby={allowed ? undefined : "accounts-create-unavailable"}>
            <Plus aria-hidden />{t("accountAdmin.create.open")}
          </Button>
        </div>
        {!allowed && <p id="accounts-create-unavailable" className="w-full text-xs text-muted-foreground">{t(access === "pending" ? "accountAdmin.create.pending" : "accountAdmin.create.unavailable")}</p>}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true" className="empty:hidden">
        {allowed && notice && <Alert variant="success" role="presentation" data-account-notice><AlertDescription className="break-words">{notice}</AlertDescription></Alert>}
      </div>
      {refusal ? (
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
              actions={detail.account ? (
                <>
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
            <p className="hidden text-sm text-muted-foreground lg:block">{t("accountAdmin.detail.choose")}</p>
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
  const [error, setError] = useState<AccountOperationError | null>(null);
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
  const [error, setError] = useState<AccountOperationError | null>(null);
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
  const [error, setError] = useState<AccountOperationError | null>(null);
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
