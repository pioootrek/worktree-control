"use client";

import { Archive, ArrowRight, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { Need } from "./backup-model";
import { jobFailureText } from "./backup-texts";

/** The tabs of the view, in their order. */
export type BackupTab = "copies" | "requests" | "offHost" | "rules";

/** What needs the user: what happened, what to do, and the way there. */
export function Needs({ found, onCreate, onTab }: {
  found: readonly Need[];
  /** Null when no copy can be made here. */
  onCreate: (() => void) | null;
  onTab: (tab: BackupTab) => void;
}) {
  const { t, locale } = useI18n();
  if (found.length === 0) return null;
  /** The sentence above names a need that stands alone. */
  const alone = found.length === 1;
  const create = onCreate && <Button type="button" variant="outline" size="sm" className="h-auto min-h-7 max-w-full shrink whitespace-normal" onClick={onCreate}><Archive aria-hidden />{t("backups.create")}</Button>;
  const open = (tab: BackupTab, text: string) => <Button type="button" variant="outline" size="sm" className="h-auto min-h-7 max-w-full shrink whitespace-normal" onClick={() => onTab(tab)}>{text}<ArrowRight aria-hidden /></Button>;
  const row = (need: Need): { what: string; action: ReactNode } => {
    switch (need.id) {
      case "none": return { what: t("backups.need.none.what"), action: create };
      case "unusable": return { what: t("backups.need.unusable.what"), action: create };
      case "late": return { what: t("backups.need.late.what"), action: create };
      case "manualOnly": return { what: t("backups.need.manualOnly.what"), action: create };
      case "schedule": return { what: jobFailureText(need.job, t, locale) ?? t("backups.error.interrupted"), action: open("requests", t("backups.need.toRequests")) };
      case "space": return { what: t("backups.need.space.what", { free: formatBytes(need.free) ?? "", next: formatBytes(need.next) ?? "" }), action: open("rules", t("backups.need.toRules")) };
      case "retention": return { what: t("backups.need.retention.what"), action: open("rules", t("backups.need.toRules")) };
      case "remoteFailed": return { what: t("backups.need.remoteFailed.what", { count: need.count }), action: open("offHost", t("backups.need.toOffHost")) };
      case "remoteFull": return { what: t("backups.need.remoteFull.what"), action: open("offHost", t("backups.need.toOffHost")) };
      case "remoteBehind": return { what: t("backups.need.remoteBehind.what"), action: open("offHost", t("backups.need.toOffHost")) };
    }
  };
  return (
    <section aria-labelledby="backup-needs" className="min-w-0" data-backup-needs>
      <h2 id="backup-needs" className="sr-only">{t("backups.needs")}</h2>
      <ul className="min-w-0 divide-y divide-warning-foreground/20 rounded-lg border border-warning-foreground/25 bg-warning">
        {found.map(need => {
          const { what, action } = row(need);
          return (
            <li key={need.id} className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2 px-3 py-2.5 text-sm" data-backup-need={need.id}>
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
              <div className="min-w-0 grow basis-56">
                <h3 className={cn("font-medium text-warning-foreground", alone && "sr-only")}>{t(`backups.need.${need.id}.title`)}</h3>
                <p className="max-w-prose text-pretty">{what}</p>
              </div>
              {action}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
