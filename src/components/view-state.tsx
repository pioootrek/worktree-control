"use client";

import { CircleAlert, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { Locale } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/** Nothing here yet: what belongs here and the next step. */
export function ViewEmpty({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid justify-items-center gap-1 px-4 py-10 text-center text-sm">
      <p className="font-medium">{title}</p>
      {description && <p className="max-w-prose text-pretty text-muted-foreground">{description}</p>}
      {action && <div className="mt-2 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

const Bone = ({ className }: { className: string }) => <Skeleton className={cn("motion-reduce:animate-none", className)} />;

/** The first read: a skeleton in the shape of what will replace it. */
export function ViewLoading({ shape, label }: { shape: "table" | "text" | "figures"; label?: string }) {
  const { t } = useI18n();
  return (
    <div role="status">
      <span className="sr-only">{label ?? t("viewState.loading")}</span>
      {shape === "table" && (
        <div className="divide-y rounded-lg border">
          {["w-1/3", "w-2/5", "w-1/4", "w-1/3"].map((width, index) => (
            <div key={index} className="flex h-10 items-center gap-4 px-3">
              <Bone className={cn("h-3.5", width)} /><Bone className="h-3.5 w-1/6" /><Bone className="ml-auto h-6 w-14" />
            </div>
          ))}
        </div>
      )}
      {shape === "text" && (
        <div className="grid max-w-prose gap-2.5">
          {["w-1/2", "w-full", "w-11/12", "w-full", "w-2/3"].map((width, index) => <Bone key={index} className={cn("h-3.5", width)} />)}
        </div>
      )}
      {shape === "figures" && (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          {[0, 1, 2, 3].map(index => <div key={index} className="grid gap-2"><Bone className="h-3 w-2/3" /><Bone className="h-5 w-1/2" /></div>)}
        </div>
      )}
    </div>
  );
}

/** The read failed and there is nothing older to show. */
export function ViewFailed({ title, detail, onRetry }: { title: string; detail?: ReactNode; /** Left out when another try cannot succeed. */ onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg border px-3 py-2.5 text-sm">
      <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 grow basis-48">
        <p className="font-medium">{title}</p>
        {detail && <p className="max-w-prose break-words text-muted-foreground">{detail}</p>}
      </div>
      {onRetry && <Button type="button" variant="outline" size="sm" onClick={onRetry}><RefreshCw aria-hidden />{t("viewState.retry")}</Button>}
    </div>
  );
}

export function formatAge(locale: Locale, at: number, now: number): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  // The browser's clock may run behind the controller's.
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 60) return format.format(0 - minutes, "minute");
  if (minutes < 24 * 60) return format.format(-Math.floor(minutes / 60), "hour");
  return format.format(-Math.floor(minutes / (24 * 60)), "day");
}

/** Stands above data that stay on the page after a failed or missed refresh. */
export function ViewStale({ at, onRefresh }: { at: string | number; onRefresh: () => void }) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const read = new Date(at);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warning-foreground/25 bg-warning px-3 py-1 text-xs text-warning-foreground">
      <p role="status">{t("viewState.stale")}</p>
      <time dateTime={read.toISOString()} title={read.toLocaleString(locale)}>{t("viewState.lastRead", { age: formatAge(locale, read.getTime(), now) })}</time>
      <Button type="button" variant="ghost" size="xs" className="ml-auto" onClick={onRefresh}><RefreshCw aria-hidden />{t("viewState.refresh")}</Button>
    </div>
  );
}
