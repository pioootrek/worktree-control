"use client";

import { useEffect, useState } from "react";

import { formatAge } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { formatUntil } from "./exports-model";

/** The time now, renewed twice a minute, for the ages and terms of one view. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** A moment said as an age or a term, with its date beside it. */
export function When({ at, now, future = false, className }: { at: string; now: number; future?: boolean; className?: string }) {
  const { t, locale } = useI18n();
  const time = Date.parse(at);
  return (
    <time dateTime={at} className={cn("min-w-0", className)}>
      {future ? formatUntil(locale, time, now) ?? t("exports.anyMoment") : formatAge(locale, time, now)}
      <span className="block text-xs text-muted-foreground tabular-nums">{new Date(time).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</span>
    </time>
  );
}
