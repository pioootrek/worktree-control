import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { RegistrationSnapshot } from "./registration-snapshot";

/**
 * What the last worktree discovery of a registration left out; nothing while it is complete or not read yet. With no
 * successful read at all the list of that one project says so in its place, so only a named project is told here.
 */
export function DiscoveryNotice({ snapshot, name, className }: { snapshot: RegistrationSnapshot; name?: string; className?: string }) {
  const { locale, t } = useI18n();
  const { result, truncated, receivedAt } = snapshot.discovery;
  const state = result === "partial" || result === "unavailable" ? result : null;
  if (state === null && !truncated || state === "unavailable" && receivedAt === null && !name) return null;
  const title: TranslationKey = state === null ? "discovery.truncated" : `discovery.${state}`;
  return <Alert variant="warning" className={cn("py-2", className)} data-discovery={state ?? "truncated"}>
    <AlertTriangle aria-hidden />
    <AlertTitle>{name ? `${name}: ` : ""}{t(title)}</AlertTitle>
    <AlertDescription>
      {state === "partial" && <p>{t("discovery.partialDetail")}</p>}
      {truncated && <p>{t("discovery.truncatedDetail", { count: snapshot.worktrees.length })}</p>}
      <p>{receivedAt === null ? t("discovery.noRead") : t("discovery.lastRead", { time: new Date(receivedAt).toLocaleString(locale === "pl" ? "pl-PL" : "en-US") })}</p>
    </AlertDescription>
  </Alert>;
}
