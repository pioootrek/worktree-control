import { expect, test, type Locator, type Page } from "@playwright/test";
import { translate, type Locale } from "../../src/i18n/messages";
import { pilotComparison, pilotEntry, pilotSummary } from "../../src/features/telemetry/telemetry-fixtures.test-support";
import type { TelemetryComparison, TelemetryEntry, TelemetrySummary } from "../../src/features/telemetry/telemetry-types";
import { dashboardFixture, mountDashboard, type FixtureOperationApi } from "./dashboard-fixture";
import { fixtureCoverage, historyPage as storeHistoryPage, metricsFor as storeMetricsFor } from "./test-run-fixture";
import { selectLanguage } from "./shell-actions";

// Two runs reproduce the 2026-10-19 WinPath typecheck pilot, addressed by the fixture's `web` registration. Other
// entries are synthetic edge cases.
const REGISTRATION = "web";
const summary = (overrides: Partial<TelemetrySummary> = {}) => pilotSummary({ registrationId: REGISTRATION, ...overrides });
const onWeb = (entry: TelemetryEntry): TelemetryEntry => ({ ...entry, summary: { ...entry.summary, registrationId: REGISTRATION } });
const comparisonOnWeb = (): TelemetryComparison => {
  const comparison = pilotComparison();
  return { ...comparison, left: onWeb(comparison.left), right: onWeb(comparison.right) };
};
const pilotLeft = onWeb(pilotEntry());
const pilotRight = comparisonOnWeb().right;
const sourceFailed: TelemetryEntry = { detailAvailable: false, summary: summary({
  runId: "5a1c0000-0000-4000-8000-000000000001", presetId: "node:test:integration", queuedAt: "2026-10-19T17:40:00.000Z",
  phase: "failed", processOutcome: "passed", attribution: "changed", sourceReasonCodes: ["source_changed_during_execution"],
}) };
// finish() retains the successful command/source facts when finishTest() fails to close the log.
// A summary has no error field; this phase/outcome/attribution combination is its retained evidence.
const finalizationFailed: TelemetryEntry = { detailAvailable: false, summary: summary({
  runId: "5a1c0000-0000-4000-8000-000000000003", presetId: "node:build", queuedAt: "2026-10-19T17:42:00.000Z",
  phase: "failed", processOutcome: "passed", attribution: "observed_match", sourceReasonCodes: [], exitCode: 0, signal: null,
}) };
const pilotResources = pilotSummary().telemetry.resources;
const legacy: TelemetryEntry = { detailAvailable: false, summary: summary({
  runId: "5a1c0000-0000-4000-8000-000000000002", presetId: "node:lint", queuedAt: "2026-10-18T15:08:51.782Z",
  telemetry: {
    ...pilotSummary().telemetry, availability: "legacy_unknown",
    resources: { ...pilotResources, status: "legacy_unknown", intervalMs: null, sampleCount: 0, attemptCount: 0, missingSampleCount: 0, partialSampleCount: 0, cpuIntervalCount: 0,
      observedCpuWindowMs: 0, peakSampledRssBytes: null, peakSampledCpuPercent: null, peakSampledProcessCount: null, firstSampledAt: null, lastSampledAt: null, reasons: ["legacy_unknown"] },
    durations: { queueMs: null, prepareMs: null, processMs: null, cleanupMs: null, finalizationMs: null, totalMs: null, runnerWaitMs: null },
  },
}) };

const coverage = { ...fixtureCoverage(), records: 141, bytes: 198733, oldestQueuedAt: "2026-10-18T15:08:51.782Z", newestQueuedAt: "2026-10-19T17:47:49.952Z" };

/** One analysis read as the page sent it: the operation and its input. */
interface Read { operation: string; input: Record<string, unknown> }
type Filter = Parameters<typeof storeMetricsFor>[1];
const filterOf = (input: Record<string, unknown>): Filter => {
  const { limit: _limit, cursor: _cursor, ...filter } = input;
  return filter as Filter;
};
/** Metrics computed from the given summaries with the runner's published method, selected by the read's filter. */
const metricsFor = (read: Read, entries: TelemetryEntry[], matchedOverride?: number) => storeMetricsFor(entries, filterOf(read.input), matchedOverride, coverage);
const historyPage = (read: Read, items: TelemetryEntry[], nextCursor: string | null = null, scanned = items.length) => storeHistoryPage(items, filterOf(read.input), nextCursor, scanned, coverage);

/**
 * Answers the analysis view's `test_run.metrics`, `test_run.history_list` and `test_run.compare` reads and records
 * them. The dashboard's own activity read (`history_list` with the 50-run page and no exact filter) is left to the
 * fixture's store, which holds no runs here.
 */
function api(routes: (read: Read) => { status?: number; json: unknown } | null | Promise<{ status?: number; json: unknown } | null>) {
  const reads: Read[] = [];
  const handler: FixtureOperationApi = async (request, operation) => {
    if (!["test_run.metrics", "test_run.history_list", "test_run.compare"].includes(operation)) return null;
    const input = request.postDataJSON() as Record<string, unknown>;
    if (operation === "test_run.history_list" && input.limit === 50) return null;
    const read = { operation, input };
    reads.push(read);
    const answer = await routes(read);
    return answer ? { status: answer.status ?? 200, json: answer.json } : null;
  };
  return { reads, handler };
}
const refusal = (category: string, status: number, reason: string) => ({ status, json: { error: { category, status, reason, retry: "none", effect: null } } });

async function openAnalysis(page: Page, width: number) {
  if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Test analysis", exact: true }).click();
  return page.locator("[data-analysis-dashboard]");
}

const openDetails = (screen: Locator, locale: Locale = "en") => screen.getByRole("button", { name: translate(locale, "analysis.details"), exact: true }).click();

const standardRoutes = (read: Read) => {
  const failedOnly = read.input.processOutcome === "failed";
  if (read.operation === "test_run.metrics") return { json: metricsFor(read, failedOnly ? [] : [pilotRight, pilotLeft]) };
  if (read.operation === "test_run.history_list") return { json: historyPage(read, failedOnly ? [] : [pilotRight, pilotLeft, sourceFailed, legacy]) };
  if (read.operation === "test_run.compare") return { json: comparisonOnWeb() };
  return null;
};

test("summary, run detail and two-run comparison use the registry's history operations with honest sampled values", async ({ page }) => {
  const { reads, handler } = api(standardRoutes);
  const { errors } = await mountDashboard(page, dashboardFixture(), { operationApi: handler });
  const screen = await openAnalysis(page, 1440);
  await expect(page).toHaveURL(/view=analysis/);

  // The verdict comes first; two runs are too few to call it good, or to see a trend.
  const kpis = screen.locator("[data-analysis-kpis]");
  await expect(kpis).toHaveAttribute("data-analysis-tone", "unknown");
  await expect(kpis).toContainText(translate("en", "analysis.verdict.noTrend"));
  await expect(kpis).toContainText("2 of 2 runs passed. A typical run takes ");
  await expect(kpis).toContainText("Finished normally2");
  await expect(kpis).toContainText("Typical peak memory2.2 GiB");
  await expect(kpis).toContainText("2 of 2 measured");
  // The runs and their comparison come next; what explains the figures waits below them, closed.
  await expect(screen.getByRole("heading", { level: 3 })).toHaveText(["Runs", "Performance details"]);
  await expect(screen.locator("[data-analysis-phases]")).toHaveCount(0);
  await expect(screen.locator("[data-analysis-resources]")).toHaveCount(0);
  await expect(screen.getByRole("button", { name: /^Show only/ })).toHaveCount(0);
  await openDetails(screen);
  await expect(screen.getByRole("heading", { level: 4 })).toHaveText(["Command result", "Source check", "Where the time goes"]);
  await expect(screen.locator("[data-analysis-phases]")).toContainText("small sample");
  await expect(screen.locator("[data-analysis-resources]")).toContainText("Partly sampled 2");
  await expect(screen.locator("[data-analysis-resources]")).toContainText("43 samples, 41 CPU intervals");
  await expect(screen.locator("[data-analysis-coverage]")).toContainText("141 runs kept");

  const metricsRead = reads.find((read) => read.operation === "test_run.metrics")!;
  expect(metricsRead.input.registrationId).toBe(REGISTRATION);
  expect(metricsRead.input).not.toHaveProperty("projectId");
  expect(Date.parse(String(metricsRead.input.to)) - Date.parse(String(metricsRead.input.from))).toBe(7 * 86_400_000);
  const historyRead = reads.find((read) => read.operation === "test_run.history_list")!;
  expect(historyRead.input).toMatchObject({ registrationId: REGISTRATION, limit: 25 });

  const table = screen.locator("[data-analysis-runs] table");
  await expect(table.locator("tbody tr")).toHaveCount(4);
  const failedRow = table.locator("tbody tr").filter({ hasText: "test:integration" });
  // A run is named by its command and its branch; the preset's ID and the path wait in the detail.
  await expect(failedRow).not.toContainText("node:");
  await expect(failedRow).not.toContainText("/home/");
  await expect(failedRow).toContainText("Passed");
  await expect(failedRow).toContainText("Changed");
  await expect(failedRow).toContainText("Run failed on the source check");
  const legacyRow = table.locator("tbody tr").filter({ hasText: "lint" });
  await expect(legacyRow).toContainText("Not measured");
  await expect(legacyRow).not.toContainText("0 B");

  const details = failedRow.getByRole("button", { name: /^Details: test:integration/ });
  await details.click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("The command itself succeeded. The run is marked failed because the source check did not confirm the tested code.")).toBeVisible();
  await expect(sheet.getByText("The code changed while the command ran.")).toBeVisible();
  await expect(sheet.getByText("Processes started or ended between samples.")).toBeVisible();
  await expect(sheet.getByText("Only this summary is kept; retention removed the output.")).toBeVisible();
  await expect(sheet.locator("[data-analysis-detail]")).toContainText("node:test:integration");
  await page.keyboard.press("Escape");
  await expect(details).toBeFocused();

  await legacyRow.getByRole("button", { name: /^Details:/ }).click();
  await expect(page.getByRole("dialog").getByText("This run was recorded before memory and CPU sampling. There are no values; this does not mean zero.")).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Some phases were not measured, so proportions are not shown.")).toBeVisible();
  await page.keyboard.press("Escape");

  await table.getByRole("checkbox", { name: /^Select typecheck/ }).first().check();
  await table.getByRole("checkbox", { name: /^Select typecheck/ }).last().check();
  await expect(table.getByRole("checkbox", { name: /^Select lint/ })).toBeDisabled();
  await screen.getByRole("button", { name: "Compare", exact: true }).click();
  const comparison = screen.locator("[data-analysis-comparison]");
  await expect(comparison.getByRole("heading", { name: "Comparison", exact: true })).toBeFocused();
  const comparisonRead = reads.find((read) => read.operation === "test_run.compare")!;
  expect(comparisonRead.input).toEqual({ leftRunId: pilotLeft.summary.runId, rightRunId: pilotRight.summary.runId });
  // The answer, then the differences; what is the same is folded.
  await expect(comparison).toContainText("The later run was 26.2 s shorter.");
  const differences = comparison.getByRole("group", { name: "What differs", exact: true });
  await expect(differences).toContainText("Total: −26.2 s (−72%)");
  await expect(differences).not.toContainText("Test preset");
  await comparison.getByRole("button", { name: /^Show unchanged fields/ }).click();
  await expect(differences).toContainText("Test preset");
  await expect(comparison).toContainText("−1.1 GiB");
  await expect(comparison).toContainText("+27.8 pp");
  await expect(comparison).toContainText("−26.2 s");
  await expect(comparison).toContainText("Memory and CPU are sampled peaks, not exact totals.");
  await expect(comparison).toContainText("One pair of runs cannot show a lasting speed-up or slow-down.");
  await expect(comparison).not.toContainText("Not comparable");
  await comparison.getByRole("button", { name: "Close comparison" }).click();
  await expect(screen.getByRole("button", { name: "Compare", exact: true })).toBeFocused();

  // A filter change starts a new result set and clears the selection.
  await screen.getByRole("button", { name: "Show only Passed: 2" }).click();
  await expect.poll(() => reads.filter((read) => read.input.processOutcome === "passed").length).toBeGreaterThanOrEqual(2);
  await expect(screen.getByText("0 of 2 selected")).toBeVisible();
  // The part the filter was chosen in stays open over the new figures.
  await expect(screen.getByRole("button", { name: "Show only Passed: 2" })).toHaveAttribute("aria-pressed", "true");
  expect(errors).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("analysis-1440.png"), fullPage: true, animations: "disabled" });
});

for (const width of [1440, 390]) {
  for (const locale of ["en", "pl"] as const) {
    test(`finalization failure stays visible in the run list at ${width}px in ${locale}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      const entries = [finalizationFailed, sourceFailed, pilotLeft];
      const { handler } = api((read) => ({ json: read.operation === "test_run.metrics" ? metricsFor(read, entries) : historyPage(read, entries) }));
      const { errors } = await mountDashboard(page, dashboardFixture(), { operationApi: handler });
      const screen = await openAnalysis(page, width);
      if (locale === "pl") await selectLanguage(page);

      const runs = screen.locator("[data-analysis-run]");
      const named = (name: string) => runs.filter({ has: page.getByRole("button", { name: new RegExp(`: ${name}, `) }) });
      const failed = named("build");
      const source = named("test:integration");
      const passed = named("typecheck");
      const finalizationWarning = locale === "en"
        ? "The command itself succeeded, but its result could not be saved, so the run is marked failed."
        : "Samo polecenie zakończyło się sukcesem, ale nie udało się zapisać jego wyniku, więc uruchomienie oznaczono jako nieudane.";
      const sourceWarning = locale === "en" ? "Run failed on the source check" : "Uruchomienie nieudane przez kontrolę źródła";
      const commandLabel = locale === "en" ? "Passed" : "Zaliczony";
      const sourceLabel = locale === "en" ? "Matched" : "Zgodne";
      await expect(failed.getByText(finalizationWarning, { exact: true })).toBeVisible();
      await expect(failed.getByText(commandLabel, { exact: true })).toBeVisible();
      await expect(failed.getByText(sourceLabel, { exact: true })).toBeVisible();
      await expect(failed).not.toContainText(sourceWarning);
      await expect(source.getByText(sourceWarning, { exact: true })).toBeVisible();
      await expect(source.getByText(commandLabel, { exact: true })).toBeVisible();
      await expect(source.getByText(locale === "en" ? "Changed" : "Zmienione", { exact: true })).toBeVisible();
      await expect(source).not.toContainText(finalizationWarning);
      await expect(passed.getByText(commandLabel, { exact: true })).toBeVisible();
      await expect(passed.getByText(sourceLabel, { exact: true })).toBeVisible();
      await expect(passed).not.toContainText(finalizationWarning);
      await expect(passed).not.toContainText(sourceWarning);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      expect(errors).toEqual([]);
    });
  }
}

test("comparison explains a null resource delta without disabling other measures", async ({ page }) => {
  const comparison = comparisonOnWeb();
  comparison.resources.cpu = { ...comparison.resources.cpu, delta: null };
  comparison.populations.right = "cancelled";
  const { handler } = api((read) => read.operation === "test_run.compare" ? { json: comparison } : standardRoutes(read));
  await mountDashboard(page, dashboardFixture(), { operationApi: handler });
  const screen = await openAnalysis(page, 1440);
  const table = screen.locator("[data-analysis-runs] table");
  await table.getByRole("checkbox", { name: /^Select typecheck/ }).first().check();
  await table.getByRole("checkbox", { name: /^Select typecheck/ }).last().check();
  await screen.getByRole("button", { name: "Compare", exact: true }).click();
  const panel = screen.locator("[data-analysis-comparison]");
  await expect(panel).toContainText("Not comparable: sampling quality or run state");
  await expect(panel).toContainText("−1.1 GiB");
  await expect(panel).toContainText("At least one run did not finish normally.");
});

test("an empty filtered page with a next cursor continues to older runs and pages back", async ({ page }) => {
  const { reads, handler } = api((read) => {
    if (read.operation === "test_run.metrics") return { json: metricsFor(read, [pilotLeft]) };
    const cursor = read.input.cursor;
    if (!cursor) return { json: historyPage(read, [], "page-2", 1000) };
    if (cursor === "page-2") return { json: historyPage(read, [pilotLeft], "page-3") };
    return refusal("invalid_request", 400, "invalid_cursor");
  });
  await mountDashboard(page, dashboardFixture(), { operationApi: handler });
  const screen = await openAnalysis(page, 1440);
  await expect(screen.locator("[data-analysis-empty]")).toContainText("None of the 1000 kept runs checked so far match.");
  await screen.getByRole("button", { name: "Check older runs" }).click();
  await expect(screen.locator("[data-analysis-runs] tbody tr")).toHaveCount(1);
  await expect(screen.getByRole("heading", { name: "Runs" })).toBeFocused();
  expect(reads.filter((read) => read.input.cursor === "page-2")).toHaveLength(1);
  await screen.getByRole("navigation", { name: "Run pages" }).getByRole("button", { name: "Older" }).click();
  // The page shows its own fixed text, never the controller's.
  await expect(screen.getByRole("alert")).toContainText("Could not read run history: Could not read the tests.");
  // Trying again re-anchors the window, so the listing restarts at its first page.
  await screen.getByRole("alert").getByRole("button", { name: "Try again" }).click();
  await expect(screen.locator("[data-analysis-empty]")).toBeVisible();
});

test("a slow response for an old filter cannot replace the current result", async ({ page }) => {
  const { handler } = api(async (read) => {
    const failedOnly = read.input.processOutcome === "failed";
    if (!failedOnly) await new Promise((resolve) => setTimeout(resolve, 1200));
    if (read.operation === "test_run.metrics") return { json: failedOnly ? metricsFor(read, []) : metricsFor(read, [pilotLeft], 99) };
    return { json: historyPage(read, failedOnly ? [] : [pilotLeft]) };
  });
  await mountDashboard(page, dashboardFixture(), { operationApi: handler });
  const screen = await openAnalysis(page, 1440);
  await screen.getByRole("combobox", { name: "Command result" }).click();
  await page.getByRole("option", { name: "Failed", exact: true }).click();
  await expect(screen.getByText("No runs in this period match these filters.").first()).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(screen.locator("[data-analysis-kpis]")).toHaveCount(0);
  await expect(screen).not.toContainText("99");
});

test("permission failures and aggregate scope have explicit states", async ({ page }) => {
  const data = dashboardFixture();
  const second = structuredClone(data.projects[0]);
  second.project.id = "api"; second.project.name = "Fixture API";
  data.projects.push(second);
  const { handler } = api(() => refusal("forbidden", 403, "permission_denied"));
  await mountDashboard(page, data, { operationApi: handler });
  const screen = await openAnalysis(page, 1440);
  await expect(screen.getByRole("alert").first()).toContainText("This access cannot read this registration's run history.");
  await expect(screen.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /All projects/ }).click();
  await expect(page.getByRole("heading", { name: "Choose one project" })).toBeVisible();
});

for (const refusedBy of ["the next page", "a comparison"] as const) {
  test(`a refusal of access by ${refusedBy} drops the summary, the runs and the selection already read`, async ({ page }) => {
    let revoked = false;
    const { reads, handler } = api((read) => {
      if (revoked) return refusal("forbidden", 403, "permission_denied");
      if (read.operation === "test_run.history_list") return { json: historyPage(read, [pilotLeft, pilotRight], "page-2") };
      return standardRoutes(read);
    });
    await mountDashboard(page, dashboardFixture(), { operationApi: handler });
    const screen = await openAnalysis(page, 1440);
    const rows = screen.locator("[data-analysis-runs] tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(screen.locator("[data-analysis-kpis]")).toBeVisible();
    for (const box of await rows.getByRole("checkbox").all()) await box.check();
    revoked = true;
    const before = reads.length;
    if (refusedBy === "a comparison") await screen.getByRole("button", { name: "Compare", exact: true }).click();
    else await screen.getByRole("navigation", { name: "Run pages" }).getByRole("button", { name: "Older" }).click();
    await expect(screen.getByRole("alert").first()).toContainText("This access cannot read this registration's run history.");
    await expect(screen.locator("[data-analysis-kpis]")).toHaveCount(0);
    await expect(rows).toHaveCount(0);
    await expect(screen.locator("[data-analysis-comparison]")).toHaveCount(0);
    // The refusal is not repeated by itself.
    await page.waitForTimeout(500);
    expect(reads.length - before).toBe(1);
  });
}

test("mobile layout shows one line per run without horizontal scrolling, in Polish", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { handler } = api(standardRoutes);
  await mountDashboard(page, dashboardFixture(), { operationApi: handler });
  const screen = await openAnalysis(page, 390);
  await expect(screen.locator("[data-analysis-run]")).toHaveCount(4);
  await expect(screen.locator("[data-analysis-runs] thead")).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await selectLanguage(page);
  await openDetails(screen, "pl");
  await expect(screen.getByRole("heading", { name: "Gdzie idzie czas" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(screen.locator("[data-analysis-run]").filter({ hasText: "test:integration" })).toContainText("Uruchomienie nieudane przez kontrolę źródła");
  await screen.locator("[data-analysis-run]").first().getByRole("button", { name: /^Szczegóły:/ }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Pamięć i CPU" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: test.info().outputPath("analysis-390-pl.png"), fullPage: true, animations: "disabled" });
});

test("the verdict names what became slower and how much of it passed, and a run opens from anywhere on its line", async ({ page }) => {
  const base = pilotSummary().telemetry;
  const timed = (presetId: string, seconds: number[], from: number): TelemetryEntry[] => seconds.map((value, index) => ({ detailAvailable: true, summary: summary({
    runId: `5a1c0000-0000-4000-8000-${String(from + index).padStart(12, "0")}`, presetId, queuedAt: new Date(Date.parse("2026-10-19T17:00:00.000Z") - index * 60_000).toISOString(),
    telemetry: { ...base, durations: { ...base.durations, processMs: value * 1000 } },
  }) }));
  const entries = [...timed("node:build", [40, 41, 39, 20, 21, 19], 100), ...timed("node:lint", [5, 5, 5, 5, 5, 5], 200)];
  const { handler } = api((read) => ({ json: read.operation === "test_run.metrics" ? metricsFor(read, entries) : historyPage(read, entries) }));
  const { errors } = await mountDashboard(page, dashboardFixture(), { operationApi: handler });
  const screen = await openAnalysis(page, 1440);
  const kpis = screen.locator("[data-analysis-kpis]");
  await expect(kpis).toHaveAttribute("data-analysis-tone", "attention");
  await expect(kpis).toContainText("12 of 12 runs passed.");
  await expect(kpis).toContainText("Slower lately: build (+100%).");
  await expect(screen.locator("[data-analysis-run]")).toHaveCount(12);
  await screen.locator("[data-analysis-run]").first().getByText("Passed", { exact: true }).click({ force: true });
  await expect(page.getByRole("dialog").getByRole("heading", { name: "build", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the verdict names the runs it counts when some gave no result, in both languages and in the singular", async ({ page }) => {
  const outcome = (n: number, processOutcome: "passed" | "failed" | "cancelled"): TelemetryEntry => ({ detailAvailable: true, summary: summary({
    runId: `5a1c0000-0000-4000-8000-${String(400 + n).padStart(12, "0")}`, presetId: "node:lint", queuedAt: new Date(Date.parse("2026-10-19T17:00:00.000Z") - n * 60_000).toISOString(),
    phase: processOutcome, processOutcome, exitCode: processOutcome === "passed" ? 0 : processOutcome === "failed" ? 1 : null,
  }) });
  let entries = [outcome(1, "passed"), outcome(2, "passed"), outcome(3, "failed"), outcome(4, "cancelled"), outcome(5, "cancelled")];
  const { handler } = api((read) => ({ json: read.operation === "test_run.metrics" ? metricsFor(read, entries) : historyPage(read, entries) }));
  const { errors } = await mountDashboard(page, dashboardFixture(), { operationApi: handler });
  const screen = await openAnalysis(page, 1440);
  const kpis = screen.locator("[data-analysis-kpis]");
  await expect(kpis).toContainText("2 of 3 runs passed. Left out as cancelled or without a result: 2. A typical run takes ");
  await selectLanguage(page);
  await expect(kpis).toContainText("Zaliczone: 2 z 3 uruchomień. Pominięte, bo anulowane lub bez wyniku: 2. Typowy czas: ");
  entries = [outcome(1, "passed"), outcome(4, "cancelled")];
  await screen.getByRole("button", { name: translate("pl", "analysis.refresh"), exact: true }).click();
  await expect(kpis).toContainText("Zaliczone: 1 z 1 uruchomienia. Pominięte, bo anulowane lub bez wyniku: 1.");
  await selectLanguage(page, "pl");
  await expect(kpis).toContainText("1 of 1 run passed. Left out as cancelled or without a result: 1.");
  expect(errors).toEqual([]);
});

for (const truncated of [false, true]) {
  test(`a period without failures is ${truncated ? "not called good when runs were left out of it" : "good when every run was read"}`, async ({ page }) => {
    const entries = Array.from({ length: 12 }, (_, index): TelemetryEntry => ({ detailAvailable: true, summary: summary({
      runId: `5a1c0000-0000-4000-8000-${String(300 + index).padStart(12, "0")}`, presetId: "node:lint", queuedAt: new Date(Date.parse("2026-10-19T17:00:00.000Z") - index * 60_000).toISOString(),
    }) }));
    const { handler } = api((read) => {
      if (read.operation !== "test_run.metrics") return { json: historyPage(read, entries) };
      const metrics = metricsFor(read, entries);
      return { json: { ...metrics, selection: { ...metrics.selection, truncated } } };
    });
    const { errors } = await mountDashboard(page, dashboardFixture(), { operationApi: handler });
    const kpis = (await openAnalysis(page, 1440)).locator("[data-analysis-kpis]");
    await expect(kpis).toContainText("12 of 12 runs passed.");
    await expect(kpis).toHaveAttribute("data-analysis-tone", truncated ? "unknown" : "good");
    expect(errors).toEqual([]);
  });
}
