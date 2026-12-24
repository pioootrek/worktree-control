import { expect, test } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { dashboardFixture, emitChange, mountDashboard, fixtureRunId, testRunFixture } from "./dashboard-fixture";
import { selectLanguage } from "./shell-actions";
import { en } from "./dashboard-support";

/** A finished run whose source matched at every observation point, at `head` and clean. */
const matchedRun = (head: string) => testRunFixture({ attribution: "observed_match", sourceReasonCodes: [], sourceIdentity: { head, statusDigest: "clean", dirty: false } });

for (const width of [390, 1440]) {
  test(`tests dashboard separates outcomes, filters history and opens details at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    // Each run failed on the queue's source check while its command passed: the command's own result is shown.
    data.projects[0].testRuns = Array.from({ length: 24 }, (_, i) => testRunFixture({ runId: fixtureRunId(i + 1), presetId: `node:test-${i}`, phase: "failed", queuedAt: new Date(Date.now() - i * 60000).toISOString() }));
    const active = testRunFixture({ runId: fixtureRunId(99), presetId: "node:hold", phase: "running", finishedAt: null, processOutcome: null, exitCode: null });
    data.projects[0].testRuns.push(active);
    const { requests, errors, tests } = await mountDashboard(page, data);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    await expect(screen).toContainText("Shows at most the 50 newest runs of the last 30 days per registration.");
    // The runs come from one bounded history read of the registration: summaries, no output.
    expect(tests.calls.filter(call => call.operation === "test_run.history_list").map(call => call.body)).toContainEqual(expect.objectContaining({ registrationId: "web", limit: 50 }));
    await expect(screen.getByRole("button", { name: /^Failed results/ })).toContainText("0");
    await expect(screen.getByRole("button", { name: /^Running\s/ })).toContainText("1");
    await expect(screen.locator('[data-slot="badge"]').filter({ hasText: /^Failed$/ })).toHaveCount(0);
    await expect(screen.locator("[data-operation-target]")).toHaveCount(0);
    await expect(screen.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
    await screen.getByRole("tab", { name: "History", exact: true }).click();
    const panel = screen.getByRole("tabpanel");
    await expect(panel.locator("tbody tr")).toHaveCount(10);
    const pages = screen.getByRole("navigation", { name: "Test result pages" });
    await pages.getByRole("button", { name: "Next", exact: true }).click();
    await expect(pages).toContainText("2 / 3");
    await screen.getByRole("searchbox", { name: "Search runs", exact: true }).fill("test-11");
    await expect(panel.locator("tbody tr")).toHaveCount(1);
    await expect(pages).toContainText("1 / 1");
    const details = panel.getByRole("button", { name: "Result: test-11 · main", exact: true });
    await details.click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText("Passed");
    await expect(drawer).toContainText("Source unverified");
    await expect(drawer).toContainText("At execution:");
    await expect(drawer).toContainText("Now: Unknown");
    await expect(drawer).not.toContainText("fixture result output");
    await drawer.getByRole("button", { name: "Show output", exact: true }).click();
    await expect(drawer.getByRole("region", { name: "Command output", exact: true })).toContainText("fixture result output");
    await page.screenshot({ path: test.info().outputPath("test-details.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(details).toBeFocused();
    await screen.getByRole("searchbox", { name: "Search runs", exact: true }).fill("");
    if (width < 768) await screen.getByRole("button", { name: /^Filters/ }).click();
    await screen.getByRole("combobox", { name: "Command result", exact: true }).click();
    await page.getByRole("option", { name: "Failed", exact: true }).click();
    await expect(panel).toContainText("No runs match these filters.");
    await screen.getByRole("combobox", { name: "Command result", exact: true }).click();
    await page.getByRole("option", { name: "All", exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("tests-dashboard.png"), fullPage: true, animations: "disabled" });
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test(`tests dashboard names known current local changes without treating a run as current at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    const snapshot = data.projects[0];
    const run = matchedRun(snapshot.worktrees[0].head);
    snapshot.worktrees[0].dirty = true;
    snapshot.testRuns = [run];
    const { requests, errors } = await mountDashboard(page, data);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    const entry = width < 1280 ? screen.locator("[data-test-result]") : screen.getByRole("tabpanel").locator("tbody tr");
    await expect(entry.getByText("At execution: Source matched at observation points", { exact: true })).toBeVisible();
    await expect(entry).toContainText("Now: Local changes");
    await expect(entry).toContainText("Local changes at last read");
    await expect(screen.getByRole("button", { name: /Possibly outdated/ })).toContainText("1");
    await screen.getByRole("button", { name: "Result: test · main" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText("Now: Local changes");
    await expect(drawer).toContainText("The last read found local changes. The result does not confirm their contents");
    await expect(drawer).not.toContainText("Now: Matches current commit");
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const [state, width] of [["unavailable", 390], ["loading", 1440]] as const) {
  test(`a dirty worktree whose next discovery is ${state} keeps last-read relevance at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const data = dashboardFixture();
    const snapshot = data.projects[0];
    snapshot.testRuns = [matchedRun(snapshot.worktrees[0].head)];
    snapshot.worktrees[0].dirty = true;
    const { requests, errors, scans } = await mountDashboard(page, data);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    const entry = width < 1280 ? screen.locator("[data-test-result]") : screen.getByRole("tabpanel").locator("tbody tr");
    await expect(entry.getByText(/^Now: Local changes(?: · |$)/)).toBeVisible();
    // The next discovery fails, or its answer never comes: the last read is still shown, as such.
    if (state === "unavailable") snapshot.discoveryFails = true;
    else await page.route("**/api/operations/project.worktrees", () => undefined);
    const discovery = page.waitForRequest("**/api/operations/project.worktrees");
    await emitChange(page, ["metadata"], ["web"]);
    await discovery;
    await expect(entry).toContainText("At execution: Source matched at observation points");
    await expect(entry.getByText(/^Now: Local changes at last read(?: · |$)/)).toBeVisible();
    await expect(entry).toContainText(translate("en", `testView.reason.discovery_${state}`));
    await screen.getByRole("button", { name: "Result: test · main" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText(/^Now: Local changes at last read$/)).toBeVisible();
    await expect(drawer).toContainText(translate("en", `testView.reasonDetail.discovery_${state}`));
    await expect(drawer).not.toContainText("Now: Matches current commit");
    expect(scans).toHaveLength(state === "unavailable" ? 3 : 2);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("refreshing a dirty worktree keeps relevance unknown until Git reports it clean", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  const run = matchedRun(snapshot.worktrees[0].head);
  snapshot.testRuns = [run];
  snapshot.worktrees[0].dirty = true;
  const { errors, scans } = await mountDashboard(page, data);
  await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
  const screen = page.locator("[data-tests-dashboard]");
  await screen.getByRole("button", { name: "Result: test · main" }).click();
  const drawer = page.getByRole("dialog");
  const refresh = drawer.getByRole("button", { name: en("discovery.refresh"), exact: true });
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect.poll(() => scans.length).toBe(3);
  await expect(refresh).toBeEnabled();
  await expect(drawer).toContainText("Now: Local changes");
  await expect(drawer).not.toContainText("Now: Matches current commit");
  snapshot.worktrees[0].dirty = false;
  await refresh.click();
  await expect(drawer).toContainText("Now: Matches current commit");
  await expect(refresh).toHaveCount(0);
  expect(scans).toHaveLength(4);
  expect(errors).toEqual([]);
});

for (const [width, locale] of [[320, "en"], [1440, "pl"]] as const) {
  test(`a failed discovery explains an observed source match and refreshes in ${locale} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 600 : 900 });
    const data = dashboardFixture();
    const snapshot = data.projects[0];
    const run = matchedRun(snapshot.worktrees[0].head);
    snapshot.testRuns = [run];
    const { errors, scans } = await mountDashboard(page, data);
    if (locale === "pl") await selectLanguage(page, "en");
    if (width < 768) await page.getByRole("button", { name: translate(locale, "dashboard.toggleNavigation") }).click();
    await page.getByRole("navigation").getByRole("button", { name: translate(locale, "dashboard.navTests"), exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    const entry = width < 1280 ? screen.locator("[data-test-result]") : screen.getByRole("tabpanel").locator("tbody tr");
    await expect(entry).toContainText(translate(locale, "testView.source.current"));
    snapshot.discoveryFails = true;
    await emitChange(page, ["metadata"], ["web"]);
    await expect(entry).toContainText(translate(locale, "testSource.observed_match"));
    await expect(entry).toContainText(translate(locale, "testView.reason.discovery_unavailable"));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await screen.getByRole("button", { name: translate(locale, "testView.detailsFor", { name: "test", branch: "main" }) }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText(translate(locale, "testView.reasonDetail.discovery_unavailable"));
    // The summary names the observed HEAD; the status read alone names the HEADs at queueing and before the start.
    await expect(drawer).toContainText(`${translate(locale, "testView.observedRevision")}: ${run.sourceIdentity.head}`);
    const status = drawer.locator("[data-test-run-status]");
    await expect(status).toContainText(translate(locale, "testView.queuedRevision"));
    await expect(status).toContainText(translate(locale, "testView.preflightRevision"));
    await expect(status).toContainText(run.sourceIdentity.head!);
    await drawer.getByRole("button", { name: translate(locale, "tests.output.load") }).click();
    await expect(drawer.getByRole("region", { name: translate(locale, "tests.output.title") })).toBeFocused();
    const refresh = drawer.getByRole("button", { name: translate(locale, "discovery.refresh"), exact: true });
    await refresh.click();
    await expect.poll(() => scans.length).toBe(4);
    await expect(drawer).toContainText(translate(locale, "testView.reasonDetail.discovery_unavailable"));
    snapshot.discoveryFails = false;
    await refresh.click();
    await expect(drawer).toContainText(translate(locale, "testView.source.current"));
    await expect(refresh).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(screen.getByRole("button", { name: translate(locale, "testView.detailsFor", { name: "test", branch: "main" }) })).toBeFocused();
    expect(scans).toHaveLength(5);
    expect(errors).toEqual([]);
  });
}

test("a cancelled queued run says the command never started, with a localized close control", async ({ page }) => {
  const data = dashboardFixture();
  const run = testRunFixture({ phase: "cancelled", startedAt: null, exitCode: null, attribution: "pending", processOutcome: "cancelled", sourceReasonCodes: [] });
  data.projects[0].testRuns = [run];
  await mountDashboard(page, data);
  await selectLanguage(page, "en");
  await page.getByRole("navigation").getByRole("button", { name: "Testy", exact: true }).click();
  await page.getByRole("tab", { name: "Historia", exact: true }).click();
  await page.locator("[data-tests-dashboard]").getByRole("button", { name: "Wynik: test · main" }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText("Nie uruchomiono polecenia");
  await expect(drawer).not.toContainText("Oczekuje na sprawdzenie źródła");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Uruchom test", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Zamknij", exact: true })).toBeVisible();
});

test("test launch dialog follows the chosen worktree and resets its preset", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alt", branch: "feature/alt" });
  snapshot.testPresets.push({ worktreePath: "/fixture/alt", presets: [{ ...snapshot.testPresets[0].presets[0], id: "node:check", name: "check" }], error: null });
  const { requests, errors, tests } = await mountDashboard(page, data);
  await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
  await page.getByRole("button", { name: "Run test", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Worktree", exact: true }).click();
  await page.getByRole("option", { name: /feature\/alt/ }).click();
  await expect(dialog.getByRole("combobox", { name: "Test preset", exact: true })).toContainText("check");
  await dialog.getByRole("button", { name: "Run test", exact: true }).click();
  await expect(dialog).toBeHidden();
  const enqueued = tests.calls.filter(call => call.operation === "test_run.enqueue").map(call => call.body);
  expect(enqueued).toEqual([expect.objectContaining({ registrationId: "web", worktreePath: "/fixture/alt", presetId: "node:check" })]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});
