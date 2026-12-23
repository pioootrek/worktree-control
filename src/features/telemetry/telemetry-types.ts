import type { TestRunInput } from "@/shared/contracts/test-run-operations";
import type { TestRunResult, TestRunSummaryEntryDto } from "@/shared/contracts/test-run-results";

/**
 * The analysis view's data as the registry releases it (D3-7): `test_run.history_list`, `test_run.metrics` and
 * `test_run.compare` addressed by registration. Summaries carry ids, preset, phase, outcome, timestamps, digests and
 * telemetry only: never a command, output or holder.
 */
export type TelemetryEntry = TestRunSummaryEntryDto;
export type TelemetrySummary = TelemetryEntry["summary"];
export type TelemetryPage = TestRunResult<"test_run.history_list">;
export type TelemetryMetrics = TestRunResult<"test_run.metrics">;
export type TelemetryComparison = TestRunResult<"test_run.compare">;
export type TelemetryCoverage = TelemetryPage["coverage"];
/** One registration's anchored window with its exact filters, as `test_run.metrics` takes it. */
export type TelemetryFilter = TestRunInput<"test_run.metrics">;
