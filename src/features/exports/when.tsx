"use client";

import { useEffect, useState } from "react";

import { formatAge } from "@/components/view-state";
import type { Locale, Translate } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { formatUntil, LATE_MS } from "./exports-model";

/** The time now, renewed twice a minute, for the ages and terms of one view. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** When the next export runs; one that did not start in time says how long ago it was due. */
export const dueText = (locale: Locale, at: number, now: number, t: Translate): string =>
  formatUntil(locale, at, now) ?? (now - at > LATE_MS ? t("exports.wasDue", { age: formatAge(locale, at, now) }) : t("exports.anyMoment"));

/** A moment said as an age or a term, with its date beside it. */
export function When({ at, now, future = false, className }: { at: string; now: number; future?: boolean; className?: string }) {
  const { t, locale } = useI18n();
  const time = Date.parse(at);
  return (
    <time dateTime={at} className={cn("min-w-0", className)}>
      {future ? dueText(locale, time, now, t) : formatAge(locale, time, now)}
      <span className="block text-xs text-muted-foreground tabular-nums">{new Date(time).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</span>
    </time>
  );
}
