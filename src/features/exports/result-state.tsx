"use client";

import { Ban, CircleCheck, CircleDashed, CircleX, LoaderCircle, type LucideIcon } from "lucide-react";

import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { UserExportResultDto } from "@/shared/contracts/user-backup-results";

const STATES = {
  queued: { icon: CircleDashed, key: "exports.result.queued", className: "text-muted-foreground" },
  running: { icon: LoaderCircle, key: "exports.result.running", className: "text-muted-foreground [&>svg]:animate-spin motion-reduce:[&>svg]:animate-none" },
  succeeded: { icon: CircleCheck, key: "exports.result.succeeded", className: "text-success-foreground" },
  failed: { icon: CircleX, key: "exports.result.failed", className: "text-destructive" },
  interrupted: { icon: CircleX, key: "exports.result.interrupted", className: "text-destructive" },
  denied: { icon: Ban, key: "exports.result.denied", className: "text-warning-foreground" },
} as const satisfies Record<UserExportResultDto["state"], { icon: LucideIcon; key: TranslationKey; className: string }>;

/** How one export ended, in a word and an icon. */
export function ResultState({ state, className }: { state: UserExportResultDto["state"]; className?: string }) {
  const { t } = useI18n();
  const { icon: Icon, key, className: colour } = STATES[state];
  return <span className={cn("inline-flex items-center gap-1.5 font-medium", colour, className)}><Icon aria-hidden className="size-4 shrink-0" />{t(key)}</span>;
}
