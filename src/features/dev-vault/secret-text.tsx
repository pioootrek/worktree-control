"use client";

import { useI18n } from "@/i18n/provider";

/** The dots of a hidden value, always as many, so that they say nothing about it. */
export const DOTS = "••••••••";

/** One value of an entry: the literal while it is shown, otherwise dots. Without `value` it is not on the page at all. */
export function SecretText({ value }: { value: string | undefined }) {
  const { t } = useI18n();
  if (value === undefined) return <span className="text-muted-foreground"><span aria-hidden className="tracking-widest">{DOTS}</span><span className="sr-only">{t("vault.value.hidden")}</span></span>;
  if (value === "") return <span className="text-muted-foreground italic">{t("vault.value.empty")}</span>;
  return <span className="font-mono text-xs break-all whitespace-pre-wrap" data-secret-value>{value}</span>;
}
