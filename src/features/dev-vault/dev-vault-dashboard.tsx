"use client";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useI18n } from "@/i18n/provider";
import type { RegistrationSnapshot } from "@/features/projects/registration-snapshot";
import { DEV_VAULT_DISCLAIMER } from "@/shared/contracts/dev-vault";
import { Ban, KeyRound, ShieldAlert } from "lucide-react";

/**
 * DEV vault screen. Owner sessions were retired (D3-1a) and no account can sign in to the vault
 * yet, so this screen offers no credential or key form, reads no file or key, keeps nothing in
 * storage and sends no Vault request. The historical owner flow modules stay unmounted until the
 * Vault family (D3-9) replaces them.
 */
export function DevVaultDashboard({ snapshot, aggregate }: { snapshot: RegistrationSnapshot | undefined; aggregate: boolean }) {
  const { t } = useI18n();

  return (
    <section className="grid gap-5" aria-labelledby="dev-vault-heading" data-dev-vault>
      <div className="min-w-0">
        <h2 id="dev-vault-heading" tabIndex={-1} className="flex items-center gap-2 text-lg font-semibold outline-none"><KeyRound className="size-5" aria-hidden />{t("vault.title")}</h2>
        {snapshot && !aggregate && <p className="text-sm text-muted-foreground">{t("vault.projectScope", { project: snapshot.project.name })}</p>}
      </div>

      <Alert role="note" aria-labelledby="dev-vault-unavailable" data-vault-unavailable>
        <Ban aria-hidden />
        <AlertTitle id="dev-vault-unavailable">{t("vault.dashboardUnavailableTitle")}</AlertTitle>
        <AlertDescription className="max-w-prose">
          <p>{t("vault.dashboardUnavailable")}</p>
        </AlertDescription>
      </Alert>

      <Alert variant="warning" role="note" aria-labelledby="dev-vault-disclaimer">
        <ShieldAlert aria-hidden />
        <AlertTitle id="dev-vault-disclaimer">{t("vault.disclaimerTitle")}</AlertTitle>
        <AlertDescription className="max-w-prose">
          <p>{t("vault.disclaimer")}</p>
        </AlertDescription>
      </Alert>

      <details className="max-w-prose text-sm">
        <summary className="cursor-pointer font-medium">{t("vault.agentContractTitle")}</summary>
        <div className="mt-2 grid gap-2 text-muted-foreground">
          <p>{t("vault.agentContract")}</p>
          <p>{t("vault.legacyProfiles")}</p>
          <p lang="en"><span className="font-medium text-foreground">{t("vault.controllerNotice")}</span> {DEV_VAULT_DISCLAIMER}</p>
        </div>
      </details>
    </section>
  );
}
