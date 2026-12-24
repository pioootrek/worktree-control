import { CircleAlert } from "lucide-react";
import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useI18n } from "@/i18n/provider";
import type { RegistrationFailure } from "@/shared/contracts/operations";
import { localizedFailure } from "./localized-failure";

/** Why a registration's server failed, in fixed text; the captured output only when the controller released it. */
export function FailureAlert({ port, executable, failure, className }: { port: number; executable: string | null; failure: RegistrationFailure; className?: string }) {
  const { t } = useI18n();
  const copy = localizedFailure(port, executable, failure, t);
  return <Alert variant="destructive" className={className} data-runtime-failure={failure.code}>
    <CircleAlert aria-hidden />
    <AlertTitle>{copy.title}</AlertTitle>
    <AlertDescription className="space-y-2">
      <p>{copy.message}</p>
      <p><span className="font-medium">{t("project.actionHint")}</span> {copy.suggestion}</p>
      {failure.details ? <details>
        <summary className="cursor-pointer select-none text-xs">{t("project.technicalDetails")}</summary>
        <div className="mt-1 flex items-start gap-1">
          <pre className="max-h-60 min-w-0 grow overflow-auto rounded-md border bg-muted/50 p-2 font-mono text-xs break-words whitespace-pre-wrap text-foreground">{failure.details}</pre>
          <CopyButton value={failure.details} label={t("project.copyTechnicalDetails")} />
        </div>
      </details> : null}
    </AlertDescription>
  </Alert>;
}
