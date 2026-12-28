"use client";

import { ExternalLink } from "lucide-react";

import { Command } from "@/features/backups/parts";
import type { OperationCredential } from "@/features/operations/operation-client";
import { useI18n } from "@/i18n/provider";

const GUIDE = "https://github.com/pioootrek/worktree-control/blob/main/docs/authentication.md#turn-on-account-mode";

/**
 * What stands in place of the accounts where the controller answers that they are not enabled: what they are for, who
 * has access without them and how to turn them on. Nothing here changes anything, because only the operator can, on the
 * computer that runs the controller. The kind of credential chooses words alone: who has access now differs by it.
 */
export function AccountsNotEnabled({ access }: { access: OperationCredential["kind"] }) {
  const { t } = useI18n();
  return (
    <div className="grid max-w-prose min-w-0 grid-cols-1 gap-4 text-sm" data-accounts-not-enabled>
      <div className="grid gap-2">
        <h3 className="text-base font-semibold">{t("accountAdmin.notEnabled.title")}</h3>
        <p>{t("accountAdmin.notEnabled.what")}</p>
        {access === "open" && <p>{t("accountAdmin.notEnabled.nowOpen")}</p>}
        {access === "installation" && <p>{t("accountAdmin.notEnabled.nowToken")}</p>}
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-2">
        <h3 className="text-base font-semibold">{t("accountAdmin.notEnabled.how")}</h3>
        <ol className="grid min-w-0 list-decimal grid-cols-1 gap-3 pl-5">
          <li>
            {t("accountAdmin.notEnabled.prepare")}{" "}
            <a href={GUIDE} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">
              {t("accountAdmin.notEnabled.guide")}<ExternalLink aria-hidden className="size-3.5 shrink-0" />
            </a>
          </li>
          <li>{t("accountAdmin.notEnabled.choose")}<Command className="mt-1.5" value="worktree-control auth mode set better-auth" /></li>
          <li>{t("accountAdmin.notEnabled.restart")}</li>
        </ol>
        <p className="text-muted-foreground">{t(access === "installation" ? "accountAdmin.notEnabled.afterToken" : "accountAdmin.notEnabled.after")}</p>
      </div>
    </div>
  );
}
