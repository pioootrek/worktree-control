"use client";

import { Metric } from "@/components/metric";
import { bytes } from "@/features/storage/resource-summary";
import { SizeChart } from "@/features/storage/size-chart";
import { useI18n } from "@/i18n/provider";
import type { RuntimeResourceMetrics } from "@/shared/contracts";

/** What one managed server uses now, with the memory samples the controller keeps for its current session. */
export function ResourceMonitor({ resources }: { resources: RuntimeResourceMetrics }) {
  const { locale, t } = useI18n();
  const { currentRssBytes, warningThresholdBytes, sampleAgeSeconds } = resources;
  const history = resources.history ?? [];
  const warning = currentRssBytes !== null && warningThresholdBytes !== null && currentRssBytes >= warningThresholdBytes;

  return (
    <section className="grid gap-3" aria-label={t("resources.title")}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-sm font-medium">{t("resources.title")}</h3>
        <span className="text-xs text-muted-foreground">
          {resources.status === "available" && sampleAgeSeconds !== null
            ? t("resources.sampleAge", { seconds: sampleAgeSeconds })
            : t(`resources.status.${resources.status}`)}
        </span>
      </div>
      {warning && <p className="rounded-md border border-warning-foreground/25 bg-warning p-2 text-xs text-warning-foreground">{t("resources.warning", { threshold: bytes(warningThresholdBytes) })}</p>}
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <Metric label={t("resources.memoryNow")} value={bytes(currentRssBytes)} mono />
        <Metric label={t("resources.memoryPeak")} value={bytes(resources.peakRssBytes)} mono />
        <Metric label={t("resources.cpu")} value={resources.cpuPercent === null ? "—" : `${resources.cpuPercent.toLocaleString(locale, { maximumFractionDigits: 1 })}%`} mono />
        <Metric label={t("resources.processes")} value={resources.processCount === null ? "—" : String(resources.processCount)} mono />
      </dl>
      {history.length > 0 && <SizeChart className="h-16" label={t("resources.memoryHistory")} series={[{ name: "memory", values: history.map(({ rssBytes }) => rssBytes), className: "text-primary" }]} />}
    </section>
  );
}
