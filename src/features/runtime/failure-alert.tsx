import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useI18n } from "@/i18n/provider";
import type { RegistrationFailure } from "@/shared/contracts/operations";
import { localizedFailure } from "./localized-failure";

/** Why a registration's server failed, in fixed text; the captured output only when the controller released it. */
export function FailureAlert({ port, executable, failure, className }: { port: number; executable: string | null; failure: RegistrationFailure; className?: string }) {
  const { t } = useI18n();
  const copy = localizedFailure(port, executable, failure, t);
  return <Alert variant="destructive" className={className} data-runtime-failure={failure.code}>
    <AlertTriangle aria-hidden />
    <AlertTitle>{copy.title}</AlertTitle>
    <AlertDescription className="space-y-2">
      <p>{copy.message}</p>
      <p><span className="font-medium">{t("project.actionHint")}</span> {copy.suggestion}</p>
      {failure.details ? <details>
        <summary className="cursor-pointer select-none text-xs">{t("project.technicalDetails")}</summary>
        <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{failure.details}</pre>
      </details> : null}
    </AlertDescription>
  </Alert>;
}
