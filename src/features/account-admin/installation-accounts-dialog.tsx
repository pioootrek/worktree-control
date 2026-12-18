"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, RefreshCw, Users } from "lucide-react";
import { installationCredential, type AccountAdminCredential, type AccountId } from "./account-admin-client";
import { AccountDetailPanel, AccountList, AdminRefusal } from "./account-admin-views";
import { useAccountAdministration } from "./use-account-administration";

/**
 * Account administration as the installation dashboard sees it (open and
 * token modes, reached from the System menu). It sends the installation
 * bearer only, or nothing in open mode; any other dashboard credential is
 * never sent. These modes answer `accounts_not_enabled`, which is explained
 * with a refresh and no privileged action. A released result is shown
 * read-only, roles included: creating, disabling and every role grant or
 * revocation belong to the account-mode Accounts and Roles views.
 * Mounted only while open, under a key of the token, so closing it or
 * changing the credential cancels reads and drops every row.
 */
export function InstallationAccountsDialog({ token, openAccess, onOpenChange, returnFocus }: {
  token: string;
  /** The dashboard's open-mode placeholder; it is recognized here and never sent. */
  openAccess: string;
  onOpenChange: (open: boolean) => void;
  returnFocus: () => void;
}) {
  const { t } = useI18n();
  const credential = useMemo(() => installationCredential(token, openAccess), [token, openAccess]);
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t("common.close")} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Users className="size-5" aria-hidden />{t("accountAdmin.title")}</DialogTitle>
          <DialogDescription>{t("accountAdmin.installation.description")}</DialogDescription>
        </DialogHeader>
        {credential ? <InstallationAccounts credential={credential} /> : (
          <Alert data-account-refusal="credential">
            <AlertTriangle aria-hidden />
            <AlertTitle>{t("accountAdmin.installation.credentialTitle")}</AlertTitle>
            <AlertDescription>{t("accountAdmin.installation.credentialRequired")}</AlertDescription>
          </Alert>
        )}
      </DialogContent>
    </Dialog>
  );
}

function InstallationAccounts({ credential }: { credential: AccountAdminCredential }) {
  const { t } = useI18n();
  const listHeading = useRef<HTMLHeadingElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const focusDetail = useRef<AccountId | null>(null);
  const returnTo = useRef<AccountId | null>(null);
  // A refusal or restart forgets the account a pending focus move would name.
  const reset = useCallback(() => { focusDetail.current = null; returnTo.current = null; }, []);
  const admin = useAccountAdministration({ credential, onAuthorityReset: reset });
  const { access, list, detail } = admin;
  const refusal = access === "denied" || access === "disabled" || access === "unauthenticated" ? access : null;

  useEffect(() => {
    if (detail && focusDetail.current === detail.accountId) {
      focusDetail.current = null;
      detailHeading.current?.focus();
    }
  }, [detail]);
  useEffect(() => {
    if (detail || !returnTo.current) return;
    const id = returnTo.current;
    returnTo.current = null;
    const row = [...document.querySelectorAll<HTMLButtonElement>("[data-account-row]")].find(element => element.dataset.accountRow === id);
    (row ?? listHeading.current)?.focus();
  }, [detail]);

  return (
    <div className="grid gap-4" data-installation-accounts>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="grid max-w-prose gap-1 text-xs text-muted-foreground">
          <p>{t("accountAdmin.installation.readOnly")}</p>
          <p data-installation-roles-note>{t("accountAdmin.installation.roles")}</p>
        </div>
        {!refusal && (
          <Button type="button" variant="outline" size="sm" onClick={admin.refresh} disabled={access === "pending" && list.phase === "loading"}>
            <RefreshCw aria-hidden />{t("accountAdmin.refresh")}
          </Button>
        )}
      </div>
      {refusal ? <AdminRefusal access={refusal} onRetry={admin.reload} /> : detail ? (
        <AccountDetailPanel
          ref={detailHeading}
          detail={detail}
          isSelf={false}
          onBack={() => { returnTo.current = detail.accountId; admin.closeDetail(); }}
        />
      ) : (
        <AccountList
          ref={listHeading}
          list={list}
          selectedId={null}
          hasPrevious={admin.hasPrevious}
          hasNext={admin.hasNext}
          onSelect={accountId => { focusDetail.current = accountId; admin.select(accountId); }}
          onPrevious={admin.previousPage}
          onNext={admin.nextPage}
        />
      )}
    </div>
  );
}
