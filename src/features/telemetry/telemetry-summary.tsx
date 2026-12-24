"use client";

import { ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Verdict } from "@/components/verdict";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { TestDurationKey, TestMetricPopulation } from "@/shared/contracts/verification-history";
import type { TelemetryEntry, TelemetryMetrics as TestMetrics } from "./telemetry-types";
import {
  ATTRIBUTIONS, formatBytes, formatCpu, formatDuration, PHASE_KEYS, POPULATIONS, presetLabel, presetTrends, PROCESS_OUTCOMES, reliability, resourceStatusCounts, sampleSize, type TelemetryFilters,
} from "./telemetry-model";
import { commandToneKey, Distribution, sourceToneKey, Value } from "./telemetry-parts";

type TestDurationStatistic = TestMetrics["populations"][TestMetricPopulation]["durations"][TestDurationKey];
type TestResourceStatistic = TestMetrics["resources"]["cpu"]["populations"][TestMetricPopulation];

/** Below this share of passed runs the view reports a problem, and from the other on a good state. */
const POOR = 0.7;
const GOOD = 0.9;

/** The answer of the period: how much of it passed, the typical time, whether tests slow down, and the few figures behind it. */
export function TelemetrySummary({ metrics, newest, filters }: {
  metrics: TestMetrics;
  /** The newest runs of the period, newest first: what the trend is read from. */
  newest: readonly TelemetryEntry[]; filters: TelemetryFilters;
}) {
  const { t, locale } = useI18n();
  const completed = metrics.populations.completed_execution;
  const matched = metrics.selection.matched;
  const otherCount = matched - completed.count;
  const ms = (value: number | null) => formatDuration(value, locale);
  const total = completed.durations.totalMs;
  const rss = metrics.resources.rss.populations.completed_execution;

  const { passed, total: answered } = reliability(metrics.processOutcomes);
  const { compared, slower } = presetTrends(newest);
  // A result chosen in the filter decides the share itself, so nothing is said about reliability.
  const judged = filters.processOutcome === null && answered > 0;
  const time = ms(total.medianMs);
  const share = judged ? passed / answered : null;
  // Runs left out of the period could be failures: such a period may be called bad, never good.
  const tone = share === null || sampleSize(answered) !== "ok" ? "unknown" : share < POOR ? "problem" : share < GOOD || slower.length ? "attention" : metrics.selection.truncated ? "unknown" : "good";
  // A cancelled run and one without a recorded result count for neither side; the sentence says how many were left out.
  const runs = t(answered === 1 ? "analysis.verdict.run" : "analysis.verdict.runs");
  const verdict = judged
    ? `${t("analysis.verdict.passed", { passed, total: answered, runs })}${answered < matched ? ` ${t("analysis.verdict.leftOut", { count: matched - answered })}` : ""} ${time ? t("analysis.verdict.typical", { time }) : t("analysis.verdict.unmeasured")}`
    : filters.processOutcome !== null && time ? t("analysis.verdict.time", { time }) : t("analysis.verdict.none");
  const trend = slower.length
    ? t("analysis.verdict.slower", { presets: slower.slice(0, 3).map(({ presetId, change }) => `${presetLabel(presetId)} (+${Math.round(change * 100)}%)`).join(", ") })
    : t(compared ? "analysis.verdict.steady" : "analysis.verdict.noTrend");
  const note = (text: string, small: boolean) => <span className={small ? "text-warning-foreground" : undefined}>{text}</span>;

  return <div data-analysis-kpis data-analysis-tone={tone}>
    <Verdict tone={tone} text={<>{verdict}<span className="block text-sm font-normal text-muted-foreground">{trend}</span></>} figures={[
      { label: t("analysis.kpi.runs"), value: String(matched), hint: metrics.selection.truncated ? note(t("analysis.kpi.runsTruncated", { limit: metrics.selection.scanLimit.toLocaleString(locale) }), true) : undefined },
      { label: t("analysis.kpi.completed"), value: String(completed.count), hint: otherCount > 0 ? t("analysis.kpi.otherRuns", { count: otherCount }) : t("analysis.kpi.noOtherRuns") },
      { label: t("analysis.kpi.medianTotal"), value: <Value text={time} />, hint: note(statNote(t, total, ms(total.p95Ms)), sampleSize(total.valid) === "small") },
      { label: t("analysis.kpi.medianMemory"), value: <Value text={formatBytes(rss.median)} />, hint: note(statNote(t, rss, formatBytes(rss.p95)), sampleSize(rss.valid) === "small") },
    ]} />
  </div>;
}

/** What explains the figures: how the runs ended, where their time went, and their memory and CPU. Closed until it is asked for. */
export function TelemetryDetails({ metrics, filters, setFilters, open, onOpenChange }: {
  metrics: TestMetrics; filters: TelemetryFilters; setFilters: (next: Partial<TelemetryFilters>) => void;
  /** Kept by the view: a filter chosen inside reads new figures, and the part stays open for them. */
  open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const phasesId = useId();
  const [chosen, setChosen] = useState<TestMetricPopulation>("completed_execution");
  const population = metrics.populations[chosen].count > 0 || chosen === "completed_execution" ? chosen : "completed_execution";
  const matched = metrics.selection.matched;

  return <Collapsible open={open} onOpenChange={onOpenChange} className="border-t" data-analysis-details>
    <h3 className="text-sm font-medium">
      <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
        {t("analysis.details")}
      </CollapsibleTrigger>
    </h3>
    <CollapsibleContent>
      <div className="space-y-6 pt-2">
        <div className="grid gap-x-8 gap-y-4 md:grid-cols-2">
          <Distribution title={t("analysis.commandResult")} total={matched} actionLabel={(label) => t("analysis.filterBy", { label })}
            items={PROCESS_OUTCOMES.map((outcome) => ({ key: outcome, count: metrics.processOutcomes[outcome], tone: commandToneKey[outcome],
              label: outcome === "unknown" ? t("analysis.command.unknown") : t(`testPhase.${outcome}`), selected: filters.processOutcome === outcome,
              onSelect: () => setFilters({ processOutcome: filters.processOutcome === outcome ? null : outcome }) }))} />
          <Distribution title={t("analysis.sourceCheck")} total={matched} actionLabel={(label) => t("analysis.filterBy", { label })}
            items={ATTRIBUTIONS.map((source) => ({ key: source, count: metrics.sourceAttributions[source], tone: sourceToneKey[source],
              label: t(`analysis.source.${source}`), selected: filters.attribution === source,
              onSelect: () => setFilters({ attribution: filters.attribution === source ? null : source }) }))} />
        </div>

        <section aria-labelledby={phasesId} className="space-y-3">
          <h4 id={phasesId} className="text-sm font-medium">{t("analysis.whereTime")}</h4>
          <div role="group" aria-label={t("analysis.population.label")} className="flex flex-wrap gap-1.5">
            {POPULATIONS.filter((name) => name === "completed_execution" || metrics.populations[name].count > 0).map((name) => (
              <button key={name} type="button" aria-pressed={population === name} onClick={() => setChosen(name)}
                className={cn("inline-flex min-h-6 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs focus-visible:outline-2 focus-visible:outline-ring", population === name ? "border-primary/60 bg-primary/10 text-foreground" : "text-muted-foreground hover:bg-muted")}>
                {t(`analysis.population.${name}`)}<span className="font-medium tabular-nums text-foreground">{metrics.populations[name].count}</span>
              </button>
            ))}
          </div>
          {population === "completed_execution" ? null : <p className="text-xs text-warning-foreground">{t(`analysis.populationHint.${population}`)}</p>}
          <PhaseTable statistics={metrics.populations[population].durations} />
          <ResourceTable cpu={metrics.resources.cpu.populations[population]} rss={metrics.resources.rss.populations[population]} />
          <details className="space-y-1 text-xs text-muted-foreground"><summary className="cursor-pointer">{t("analysis.howMeasured")}</summary>
            <p>{t("analysis.method")}</p><p>{t("analysis.phaseNote")}</p><p>{t("analysis.resourceNote")}</p>
          </details>
        </section>
      </div>
    </CollapsibleContent>
  </Collapsible>;
}

function statNote(t: ReturnType<typeof useI18n>["t"], statistic: Pick<TestDurationStatistic | TestResourceStatistic, "valid" | "denominator">, p95: string | null) {
  if (statistic.valid === 0) return statistic.denominator ? t("analysis.noValid", { count: statistic.denominator }) : t("analysis.noRuns");
  return `${p95 ? `p95 ${p95} · ` : ""}${t("analysis.measuredOf", { valid: statistic.valid, total: statistic.denominator })}`;
}

function Coverage({ valid, denominator }: { valid: number; denominator: number }) {
  const { t } = useI18n();
  const size = sampleSize(valid);
  return <span className={cn("whitespace-nowrap text-xs tabular-nums", size === "small" ? "text-warning-foreground" : "text-muted-foreground")}>
    {t("analysis.measuredOf", { valid, total: denominator })}{size === "small" ? <> · {t("analysis.smallSample")}</> : null}
  </span>;
}

function PhaseTable({ statistics }: { statistics: TestMetrics["populations"][TestMetricPopulation]["durations"] }) {
  const { t, locale } = useI18n();
  const scale = Math.max(0, ...PHASE_KEYS.map((key) => statistics[key].p95Ms ?? statistics[key].medianMs ?? 0));
  const width = (value: number | null) => scale > 0 && value !== null ? `${Math.max(1, (value / scale) * 100)}%` : "0%";
  return <div className="overflow-hidden rounded-lg border" data-analysis-phases>
    <Table>
      <TableHeader><TableRow><TableHead>{t("analysis.phase")}</TableHead><TableHead className="text-right">{t("analysis.median")}</TableHead><TableHead className="text-right">p95</TableHead><TableHead className="hidden text-right sm:table-cell">{t("analysis.measured")}</TableHead></TableRow></TableHeader>
      <TableBody>
        {[...PHASE_KEYS, "totalMs" as const].map((key) => {
          const statistic = statistics[key];
          return <TableRow key={key} className={key === "totalMs" ? "border-t-2 font-medium" : undefined}>
            <TableCell className="min-w-28 whitespace-normal">
              <p>{t(`analysis.duration.${key}`)}</p>
              {key !== "totalMs" ? <div className="relative mt-1 h-1.5 w-full max-w-64 overflow-hidden rounded-full bg-muted" aria-hidden>
                <span className="absolute inset-y-0 left-0 bg-primary/30" style={{ width: width(statistic.p95Ms) }} />
                <span className="absolute inset-y-0 left-0 bg-primary" style={{ width: width(statistic.medianMs) }} />
              </div> : null}
              <span className="sm:hidden"><Coverage valid={statistic.valid} denominator={statistic.denominator} /></span>
            </TableCell>
            <TableCell className="text-right"><Value text={formatDuration(statistic.medianMs, locale)} /></TableCell>
            <TableCell className="text-right"><Value text={formatDuration(statistic.p95Ms, locale)} /></TableCell>
            <TableCell className="hidden text-right sm:table-cell"><Coverage valid={statistic.valid} denominator={statistic.denominator} /></TableCell>
          </TableRow>;
        })}
      </TableBody>
    </Table>
  </div>;
}

function ResourceTable({ cpu, rss }: { cpu: TestResourceStatistic; rss: TestResourceStatistic }) {
  const { t, locale } = useI18n();
  const statuses = resourceStatusCounts(rss);
  return <div className="overflow-hidden rounded-lg border" data-analysis-resources>
    <Table>
      <TableHeader><TableRow><TableHead>{t("analysis.resources")}</TableHead><TableHead className="text-right">{t("analysis.median")}</TableHead><TableHead className="text-right">p95</TableHead><TableHead className="hidden text-right sm:table-cell">{t("analysis.measured")}</TableHead></TableRow></TableHeader>
      <TableBody>
        <TableRow>
          <TableCell className="whitespace-normal"><p>{t("analysis.peakMemory")}</p><span className="sm:hidden"><Coverage valid={rss.valid} denominator={rss.denominator} /></span></TableCell>
          <TableCell className="text-right"><Value text={formatBytes(rss.median)} /></TableCell>
          <TableCell className="text-right"><Value text={formatBytes(rss.p95)} /></TableCell>
          <TableCell className="hidden text-right sm:table-cell"><Coverage valid={rss.valid} denominator={rss.denominator} /></TableCell>
        </TableRow>
        <TableRow>
          <TableCell className="whitespace-normal"><p>{t("analysis.peakCpu")}</p><span className="sm:hidden"><Coverage valid={cpu.valid} denominator={cpu.denominator} /></span></TableCell>
          <TableCell className="text-right"><Value text={formatCpu(cpu.median, locale)} /></TableCell>
          <TableCell className="text-right"><Value text={formatCpu(cpu.p95, locale)} /></TableCell>
          <TableCell className="hidden text-right sm:table-cell"><Coverage valid={cpu.valid} denominator={cpu.denominator} /></TableCell>
        </TableRow>
      </TableBody>
    </Table>
    <p className="border-t px-3 py-2 text-xs text-muted-foreground">{t("analysis.samplingQuality")}: {statuses.length ? statuses.map(([status, count]) => `${t(`analysis.resourceStatus.${status}`)} ${count}`).join(" · ") : t("analysis.noRuns")} · {t("analysis.samples", { samples: rss.sampleCount, intervals: cpu.cpuIntervalCount })}</p>
  </div>;
}
