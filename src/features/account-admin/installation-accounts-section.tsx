"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ViewEmpty } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { installationCredential, type AccountAdminCredential, type AccountId } from "./account-admin-client";
import { AccountDetailPanel, AccountList, AdminRefusal } from "./account-admin-views";
import { useAccountAdministration } from "./use-account-administration";

/**
 * The accounts as the installation sees them (open and token modes), without
 * a title of its own. It sends the installation bearer only, or nothing in
 * open mode; any other dashboard credential is never sent. These modes answer
 * `accounts_not_enabled`, which is explained with a refresh and no privileged
 * action. A released result is shown read-only, roles included: creating,
 * disabling and every role grant or revocation belong to the account-mode
 * Accounts and Roles views. Mount it under a key of the token: changing the
 * credential or leaving cancels reads and drops every row.
 */
export function InstallationAccountsSection({ token, openAccess, split = false }: {
  token: string;
  /** The dashboard's open-mode placeholder; it is recognized here and never sent. */
  openAccess: string;
  /** Puts the detail beside the list on a wide screen, for a view; a dialog shows one at a time. */
  split?: boolean;
}) {
  const { t } = useI18n();
  const credential = useMemo(() => installationCredential(token, openAccess), [token, openAccess]);
  return credential ? <InstallationAccounts credential={credential} split={split} /> : (
    <Alert data-account-refusal="credential">
      <AlertTriangle aria-hidden />
      <AlertTitle>{t("accountAdmin.installation.credentialTitle")}</AlertTitle>
      <AlertDescription>{t("accountAdmin.installation.credentialRequired")}</AlertDescription>
    </Alert>
  );
}

function InstallationAccounts({ credential, split }: { credential: AccountAdminCredential; split: boolean }) {
  const { t } = useI18n();
  const section = useRef<HTMLDivElement>(null);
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
    const row = [...section.current?.querySelectorAll<HTMLButtonElement>("[data-account-row]") ?? []].find(element => element.dataset.accountRow === id);
    (row ?? listHeading.current)?.focus();
  }, [detail]);

  return (
    <div ref={section} className="grid min-w-0 gap-4" data-installation-accounts>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid max-w-prose min-w-0 grow basis-64 gap-1 text-xs text-muted-foreground">
          <p>{t("accountAdmin.installation.readOnly")}</p>
          <p data-installation-roles-note>{t("accountAdmin.installation.roles")}</p>
        </div>
        {!refusal && (
          <Button type="button" variant="outline" size="sm" onClick={admin.refresh} disabled={access === "pending" && list.phase === "loading"}>
            <RefreshCw aria-hidden />{t("accountAdmin.refresh")}
          </Button>
        )}
      </div>
      {refusal ? <AdminRefusal access={refusal} onRetry={admin.reload} /> : (
        <div className={cn("grid min-w-0 gap-6", split && "lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]")}>
          {/* The list stays mounted under an open detail, so Back finds its search as it was. */}
          <AccountList
            ref={listHeading}
            className={detail ? cn("hidden", split && "lg:grid") : undefined}
            list={list}
            selectedId={detail?.accountId ?? null}
            hasPrevious={admin.hasPrevious}
            hasNext={admin.hasNext}
            onSelect={accountId => { focusDetail.current = accountId; admin.select(accountId); }}
            onPrevious={admin.previousPage}
            onNext={admin.nextPage}
          />
          {detail ? (
            <AccountDetailPanel
              ref={detailHeading}
              detail={detail}
              isSelf={false}
              onBack={() => { returnTo.current = detail.accountId; admin.closeDetail(); }}
              backClassName={split ? "lg:hidden" : undefined}
            />
          ) : split && <div className="hidden lg:block"><ViewEmpty title={t("accountAdmin.detail.choose")} /></div>}
        </div>
      )}
    </div>
  );
}
