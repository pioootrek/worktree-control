"use client";

import { LogOut } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { WorkersFailure } from "./use-workers-session";

/** The test presets the page knows, and the way to find them. */
export interface KnownPresets { ids: readonly string[]; loading: boolean; failed: boolean; discover: () => void }

/** Where the view sends the user for what is decided elsewhere; null where the session cannot do it. */
export interface WorkerPlaces { roles: (() => void) | null; accounts: (() => void) | null; reauthenticate: (() => void) | null }

export const PLACES = Object.freeze({
  register: "[data-worker-register]",
  heading: "[data-worker-heading]",
  save: "[data-worker-save]",
  edit: (workerId: string) => `[data-worker="${CSS.escape(workerId)}"] [data-worker-edit]`,
  any: (workerId: string) => `[data-worker="${CSS.escape(workerId)}"] button`,
});

/** A button whose words may take a second line where the page is narrow or the text large. */
export const WRAPS = "h-auto min-h-8 max-w-full shrink whitespace-normal";
export const WRAPS_SMALL = "h-auto min-h-7 max-w-full shrink whitespace-normal";

/** Why a registration was refused; a login that is too old is renewed from here, and the draft waits for the return. */
export function RegistrationFailure({ failure, earlier = false, onReauthenticate }: {
  failure: WorkersFailure;
  /** The outcome of an earlier attempt is still open, which this refusal does not settle. */
  earlier?: boolean;
  onReauthenticate: (() => void) | null;
}) {
  const { t } = useI18n();
  const stale = failure.write === "freshLogin" && onReauthenticate !== null;
  return (
    <Alert variant={failure.open ? "warning" : "destructive"} data-worker-failure={failure.write ?? undefined}>
      <AlertDescription className="grid justify-items-start gap-2">
        <span>{failure.message}{earlier && !failure.open && ` ${t("workers.open")}`}</span>
        {stale && <><span>{t("workers.draftKept")}</span><Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "text-foreground")} onClick={onReauthenticate}><LogOut aria-hidden />{t("accountAdmin.reauthenticate")}</Button></>}
      </AlertDescription>
    </Alert>
  );
}

/** The last value that was not null: what a dialog says while it closes. */
export function useKept<T>(value: T | null): T | null {
  const [kept, setKept] = useState(value);
  if (value !== null && value !== kept) setKept(value);
  return value ?? kept;
}
