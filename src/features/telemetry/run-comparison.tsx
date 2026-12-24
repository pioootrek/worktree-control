"use client";

import { AlertTriangle, LoaderCircle, X } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { FieldDiffView } from "@/components/diff-view";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import type { TelemetryComparison, TelemetryEntry } from "./telemetry-types";
import type { TelemetryRequestError } from "./telemetry-client";
import {
  caveatKey, DURATION_KEYS, formatBytes, formatCpu, formatDuration, formatSignedBytes, formatSignedCpu, formatSignedDuration, presetLabel, relativeChange,
  resourceComparability, runFacts, shortIdentity, timingComparability,
} from "./telemetry-model";

interface Field { label: string; before: string; after: string }

/** Two runs side by side: what changed first, equal values folded. Each measure's label carries its difference. */
export function RunComparison({ state, onClose, errorMessage, worktreeName, headingLevel = 3 }: {
  state: { pair: [string, string]; data: TelemetryComparison | null; error: TelemetryRequestError | null };
  onClose: () => void;
  errorMessage: (error: TelemetryRequestError) => string;
  worktreeName: (path: string) => string;
  headingLevel?: 3 | 5;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const Heading = `h${headingLevel}` as const;
  const heading = useRef<HTMLHeadingElement>(null);
  const pairKey = state.pair.join(":");
  useEffect(() => { heading.current?.focus({ preventScroll: false }); }, [pairKey]);

  return <section aria-labelledby={headingId} className="space-y-3 rounded-lg border border-primary/40 p-3" data-analysis-comparison>
    <div className="flex items-center justify-between gap-3">
      <Heading id={headingId} ref={heading} tabIndex={-1} className="text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">{t("analysis.compare.title")}</Heading>
      <Button variant="ghost" size="icon-sm" aria-label={t("analysis.compare.close")} onClick={onClose}><X aria-hidden /></Button>
    </div>
    {!state.data && !state.error ? <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status"><LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("analysis.compare.loading")}</p> : null}
    {state.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(state.error)}</p> : null}
    {state.data ? <Comparison data={state.data} worktreeName={worktreeName} /> : null}
  </section>;
}

function Comparison({ data, worktreeName }: { data: TelemetryComparison; worktreeName: (path: string) => string }) {
  const { t, locale } = useI18n();
  const { left, right, timings, resources } = data;
  const unmeasured = t("analysis.notMeasured");
  const censored = data.populations.left !== "completed_execution" || data.populations.right !== "completed_execution";
  const change = (value: number | null) => value === null ? "" : ` (${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value * 100).toLocaleString(locale, { maximumFractionDigits: 0 })}%)`;

  const field = (label: string, read: (summary: TelemetryEntry["summary"]) => string): Field => ({ label, before: read(left.summary), after: read(right.summary) });
  const measure = (label: string, delta: string, before: string | null, after: string | null): Field => ({ label: `${label}: ${delta}`, before: before ?? unmeasured, after: after ?? unmeasured });
  const resource = (label: string, name: "rss" | "cpu", format: (value: number | null) => string | null, signed: (value: number | null) => string | null) => {
    const row = resources[name], comparability = resourceComparability(row), delta = signed(row.delta);
    return measure(label, comparability === "comparable" && delta !== null ? delta : t(`analysis.compare.resource.${comparability}`), format(row.left), format(row.right));
  };
  const fields: Field[] = [
    field(t("analysis.commandResult"), summary => {
      const { command } = runFacts(summary);
      const text = command === "unknown" ? t("analysis.command.unknown") : t(`testPhase.${command}`);
      return summary.exitCode === null ? text : `${text} · ${t("analysis.exitCode", { code: summary.exitCode })}`;
    }),
    field(t("analysis.runStatus"), summary => t(`testPhase.${summary.phase}`)),
    field(t("analysis.sourceCheck"), summary => t(`analysis.source.${summary.attribution}`)),
    ...(["totalMs", ...DURATION_KEYS.filter(key => key !== "totalMs")] as const).map(key => {
      const row = timings[key], comparability = timingComparability(row);
      return measure(t(`analysis.duration.${key}`), comparability === "comparable" && row.deltaMs !== null
        ? `${formatSignedDuration(row.deltaMs, locale)}${change(relativeChange(row.leftMs, row.deltaMs))}` : t(`analysis.compare.timing.${comparability}`),
      formatDuration(row.leftMs, locale), formatDuration(row.rightMs, locale));
    }),
    resource(t("analysis.peakMemory"), "rss", formatBytes, formatSignedBytes),
    resource(t("analysis.peakCpu"), "cpu", value => formatCpu(value, locale), value => formatSignedCpu(value, locale)),
    field(t("copy.name.commit"), summary => summary.sourceIdentity.head?.slice(0, 12) ?? t("analysis.noHead")),
    field(t("analysis.tech.dirty"), summary => summary.sourceIdentity.dirty === null ? unmeasured : t(summary.sourceIdentity.dirty ? "analysis.yes" : "analysis.no")),
    field(t("analysis.tech.status"), summary => shortIdentity(summary.sourceIdentity.statusDigest, 12) ?? unmeasured),
    field(t("tests.preset"), summary => presetLabel(summary.presetId)),
    field(t("testView.worktree"), summary => worktreeName(summary.worktreePath)),
    field(t("analysis.tech.command"), summary => summary.commandDigest.slice(0, 12)),
    field(t("analysis.tech.profile"), summary => summary.profileDigest.slice(0, 12)),
  ];
  const ordered = [...fields.filter(({ before, after }) => before !== after), ...fields.filter(({ before, after }) => before === after)];
  const total = timings.totalMs;
  const answer = timingComparability(total) !== "comparable" || total.deltaMs === null ? t("analysis.compare.noTime")
    : total.deltaMs === 0 ? t("analysis.compare.sameTime")
    : t(total.deltaMs < 0 ? "analysis.compare.faster" : "analysis.compare.slower", { time: formatDuration(Math.abs(total.deltaMs), locale) ?? "" });
  const side = (key: "analysis.compare.a" | "analysis.compare.b", { summary }: TelemetryEntry) => `${t(key)} · ${presetLabel(summary.presetId)} · ${new Date(summary.queuedAt).toLocaleString(locale)}`;

  return <>
    <p className="text-sm">{answer}</p>
    {censored ? <p className="flex items-start gap-2 text-sm text-warning-foreground"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{t("analysis.compare.censored")}</p> : null}
    <FieldDiffView label={t("analysis.compare.identity")} beforeLabel={side("analysis.compare.a", left)} afterLabel={side("analysis.compare.b", right)}
      before={Object.fromEntries(ordered.map(({ label, before }) => [label, before]))} after={Object.fromEntries(ordered.map(({ label, after }) => [label, after]))} />
    <details className="space-y-1 text-xs text-muted-foreground"><summary className="cursor-pointer">{t("analysis.compare.caveats")}</summary>
      <ul className="list-disc space-y-1 pl-5">
        {data.caveats.map((caveat) => { const key = caveatKey(caveat); return <li key={caveat}>{key ? t(`analysis.caveat.${key}`) : caveat}</li>; })}
        <li>{t("analysis.caveat.singlePair")}</li>
      </ul>
    </details>
  </>;
}
