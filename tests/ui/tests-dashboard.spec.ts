import { expect, test, type Page } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { dashboardFixture, emitChange, mountDashboard, fixtureRunId, testRunFixture } from "./dashboard-fixture";
import { openSection } from "./detail-focus-support";
import { quiet } from "./event-fixture";
import { openView, selectLanguage } from "./shell-actions";
import { en, extraSnapshot } from "./dashboard-support";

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
    await expect(screen.locator('[data-test-outcome="failed"]')).toHaveCount(0);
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
    await expect(screen.locator("[data-test-result] [data-code-state]")).toHaveText("Local changes");
    // The verdict on top agrees: the passed run says nothing certain about the changed code.
    await expect(screen.locator('[data-tests-verdict="outdated"]')).toContainText("main: test");
    await expect(screen.getByRole("button", { name: /Possibly outdated/ })).toContainText("1");
    await screen.getByRole("button", { name: "Result: test · main" }).click();
    const drawer = page.getByRole("dialog");
    // What the run observed stands beside what the last read says, in the detail alone.
    await expect(drawer.locator("[data-test-source-at-run]")).toHaveText("At execution: Source matched at observation points");
    await expect(drawer.locator("[data-test-source-now]")).toHaveText("Now: Local changes");
    // Why is folded under its question.
    const why = drawer.getByText("The last read found local changes. The result does not confirm their contents");
    await expect(why).toBeHidden();
    await drawer.getByText(en("testView.whyOutdated"), { exact: true }).click();
    await expect(why).toBeVisible();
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
    const code = screen.locator("[data-test-result] [data-code-state]");
    await expect(code).toHaveText("Local changes");
    const before = scans.length;
    await screen.getByRole("button", { name: "Result: test · main" }).click();
    const drawer = page.getByRole("dialog");
    // The next discovery fails, or its answer never comes: the last read is still shown, as such.
    if (state === "unavailable") snapshot.discoveryFails = true;
    else await page.route("**/api/operations/project.worktrees", () => undefined);
    const discovery = page.waitForRequest("**/api/operations/project.worktrees");
    await drawer.getByRole("button", { name: en("discovery.refresh"), exact: true }).click();
    await discovery;
    const text = `Local changes at last read · ${en(`testView.reason.discovery_${state}`)}`;
    await expect(drawer.locator("[data-test-source-at-run]")).toHaveText("At execution: Source matched at observation points");
    await expect(drawer.locator("[data-test-source-now]")).toHaveText(`Now: ${text}`);
    await expect(drawer).toContainText(en(`testView.reasonDetail.discovery_${state}`));
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(code).toHaveText(text);
    // A held scan never reaches the fixture.
    expect(scans).toHaveLength(state === "unavailable" ? before + 1 : before);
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
  const before = scans.length;
  await refresh.click();
  await expect.poll(() => scans.length).toBe(before + 1);
  await expect(refresh).toBeEnabled();
  await expect(drawer).toContainText("Now: Local changes");
  await expect(drawer).not.toContainText("Now: Matches current commit");
  snapshot.worktrees[0].dirty = false;
  await refresh.click();
  await expect(drawer).toContainText("Now: Matches current commit");
  await expect(refresh).toHaveCount(0);
  expect(scans).toHaveLength(before + 2);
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
    const openView = async (view: "dashboard.navTests" | "dashboard.navWorktrees") => {
      if (width < 768) await page.getByRole("button", { name: translate(locale, "dashboard.toggleNavigation") }).click();
      await page.getByRole("navigation").getByRole("button", { name: translate(locale, view), exact: true }).click();
    };
    await openView("dashboard.navTests");
    const screen = page.locator("[data-tests-dashboard]");
    const code = screen.locator("[data-test-result] [data-code-state]");
    await expect(code).toHaveText(translate(locale, "testView.source.current"));
    // An event marks the trees, and the view reads them again when it opens; it scans by itself at most once a minute.
    await openView("dashboard.navWorktrees");
    const listed = page.waitForRequest("**/api/operations/project.list");
    await emitChange(page, ["metadata"], ["web"]);
    await listed;
    snapshot.discoveryFails = true;
    const before = scans.length;
    await openView("dashboard.navTests");
    await expect(code).toHaveText(`${translate(locale, "testView.source.unknown")} · ${translate(locale, "testView.reason.discovery_unavailable")}`);
    expect(scans).toHaveLength(before + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await screen.getByRole("button", { name: translate(locale, "testView.detailsFor", { name: "test", branch: "main" }) }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText(translate(locale, "testView.reasonDetail.discovery_unavailable"));
    await expect(drawer.locator("[data-test-source-at-run]")).toContainText(translate(locale, "testSource.observed_match"));
    // The summary names the observed HEAD; the status read alone names the HEADs at queueing and before the start.
    const values = drawer.locator("[data-test-run-values]");
    await expect(values).toContainText(translate(locale, "testView.observedRevision"));
    await expect(values).toContainText(run.sourceIdentity.head!);
    const technical = drawer.locator("[data-test-run-technical]");
    await expect(technical).toContainText(translate(locale, "testView.queuedRevision"));
    await expect(technical).toContainText(translate(locale, "testView.preflightRevision"));
    await expect(technical).toContainText(run.sourceIdentity.head!);
    await drawer.getByRole("button", { name: translate(locale, "tests.output.load") }).click();
    await expect(drawer.getByRole("region", { name: translate(locale, "tests.output.title") })).toBeFocused();
    const refresh = drawer.getByRole("button", { name: translate(locale, "discovery.refresh"), exact: true });
    await refresh.click();
    await expect.poll(() => scans.length).toBe(before + 2);
    await expect(drawer).toContainText(translate(locale, "testView.reasonDetail.discovery_unavailable"));
    snapshot.discoveryFails = false;
    await refresh.click();
    await expect(drawer).toContainText(translate(locale, "testView.source.current"));
    await expect(refresh).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(screen.getByRole("button", { name: translate(locale, "testView.detailsFor", { name: "test", branch: "main" }) })).toBeFocused();
    expect(scans).toHaveLength(before + 3);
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
  // The choice's name carries its value: "Worktree main · abcdef1".
  await dialog.getByRole("combobox", { name: /^Worktree/ }).click();
  await page.getByRole("option", { name: /feature\/alt/ }).click();
  await expect(dialog.getByRole("combobox", { name: /^Test preset/ })).toContainText("check");
  await dialog.getByRole("button", { name: "Run test", exact: true }).click();
  await expect(dialog).toBeHidden();
  const enqueued = tests.calls.filter(call => call.operation === "test_run.enqueue").map(call => call.body);
  expect(enqueued).toEqual([expect.objectContaining({ registrationId: "web", worktreePath: "/fixture/alt", presetId: "node:check" })]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

/** The text the page wrote to the clipboard, newest last. */
async function recordClipboard(page: Page) {
  await page.addInitScript(() => {
    const written: string[] = [];
    Object.assign(window, { fixtureClipboard: written });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
  });
  return () => page.evaluate(() => (window as unknown as { fixtureClipboard: string[] }).fixtureClipboard);
}
const enqueued = (tests: Awaited<ReturnType<typeof mountDashboard>>["tests"]) => tests.calls.filter(call => call.operation === "test_run.enqueue");
const failure = { phase: "failed", processOutcome: "failed", exitCode: 1 } as const;

for (const width of [320, 1440]) {
  test(`a failed run says why in the list, and Tests that the current code fails, at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const data = dashboardFixture();
    const { head } = data.projects[0].worktrees[0];
    data.projects[0].testPresets[0].presets.push({ ...data.projects[0].testPresets[0].presets[0], id: "node:lint", name: "lint" });
    const failed = { ...matchedRun(head), ...failure, runId: fixtureRunId(2), logs: ["first line", "AssertionError: expected 1 to be 2", "  at sum.test.ts:3", "ELIFECYCLE  Command failed with exit code 1."] };
    data.projects[0].testRuns = [failed, { ...matchedRun(head), presetId: "node:lint" }];
    const { errors, tests } = await mountDashboard(page, data);
    await openSection(page, "Tests", width);
    const screen = page.locator("[data-tests-dashboard]");
    await expect(screen.locator('[data-tests-verdict="failing"]')).toContainText(en("testView.verdict.failing", { scope: "main", presets: "test" }));
    const excerpt = screen.locator("[data-test-excerpt]");
    await expect(excerpt).toHaveCount(1);
    await expect(excerpt).toContainText("AssertionError: expected 1 to be 2");
    await expect(excerpt).not.toContainText("ELIFECYCLE");
    // One bounded read for the one failed result, none for the passed one.
    expect(tests.calls.filter(call => call.operation === "test_run.logs").map(call => (call.body as { runId: string }).runId)).toEqual([failed.runId]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("failed-run.png"), fullPage: true, animations: "disabled" });

    // The count is a filter, and one button leaves it.
    await screen.getByRole("button", { name: /^Failed results/ }).click();
    await expect(screen.locator("[data-test-result]")).toHaveCount(1);
    await screen.getByRole("searchbox", { name: "Search runs", exact: true }).fill("nothing like it");
    await expect(screen.getByRole("tabpanel")).toContainText("No runs match these filters.");
    await screen.getByRole("tabpanel").getByRole("button", { name: en("testView.clearFilters"), exact: true }).click();
    await expect(screen.locator("[data-test-result]")).toHaveCount(2);
    expect(errors).toEqual([]);
  });
}

/** The whole-output reads of a run's sheet; the list reads the last 80 lines of a failed result for itself. */
const sheetReads = (tests: Awaited<ReturnType<typeof mountDashboard>>["tests"]) =>
  tests.calls.filter(call => call.operation === "test_run.logs" && (call.body as { limit: number }).limit === 200).length;

for (const [locale, width] of [["en", 320], ["pl", 1440]] as const) {
  test(`a failed run opens on its error, before everything else, in ${locale} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const t = (key: Parameters<typeof translate>[1], values?: Record<string, string | number>) => translate(locale, key, values);
    const data = dashboardFixture();
    const lines = [...Array.from({ length: 60 }, (_, index) => `case ${index + 1} of the suite`), "AssertionError: expected 1 to be 2", "  at sum.test.ts:3"];
    data.projects[0].testRuns = [{ ...matchedRun(data.projects[0].worktrees[0].head), ...failure, logs: lines }];
    data.projects[0].worktrees[0].dirty = true;
    const { errors, tests } = await mountDashboard(page, data);
    if (locale === "pl") await selectLanguage(page);
    if (width < 768) await page.getByRole("button", { name: t("dashboard.toggleNavigation"), exact: true }).click();
    await openView(page, "dashboard.navTests", locale);
    const row = page.locator("[data-tests-dashboard]").getByRole("button", { name: t("testView.detailsFor", { name: "test", branch: "main" }), exact: true });
    await expect(page.locator("[data-test-excerpt]")).toContainText("AssertionError");
    expect(sheetReads(tests)).toBe(0);

    await row.click();
    const drawer = page.getByRole("dialog");
    // Nothing was pressed or scrolled: the error is on screen, and the focus is on the output's button.
    await expect(drawer.locator("[data-test-output] [data-error-line]")).toBeInViewport();
    expect(await drawer.evaluate(element => element.scrollTop)).toBe(0);
    await expect(drawer.getByRole("button", { name: t("tests.output.reload"), exact: true })).toBeFocused();
    const top = async (selector: string) => (await drawer.locator(selector).boundingBox())!.y;
    expect(await top("[data-test-output]")).toBeLessThan(await top("[data-test-source-now]"));
    expect(await top("[data-test-output]")).toBeLessThan(await top("[data-test-run-status]"));
    await expect(drawer.getByText(t("testView.whyOutdated"), { exact: true })).toBeVisible();
    await expect(drawer.getByText(t("testView.reasonDetail.current_dirty"), { exact: true })).toBeHidden();
    await page.screenshot({ path: test.info().outputPath("failed-run-sheet.png"), animations: "disabled" });

    // One read for one opening: an event reads the runs again, not the output.
    const lists = () => tests.calls.filter(call => call.operation === "test_run.history_list").length;
    const before = lists();
    await emitChange(page, ["tests"], ["web"]);
    await expect.poll(lists).toBeGreaterThan(before);
    await quiet(page);
    expect(sheetReads(tests)).toBe(1);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(row).toBeFocused();
    await row.click();
    await expect(drawer.locator("[data-test-output]")).toContainText("AssertionError");
    expect(sheetReads(tests)).toBe(2);
    expect(errors).toEqual([]);
  });
}

test("a run that fails while its sheet is open keeps the output's button, and an event reads no output", async ({ page }) => {
  const data = dashboardFixture();
  const active = testRunFixture({ phase: "running", finishedAt: null, processOutcome: null, exitCode: null, attribution: "pending", logs: ["Error: late"] });
  data.projects[0].testRuns = [active];
  const { errors, tests } = await mountDashboard(page, data);
  await openSection(page, "Tests", 1440);
  await page.locator("[data-tests-active]").getByRole("button", { name: "Result: test · main", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.locator("[data-test-run-status]")).toContainText("Running");
  Object.assign(active, failure, { finishedAt: new Date().toISOString(), attribution: "observed_match" });
  await emitChange(page, ["tests"], ["web"]);
  await expect(drawer.locator('[data-test-outcome="failed"]')).toBeVisible();
  await quiet(page);
  expect(sheetReads(tests)).toBe(0);
  await drawer.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(drawer.locator("[data-test-output]")).toContainText("Error: late");
  expect(errors).toEqual([]);
});

test("with All projects the failure verdict names three places and counts the rest, and a place opens its run", async ({ page }) => {
  const data = dashboardFixture();
  const { head } = data.projects[0].worktrees[0];
  data.projects.push(extraSnapshot(data, "api", "Fixture API", 3100));
  const failed = (n: number, name: string) => ({ ...matchedRun(head), ...failure, runId: fixtureRunId(n), presetId: `node:${name}`, queuedAt: new Date(Date.now() - n * 60_000).toISOString() });
  data.projects[0].testRuns = [failed(1, "test")];
  data.projects[1].testRuns = [failed(2, "unit"), failed(3, "lint"), failed(4, "build")];
  const { errors } = await mountDashboard(page, data);
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /All projects/ }).click();
  // With "All projects" only Worktrees reads the trees, which tell what the current code is.
  await expect(page.locator("[data-worktree-row]")).toHaveCount(2);
  await openSection(page, "Tests", 1440);
  const verdict = page.locator('[data-tests-verdict="failing"]');
  await expect(verdict).toContainText(en("testView.verdict.failingIn", { scope: en("projectSwitcher.all") }));
  const places = verdict.locator("[data-tests-places]");
  await expect(places.getByRole("button")).toHaveText(["test Fixture Web · main", "unit Fixture API · main", "lint Fixture API · main"]);
  await expect(places).toContainText(en("testView.verdict.more", { count: 1 }));
  const place = places.getByRole("button", { name: "unit Fixture API · main", exact: true });
  await place.click();
  await expect(page.getByRole("dialog", { name: "unit", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(place).toBeFocused();
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  expect(errors).toEqual([]);
});

test("a project without a chosen worktree names the worktree of a failure whose code is not known to be current", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  snapshot.project.selectedWorktreePath = null;
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alt", branch: "feature/alt", dirty: true });
  snapshot.testRuns = [{ ...matchedRun(snapshot.worktrees[0].head), ...failure, worktreePath: "/fixture/alt" }];
  const { errors } = await mountDashboard(page, data);
  await openSection(page, "Tests", 1440);
  const verdict = page.locator('[data-tests-verdict="failed"]');
  await expect(verdict).toContainText(en("testView.verdict.failedIn", { scope: "Fixture Web" }));
  await expect(verdict.locator("[data-tests-places]").getByRole("button")).toHaveText(["test feature/alt"]);
  await expect(verdict).toContainText(en("testView.verdict.failedUnknown"));
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`every result stands clear of the next column at 1440 and 1024 px in ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const data = dashboardFixture();
    const { head } = data.projects[0].worktrees[0];
    data.projects[0].testRuns = (["queued", "running", "passed", "failed", "timed_out", "cancelled", "interrupted"] as const).map((phase, index) => {
      const active = phase === "queued" || phase === "running";
      return { ...matchedRun(head), runId: fixtureRunId(index + 1), presetId: `node:check-${index}`, phase, exitCode: phase === "passed" ? 0 : null,
        ...(active ? { processOutcome: null, finishedAt: null, attribution: "pending" as const } : { processOutcome: phase }), ...(phase === "queued" ? { startedAt: null } : {}) };
    });
    const { errors } = await mountDashboard(page, data);
    if (locale === "pl") await selectLanguage(page);
    await openView(page, "dashboard.navTests", locale);
    await page.getByRole("tab", { name: translate(locale, "testView.history"), exact: true }).click();
    const outcomes = page.getByRole("tabpanel").locator("[data-test-outcome]");
    await expect(outcomes).toHaveCount(7);
    /** The outcomes whose text reaches into the cell after them. */
    const touching = () => outcomes.evaluateAll(elements => elements.filter(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      const own = text.getBoundingClientRect(), next = element.closest("td")!.nextElementSibling!.getBoundingClientRect();
      return own.right > next.left && own.left < next.right && own.top < next.bottom && own.bottom > next.top;
    }).map(element => element.textContent));
    expect(await touching()).toEqual([]);
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(touching).toEqual([]);
    // Without the sidebar's labels the list is a table at this width too.
    await page.getByRole("button", { name: translate(locale, "dashboard.toggleNavigation"), exact: true }).click();
    await expect.poll(touching).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("outcomes-1024.png"), animations: "disabled" });
    expect(errors).toEqual([]);
  });
}

test("a run's output marks its errors, can be searched and is copied whole, like the run's own values", async ({ page }) => {
  const clipboard = await recordClipboard(page);
  const data = dashboardFixture();
  const lines = ["building", "Error: no such module", "building again", "done"];
  const run = { ...matchedRun(data.projects[0].worktrees[0].head), ...failure, logs: lines };
  data.projects[0].testRuns = [run];
  const { errors } = await mountDashboard(page, data);
  await openSection(page, "Tests", 1440);
  await page.locator("[data-tests-dashboard]").getByRole("button", { name: "Result: test · main" }).click();
  const drawer = page.getByRole("dialog");
  // The run failed, so its output came by itself and left the focus alone; asked for again, it takes it.
  const output = drawer.getByRole("region", { name: en("tests.output.title"), exact: true });
  await expect(output).toBeVisible();
  await expect(output).not.toBeFocused();
  await drawer.getByRole("button", { name: en("tests.output.reload"), exact: true }).click();
  await expect(output).toBeFocused();
  await expect(output.locator("[data-error-line]")).toHaveCount(1);
  await expect(output.locator("[data-error-line]")).toContainText("Error: no such module");

  const search = drawer.getByRole("searchbox", { name: en("tests.output.search"), exact: true });
  await search.fill("BUILDING");
  await expect(output.locator("mark")).toHaveCount(2);
  await expect(drawer.getByText("1/2", { exact: true })).toBeVisible();
  await search.press("Enter");
  await expect(drawer.getByText("2/2", { exact: true })).toBeVisible();
  await expect(output.locator("mark").nth(1)).toHaveAttribute("data-current-hit", "true");
  await search.fill("absent");
  await expect(drawer.getByText("0/0", { exact: true })).toBeVisible();
  await expect(drawer.getByRole("button", { name: en("tests.output.next"), exact: true })).toBeDisabled();

  await drawer.getByRole("button", { name: en("tests.output.copy"), exact: true }).click();
  await expect.poll(clipboard).toEqual([lines.join("\n")]);
  const values = drawer.locator("[data-test-run-values]");
  await values.getByRole("button", { name: en("copy.commit"), exact: true }).click();
  await values.getByRole("button", { name: en("copy.id"), exact: true }).first().click();
  await expect.poll(clipboard).toEqual([lines.join("\n"), run.sourceIdentity.head, run.runId]);
  expect(errors).toEqual([]);
});

test("Run again queues the same preset in the same worktree, and says in the detail why it could not", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].testRuns = [{ ...matchedRun(data.projects[0].worktrees[0].head), ...failure }];
  const { errors, tests } = await mountDashboard(page, data);
  await openSection(page, "Tests", 1440);
  const screen = page.locator("[data-tests-dashboard]");
  await screen.getByRole("button", { name: "Result: test · main" }).click();
  const drawer = page.getByRole("dialog");
  const again = drawer.getByRole("button", { name: en("tests.runAgain"), exact: true });
  tests.override = call => call.operation === "test_run.enqueue"
    ? { status: 503, json: { error: { category: "busy", status: 503, reason: "queue_full", retry: "none", effect: "not_started" } } } : null;
  await again.click();
  await expect(drawer.locator("[data-test-run-again-error]")).toContainText(en("tests.reason.queueFull"));
  tests.override = null;
  // Two clicks in one task, before React renders the pending state.
  await again.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await expect(drawer).toBeHidden();
  await expect(screen.getByRole("button", { name: "Cancel run: test · main", exact: true })).toHaveCount(1);
  expect(enqueued(tests)).toHaveLength(2);
  expect(enqueued(tests)[1]).toMatchObject({ body: { registrationId: "web", worktreePath: "/fixture/web", presetId: "node:test" }, idempotencyKey: expect.any(String) });
  expect(errors).toEqual([]);
});

test("the run dialog offers the last choice again, and Enter starts it", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  const [preset] = snapshot.testPresets[0].presets;
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alt", branch: "feature/alt" });
  snapshot.testPresets.push({ worktreePath: "/fixture/alt", presets: [preset, { ...preset, id: "node:check", name: "check" }], error: null });
  const { errors, tests } = await mountDashboard(page, data);
  await openSection(page, "Tests", 1440);
  const run = page.locator("[data-tests-dashboard]").getByRole("button", { name: "Run test", exact: true });
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Run test", exact: true }) });
  const tree = dialog.getByRole("combobox", { name: /^Worktree/ }), choice = dialog.getByRole("combobox", { name: /^Test preset/ });
  await run.click();
  await expect(tree).toContainText("main");
  await tree.click();
  await page.getByRole("option", { name: /feature\/alt/ }).click();
  await choice.click();
  await page.getByRole("option", { name: /^check/ }).click();
  await expect(choice).toContainText("check");
  // On a closed list Enter starts the test; Space opens the list.
  await choice.press("Enter");
  await expect(dialog).toBeHidden();

  await run.click();
  await expect(tree).toContainText("feature/alt");
  await expect(choice).toContainText("check");
  await expect(dialog.getByRole("button", { name: "Run test", exact: true })).toBeEnabled();
  await tree.press("Enter");
  await expect(dialog).toBeHidden();
  const target = { registrationId: "web", worktreePath: "/fixture/alt", presetId: "node:check" };
  expect(enqueued(tests).map(call => call.body)).toEqual([expect.objectContaining(target), expect.objectContaining(target)]);
  expect(errors).toEqual([]);
});

test("a run queued again becomes the choice the run dialog offers", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  const [preset] = snapshot.testPresets[0].presets;
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alt", branch: "feature/alt" });
  snapshot.testPresets.push({ worktreePath: "/fixture/alt", presets: [preset, { ...preset, id: "node:check", name: "check" }], error: null });
  snapshot.testRuns = [{ ...matchedRun(snapshot.worktrees[0].head), worktreePath: "/fixture/alt", presetId: "node:check" }];
  const { errors, tests } = await mountDashboard(page, data);
  await openSection(page, "Tests", 1440);
  const screen = page.locator("[data-tests-dashboard]");
  const run = screen.getByRole("button", { name: "Run test", exact: true });
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Run test", exact: true }) });
  const tree = dialog.getByRole("combobox", { name: /^Worktree/ }), choice = dialog.getByRole("combobox", { name: /^Test preset/ });
  // Nothing was queued in this session yet: the dialog offers the first worktree.
  await run.click();
  await expect(tree).toContainText("main");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await screen.getByRole("button", { name: "Result: check · feature/alt" }).click();
  await page.getByRole("dialog").getByRole("button", { name: en("tests.runAgain"), exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await run.click();
  await expect(tree).toContainText("feature/alt");
  await expect(choice).toContainText("check");
  expect(enqueued(tests).map(call => call.body)).toEqual([expect.objectContaining({ registrationId: "web", worktreePath: "/fixture/alt", presetId: "node:check" })]);
  expect(errors).toEqual([]);
});

test("arrows, j and k move between the runs, and Enter opens the one with the focus", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].testRuns = [1, 2, 3].map(n => testRunFixture({ runId: fixtureRunId(n), presetId: `node:check-${n}`, queuedAt: new Date(Date.now() - n * 60_000).toISOString() }));
  const { errors } = await mountDashboard(page, data);
  await openSection(page, "Tests", 1280);
  await page.getByRole("tab", { name: en("testView.history"), exact: true }).click();
  const run = (n: number) => page.getByRole("tabpanel").getByRole("button", { name: en("testView.detailsFor", { name: `check-${n}`, branch: "main" }), exact: true });
  await run(1).focus();
  await page.keyboard.press("ArrowDown");
  await expect(run(2)).toBeFocused();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(run(3)).toBeFocused();
  await page.keyboard.press("k");
  await expect(run(2)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(run(1)).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "check-3", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(run(3)).toBeFocused();
  expect(errors).toEqual([]);
});
